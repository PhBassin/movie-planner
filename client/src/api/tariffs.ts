import apiClient from './core.js';
import type { ApiResponse } from '../types/index.js';

// ============================================================================
// TARIFF TYPES (issue #98) — the wire shape of /api/tariffs
// ============================================================================

/** The only billing period the API knows (no annual concept). */
export type TariffPeriod = 'monthly';

/** The public offer: exactly the current published version. */
export interface TariffPublicView {
  id: number;
  amount: string;
  currency: string;
  period: TariffPeriod;
  published_at: string;
}

/** The Admin view adds publication provenance and the provider price reference. */
export interface TariffAdminView extends TariffPublicView {
  provider_price_ref: string;
  published_by: number;
  published_by_username: string;
}

// ============================================================================
// TARIFF API FUNCTIONS
// ============================================================================

/**
 * Get the current published tariff with provenance (admin only).
 * Null when no offer is published — never a fallback price.
 */
export async function getAdminTariff(): Promise<TariffAdminView | null> {
  const response = await apiClient.get<ApiResponse<TariffAdminView | null>>('/tariffs/admin');
  if (!response.success || response.data === undefined) {
    throw new Error(response.error || 'Failed to fetch the current tariff');
  }
  return response.data;
}

/**
 * Publish a new monthly price (admin only): a new immutable tariff version
 * becomes the current one. `amount` is a decimal string with at most two
 * decimal places; `currency` an assigned 3-letter uppercase ISO 4217 code.
 */
export async function publishTariff(input: { amount: string; currency: string }): Promise<TariffAdminView> {
  const response = await apiClient.post<ApiResponse<TariffAdminView>>('/tariffs', input);
  if (!response.success || !response.data) {
    throw new Error(response.error || 'Failed to publish the tariff');
  }
  return response.data;
}
