import { describe, it, expect } from 'vitest';
import { validateTariffPublication } from './tariff.js';

/**
 * CA2: the server rejects every invalid publication input and never assumes
 * a default amount or currency. Amount and ISO currency code are stored as
 * entered — no tax wording (presentation is #124).
 */
describe('Tariff publication validation (CA2)', () => {
  describe('amount', () => {
    it('accepts a decimal string as entered', () => {
      expect(validateTariffPublication({ amount: '4.99', currency: 'EUR' }))
        .toEqual({ amount: '4.99', currency: 'EUR', period: 'monthly' });
    });

    it('preserves decimal strings exactly, including trailing zeroes and integers beyond 2^53', () => {
      for (const amount of ['4.90', '4.9', '10', '9007199254740993', '1000000000000.01']) {
        expect(validateTariffPublication({ amount, currency: 'EUR' })).toEqual(
          expect.objectContaining({ amount }),
        );
      }
    });

    it('rejects every JSON number, including lossy representations and exponentials', () => {
      // The large integer literal is already rounded by JavaScript; raw HTTP
      // Raw Supertest coverage verifies the original JSON lexeme too.
      for (const amount of [4.90, 10, 9007199254740993, 1e21, 1e3, 4.9e0, 1e-7]) {
        expect(() => validateTariffPublication({ amount, currency: 'EUR' })).toThrow('decimal string');
      }
    });

    it('rejects a missing amount (no default price is ever assumed)', () => {
      expect(() => validateTariffPublication({ currency: 'EUR' })).toThrow('Amount is required');
      expect(() => validateTariffPublication({ amount: null, currency: 'EUR' })).toThrow('Amount is required');
      expect(() => validateTariffPublication({})).toThrow('Amount is required');
    });

    it('rejects zero and negative amounts', () => {
      expect(() => validateTariffPublication({ amount: '0', currency: 'EUR' })).toThrow('positive');
      expect(() => validateTariffPublication({ amount: '-4.99', currency: 'EUR' })).toThrow('positive');
      expect(() => validateTariffPublication({ amount: '0.00', currency: 'EUR' })).toThrow('positive');
    });

    it('rejects more than two decimal places', () => {
      expect(() => validateTariffPublication({ amount: '4.999', currency: 'EUR' })).toThrow('two decimal places');
      expect(() => validateTariffPublication({ amount: '0.001', currency: 'EUR' })).toThrow('two decimal places');
    });

    it('rejects malformed amounts (symbols, separators, exponents, non-numbers)', () => {
      for (const amount of ['abc', '4,99', ' 4.99', '4.99 ', '4.', '.99', '1e3', '1e-7', '€4.99', '4.99 EUR', true, {}, [], NaN, Infinity, -Infinity]) {
        expect(() => validateTariffPublication({ amount, currency: 'EUR' })).toThrow('decimal string');
      }
    });

    it('accepts positive amounts above the former NUMERIC(8,2) limit (no approved maximum)', () => {
      expect(validateTariffPublication({ amount: '1000000', currency: 'EUR' })).toEqual(
        expect.objectContaining({ amount: '1000000' }),
      );
      expect(validateTariffPublication({ amount: '1000000000000.01', currency: 'EUR' })).toEqual(
        expect.objectContaining({ amount: '1000000000000.01' }),
      );
      expect(validateTariffPublication({ amount: '9007199254740993', currency: 'EUR' })).toEqual(
        expect.objectContaining({ amount: '9007199254740993' }),
      );
    });
  });

  describe('currency', () => {
    it('rejects a missing currency (no default currency is ever assumed)', () => {
      expect(() => validateTariffPublication({ amount: '4.99' })).toThrow('Currency is required');
      expect(() => validateTariffPublication({ amount: '4.99', currency: null })).toThrow('Currency is required');
    });

    it('rejects anything but a 3-letter uppercase code', () => {
      for (const currency of ['eur', 'Eur', 'EU', 'EURO', '12', 'E UR', 812, true, {}, []]) {
        expect(() => validateTariffPublication({ amount: '4.99', currency })).toThrow('ISO 4217');
      }
    });

    it('rejects unassigned codes even when they have three uppercase letters', () => {
      for (const currency of ['ZZZ', 'AAA', 'ADP']) {
        expect(() => validateTariffPublication({ amount: '4.99', currency })).toThrow('ISO 4217');
      }
    });

    it('accepts assigned codes from the ISO 4217 list one published 2026-09-17', () => {
      for (const currency of ['EUR', 'CHF', 'USD', 'XCG', 'ZWG']) {
        expect(validateTariffPublication({ amount: '4.99', currency })).toEqual(
          expect.objectContaining({ currency }),
        );
      }
    });
  });

  describe('period', () => {
    it('accepts an absent period (monthly is the only concept)', () => {
      expect(validateTariffPublication({ amount: '4.99', currency: 'EUR' })).toEqual(
        expect.objectContaining({ period: 'monthly' }),
      );
    });

    it('accepts an explicit monthly period', () => {
      expect(validateTariffPublication({ amount: '4.99', currency: 'EUR', period: 'monthly' })).toEqual(
        { amount: '4.99', currency: 'EUR', period: 'monthly' },
      );
    });

    it('rejects any other period — the API has no annual concept', () => {
      for (const period of ['annual', 'yearly', 'weekly', 'MONTHLY', 'monthly ', 12, true]) {
        expect(() => validateTariffPublication({ amount: '4.99', currency: 'EUR', period })).toThrow('monthly');
      }
    });
  });

  it('ignores unknown fields rather than rejecting the publication', () => {
    expect(validateTariffPublication({ amount: '4.99', currency: 'EUR', junk: 'x' })).toEqual(
      { amount: '4.99', currency: 'EUR', period: 'monthly' },
    );
  });
});
