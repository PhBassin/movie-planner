import React, { useState, useEffect, useMemo, useContext, useCallback } from 'react';
import { getAdminTariff, publishTariff as publishTariffApi } from '../../api/tariffs.js';
import type { TariffAdminView } from '../../api/tariffs.js';
import { AuthContext } from '../../contexts/AuthContext.js';
import Button from '../../components/ui/Button.js';

/**
 * The Admin Billing section (issue #98): the currently published monthly
 * tariff with its provenance, and the publication form. Publishing is a
 * `billing:publish` act; the read view needs `billing:read`. The amount and
 * ISO currency code are shown as stored — tax presentation is decided with
 * the provider (#124), and there is no annual offer.
 */
const BillingPage: React.FC = () => {
  const { hasPermission } = useContext(AuthContext);

  const canPublish = hasPermission('billing:publish');
  const canRead = hasPermission('billing:read');

  const [current, setCurrent] = useState<TariffAdminView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  const fetchTariff = useCallback(async () => {
    try {
      setError(null);
      // Null is a legitimate answer: no offer is published yet.
      setCurrent(await getAdminTariff());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch the current tariff');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canRead) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount: the fetcher sets its own loading state (candidate for react-query)
      fetchTariff();
    }
  }, [canRead, fetchTariff]);

  const handlePublish = async () => {
    if (publishing) return;
    try {
      setPublishing(true);
      setPublishError(null);
      // The 201 response IS the new current version — the same single
      // source the public offer reads. It also supersedes any earlier read error.
      setCurrent(await publishTariffApi({ amount: amount.trim(), currency: currency.trim() }));
      setError(null);
      setAmount('');
      setCurrency('');
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to publish the tariff');
    } finally {
      setPublishing(false);
    }
  };

  const formatterDate = useMemo(() => new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }), []);

  if (canRead && loading) {
    return (
      <div className="flex items-center justify-center py-12" data-testid="billing-loading">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" data-testid="billing-spinner"></div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto">
      <div className="bg-white rounded-lg shadow-sm">
        <div className="border-b border-gray-200 p-6">
          <h2 className="text-2xl font-bold text-gray-900">Billing</h2>
          <p className="mt-1 text-sm text-gray-600">
            Publish the premium monthly price. Each publication creates a new immutable
            version; existing subscriptions are never rewritten.
          </p>
        </div>

        <div className="p-6 space-y-6">
          {error && (
            <div data-testid="billing-read-error" className="bg-red-50 border border-red-200 text-red-700 rounded-md p-4 text-sm">
              {error}
            </div>
          )}

          {current ? (
            <div data-testid="billing-current" className="border border-gray-200 rounded-md p-4">
              <h3 className="text-sm font-semibold text-gray-500 uppercase">Currently published</h3>
              <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
                <div className="flex justify-between border-b border-gray-100 py-1">
                  <dt className="text-gray-500">Version</dt>
                  <dd data-testid="billing-current-version" className="font-medium text-gray-900">{current.id}</dd>
                </div>
                <div className="flex justify-between border-b border-gray-100 py-1">
                  <dt className="text-gray-500">Monthly price</dt>
                  <dd data-testid="billing-current-price" className="font-medium text-gray-900">
                    {current.amount} {current.currency}
                  </dd>
                </div>
                <div className="flex justify-between border-b border-gray-100 py-1">
                  <dt className="text-gray-500">Published by</dt>
                  <dd data-testid="billing-current-publisher" className="font-medium text-gray-900">{current.published_by_username}</dd>
                </div>
                <div className="flex justify-between border-b border-gray-100 py-1">
                  <dt className="text-gray-500">Published on</dt>
                  <dd data-testid="billing-current-date" className="font-medium text-gray-900">
                    {formatterDate.format(new Date(current.published_at))}
                  </dd>
                </div>
              </dl>
            </div>
          ) : (
            canRead && !error && (
              <div data-testid="billing-no-offer" className="border border-dashed border-gray-300 rounded-md p-6 text-center text-sm text-gray-500">
                No tariff is published yet. Visitors and Members see no offer until you
                publish one.
              </div>
            )
          )}

          {canPublish && !canRead && !current && (
            <div data-testid="billing-publish-only" className="border border-dashed border-gray-300 rounded-md p-6 text-center text-sm text-gray-500">
              Publish-only access: the current offer is hidden until billing:read is granted.
              The version returned by your next publication will be shown here.
            </div>
          )}

          {canPublish && (
            <form
              className="border border-gray-200 rounded-md p-4 space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                handlePublish();
              }}
            >
              <h3 className="text-sm font-semibold text-gray-500 uppercase">Publish a new monthly price</h3>
              {publishError && (
                <div data-testid="billing-publish-error" className="bg-red-50 border border-red-200 text-red-700 rounded-md p-3 text-sm">
                  {publishError}
                </div>
              )}
              <div className="flex gap-4">
                <label className="flex-1 text-sm">
                  <span className="block text-gray-500 mb-1">Amount (e.g. 4.99)</span>
                  <input
                    data-testid="billing-amount-input"
                    type="text"
                    inputMode="decimal"
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="4.99"
                    aria-label="Monthly amount"
                  />
                </label>
                <label className="w-32 text-sm">
                  <span className="block text-gray-500 mb-1">Currency (ISO 4217)</span>
                  <input
                    data-testid="billing-currency-input"
                    type="text"
                    value={currency}
                    onChange={(event) => setCurrency(event.target.value.toUpperCase())}
                    maxLength={3}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 uppercase focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="EUR"
                    aria-label="ISO 4217 currency code"
                  />
                </label>
              </div>
              <Button type="submit" data-testid="billing-publish-button" disabled={publishing}>
                {publishing ? 'Publishing…' : 'Publish price'}
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};

export default BillingPage;
