import { ValidationError } from '../utils/errors.js';
import { ISO_4217_CURRENCY_CODES } from './iso-4217.js';

/**
 * Tariff domain types (issue #98, ADR 0011): the monthly price an Admin
 * publishes, its wire views and the validation that guards a publication.
 * Amount and ISO currency code are stored and shown as entered — tax
 * presentation is decided with the provider (#124).
 */

/** The only billing period the API knows (no annual concept at all). */
export type TariffPeriod = 'monthly';

/**
 * The price data a publication carries — what `BillingProvider.publishTariff`
 * receives (ADR 0011 §1.2). `amount` is a validated positive string with at
 * most 2 decimal places, preserved exactly as entered.
 */
export interface TariffVersionDraft {
  amount: string;
  currency: string;
  period: TariffPeriod;
}

/** The public offer: exactly the current published version (CA4). */
export interface TariffVersionPublicView {
  id: number;
  amount: string;
  currency: string;
  period: TariffPeriod;
  published_at: string;
}

/** The Admin view adds publication provenance and the provider price reference. */
export interface TariffVersionAdminView extends TariffVersionPublicView {
  provider_price_ref: string;
  published_by: number;
  published_by_username: string;
}

/**
 * Parse and validate a publication payload into a draft (CA2). Throws a
 * `ValidationError` naming the rejected field: a non-string or non-positive
 * amount, more than two decimal places, a currency that is not an assigned
 * 3-letter ISO 4217 uppercase code, or any period other than monthly. JSON
 * numbers are rejected before any lossy string conversion. No default amount or
 * currency is ever assumed — a missing field is a rejection, never a
 * fallback price.
 */
export function validateTariffPublication(body: Record<string, unknown>): TariffVersionDraft {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Invalid tariff publication payload');
  }

  const rawAmount = body.amount;
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    throw new ValidationError('Amount is required');
  }
  if (typeof rawAmount !== 'string') {
    throw new ValidationError('Amount must be a decimal string with at most two decimal places');
  }

  const amount = rawAmount;
  const numericAmount = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!numericAmount || (numericAmount[2].length > 1 && numericAmount[2].startsWith('0'))) {
    throw new ValidationError('Amount must be a decimal string with at most two decimal places');
  }
  if (numericAmount[1] === '-' || /^0+(?:\.0+)?$/.test(amount)) {
    throw new ValidationError('Amount must be a positive number');
  }

  const fraction = numericAmount[3] ?? '';
  if (fraction.length > 2) {
    throw new ValidationError('Amount must have at most two decimal places');
  }
  const rawCurrency = body.currency;
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') {
    throw new ValidationError('Currency is required');
  }
  if (typeof rawCurrency !== 'string' || !ISO_4217_CURRENCY_CODES.has(rawCurrency)) {
    throw new ValidationError('Currency must be an assigned 3-letter uppercase ISO 4217 code');
  }

  if (body.period !== undefined && body.period !== 'monthly') {
    throw new ValidationError('Tariff period must be monthly');
  }

  return { amount, currency: rawCurrency, period: 'monthly' };
}
