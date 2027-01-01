import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { DBQueryExecutor } from '../db/index.js';
import {
  BillingProviderError,
  BillingUnavailableError,
  DisabledBillingProvider,
  FakeBillingProvider,
  createBillingProvider,
  listFakeBillingPublications,
  resetFakeBillingProvider,
  setFakeBillingPublishFailure,
} from './billing-provider.js';

const draft = { amount: '4.99', currency: 'EUR', period: 'monthly' } as const;

function mockDb(state: { next_ref: number; fail_publish: boolean } | undefined) {
  const db = { query: vi.fn() } as unknown as DBQueryExecutor;
  vi.mocked(db.query)
    .mockResolvedValueOnce({ rows: state ? [state] : [] } as never)
    .mockResolvedValueOnce({ rows: [] } as never)
    .mockResolvedValueOnce({ rows: [{ provider_price_ref: `fake-price-${state?.next_ref ?? 1}` }] } as never);
  return db;
}

describe('FakeBillingProvider (PostgreSQL-backed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists the publication and returns the deterministic reference from the locked state', async () => {
    const db = mockDb({ next_ref: 7, fail_publish: false });
    const provider = new FakeBillingProvider(db);

    await expect(provider.publishTariff(draft)).resolves.toBe('fake-price-7');

    expect(db.query).toHaveBeenCalledTimes(3);
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'));
    expect(db.query).toHaveBeenNthCalledWith(2, expect.stringContaining('next_ref'), [8]);
    expect(db.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('INSERT INTO fake_billing_prices'),
      ['fake-price-7', '4.99', 'EUR', 'monthly'],
    );
  });

  it('rejects a publication while the persistent failure control is enabled', async () => {
    const db = mockDb({ next_ref: 1, fail_publish: true });
    const provider = new FakeBillingProvider(db);

    await expect(provider.publishTariff(draft)).rejects.toEqual(
      expect.objectContaining<Partial<BillingProviderError>>({ statusCode: 502 }),
    );
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('fails explicitly if the fake provider state was not migrated', async () => {
    const db = mockDb(undefined);
    const provider = new FakeBillingProvider(db);

    await expect(provider.publishTariff(draft)).rejects.toThrow('state is missing');
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});

describe('FakeBillingProvider test controls', () => {
  it('sets and clears the persistent failure flag', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as DBQueryExecutor;

    await setFakeBillingPublishFailure(db, true);
    await setFakeBillingPublishFailure(db, false);

    expect(db.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('fail_publish'),
      [true],
    );
    expect(db.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('fail_publish'),
      [false],
    );
  });

  it('resets prices, reference sequence and failure flag', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as DBQueryExecutor;

    await resetFakeBillingProvider(db);

    expect(db.query).toHaveBeenNthCalledWith(
      1,
      'TRUNCATE fake_billing_prices RESTART IDENTITY',
    );
    expect(db.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('next_ref = 1, fail_publish = FALSE'),
    );
  });

  it('lists provider-side publications in insertion order', async () => {
    const rows = [{
      provider_price_ref: 'fake-price-1',
      amount: '4.99',
      currency: 'EUR',
      period: 'monthly',
      published_at: new Date('2026-12-31T10:00:00Z'),
    }];
    const db = { query: vi.fn().mockResolvedValue({ rows }) } as unknown as DBQueryExecutor;

    await expect(listFakeBillingPublications(db)).resolves.toEqual(rows);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('ORDER BY id'));
  });
});

describe('DisabledBillingProvider', () => {
  it('reports billing unavailable for every publication', async () => {
    const provider = new DisabledBillingProvider();

    await expect(provider.publishTariff(draft)).rejects.toEqual(
      expect.objectContaining<Partial<BillingUnavailableError>>({
        statusCode: 503,
        message: 'Billing is not available',
      }),
    );
  });
});

describe('createBillingProvider', () => {
  it('creates a PostgreSQL-backed fake in fake mode', () => {
    const db = mockDb({ next_ref: 1, fail_publish: false });
    expect(createBillingProvider('fake', db)).toBeInstanceOf(FakeBillingProvider);
  });

  it('uses a disabled adapter in disabled mode', () => {
    const db = mockDb({ next_ref: 1, fail_publish: false });
    expect(createBillingProvider('disabled', db)).toBeInstanceOf(DisabledBillingProvider);
  });
});
