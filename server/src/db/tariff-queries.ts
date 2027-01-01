import type { DBQueryExecutor } from './index.js';
import type { TariffPeriod, TariffVersionDraft } from '../billing/tariff.js';

/**
 * Tariff version queries (issue #98, ADR 0011). The rows are append-only:
 * `insertTariffVersion` is the only writer of `tariff_versions` and no code
 * path UPDATEs or DELETEs a version. `current_tariff` is the single
 * "current version" pointer; flipping it (`pointCurrentTariffAt`) upserts
 * the singleton row, which serializes concurrent publications (only one row
 * can exist, so exactly one current version survives a race).
 */

/** A stored immutable tariff version. */
export interface TariffVersionRow {
  id: number;
  amount: string;
  currency: string;
  period: TariffPeriod;
  provider_price_ref: string;
  published_by: number;
  published_by_username: string;
  published_at: Date;
}

/** What `insertTariffVersion` writes: the validated draft plus provenance. */
export interface TariffVersionInsert extends TariffVersionDraft {
  providerPriceRef: string;
  publishedBy: number;
  publishedByUsername: string;
}

/** Column list used by the insert's RETURNING clause. */
const TARIFF_VERSION_COLUMNS = `id, amount, currency, period, provider_price_ref,
       published_by, published_by_username, published_at`;

/** The same columns, qualified for the join with current_tariff (which also has an id). */
const CURRENT_TARIFF_VERSION_COLUMNS = `tv.id, tv.amount, tv.currency, tv.period,
       tv.provider_price_ref, tv.published_by, tv.published_by_username, tv.published_at`;

/** The currently published version, or undefined when no offer exists. */
export async function getCurrentTariffVersion(
  db: DBQueryExecutor,
): Promise<TariffVersionRow | undefined> {
  const result = await db.query<TariffVersionRow>(
    `SELECT ${CURRENT_TARIFF_VERSION_COLUMNS}
     FROM current_tariff ct
     JOIN tariff_versions tv ON tv.id = ct.tariff_version_id
     WHERE ct.id = 1`,
  );
  return result.rows[0];
}

/** Append a new immutable version row. */
export async function insertTariffVersion(
  tx: DBQueryExecutor,
  input: TariffVersionInsert,
): Promise<TariffVersionRow> {
  const result = await tx.query<TariffVersionRow>(
    `INSERT INTO tariff_versions (amount, currency, period, provider_price_ref, published_by, published_by_username, published_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     RETURNING ${TARIFF_VERSION_COLUMNS}`,
    [
      input.amount,
      input.currency,
      input.period,
      input.providerPriceRef,
      input.publishedBy,
      input.publishedByUsername,
    ],
  );
  return result.rows[0];
}

/**
 * Flip the current-tariff pointer to the given version. Must run in the same
 * transaction as the version insert: the upsert on the singleton row is the
 * publication lock, so concurrent publications serialize here and exactly
 * one current version exists afterwards.
 */
export async function pointCurrentTariffAt(
  tx: DBQueryExecutor,
  versionId: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO current_tariff (id, tariff_version_id) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET tariff_version_id = EXCLUDED.tariff_version_id`,
    [versionId],
  );
}
