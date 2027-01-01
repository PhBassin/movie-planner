import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { runMigrations } from '../db/migrations.js';
import { getPermissionNamesByRoleId } from '../db/role-queries.js';
import type { DB } from '../db/index.js';
import { makeDb, urlForDb } from '../test-utils/pg-test-db.js';
import {
  listFakeBillingPublications,
  resetFakeBillingProvider,
  setFakeBillingPublishFailure,
} from '../billing/billing-provider.js';
import { errorHandler } from '../middleware/error-handler.js';
import tariffsRouter from './tariffs.js';
import usersRouter from './users.js';

// Supertest against the real routers, authentication, services and PostgreSQL.
// These tests complement the mocked route unit tests: transaction rollback,
// concurrency and publisher deletion cannot be proven by query mocks.
const TEST_URL = process.env.PG_QUEUE_TEST_URL;
const TEST_DB_NAME = 'movie_planner_tariff_routes_test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INIT_SQL_PATH = join(__dirname, '../../../docker/init.sql');

function makeApp(db: DB, tariffBarrier?: express.RequestHandler): express.Application {
  const app = express();
  app.use(express.json());
  app.set('db', db);
  if (tariffBarrier) {
    app.use('/api/tariffs', tariffBarrier);
  }
  app.use('/api/tariffs', tariffsRouter);
  app.use('/api/users', usersRouter);
  app.use(errorHandler);
  return app;
}

/** Hold every request at the router entry until all publishers have arrived. */
function startBarrier(expectedArrivals: number): express.RequestHandler {
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  return (_req, _res, next) => {
    arrivals += 1;
    if (arrivals === expectedArrivals) {
      release();
    }
    void barrier.then(() => next());
  };
}

type SystemRoleName = 'admin' | 'operator' | 'member';

interface TestActor {
  id: number;
  username: string;
  token: string;
  permissions: string[];
}

describe.runIf(Boolean(TEST_URL))('Tariff routes (Supertest + PostgreSQL)', () => {
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let db: DB;
  let app: express.Application;
  let actorSeq = 0;

  async function createActor(roleName: SystemRoleName): Promise<TestActor> {
    actorSeq += 1;
    const username = `tariff-route-${roleName}-${actorSeq}`;
    const roleResult = await pool.query<{ id: number; name: string; is_system: boolean }>(
      'SELECT id, name, is_system FROM roles WHERE name = $1',
      [roleName],
    );
    const role = roleResult.rows[0];
    if (!role) {
      throw new Error(`Expected system role "${roleName}" to exist in PostgreSQL`);
    }
    const result = await pool.query<{ id: number }>(
      `INSERT INTO users (username, password_hash, role_id, status)
       VALUES ($1, 'x', $2, 'active')
       RETURNING id`,
      [username, role.id],
    );
    const id = result.rows[0].id;
    // Build the JWT permissions directly from PostgreSQL role_permissions/permissions,
    // matching AuthService.mintAccessToken so SQL grants and requirePermission are both exercised.
    const permissions = await getPermissionNamesByRoleId(db, role.id);
    const token = jwt.sign(
      { id, username, role_name: role.name, is_system_role: role.is_system, permissions },
      process.env.JWT_SECRET!,
      { algorithm: 'HS256', expiresIn: '1h' },
    );
    return { id, username, token, permissions };
  }

  function createAdmin(): Promise<TestActor> {
    return createActor('admin');
  }

  function authorization(actor: TestActor): string {
    return `Bearer ${actor.token}`;
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: TEST_URL });
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    pool = new pg.Pool({ connectionString: urlForDb(TEST_URL!, TEST_DB_NAME), max: 10 });
    db = makeDb(pool);

    await pool.query(await readFile(INIT_SQL_PATH, 'utf8'));
    await runMigrations(db);
    await runMigrations(db);

    app = makeApp(db);
  }, 60000);

  beforeEach(async () => {
    await pool.query('TRUNCATE current_tariff, tariff_versions RESTART IDENTITY CASCADE');
    await pool.query("DELETE FROM users WHERE username LIKE 'tariff-route-%'");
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

  it('rejects unauthenticated requests on admin read and publication with 401 and writes nothing', async () => {
    const adminRead = await request(app).get('/api/tariffs/admin');
    expect(adminRead.status).toBe(401);
    expect(adminRead.body.success).toBe(false);

    const publish = await request(app)
      .post('/api/tariffs')
      .send({ amount: '4.99', currency: 'EUR' });
    expect(publish.status).toBe(401);
    expect(publish.body.success).toBe(false);

    const versions = await pool.query('SELECT id FROM tariff_versions');
    expect(versions.rows).toHaveLength(0);
    const current = await pool.query('SELECT tariff_version_id FROM current_tariff');
    expect(current.rows).toHaveLength(0);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([]);
  });

  it('rejects operator and member sessions built from PostgreSQL role grants with 403 and writes nothing', async () => {
    const operator = await createActor('operator');
    const member = await createActor('member');

    // Confirm real SQL grants were loaded: operator has non-billing grants, member has none.
    expect(operator.permissions.length).toBeGreaterThan(0);
    expect(operator.permissions).not.toContain('billing:read');
    expect(operator.permissions).not.toContain('billing:publish');
    expect(member.permissions).toEqual([]);

    for (const actor of [operator, member]) {
      const adminRead = await request(app)
        .get('/api/tariffs/admin')
        .set('Authorization', authorization(actor));
      expect(adminRead.status).toBe(403);
      expect(adminRead.body).toEqual({ success: false, error: 'Permission denied' });

      const publish = await request(app)
        .post('/api/tariffs')
        .set('Authorization', authorization(actor))
        .send({ amount: '4.99', currency: 'EUR' });
      expect(publish.status).toBe(403);
      expect(publish.body).toEqual({ success: false, error: 'Permission denied' });
    }

    const versions = await pool.query('SELECT id FROM tariff_versions');
    expect(versions.rows).toHaveLength(0);
    const current = await pool.query('SELECT tariff_version_id FROM current_tariff');
    expect(current.rows).toHaveLength(0);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([]);
  });

  it('deletes a publisher without deleting or rewriting tariff provenance', async () => {
    const publisher = await createAdmin();
    const deleter = await createAdmin();
    const published = await request(app)
      .post('/api/tariffs')
      .set('Authorization', authorization(publisher))
      .send({ amount: '4.99', currency: 'EUR' });
    expect(published.status).toBe(201);

    const deleted = await request(app)
      .delete(`/api/users/${publisher.id}`)
      .set('Authorization', authorization(deleter));

    expect(deleted.status).toBe(204);
    const user = await pool.query('SELECT 1 FROM users WHERE id = $1', [publisher.id]);
    expect(user.rows).toHaveLength(0);
    const current = await request(app)
      .get('/api/tariffs/admin')
      .set('Authorization', authorization(deleter));
    expect(current.status).toBe(200);
    expect(current.body.data).toEqual(expect.objectContaining({
      id: published.body.data.id,
      published_by: publisher.id,
      published_by_username: publisher.username,
    }));
  });

  it('rolls back local and provider histories when the provider rejects an HTTP publication', async () => {
    const actor = await createAdmin();
    const first = await request(app)
      .post('/api/tariffs')
      .set('Authorization', authorization(actor))
      .send({ amount: '4.99', currency: 'EUR' });
    expect(first.status).toBe(201);
    await setFakeBillingPublishFailure(db, true);

    const failed = await request(app)
      .post('/api/tariffs')
      .set('Authorization', authorization(actor))
      .send({ amount: '6.50', currency: 'EUR' });

    expect(failed.status).toBe(502);
    expect(failed.body).toEqual({
      success: false,
      error: 'The billing provider rejected the tariff publication',
    });
    await setFakeBillingPublishFailure(db, false);
    const current = await request(app).get('/api/tariffs');
    expect(current.body.data).toEqual(expect.objectContaining({ id: first.body.data.id }));
    const history = await pool.query<{ id: number; provider_price_ref: string }>(
      'SELECT id, provider_price_ref FROM tariff_versions',
    );
    expect(history.rows).toEqual([{
      id: first.body.data.id,
      provider_price_ref: first.body.data.provider_price_ref,
    }]);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([
      expect.objectContaining({ provider_price_ref: first.body.data.provider_price_ref }),
    ]);
  });

  it('rolls back both histories when the current-pointer write fails over HTTP', async () => {
    const actor = await createAdmin();
    const first = await request(app)
      .post('/api/tariffs')
      .set('Authorization', authorization(actor))
      .send({ amount: '4.99', currency: 'EUR' });
    expect(first.status).toBe(201);
    await pool.query(`
      CREATE FUNCTION fail_tariff_pointer_route() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced route pointer failure'; END;
      $$
    `);
    await pool.query(`
      CREATE TRIGGER fail_tariff_pointer_route
      BEFORE INSERT OR UPDATE ON current_tariff
      FOR EACH ROW EXECUTE FUNCTION fail_tariff_pointer_route()
    `);

    try {
      const failed = await request(app)
        .post('/api/tariffs')
        .set('Authorization', authorization(actor))
        .send({ amount: '6.50', currency: 'EUR' });
      expect(failed.status).toBe(500);
    } finally {
      await pool.query('DROP TRIGGER fail_tariff_pointer_route ON current_tariff');
      await pool.query('DROP FUNCTION fail_tariff_pointer_route()');
    }

    const current = await request(app).get('/api/tariffs');
    expect(current.body.data).toEqual(expect.objectContaining({ id: first.body.data.id }));
    const history = await pool.query<{ id: number; provider_price_ref: string }>(
      'SELECT id, provider_price_ref FROM tariff_versions',
    );
    expect(history.rows).toEqual([{
      id: first.body.data.id,
      provider_price_ref: first.body.data.provider_price_ref,
    }]);
    await expect(listFakeBillingPublications(db)).resolves.toEqual([
      expect.objectContaining({ provider_price_ref: first.body.data.provider_price_ref }),
    ]);
  });

  it('serializes genuinely overlapping HTTP publications into one coherent current version', async () => {
    const actor = await createAdmin();
    const previous = await request(app)
      .post('/api/tariffs')
      .set('Authorization', authorization(actor))
      .send({ amount: '4.99', currency: 'EUR' });
    expect(previous.status).toBe(201);
    const concurrentApp = makeApp(db, startBarrier(3));
    const payloads = [
      { amount: '5.99', currency: 'EUR' },
      { amount: '6.99', currency: 'USD' },
      { amount: '7.99', currency: 'CHF' },
    ];

    // The router-entry barrier holds all three requests until every publisher
    // is in flight; this is not merely a Promise.all over sequential requests.
    const responses = await Promise.all(payloads.map((payload) => request(concurrentApp)
      .post('/api/tariffs')
      .set('Authorization', authorization(actor))
      .send(payload)));

    expect(responses.map((response) => response.status)).toEqual([201, 201, 201]);
    const publishedIds = responses.map((response) => response.body.data.id as number);
    const publishedRefs = responses.map((response) => response.body.data.provider_price_ref as string);
    expect(new Set(publishedIds).size).toBe(3);
    expect(new Set(publishedRefs).size).toBe(3);
    const currentRow = await pool.query<{ tariff_version_id: number }>(
      'SELECT tariff_version_id FROM current_tariff',
    );
    expect(currentRow.rows).toHaveLength(1);
    const currentId = currentRow.rows[0].tariff_version_id;
    expect(publishedIds).toContain(currentId);
    expect(currentId).not.toBe(previous.body.data.id);
    const history = await pool.query<{ id: number; provider_price_ref: string }>(
      'SELECT id, provider_price_ref FROM tariff_versions',
    );
    expect(history.rows).toHaveLength(4);
    expect(history.rows.map((row) => row.id)).toContain(previous.body.data.id);
    const providerHistory = await listFakeBillingPublications(db);
    expect(providerHistory).toHaveLength(4);
    expect(new Set(providerHistory.map((row) => row.provider_price_ref))).toEqual(
      new Set(history.rows.map((row) => row.provider_price_ref)),
    );
    const publicOffer = await request(app).get('/api/tariffs');
    expect(publicOffer.status).toBe(200);
    expect(publicOffer.body.data).toEqual(expect.objectContaining({ id: currentId }));
  });
});
