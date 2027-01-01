import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import tariffsRouter from './tariffs.js';
import { errorHandler } from '../middleware/error-handler.js';
import {
  BillingProviderError,
  DisabledBillingProvider,
  createBillingProvider,
} from '../billing/billing-provider.js';
import type { DB, TransactionClient } from '../db/index.js';

// Mock dependencies
vi.mock('../db/tariff-queries.js');
vi.mock('../billing/billing-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../billing/billing-provider.js')>();
  return { ...actual, createBillingProvider: vi.fn() };
});
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../middleware/auth.js', async () => {
  const { mockAuthTokenMap } = await import('../test-utils/auth.js');
  return mockAuthTokenMap({
    'valid-admin-token': { id: 1, username: 'admin' },
    'valid-operator-token': { id: 2, username: 'operator' },
    'valid-member-token': { id: 3, username: 'member@example.com' },
  });
});
vi.mock('../middleware/permission.js', async () => {
  const { mockPermissionContext } = await import('../test-utils/permission.js');
  // Only the admin (id 1) holds the billing:* permissions. Record the
  // permission applied to each request (the factory itself runs at router
  // registration time, before the per-test mock cleanup).
  const context = mockPermissionContext([1]);
  return {
    requirePermission: vi.fn((permission: string) => {
      const middleware = context.requirePermission(permission);
      return async (req: any, res: any, next: any) => {
        permissionChecks.applied.push(permission);
        return middleware(req, res, next);
      };
    }),
  };
});
vi.mock('../middleware/rate-limit.js', async () => {
  const { mockRateLimits } = await import('../test-utils/rate-limit.js');
  return mockRateLimits();
});

import * as tariffQueries from '../db/tariff-queries.js';

const publishTariffMock = vi.fn();
const permissionChecks = vi.hoisted(() => ({ applied: [] as string[] }));

const makeRow = (overrides: Partial<tariffQueries.TariffVersionRow> = {}): tariffQueries.TariffVersionRow => ({
  id: 7,
  amount: '4.99',
  currency: 'EUR',
  period: 'monthly',
  provider_price_ref: 'fake-price-1',
  published_by: 1,
  published_by_username: 'admin',
  published_at: new Date('2026-12-31T10:00:00Z'),
  ...overrides,
});

/** A DB whose `transaction` runs the callback on a plain query client, like the real pool does. */
function makeMockDb(): DB {
  const tx: TransactionClient = { query: vi.fn() };
  return {
    query: vi.fn(),
    transaction: vi.fn(async (fn: (client: TransactionClient) => Promise<unknown>) => fn(tx)),
  } as unknown as DB;
}

describe('Tariff routes (issue #98)', () => {
  let app: express.Application;
  let db: DB;

  beforeEach(() => {
    vi.clearAllMocks();
    permissionChecks.applied.length = 0;
    vi.stubEnv('BILLING_PROVIDER', 'fake');
    publishTariffMock.mockResolvedValue('fake-price-1');
    vi.mocked(createBillingProvider).mockReturnValue({ publishTariff: publishTariffMock });
    db = makeMockDb();
    app = express();
    app.use(express.json());
    app.set('db', db);
    app.use('/api/tariffs', tariffsRouter);
    app.use(errorHandler);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('GET /api/tariffs (public offer)', () => {
    it('returns exactly the current version to a Visitor, without admin provenance', async () => {
      vi.mocked(tariffQueries.getCurrentTariffVersion).mockResolvedValue(makeRow());

      const response = await request(app).get('/api/tariffs');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        data: {
          id: 7,
          amount: '4.99',
          currency: 'EUR',
          period: 'monthly',
          published_at: '2026-12-31T10:00:00.000Z',
        },
      });
    });

    it('returns null when no offer is published, never a fallback price', async () => {
      vi.mocked(tariffQueries.getCurrentTariffVersion).mockResolvedValue(undefined);

      const response = await request(app).get('/api/tariffs');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true, data: null });
    });

    it('never selects a client-supplied old version', async () => {
      vi.mocked(tariffQueries.getCurrentTariffVersion).mockResolvedValue(makeRow({ id: 8 }));

      const response = await request(app).get('/api/tariffs?version=7');

      expect(response.status).toBe(200);
      expect(response.body.data.id).toBe(8);
      expect(tariffQueries.getCurrentTariffVersion).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /api/tariffs/admin (admin only)', () => {
    it('returns the current tariff with actor/time provenance', async () => {
      vi.mocked(tariffQueries.getCurrentTariffVersion).mockResolvedValue(makeRow());

      const response = await request(app)
        .get('/api/tariffs/admin')
        .set('Authorization', 'Bearer valid-admin-token');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(permissionChecks.applied).toContain('billing:read');
      expect(response.body.data).toEqual({
        id: 7,
        amount: '4.99',
        currency: 'EUR',
        period: 'monthly',
        provider_price_ref: 'fake-price-1',
        published_by: 1,
        published_by_username: 'admin',
        published_at: '2026-12-31T10:00:00.000Z',
      });
    });

    it('returns data null when nothing is published yet (no offer, never a fallback price)', async () => {
      vi.mocked(tariffQueries.getCurrentTariffVersion).mockResolvedValue(undefined);

      const response = await request(app)
        .get('/api/tariffs/admin')
        .set('Authorization', 'Bearer valid-admin-token');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data).toBeNull();
    });

    it('requires authentication (401)', async () => {
      const response = await request(app).get('/api/tariffs/admin');

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
    });

    it('rejects operators and members (403, server-side)', async () => {
      const operator = await request(app)
        .get('/api/tariffs/admin')
        .set('Authorization', 'Bearer valid-operator-token');
      const member = await request(app)
        .get('/api/tariffs/admin')
        .set('Authorization', 'Bearer valid-member-token');

      expect(operator.status).toBe(403);
      expect(operator.body.error).toBe('Permission denied');
      expect(member.status).toBe(403);
      expect(member.body.error).toBe('Permission denied');
      expect(tariffQueries.getCurrentTariffVersion).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/tariffs (admin only)', () => {
    it('publishes a validated monthly price as a new immutable version', async () => {
      vi.mocked(tariffQueries.insertTariffVersion).mockResolvedValue(makeRow());
      vi.mocked(tariffQueries.pointCurrentTariffAt).mockResolvedValue(undefined);

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ amount: '4.99', currency: 'EUR' });

      expect(response.status).toBe(201);
      expect(response.body.success).toBe(true);
      expect(permissionChecks.applied).toContain('billing:publish');
      expect(response.body.data).toEqual({
        id: 7,
        amount: '4.99',
        currency: 'EUR',
        period: 'monthly',
        provider_price_ref: 'fake-price-1',
        published_by: 1,
        published_by_username: 'admin',
        published_at: '2026-12-31T10:00:00.000Z',
      });
      // The provider is called in the same publication (ADR 0011 §1.2).
      expect(createBillingProvider).toHaveBeenCalledWith('fake', expect.anything());
      expect(publishTariffMock).toHaveBeenCalledWith({
        amount: '4.99',
        currency: 'EUR',
        period: 'monthly',
      });
      // Actor/time provenance is recorded with the version row, and the
      // current pointer flips to it inside the same transaction.
      expect(tariffQueries.insertTariffVersion).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          amount: '4.99',
          currency: 'EUR',
          period: 'monthly',
          providerPriceRef: 'fake-price-1',
          publishedBy: 1,
          publishedByUsername: 'admin',
        }),
      );
      expect(tariffQueries.pointCurrentTariffAt).toHaveBeenCalledWith(expect.anything(), 7);
    });

    it('preserves a raw decimal string exactly, including a trailing zero', async () => {
      vi.mocked(tariffQueries.insertTariffVersion).mockResolvedValue(makeRow({ amount: '4.90' }));
      vi.mocked(tariffQueries.pointCurrentTariffAt).mockResolvedValue(undefined);

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .set('Content-Type', 'application/json')
        .send('{"amount":"4.90","currency":"EUR"}');

      expect(response.status).toBe(201);
      expect(response.body.data.amount).toBe('4.90');
      expect(publishTariffMock).toHaveBeenCalledWith({
        amount: '4.90',
        currency: 'EUR',
        period: 'monthly',
      });
    });

    it.each([
      ['trailing-zero number', '{"amount":4.90,"currency":"EUR"}'],
      ['integer beyond 2^53', '{"amount":9007199254740993,"currency":"EUR"}'],
      ['integer exponential', '{"amount":1e3,"currency":"EUR"}'],
      ['decimal exponential', '{"amount":4.9e0,"currency":"EUR"}'],
      ['large exponential', '{"amount":1e21,"currency":"EUR"}'],
      ['small exponential', '{"amount":1e-7,"currency":"EUR"}'],
    ])('rejects a raw JSON numeric amount: %s (400, nothing written)', async (_label, rawBody) => {
      vi.mocked(tariffQueries.insertTariffVersion).mockResolvedValue(makeRow());
      vi.mocked(tariffQueries.pointCurrentTariffAt).mockResolvedValue(undefined);

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .set('Content-Type', 'application/json')
        .send(rawBody);

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain('decimal string');
      expect(tariffQueries.insertTariffVersion).not.toHaveBeenCalled();
      expect(tariffQueries.pointCurrentTariffAt).not.toHaveBeenCalled();
      expect(publishTariffMock).not.toHaveBeenCalled();
    });

    it('requires authentication (401)', async () => {
      const response = await request(app)
        .post('/api/tariffs')
        .send({ amount: '4.99', currency: 'EUR' });

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
    });

    it('rejects operator and member sessions server-side (403, nothing written)', async () => {
      const operator = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-operator-token')
        .send({ amount: '4.99', currency: 'EUR' });
      const member = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-member-token')
        .send({ amount: '4.99', currency: 'EUR' });

      expect(operator.status).toBe(403);
      expect(operator.body.error).toBe('Permission denied');
      expect(member.status).toBe(403);
      expect(member.body.error).toBe('Permission denied');
      expect(tariffQueries.insertTariffVersion).not.toHaveBeenCalled();
      expect(tariffQueries.pointCurrentTariffAt).not.toHaveBeenCalled();
    });

    it.each([
      ['missing amount', { currency: 'EUR' }, 'Amount is required'],
      ['zero amount', { amount: '0', currency: 'EUR' }, 'positive'],
      ['three decimal places', { amount: '4.999', currency: 'EUR' }, 'two decimal places'],
      ['malformed amount', { amount: 'abc', currency: 'EUR' }, 'Amount'],
      ['missing currency', { amount: '4.99' }, 'Currency is required'],
      ['lowercase currency', { amount: '4.99', currency: 'eur' }, 'ISO 4217'],
      ['unassigned currency', { amount: '4.99', currency: 'ZZZ' }, 'ISO 4217'],
      ['annual period', { amount: '4.99', currency: 'EUR', period: 'annual' }, 'monthly'],
      ['empty body', {}, 'Amount is required'],
    ])('rejects an invalid publication: %s (400, nothing written)', async (_label, payload, expectedError) => {
      vi.mocked(tariffQueries.insertTariffVersion).mockResolvedValue(makeRow());

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .send(payload);

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain(expectedError);
      expect(tariffQueries.insertTariffVersion).not.toHaveBeenCalled();
      expect(tariffQueries.pointCurrentTariffAt).not.toHaveBeenCalled();
      expect(publishTariffMock).not.toHaveBeenCalled();
    });

    it('leaves the previous version current when the provider fails (502, nothing written)', async () => {
      publishTariffMock.mockRejectedValue(new BillingProviderError());

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ amount: '4.99', currency: 'EUR' });

      expect(response.status).toBe(502);
      expect(response.body).toEqual({
        success: false,
        error: 'The billing provider rejected the tariff publication',
      });
      expect(tariffQueries.insertTariffVersion).not.toHaveBeenCalled();
      expect(tariffQueries.pointCurrentTariffAt).not.toHaveBeenCalled();
    });

    it('refuses publication while billing is disabled (503, nothing written)', async () => {
      vi.stubEnv('BILLING_PROVIDER', 'disabled');
      vi.mocked(createBillingProvider).mockReturnValue(new DisabledBillingProvider());

      const response = await request(app)
        .post('/api/tariffs')
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ amount: '4.99', currency: 'EUR' });

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ success: false, error: 'Billing is not available' });
      expect(tariffQueries.insertTariffVersion).not.toHaveBeenCalled();
      expect(tariffQueries.pointCurrentTariffAt).not.toHaveBeenCalled();
    });
  });
});
