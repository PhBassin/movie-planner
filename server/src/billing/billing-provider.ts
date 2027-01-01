import type { DBQueryExecutor } from '../db/index.js';
import type { BillingMode } from './entitlement.js';
import type { TariffVersionDraft } from './tariff.js';
import { AppError } from '../utils/errors.js';

/**
 * The server-side seam to the payment provider (ADR 0011 §1). This issue
 * (#98) ships the first slice only: publishing a tariff. Checkout, payment
 * recovery, cancellation and event verification land with #99+ and must not
 * be invented here.
 */
export interface BillingProvider {
  /**
   * Register an immutable tariff version at the provider and return its
   * provider price reference (an opaque string stored on the version row).
   */
  publishTariff(version: TariffVersionDraft): Promise<string>;
}

/** Billing is not available (mode `disabled`): every port call reports this. */
export class BillingUnavailableError extends AppError {
  constructor() {
    super('Billing is not available', 503);
  }
}

/** The provider failed; the message is static, details go to the server log only. */
export class BillingProviderError extends AppError {
  constructor() {
    super('The billing provider rejected the tariff publication', 502);
  }
}

interface FakeBillingState {
  next_ref: number;
  fail_publish: boolean;
}

/** A provider-side price recorded by the PostgreSQL-backed fake adapter. */
export interface FakeBillingPublication extends TariffVersionDraft {
  provider_price_ref: string;
  published_at: Date;
}

/**
 * Deterministic fake adapter (dev, tests, e2e), refused in production by
 * `validateBillingConfiguration` (ADR 0011 §1.4).
 *
 * Provider state lives in PostgreSQL, like the real provider's remote state:
 * `fake_billing_provider_state` serializes publishers on one locked row and
 * `fake_billing_prices` retains every accepted price. The service passes its
 * transaction client, so a local rollback also rolls back the fake provider
 * write — publication is genuinely atomic against this adapter.
 */
export class FakeBillingProvider implements BillingProvider {
  constructor(private readonly db: DBQueryExecutor) {}

  async publishTariff(version: TariffVersionDraft): Promise<string> {
    const stateResult = await this.db.query<FakeBillingState>(
      `SELECT next_ref, fail_publish
       FROM fake_billing_provider_state
       WHERE id = 1
       FOR UPDATE`,
    );
    const state = stateResult.rows[0];
    if (!state) {
      throw new Error('Fake billing provider state is missing; apply migration 011');
    }
    if (state.fail_publish) {
      throw new BillingProviderError();
    }

    const providerPriceRef = `fake-price-${state.next_ref}`;
    await this.db.query(
      'UPDATE fake_billing_provider_state SET next_ref = $1 WHERE id = 1',
      [state.next_ref + 1],
    );
    const inserted = await this.db.query<{ provider_price_ref: string }>(
      `INSERT INTO fake_billing_prices (provider_price_ref, amount, currency, period)
       VALUES ($1, $2, $3, $4)
       RETURNING provider_price_ref`,
      [providerPriceRef, version.amount, version.currency, version.period],
    );
    if (!inserted.rows[0]) {
      throw new Error('Fake billing provider did not return a price reference');
    }
    return inserted.rows[0].provider_price_ref;
  }
}

/** Test/e2e control: enable or disable persistent fake publication failures. */
export async function setFakeBillingPublishFailure(
  db: DBQueryExecutor,
  failed: boolean,
): Promise<void> {
  await db.query(
    'UPDATE fake_billing_provider_state SET fail_publish = $1 WHERE id = 1',
    [failed],
  );
}

/** Test/e2e control: forget every fake price and restore the initial state. */
export async function resetFakeBillingProvider(db: DBQueryExecutor): Promise<void> {
  await db.query('TRUNCATE fake_billing_prices RESTART IDENTITY');
  await db.query(
    'UPDATE fake_billing_provider_state SET next_ref = 1, fail_publish = FALSE WHERE id = 1',
  );
}

/** Test/e2e observation: the provider-side prices, in publication order. */
export async function listFakeBillingPublications(
  db: DBQueryExecutor,
): Promise<FakeBillingPublication[]> {
  const result = await db.query<FakeBillingPublication>(
    `SELECT provider_price_ref, amount, currency, period, published_at
     FROM fake_billing_prices
     ORDER BY id`,
  );
  return result.rows;
}

/** Production default until the paid launch: every call reports billing unavailable (ADR 0011 §1.4). */
export class DisabledBillingProvider implements BillingProvider {
  async publishTariff(): Promise<string> {
    throw new BillingUnavailableError();
  }
}

/** The adapter for the configured billing mode (ADR 0011 §1.4–§1.5). */
export function createBillingProvider(
  mode: BillingMode,
  db: DBQueryExecutor,
): BillingProvider {
  return mode === 'fake' ? new FakeBillingProvider(db) : new DisabledBillingProvider();
}
