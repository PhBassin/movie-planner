# Tariffs API

Admin-published monthly tariff versions for the freemium offer (issue #98,
ADR 0011). The API exposes one **current version**; it does not expose a way to
select a retired version for a new subscription. Checkout and its D11 pinning
and 24-hour expiry belong to #99.

## Data shapes

### Public tariff version

```json
{
  "id": 7,
  "amount": "4.9",
  "currency": "EUR",
  "period": "monthly",
  "published_at": "2026-12-31T10:00:00.000Z"
}
```

`amount` is the validated decimal string preserved exactly as entered. For
example, `"4.9"` remains `"4.9"` and `"10"` remains `"10"`; the API does not
pad them to two decimals. It must be positive, have no leading zeroes and have
at most two fraction digits. No maximum amount or default price is assumed.

`currency` is an assigned three-letter uppercase ISO 4217 code. Validation uses
the SIX Maintenance Agency's **list one published 2026-09-17**, mirrored in
`server/src/billing/iso-4217.ts` and the PostgreSQL function
`is_iso_4217_currency`. Unassigned codes such as `ZZZ` are rejected. The amount
and currency are displayed without tax wording; currency/tax presentation is
deferred to #124.

### Admin tariff version

The Admin representation adds:

```json
{
  "provider_price_ref": "fake-price-7",
  "published_by": 1,
  "published_by_username": "admin"
}
```

The publisher id and username are historical snapshots. Deleting a Staff
account does not delete or rewrite tariff provenance.

All successful responses use the repository's standard envelope:
`{ "success": true, "data": ... }`.

## `GET /api/tariffs`

Public (Visitor and Member readable). Returns the current published version, or
`data: null` when no offer exists. It never falls back to a default price.

```bash
curl http://localhost:3000/api/tariffs
```

Response: `200 OK`.

No tariff version id is accepted as input. A query such as `?version=7` does
not select an old version; the response still comes only from the singleton
`current_tariff` pointer.

## `GET /api/tariffs/admin`

Returns the current version with provider reference and actor/time provenance,
or `data: null` when no offer exists.

- Authentication: Bearer JWT required (`401` otherwise).
- Permission: `billing:read` (`403` otherwise). Member and Operator roles do
  not receive this permission.
- Response: `200 OK`.

```bash
curl http://localhost:3000/api/tariffs/admin \
  -H "Authorization: Bearer $TOKEN"
```

A custom role with `billing:publish` but without `billing:read` cannot call
this endpoint; the Admin client therefore skips it for a publish-only role.

## `POST /api/tariffs`

Publishes a new immutable monthly version and makes it current.

- Authentication: Bearer JWT required (`401` otherwise).
- Permission: `billing:publish` (`403` otherwise). Member and Operator roles do
  not receive this permission.
- Success: `201 Created`, with the new Admin tariff version as `data`.

```bash
curl -X POST http://localhost:3000/api/tariffs \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"amount":"4.9","currency":"EUR","period":"monthly"}'
```

Request body:

| Field | Requirement |
|-------|-------------|
| `amount` | Required positive decimal **string** with at most two fraction digits. Every JSON number is rejected, including integers, trailing-zero forms and exponent notation. |
| `currency` | Required assigned uppercase ISO 4217 alphabetic code from the dated list above. |
| `period` | Optional; when present, only `"monthly"` is accepted. There is no annual concept. |

Send `"amount": "4.90"`, not `"amount": 4.90`. JSON parsing can erase trailing
zeroes, round integers beyond 2^53 and rewrite exponent notation before the
server sees the value. Numeric JSON amounts are therefore rejected rather than
converted with `String(...)`; exponent notation is also invalid inside a string.
For example, `"9007199254740993"` is accepted exactly, while the numeric literal
`9007199254740993` and the strings `"1e3"` or `"1e21"` are rejected.

Every accepted request appends a new version, even when amount and currency are
identical to an earlier publication. There is no update or delete endpoint.

Errors:

- `400 Bad Request`: missing, malformed, non-positive or over-precision amount;
  missing, malformed or unassigned currency; non-monthly period.
- `502 Bad Gateway`: the billing provider rejected publication.
- `503 Service Unavailable`: billing is `disabled`; publication is refused.
- `500 Internal Server Error`: an unexpected local failure, including a
  current-pointer write failure. Production responses are sanitized.

For the PostgreSQL-backed `FakeBillingProvider`, the provider write, local
version insert and current-pointer flip share one transaction. Provider or
pointer failure rolls back both local and fake-provider histories, leaving the
previous version current. Concurrent publications serialize and leave exactly
one current version. Real-provider publication is deferred to #124.

## Related

- [API reference](./README.md)
- [Database schema](../database/schema.md#tariff_versions)
- [Domain glossary](../../../CONTEXT.md#tariff-version)
- [ADR 0011](../../adr/0011-billing-port-provider-deferred.md)
