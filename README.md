# Pontmore Escrow Service

A custodial Lightning escrow for the Pontmore protocol. The public client interface is [`pontmore/escrow-http@1`](https://github.com/mk-Denver/protocol/blob/agent/pip-01-escrow-service-contract-9e95/profiles/escrow-http-v1.md): HTTPS, JSON, and NIP-98. A generic client such as Pontpay can select this escrow from its PIP-01 descriptor and drive a `pontmore/swap@1` coordination without provider-specific operation names.

The service also publishes a PIP-01 `kind 30361` descriptor and stores PIP-02 coordination chains (`kind 7300` / `kind 7301`). Settlement and refund complete only when this escrow publishes `core/settle` or `core/refund`.

The original `/pontmore/v1` create / enrollment / signed-release API remains available as a legacy surface. It is outside the common contract.

---

## Conformance

| Profile | Status |
|---|---|
| PIP-01 common-contract descriptor | Implemented — advertises `pontmore/escrow-http@1` |
| `pontmore/escrow-http@1` baseline operations | Implemented |
| PIP-02 + `pontmore/swap@1` | Implemented (experimental) |

Required capabilities:

- `pontmore/escrow-http@1`
- `pontmore/quote@1`
- `pontmore/funding-bolt11@1`
- `pontmore/payout-lightning-address@1`

Optional capabilities:

- `pontmore/payout-bolt11@1`
- `pontmore/release-decision@1` (legacy signed release/refund decisions)

---

## Pointing Pontpay at this escrow

1. Run the service (see below).
2. Set `SERVICE_BASE_URL` to the URL Pontpay will call. Production descriptors must use `https://`.
3. Read the live descriptor from `GET {SERVICE_BASE_URL}/pontmore/v1/descriptor` or publish it with `npm run publish`.
4. Pontpay should fetch `service.schema.url`, take the operation prefix from OpenAPI `servers[0].url`, then call `GET /interface` for `contract`, `auth`, and capabilities. The default prefix is `{SERVICE_BASE_URL}/pontmore/escrow-http/v1`.
5. Every operation except `GET /interface` and `GET /openapi.json` requires `Authorization: Nostr <base64 kind-27235 event>`.

Default local contract prefix: `http://localhost:3000/pontmore/escrow-http/v1`

| Method | Path | Auth |
|---|---|---|
| `GET` | `/interface` | none |
| `GET` | `/openapi.json` | none |
| `POST` | `/quotes` | NIP-98 |
| `GET` | `/quotes/{digest}` | NIP-98 |
| `POST` | `/coordinations` | NIP-98 |
| `GET` | `/coordinations/{coordination_id}` | NIP-98 |
| `POST` | `/coordinations/{coordination_id}/actions` | NIP-98 |
| `GET` | `/coordinations/{coordination_id}/funding-instructions` | NIP-98 |
| `POST` | `/coordinations/{coordination_id}/funding` | NIP-98 |
| `PUT` | `/coordinations/{coordination_id}/payout` | NIP-98 |
| `PUT` | `/coordinations/{coordination_id}/refund-target` | NIP-98 |
| `GET` | `/coordinations/{coordination_id}/recovery` | NIP-98 |

`coordination_id` is the lowercase hex `kind 7300` root event id. Status responses contain only safe facts. Invoices, payment hashes, and payout targets stay on the private funding, payout, and recovery routes.

Funding for this escrow is a BOLT11 invoice. The Bitcoin provider pays the invoice; the service observes payment and publishes `core/secure`. `POST .../funding` is accepted for BOLT11 and returns current status. The settlement recipient sets a Lightning Address (or optional BOLT11 invoice) with `PUT .../payout` before `core/settle`. The Bitcoin provider sets the refund destination with `PUT .../refund-target`. Clients that already set a refund destination through `PUT .../payout` continue to work.

`GET /quotes/{digest}` returns the exact signed quote envelope. `{digest}` is the 64 hex characters of `commitments.quote` without the `sha256:` prefix.

The published descriptor stays upstream PIP-01 shaped: `service` contains only `schema`. The contract is advertised with the event tag `["t", "pontmore-contract:pontmore/escrow-http@1"]`. Schema-only descriptors without that tag remain valid on the legacy coordination path.

---

## Quick start

### Prerequisites

- Node.js ≥ 20
- A Nostr operator key pair (`OPERATOR_NSEC` + `OPERATOR_PUBKEY`)
- For real custody: Supabase (run `schema.sql`) and a Blink API key
- For contract tests: nothing else (`ESCROW_STORE=memory`, `LIGHTNING_BACKEND=mock`)

### 1. Configure

```bash
cp .env.example .env
# edit .env — see the table below
```

| Variable | Description |
|---|---|
| `PORT` | Listen port (default `3000`). |
| `SERVICE_BASE_URL` | Public origin with no trailing slash. Combined with `CONTRACT_PATH_PREFIX` to form the OpenAPI `servers[0].url` and `GET /interface` `base_url`. |
| `CONTRACT_PATH_PREFIX` | Common-contract prefix (default `/pontmore/escrow-http/v1`). |
| `SERVICE_PATH_PREFIX` | Legacy prefix (default `/pontmore/v1`). |
| `OPERATOR_PUBKEY` / `OPERATOR_NSEC` | Escrow identity. This pubkey is `core/escrow`, signs quotes, and publishes `core/secure`, `core/settle`, and `core/refund`. |
| `QUOTE_TTL_SECONDS` | Signed quote lifetime (default `900`). |
| `SUPABASE_PROJECT_URL` / `SUPABASE_SERVICE_ROLE_KEY` | Durable store. Leave blank and set `ESCROW_STORE=memory` for an in-process store. |
| `BLINK_API_KEY` | Blink Lightning custody key. |
| `BLINK_GRAPHQL_ENDPOINT` | Blink GraphQL URL. |
| `LIGHTNING_BACKEND` | Set to `mock` to use the in-memory Lightning backend. |
| `ESCROW_STORE` | Set to `memory` to keep quotes and coordinations in process memory. |
| `PLATFORM_FEE_PERCENTAGE` | Operator fee paid by the funder (e.g. `0.02` = 2%). Included in the signed quote as `operator_fee`; `gross = amount + operator_fee`. |
| `ROUTING_FEE_SATS` | Flat network fee deducted from the payout (`payout = amount - ROUTING_FEE_SATS`). |
| `NIP98_MAX_AGE_SECONDS` | NIP-98 freshness window (default `60`). |
| `FUNDING_TIMEOUT_SECONDS` | Legacy funding timeout. |
| `ACCEPTED_FUNDING_MODELS` | Legacy `1_of_2` / `2_of_2` models. |
| `ACCEPTED_RELEASE_DECISIONS` | Legacy signed release-decision formats. |

### 2. Initialize the database

For a durable deployment, run [`schema.sql`](schema.sql) in the Supabase SQL editor. Existing databases need the new `escrow_quotes`, `coordination_custody`, and `nip98_replay` tables.

### 3. Install and run

```bash
npm install
npm start          # production
npm run dev        # auto-restart
npm test           # contract tests with memory store + mock Lightning
```

Useful local URLs:

```
http://localhost:3000/health
http://localhost:3000/pontmore/v1/descriptor
http://localhost:3000/pontmore/escrow-http/v1/interface
http://localhost:3000/pontmore/escrow-http/v1/openapi.json
```

Descriptor-only mode still works when Supabase/Blink credentials are blank: `/interface`, `/openapi.json`, and the descriptor are served. Quotes and coordinations need `OPERATOR_NSEC` plus either Supabase or `ESCROW_STORE=memory`. Funding needs Blink or `LIGHTNING_BACKEND=mock`.

---

## Local Docker testing

```bash
cp .env.docker.example .env.docker
docker compose up --build
```

This starts Postgres, PostgREST, and the escrow on port `3000`. If `OPERATOR_NSEC` is blank, an ephemeral operator key is generated at startup:

```bash
docker compose logs escrow | grep OPERATOR_PUBKEY
```

With `BLINK_API_KEY` blank, discovery endpoints work and custody mutations return `unavailable` until a key or `LIGHTNING_BACKEND=mock` is set.

Production descriptors use `https://` for `service.schema.url` and the OpenAPI `servers[0].url`. Development may use `http://` only on `localhost`, `127.0.0.1`, or `::1`.

Reset the database with `docker compose down -v && docker compose up --build`.

---

## Descriptor

The service advertises this PIP-01 content (URLs rewritten from `SERVICE_BASE_URL` at serve time):

```json
{
  "version": 1,
  "escrow_type": "custodial_escrow",
  "networks": ["lightning"],
  "service": {
    "schema": {
      "type": "openapi",
      "url": "https://escrow.example.com/pontmore/escrow-http/v1/openapi.json"
    }
  },
  "expires_at": 2000000000
}
```

Publish it as a signed `kind 30361` event:

```bash
node scripts/publish-descriptor.js
node scripts/publish-descriptor.js --publish
```

The event tags are:

```text
["d", "escrow"]
["t", "pontmore-network:lightning"]
["t", "pontmore-contract:pontmore/escrow-http@1"]
```

`service.schema.url` points at the contract OpenAPI. That document's `servers[0].url` is the operation prefix. Capabilities, auth, and `base_url` come from `GET /interface`.

---

## Quote economics

`POST /quotes` returns a signed envelope `{ quote, pubkey, signature }`. Canonical quote bytes use the contract key order. The root binds `commitments.quote` as `sha256-bytes@1` over the exact envelope bytes returned by this service.

For amount `A`:

- `fee_bearer`: `funder`
- `operator_fee`: `ceil(A * PLATFORM_FEE_PERCENTAGE)`
- `network_fee`: `ROUTING_FEE_SATS`
- `gross`: `A + operator_fee` (BOLT11 invoice amount)
- `payout`: `A - network_fee`

---

## Legacy API

The original provider-specific routes remain under `/pontmore/v1` for existing operator tooling: `/create`, enrollment tokens, `/funding_instructions`, `/release`, `/refund`, `/cancel`, disputes, and the operator dashboard at `/operator`. Generic clients must not depend on them.

Legacy coordination routes `/pontmore/v1/coordination/root`, `/coordination/action`, and `/coordination/:id` also remain. The common contract uses `/coordinations` instead.

---

## Architecture

```
server.js                       Express app: contract, legacy, operator, PIP-02 routes
config/env.js                   Validated configuration + fee helpers
lib/
  escrow-http.js                pontmore/escrow-http@1 handlers
  custody.js                    BOLT11 observation, payouts, escrow-published PIP-02 actions
  quote.js                      Quote canonicalization and Schnorr signatures
  capabilities.js               Advertised capability identifiers
  contract-error.js             Contract error object and codes
  escrow.js                     Legacy custodial escrow operations
  nostr-auth.js                 NIP-98 auth middleware
  pip01.js                      PIP-01 descriptor validation, including the common contract
  pip02.js                      PIP-02 coordination chain engine
  swap-profile.js               pontmore/swap@1
services/
  contract-store.js             Quotes, custody overlay, NIP-98 replay ids
  coordination.js               PIP-02 storage (Supabase or memory)
  blink.js                      Lightning backend (Blink or mock)
public/
  descriptor.json               PIP-01 descriptor advertising pontmore/escrow-http@1
  openapi.json                  Common-contract OpenAPI
  legacy-openapi.json           Legacy provider-specific OpenAPI
schema.sql                      Postgres schema, including contract overlay tables
test/escrow-http.test.js        Contract tests
```

---

## Scripts

```bash
node scripts/curl-auth.js POST /pontmore/escrow-http/v1/quotes '{"profile":"pontmore/swap@1","network":"lightning","amount":{"value":"60000","unit":"sat"},"funding_capability":"pontmore/funding-bolt11@1","payout_capability":"pontmore/payout-lightning-address@1","direction":"fiat_to_btc"}'
node scripts/publish-descriptor.js
node scripts/list-descriptors.js
```

## License

See the repository for license information.
