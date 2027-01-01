import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BillingPage from './BillingPage.js';
import * as tariffsApi from '../../api/tariffs.js';
import type { TariffAdminView } from '../../api/tariffs.js';
import type { PermissionName } from '../../types/role.js';
import { AuthContext } from '../../contexts/AuthContext.js';

// Mock the API module
vi.mock('../../api/tariffs.js');

const makeTariff = (overrides: Partial<TariffAdminView> = {}): TariffAdminView => ({
  id: 7,
  amount: '4.99',
  currency: 'EUR',
  period: 'monthly',
  provider_price_ref: 'fake-price-1',
  published_by: 1,
  published_by_username: 'admin',
  published_at: '2026-12-31T10:00:00Z',
  ...overrides,
});

const makeAuthContext = (permissions: PermissionName[]) => ({
  isAuthenticated: true,
  token: 'mock-token',
  user: {
    id: 1,
    username: 'admin',
    role_id: 1,
    role_name: 'admin',
    is_system_role: true,
    permissions,
  },
  login: vi.fn(),
  logout: vi.fn(),
  isAdmin: true,
  hasPermission: (p: PermissionName) => permissions.includes(p),
});

const ALL_BILLING: PermissionName[] = ['billing:read', 'billing:publish'];

const renderWithAuth = (permissions: PermissionName[] = ALL_BILLING) =>
  render(
    <AuthContext.Provider value={makeAuthContext(permissions)}>
      <BillingPage />
    </AuthContext.Provider>
  );

describe('BillingPage (admin tariff publication)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tariffsApi.getAdminTariff).mockResolvedValue(makeTariff());
  });

  it('renders the current tariff with version, price and provenance', async () => {
    renderWithAuth();

    expect(await screen.findByTestId('billing-current')).toBeInTheDocument();
    expect(screen.getByTestId('billing-current-version')).toHaveTextContent('7');
    expect(screen.getByTestId('billing-current-price')).toHaveTextContent('4.99');
    expect(screen.getByTestId('billing-current-price')).toHaveTextContent('EUR');
    expect(screen.getByTestId('billing-current-publisher')).toHaveTextContent('admin');
    expect(screen.getByTestId('billing-current-date')).toBeInTheDocument();
  });

  it('shows the no-offer state when nothing is published (no fallback price)', async () => {
    vi.mocked(tariffsApi.getAdminTariff).mockResolvedValue(null);

    renderWithAuth();

    expect(await screen.findByTestId('billing-no-offer')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-current')).not.toBeInTheDocument();
  });

  it('shows a fetch error without inventing an offer', async () => {
    vi.mocked(tariffsApi.getAdminTariff).mockRejectedValue(new Error('Failed to fetch the current tariff'));

    renderWithAuth();

    expect(await screen.findByTestId('billing-read-error')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-current')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-no-offer')).not.toBeInTheDocument();
  });

  it('publishes a new monthly price and shows the new current version', async () => {
    const published = makeTariff({ id: 8, amount: '6.50', currency: 'EUR', provider_price_ref: 'fake-price-2' });
    vi.mocked(tariffsApi.publishTariff).mockResolvedValue(published);

    renderWithAuth();

    await screen.findByTestId('billing-current');
    await userEvent.type(screen.getByTestId('billing-amount-input'), '6.50');
    await userEvent.type(screen.getByTestId('billing-currency-input'), 'EUR');
    await userEvent.click(screen.getByTestId('billing-publish-button'));

    await waitFor(() => {
      expect(screen.getByTestId('billing-current-version')).toHaveTextContent('8');
    });
    expect(screen.getByTestId('billing-current-price')).toHaveTextContent('6.50');
    expect(tariffsApi.publishTariff).toHaveBeenCalledWith({ amount: '6.50', currency: 'EUR' });
  });

  it('shows the server rejection when publication fails', async () => {
    vi.mocked(tariffsApi.publishTariff).mockRejectedValue(new Error('Amount must be a positive number'));

    renderWithAuth();

    await screen.findByTestId('billing-current');
    await userEvent.type(screen.getByTestId('billing-amount-input'), '0');
    await userEvent.type(screen.getByTestId('billing-currency-input'), 'EUR');
    await userEvent.click(screen.getByTestId('billing-publish-button'));

    expect(await screen.findByTestId('billing-publish-error')).toHaveTextContent('Amount must be a positive number');
    // The previously published version stays on screen.
    expect(screen.getByTestId('billing-current-version')).toHaveTextContent('7');
  });

  it('supports publish-only without calling the read endpoint or claiming no offer exists', async () => {
    renderWithAuth(['billing:publish']);

    expect(await screen.findByTestId('billing-publish-only')).toBeInTheDocument();
    expect(screen.getByTestId('billing-publish-button')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-no-offer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-current')).not.toBeInTheDocument();
    expect(tariffsApi.getAdminTariff).not.toHaveBeenCalled();
  });

  it('keeps read and publish errors distinct when both fail simultaneously', async () => {
    vi.mocked(tariffsApi.getAdminTariff).mockRejectedValue(new Error('Read failed'));
    vi.mocked(tariffsApi.publishTariff).mockRejectedValue(new Error('Amount must be a positive number'));
    renderWithAuth();

    expect(await screen.findByTestId('billing-read-error')).toHaveTextContent('Read failed');
    await userEvent.type(screen.getByTestId('billing-amount-input'), '0');
    await userEvent.type(screen.getByTestId('billing-currency-input'), 'EUR');
    await userEvent.click(screen.getByTestId('billing-publish-button'));

    expect(await screen.findByTestId('billing-publish-error')).toHaveTextContent('Amount must be a positive number');
    expect(screen.getByTestId('billing-read-error')).toHaveTextContent('Read failed');
  });

  it('clears an earlier read error after a successful publication', async () => {
    vi.mocked(tariffsApi.getAdminTariff).mockRejectedValue(new Error('Read failed'));
    vi.mocked(tariffsApi.publishTariff).mockResolvedValue(makeTariff({ id: 8 }));
    renderWithAuth();

    expect(await screen.findByTestId('billing-read-error')).toHaveTextContent('Read failed');
    await userEvent.type(screen.getByTestId('billing-amount-input'), '6.50');
    await userEvent.type(screen.getByTestId('billing-currency-input'), 'EUR');
    await userEvent.click(screen.getByTestId('billing-publish-button'));

    await waitFor(() => {
      expect(screen.getByTestId('billing-current-version')).toHaveTextContent('8');
    });
    expect(screen.queryByTestId('billing-read-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-publish-error')).not.toBeInTheDocument();
  });

  it('hides the publication form without billing:publish', async () => {
    renderWithAuth(['billing:read']);

    await screen.findByTestId('billing-current');
    expect(screen.queryByTestId('billing-publish-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-amount-input')).not.toBeInTheDocument();
    expect(tariffsApi.getAdminTariff).toHaveBeenCalledTimes(1);
  });
});
