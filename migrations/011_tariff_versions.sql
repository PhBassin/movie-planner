-- Freemium tariffs (issue #98, ADR 0011): Admin-published monthly prices as
-- immutable versions with actor/time provenance.
--
-- `tariff_versions` is append-only: a publication INSERTs a new row; no code
-- path UPDATEs or DELETEs one. Re-publishing the same amount creates a new
-- version. Rows are retained forever — continuous renewals keep referencing
-- retired versions (#99/#101 wire that side); old versions are never
-- client-selectable for a new subscription.
--
-- `current_tariff` is the single "current version" pointer (one row, id = 1).
-- A publication upserts it in the same transaction that inserts the version
-- row, so concurrent publications serialize on the pointer row and exactly
-- one current version exists afterwards; a failed publication rolls both
-- back and the public offer keeps the previous version.
--
-- Amounts are validated decimal strings stored as TEXT, preserving their exact
-- representation without an arbitrary maximum. Currencies use the assigned
-- ISO 4217 list-one codes below. Publisher id/username are historical snapshots
-- without a live user FK, so Staff deletion never rewrites tariff history.
--
-- Everything here is already part of the docker/init.sql baseline; this
-- numbered migration carries the same final shape to databases initialized
-- before issue #98. Idempotent, like every migration here.

BEGIN;

-- Assigned ISO 4217 alphabetic codes, list one published 2026-09-17.
-- Source: SIX, the official ISO 4217 Maintenance Agency:
-- https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml
-- Keep in sync with server/src/billing/iso-4217.ts and docker/init.sql.
CREATE OR REPLACE FUNCTION is_iso_4217_currency(code TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT code IN (
    'AED', 'AFN', 'ALL', 'AMD', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN', 'BAM', 'BBD', 'BDT',
    'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BOV', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD',
    'CAD', 'CDF', 'CHE', 'CHF', 'CHW', 'CLF', 'CLP', 'CNY', 'COP', 'COU', 'CRC', 'CUP',
    'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP', 'ERN', 'ETB', 'EUR', 'FJD', 'FKP',
    'GBP', 'GEL', 'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG', 'HUF',
    'IDR', 'ILS', 'INR', 'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR',
    'KMF', 'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL', 'LYD',
    'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN',
    'MXV', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD', 'OMR', 'PAB', 'PEN',
    'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR', 'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD',
    'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP',
    'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX',
    'USD', 'USN', 'UYI', 'UYU', 'UYW', 'UZS', 'VED', 'VES', 'VND', 'VUV', 'WST', 'XAD',
    'XAF', 'XAG', 'XAU', 'XBA', 'XBB', 'XBC', 'XBD', 'XCD', 'XCG', 'XDR', 'XOF', 'XPD',
    'XPF', 'XPT', 'XSU', 'XTS', 'XUA', 'XXX', 'YER', 'ZAR', 'ZMW', 'ZWG'
  )
$$;

CREATE TABLE IF NOT EXISTS tariff_versions (
  id SERIAL PRIMARY KEY,
  amount TEXT NOT NULL CHECK (
    amount ~ '^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$'
    AND amount <> '0'
    AND amount !~ '^0\.0+$'
  ),
  currency CHAR(3) NOT NULL CHECK (is_iso_4217_currency(currency)),
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period = 'monthly'),
  provider_price_ref TEXT NOT NULL,
  published_by INTEGER NOT NULL,
  published_by_username TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS current_tariff (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  tariff_version_id INTEGER NOT NULL REFERENCES tariff_versions(id)
);

-- PostgreSQL-backed FakeBillingProvider state (ADR 0011 §1.4). The singleton
-- row serializes fake publications; fail_publish is a persistent test/e2e
-- control, so a rolled-back publication cannot accidentally consume it.
CREATE TABLE IF NOT EXISTS fake_billing_provider_state (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  next_ref INTEGER NOT NULL DEFAULT 1 CHECK (next_ref > 0),
  fail_publish BOOLEAN NOT NULL DEFAULT FALSE
);

INSERT INTO fake_billing_provider_state (id) VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS fake_billing_prices (
  id SERIAL PRIMARY KEY,
  provider_price_ref TEXT NOT NULL UNIQUE,
  amount TEXT NOT NULL CHECK (
    amount ~ '^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$'
    AND amount <> '0'
    AND amount !~ '^0\.0+$'
  ),
  currency CHAR(3) NOT NULL CHECK (is_iso_4217_currency(currency)),
  period TEXT NOT NULL CHECK (period = 'monthly'),
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Billing permission category (issue #98): Admin-only tariff publication
-- surface. Deliberately NOT granted to the operator role — publishing prices
-- is an Admin act with provenance (ADR 0007), not an operational task. The
-- permissions are already part of the docker/init.sql baseline; this carries
-- them to existing databases.
INSERT INTO permissions (name, description, category) VALUES
  ('billing:read',    'View the current published tariff and its provenance', 'billing'),
  ('billing:publish', 'Publish a new monthly tariff version',                'billing')
ON CONFLICT (name) DO NOTHING;

-- Admin keeps every permission (the is_system bypass in code makes the
-- explicit grants self-describing for tooling; re-running the grant here
-- carries the new category to existing databases).
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.name IN ('billing:read', 'billing:publish')
WHERE r.name = 'admin' AND r.is_system = true
ON CONFLICT DO NOTHING;

-- French/English label for the roles UI category grouping.
INSERT INTO permission_category_labels (category_key, label_en, label_fr)
VALUES ('billing', 'Billing', 'Facturation')
ON CONFLICT (category_key) DO NOTHING;

COMMIT;
