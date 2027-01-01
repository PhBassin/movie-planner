import type { DB } from '../db/index.js';
import {
  getCurrentTariffVersion,
  insertTariffVersion,
  pointCurrentTariffAt,
  type TariffVersionRow,
} from '../db/tariff-queries.js';
import { createBillingProvider } from '../billing/billing-provider.js';
import { resolveBillingMode } from '../billing/entitlement.js';
import {
  validateTariffPublication,
  type TariffVersionAdminView,
  type TariffVersionPublicView,
} from '../billing/tariff.js';
import type { ActingUser } from './user-service.js';

/** The public view of a version row (CA4): the offer, without provenance. */
function publicView(row: TariffVersionRow): TariffVersionPublicView {
  return {
    id: row.id,
    amount: row.amount,
    currency: row.currency,
    period: row.period,
    published_at: row.published_at.toISOString(),
  };
}

/** The Admin view (CA1): the offer plus publication provenance and the provider price reference. */
function adminView(row: TariffVersionRow): TariffVersionAdminView {
  return {
    ...publicView(row),
    provider_price_ref: row.provider_price_ref,
    published_by: row.published_by,
    published_by_username: row.published_by_username,
  };
}

/**
 * The tariff publication policy (issue #98, ADR 0011). One consistent
 * publication source: every read and the future checkout (#99) go through
 * the `current_tariff` pointer — never a client-supplied version id.
 */
export class TariffService {
  constructor(private readonly db: DB) {}

  /** The public offer: exactly the current published version, or null when none. */
  async current(): Promise<TariffVersionPublicView | null> {
    const row = await getCurrentTariffVersion(this.db);
    return row ? publicView(row) : null;
  }

  /** The current version with publication provenance. */
  async currentWithProvenance(): Promise<TariffVersionAdminView | null> {
    const row = await getCurrentTariffVersion(this.db);
    return row ? adminView(row) : null;
  }

  /**
   * Publish a new monthly price (CA1/CA5): the provider call, the immutable
   * version row and the current-pointer flip share one transaction, so a
   * failure anywhere rolls everything back and the previous version stays
   * current. Publishing is refused while billing is disabled — production
   * publishes nothing before the paid launch.
   */
  async publish(
    body: Record<string, unknown>,
    actor: ActingUser,
  ): Promise<TariffVersionAdminView> {
    const draft = validateTariffPublication(body);
    return this.db.transaction(async (transaction) => {
      const tx = transaction as unknown as DB;
      const provider = createBillingProvider(resolveBillingMode(), tx);
      const providerPriceRef = await provider.publishTariff(draft);
      const row = await insertTariffVersion(tx, {
        ...draft,
        providerPriceRef,
        publishedBy: actor.id,
        publishedByUsername: actor.username,
      });
      await pointCurrentTariffAt(tx, row.id);
      return adminView(row);
    });
  }
}
