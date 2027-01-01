import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { runMigrations } from '../db/migrations.js';
import type { DB, TransactionClient } from '../db/index.js';
import {
  listFakeBillingPublications,
  resetFakeBillingProvider,
  setFakeBillingPublishFailure,
} from '../billing/billing-provider.js';
import { TariffService } from './tariff-service.js';
import type { ActingUser } from './user-service.js';

// Real-PostgreSQL integration tests for tariff publication (issue #98): the
// immutable version history, the singleton current pointer, rollback and
// concurrent publishers cannot be proven with route mocks alone.
const TEST_URL = process.env.PG_QUEUE_TEST_URL;
const TEST_DB_NAME = 'movie_planner_tariff_test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INIT_SQL_PATH = join(__dirname, '../../../docker/init.sql');

function urlForDb(url: string, dbName: string): string {
  return url.replace(/\/[^/]*$/, `/${dbName}`);
}

function makeDb(pool: pg.Pool): DB {
  return {
    query: (text: string, params?: unknown[]) => pool.query(text, params),
    transaction: async <T>(fn: (client: TransactionClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  } as unknown as DB;
}

describe.runIf(Boolean(TEST_URL))('Tariff publication (PostgreSQL)', () => {
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let db: DB;
  let adminSeq = 0;

  async function createAdmin(): Promise<ActingUser> {
    adminSeq += 1;
    const username = `tariff-test-admin-${adminSeq}`;
    const result = await pool.query<{ id: number }>(
      `INSERT INTO users (username, password_hash, role_id, status)
       VALUES ($1, 'x', (SELECT id FROM roles WHERE name = 'admin'), 'active')
       RETURNING id`,
      [username],
    );
    return { id: result.rows[0].id, username };
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: TEST_URL });
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    pool = new pg.Pool({ connectionString: urlForDb(TEST_URL!, TEST_DB_NAME), max: 10 });
    db = makeDb(pool);

    await pool.query(await readFile(INIT_SQL_PATH, 'utf8'));
    // The consolidated baseline already contains the new schema. Running the
    // forward migrations twice proves 011 is idempotent on that baseline.
    await runMigrations(db);
    await runMigrations(db);
  }, 60000);

  beforeEach(async () => {
    await pool.query('TRUNCATE current_tariff, tariff_versions RESTART IDENTITY CASCADE');
    await pool.query("DELETE FROM users WHERE username LIKE 'tariff-test-admin-%'");
    await resetFakeBillingProvider(db);
    vi.stubEnv('BILLING_PROVIDER', 'fake');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool?.end();
    await adminPool?.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await adminPool?.end();
  }, 60000);

  it('republishes an identical payload as a new version and exposes only the current one', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);

    await expect(service.current()).resolves.toBeNull();
    const first = await service.publish({ amount: '4.99', currency: 'EUR' }, actor);
    const second = await service.publish(
      { amount: '4.99', currency: 'EUR' },
      actor,
    );

    expect(first).toEqual(expect.objectContaining({
      id: 1,
      amount: '4.99',
      currency: 'EUR',
      provider_price_ref: 'fake-price-1',
      published_by: actor.id,
      published_by_username: actor.username,
    }));
    expect(second).toEqual(expect.objectContaining({
      id: 2,
      amount: '4.99',
      currency: 'EUR',
      provider_price_ref: 'fake-price-2',
    }));
    expect(second.id).not.toBe(first.id);
    expect(second.provider_price_ref).not.toBe(first.provider_price_ref);
    await expect(service.current()).resolves.toEqual({
      id: second.id,
      amount: '4.99',
      currency: 'EUR',
      period: 'monthly',
      published_at: second.published_at,
    });

    const history = await pool.query<{
      id: number;
      amount: string;
      currency: string;
      provider_price_ref: string;
    }>('SELECT id, amount::text AS amount, currency, provider_price_ref FROM tariff_versions ORDER BY id');
    expect(history.rows).toEqual([
      { id: 1, amount: '4.99', currency: 'EUR', provider_price_ref: 'fake-price-1' },
      { id: 2, amount: '4.99', currency: 'EUR', provider_price_ref: 'fake-price-2' },
    ]);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([
      expect.objectContaining({ provider_price_ref: 'fake-price-1', amount: '4.99', currency: 'EUR' }),
      expect.objectContaining({ provider_price_ref: 'fake-price-2', amount: '4.99', currency: 'EUR' }),
    ]);
  });

  it('enforces assigned ISO 4217 codes in both PostgreSQL histories', async () => {
    const actor = await createAdmin();

    await expect(pool.query(
      `INSERT INTO tariff_versions
         (amount, currency, period, provider_price_ref, published_by, published_by_username)
       VALUES (4.99, 'ZZZ', 'monthly', 'invalid-local-currency', $1, $2)`,
      [actor.id, actor.username],
    )).rejects.toThrow(/tariff_versions_currency_check/);
    await expect(pool.query(
      `INSERT INTO fake_billing_prices (provider_price_ref, amount, currency, period)
       VALUES ('invalid-provider-currency', 4.99, 'AAA', 'monthly')`,
    )).rejects.toThrow(/fake_billing_prices_currency_check/);
  });

  it('preserves amount text exactly in local, provider and public views', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);

    const fractional = await service.publish({ amount: '4.9', currency: 'EUR' }, actor);
    const integer = await service.publish({ amount: '10', currency: 'EUR' }, actor);

    expect(fractional.amount).toBe('4.9');
    expect(integer.amount).toBe('10');
    await expect(service.current()).resolves.toEqual(expect.objectContaining({ amount: '10' }));
    const history = await pool.query<{ id: number; amount: string }>(
      'SELECT id, amount::text AS amount FROM tariff_versions ORDER BY id',
    );
    expect(history.rows).toEqual([{ id: fractional.id, amount: '4.9' }, { id: integer.id, amount: '10' }]);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([
      expect.objectContaining({ provider_price_ref: fractional.provider_price_ref, amount: '4.9' }),
      expect.objectContaining({ provider_price_ref: integer.provider_price_ref, amount: '10' }),
    ]);
  });

  it('publishes positive amounts above the former NUMERIC(8,2) limit', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);

    const published = await service.publish({ amount: '1000000000000.01', currency: 'EUR' }, actor);

    expect(published.amount).toBe('1000000000000.01');
    await expect(service.current()).resolves.toEqual(expect.objectContaining({ amount: '1000000000000.01' }));
    await expect(listFakeBillingPublications(db)).resolves.toEqual([
      expect.objectContaining({ amount: '1000000000000.01' }),
    ]);
  });

  it('keeps the previous version current when the provider fails', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);
    const first = await service.publish({ amount: '4.99', currency: 'EUR' }, actor);
    await setFakeBillingPublishFailure(db, true);

    await expect(service.publish({ amount: '6.50', currency: 'EUR' }, actor)).rejects.toEqual(
      expect.objectContaining({ statusCode: 502 }),
    );
    await setFakeBillingPublishFailure(db, false);

    await expect(service.current()).resolves.toEqual(expect.objectContaining({ id: first.id }));
    const count = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM tariff_versions');
    expect(count.rows[0].count).toBe('1');
  });

  it('rolls back the new version if the current-pointer write fails', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);
    const first = await service.publish({ amount: '4.99', currency: 'EUR' }, actor);

    await pool.query(`
      CREATE FUNCTION fail_tariff_pointer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced pointer failure'; END;
      $$
    `);
    await pool.query(`
      CREATE TRIGGER fail_tariff_pointer
      BEFORE INSERT OR UPDATE ON current_tariff
      FOR EACH ROW EXECUTE FUNCTION fail_tariff_pointer()
    `);
    try {
      await expect(service.publish({ amount: '6.50', currency: 'EUR' }, actor)).rejects.toThrow(
        'forced pointer failure',
      );
    } finally {
      await pool.query('DROP TRIGGER fail_tariff_pointer ON current_tariff');
      await pool.query('DROP FUNCTION fail_tariff_pointer()');
    }

    await expect(service.current()).resolves.toEqual(expect.objectContaining({ id: first.id }));
    const count = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM tariff_versions');
    expect(count.rows[0].count).toBe('1');
    await expect(listFakeBillingPublications(db)).resolves.toHaveLength(1);
  });

  it('refuses every publication while billing is disabled', async () => {
    vi.stubEnv('BILLING_PROVIDER', 'disabled');
    const actor = await createAdmin();
    const service = new TariffService(db);

    await expect(service.publish({ amount: '4.99', currency: 'EUR' }, actor)).rejects.toEqual(
      expect.objectContaining({ statusCode: 503 }),
    );
    await expect(service.current()).resolves.toBeNull();
  });

  it('serializes concurrent publications into one coherent current version', async () => {
    const actor = await createAdmin();
    const service = new TariffService(db);

    const published = await Promise.all([
      service.publish({ amount: '4.99', currency: 'EUR' }, actor),
      service.publish({ amount: '5.99', currency: 'EUR' }, actor),
      service.publish({ amount: '6.99', currency: 'USD' }, actor),
    ]);

    expect(new Set(published.map((version) => version.id)).size).toBe(3);
    const history = await pool.query<{ id: number }>('SELECT id FROM tariff_versions');
    expect(history.rows).toHaveLength(3);
    await expect(listFakeBillingPublications(db)).resolves.toHaveLength(3);
    const current = await pool.query<{ count: string; tariff_version_id: number }>(
      'SELECT COUNT(*) AS count, MIN(tariff_version_id) AS tariff_version_id FROM current_tariff',
    );
    expect(current.rows[0].count).toBe('1');
    expect(history.rows.map((row) => row.id)).toContain(current.rows[0].tariff_version_id);
    await expect(service.current()).resolves.toEqual(
      expect.objectContaining({ id: current.rows[0].tariff_version_id }),
    );
  });

  it('upgrades a pre-011 schema without touching existing users', async () => {
    const actor = await createAdmin();

    // Recreate the shape before this issue, while keeping the user and all
    // unrelated schema/data intact. Only 011 is pending afterwards.
    await pool.query('DROP TABLE current_tariff');
    await pool.query('DROP TABLE tariff_versions');
    await pool.query('DROP TABLE fake_billing_prices');
    await pool.query('DROP TABLE fake_billing_provider_state');
    await pool.query('DROP FUNCTION is_iso_4217_currency(TEXT)');
    await pool.query(`
      DELETE FROM role_permissions
      WHERE permission_id IN (SELECT id FROM permissions WHERE name LIKE 'billing:%')
    `);
    await pool.query("DELETE FROM permissions WHERE name LIKE 'billing:%'");
    await pool.query("DELETE FROM permission_category_labels WHERE category_key = 'billing'");
    await pool.query("DELETE FROM schema_migrations WHERE version = '011_tariff_versions.sql'");

    await runMigrations(db);
    await runMigrations(db); // idempotent on the upgraded schema too

    const user = await pool.query('SELECT 1 FROM users WHERE id = $1', [actor.id]);
    expect(user.rows).toHaveLength(1);
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'tariff_versions', 'current_tariff',
           'fake_billing_provider_state', 'fake_billing_prices'
         )`,
    );
    expect(tables.rows.map((row) => row.table_name).sort()).toEqual([
      'current_tariff',
      'fake_billing_prices',
      'fake_billing_provider_state',
      'tariff_versions',
    ]);
    const permissions = await pool.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM permissions WHERE name LIKE 'billing:%'",
    );
    expect(permissions.rows[0].count).toBe('2');
    await expect(new TariffService(db).current()).resolves.toBeNull();
  });
});
