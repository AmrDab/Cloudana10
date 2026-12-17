# client/api — Cloudana API

One Hono app (`src/app.ts`), two runtimes:

- **Cloudflare Worker** (`src/worker.ts`) — `api.cloudana.io`. Storage: D1 (SQL), KV, R2 (job artifacts); a
  Durable Object binding to `cloudana-relay` for probes through node sockets; a one-minute cron for node duties,
  the price controller, artifacts, storage checks and the deposit watcher.
- **Node runtime** (`src/index.ts`) — the same app on plain Node with embedded SQLite (`node:sqlite`,
  `src/lib/sqlite-d1.ts`, same `schema.sql`) behind the same D1/KV-shaped interface, and the same cron duties on a
  60 s timer. For local development, for the test suite, and for running Cloudana on its own servers without
  Cloudflare (see "Run without Cloudflare"): what the Worker gets from bindings comes from environment variables here.

`app.ts` wires middleware, security policy, every router and the OpenAPI document once, so the two runtimes cannot
drift. The Akash / k3s / ssh2 orchestration that used to be mounted only on Node was removed on 2026-10-19: it was
never deployed and nothing reached it (`ENGINEERING_BASELINE.md` §5; `git log` keeps it).

For deployment, secrets, migrations and rollback see [`../../DEPLOYMENT_RUNBOOK.md`](../../DEPLOYMENT_RUNBOOK.md);
for the architecture see [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md). This file is about running and developing
this package.

## Run locally

```bash
npm install
cp .env.example .env    # JWT_SECRET is required; see "Environment variables"
npm run dev             # tsx watch src/index.ts → http://localhost:7002
curl localhost:7002/health
```

`npm run dev` fails fast (before listening) if `JWT_SECRET` is not set — `src/config/env.ts` is the source of truth
for every environment variable and its default.

To run the Worker build locally instead (what `scripts/dev/up.sh` does):
```bash
echo 'JWT_SECRET=dev-secret-min-32-characters-long' > .dev.vars   # gitignored
npx wrangler d1 execute cloudana-db --local --file=./schema.sql
npx wrangler dev --port 8790 --local
```

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Node runtime, watch mode |
| `npm start` | Node runtime, no watch |
| `npm run build` | `tsc` compile to `dist/` |
| `npm run type-check` | `tsc --noEmit` |
| `npm test` | `vitest run` (`tests/**`, in-memory SQLite behind the D1 interface) |
| `npm run test:watch` | `vitest` watch mode |
| `npm run templates` | Fetch the template gallery sources and generate the D1 seed SQL |

End-to-end scripts (not run by CI): `scripts/dev/e2e-auth.mjs` (nonce → sign → login), `scripts/dev/fake-node.ts` +
`scripts/dev/browser-smoke.ts` (the console in headless Chromium against this runtime and two fake nodes —
`TEST_EVIDENCE.md` §4b) and `scripts/dev/e2e-v1.ts`
(credits → job → assignment → signed submit → ledger → epoch close) against a local `wrangler dev --local`.

## API surface

- `GET /health` — `{ status: "ok"|"degraded", version, runtime, services, maintenance }`. `services` reports the DB
  probe (`d1` on the Worker, `sqlite` on Node); `maintenance` is true while the API is read-only (below).
- `GET /v1/doc` — OpenAPI 3.0 JSON, generated from the route definitions. `GET /v1/swagger` — Swagger UI.
- `GET /metrics` — Prometheus text format (Node only).

Every JSON response uses one envelope:
- `{ "status": "success", ...data }`
- `{ "status": "error", "error": { "code", "message", "details?" } }`

Error codes and HTTP status (`src/lib/http.ts`): `bad_request` (400), `validation_failed` (400), `unauthorized`
(401), `forbidden` (403), `not_found` (404), `conflict` (409), `rate_limited` (429), `payload_too_large` (413),
`unprocessable` (422), `upstream_failed` (502), `not_configured` (503), `internal` (500).

Routers (all mounted on both runtimes): `auth`, `account`, `keys` (developer API keys), `dev` (test credits), `jobs` + `work` (matrix jobs:
enqueue, assignment, node-signed submit), `nodes` (announce, bind, heartbeat with signed instructions, relay ticket),
`nodes-deployments` (status reports), `nodes-storage` (provider copies), `deployments` (static sites, containers,
workstations, GPU endpoints; gateway route; admin stop), `fleets`, `ledger`, `admin-epochs` (keeper), `network`
(public stats), `verify-feed` (browser verifiers), `templates` + `admin-templates`, `payments` (off unless
`STRIPE_ENABLED`), `ipfs`, `pouw` (read-only legacy views), `waitlist`.

### Three identities

| Caller | Credential | Where checked |
|---|---|---|
| User (console, SDK, CI) | A wallet session token (`GET /v1/auth/nonce` → wallet signature → `POST /v1/auth/login`; ended by `POST /v1/auth/logout`) or a scoped API key `cld_sk_…` (`POST /v1/keys`: `read`, `jobs`, `deployments`; never key, session, payment, credit, fleet, node or webhook routes); both as `Authorization: Bearer` | `middleware/auth.ts`, `services/api-keys.service.ts`, `middleware/security.ts` |
| Node agent | `X-Node`, `X-Node-Timestamp` (±60 s), `X-Nonce` (single use, 120 s), `X-Node-Signature` over `"<METHOD> <path> <ts> <sha256(body)> <nonce>"` | `middleware/node-auth.ts` |
| Keeper / gateway / admin | `X-Internal-Key` = `INTERNAL_API_KEY` | `routes/v1/admin-epochs.ts` `requireInternalKey` |

Sign-in takes a plain wallet's signature (checked offline) or a smart wallet's: ERC-1271, or ERC-6492 for one not
deployed yet, checked on chain through `CHAIN_RPC_URL` (else `RPC_URL`) on `CHAIN_NETWORK`, within 5 s. With neither
set, only plain wallets sign in. A chain that cannot be read answers 503; the nonce is spent either way.

API keys can be limited further when they are created:

- `monthlyCapUcld` or `monthlyCapUsd`: the key's own monthly hosting cap (docs/SPEND_CAPS.md). The wallet changes
  it with `PUT` / `DELETE /v1/keys/{id}/cap`; a key never can. A capped key starts again only deployments it created.
- `deploymentId`: one of the owner's deployments. The key then works only on `/v1/deployments/{id}` and its
  sub-routes (read, logs, stop, start, delete and the rest, each within the key's scopes) and gets 403 everywhere
  else, create and list included. The path must name that id exactly; encoded or `.`/`..` segments are refused.

`GET /v1/keys` shows each key's cap, month-to-date spend and deployment.

Instructions the API sends to nodes (heartbeat `assignment`, `deployments`, `storage`) are signed with
`INSTRUCTION_SIGNING_KEY`; agents pin the signer (`GET /v1/nodes/instruction-key`) and ignore anything else.

### Rate limits (`src/middleware/security.ts`)

Per IP before authentication, per verified node address after it; KV-backed on the Worker (eventually consistent:
an abuse stop, not a precise quota), in-memory on Node. The buckets and limits are listed in that file.

## Environment variables

`src/config/env.ts` is the source of truth (zod schema, parsed lazily, cached). It throws a readable error listing
every invalid variable. `.env.example` lists every key with its default or a placeholder. Worker vars come from
`wrangler.toml`; Worker secrets are set with `wrangler secret put <NAME>` (`JWT_SECRET`, `INTERNAL_API_KEY`,
`INSTRUCTION_SIGNING_KEY`, `RELAY_TICKET_SECRET`, `STORAGE_KEK`, `PINATA_JWT`; `scripts/set-api-secrets.mjs` and
`scripts/set-relay-secrets.mjs` generate and upload them). The Worker holds **no chain key**. `JWT_SECRET_PREVIOUS`
is set only during a rotation (sessions signed with it keep verifying until `JWT_TTL_SECONDS`, default 24 h, has
passed), then removed.

## Run without Cloudflare

The Node runtime does everything the Worker does when these are set (each unset → that feature is off, as on a Worker
without the binding). Everything else (`JWT_SECRET`, `INTERNAL_API_KEY`, `INSTRUCTION_SIGNING_KEY`,
`RELAY_TICKET_SECRET`, `STORAGE_KEK`, chain settings, prices) is the same as on the Worker.

| Variable | Instead of | What it does |
|---|---|---|
| `CLOUDANA_DB_PATH` | D1 | SQLite file (WAL), default `./data/cloudana.sqlite`; one API process writes it |
| `ARTIFACTS_DIR` | R2 `ARTIFACTS` | Job artifacts as files under this directory (`src/lib/artifacts.ts` `fsArtifacts`: safe keys only, atomic writes). The `artifacts` and `storage` cron jobs run with it |
| `RELAY_INTERNAL_URL` | Durable Object `RELAY` | The Node relay's internal origin, e.g. `http://relay:8788`: probes call `{url}/proxy`, `/status`, `/kick` with the same `x-relay-*` headers plus `X-Internal-Key: INTERNAL_API_KEY` (required with it) |
| `GEOIP_DB_PATH` | `request.cf` country, state, continent, ASN | One MMDB file or a comma list (DB-IP Lite city + ASN, CC BY 4.0, or MaxMind GeoLite2 City + ASN), looked up by the trusted client IP for a node's region and ASN. A country-only file has no US state (US nodes become `other`) |
| `TRUST_PROXY=true` | Cloudflare's `CF-Connecting-IP` | The client IP is the **last** `X-Forwarded-For` entry, the one our proxy adds; a client-sent `CF-Connecting-IP` is ignored. Caddy's `reverse_proxy` sets `X-Forwarded-For` to the peer it saw (without `trusted_proxies` it discards what the client sent). Set it only when every request comes through that proxy |
| `API_URLS` | — | Comma list of public API URLs (https), published in `GET /v1/network` as `endpoints.api` (absent when unset) |
| `RELAY_URLS` | `RELAY_URL` | Comma list of relay URLs (wss), published as `endpoints.relay`; the relay ticket answers `urls` (this list) and `url` (its first entry) |
| `STORAGE_KEK_OLD` | — | During a KEK rotation only: the previous key, still tried when opening sealed values; `POST /v1/admin/rekey` moves them to `STORAGE_KEK`, then unset it |
| — | Workers' private-network isolation | Spend webhooks are always delivered through `src/lib/public-https.ts` (public addresses only, checked at connect time; docs/SPEND_CAPS.md) |
| `NODE_CRON_ENABLED` | wrangler `[triggers]` | The Worker's cron jobs on a 60 s timer (default on) |
| `PORT` | — | Listen port (default 7002) |

Operator routes (both runtimes, `X-Internal-Key`):

- `POST /v1/admin/maintenance {"on": true|false}` — read-only mode for a cutover. While on, every non-GET/HEAD request
  except admin routes (and other `X-Internal-Key` calls) and node heartbeats answers 503 `maintenance`; a heartbeat
  writes liveness only (the node's `last_seen`, plus the `node_nonces` row every signed node request writes) and hands
  out an empty signed body (no duties, draws, assignments, storage or egress work), so nodes stay online and keep running
  what they have. The keeper's ledger writes (`epochs/close`, `epochs/{id}/posted`, `epochs/{id}/settled`) are refused,
  so the keeper retries them against the new API; the cron runs no job. Admin writes that stay allowed, for an operator
  to run by hand (run none after the final export): `rekey`, `epochs/{id}/vetoed`, `epochs/{id}/entries/{entryId}/claw`,
  `claws/{jobId}/reverse`, `refunds/{id}/cancel`, node and account `suspend`, fleet `verified`/`region`, deployment
  `abuse`/`stop`, `templates/refresh`, egress queries and `waitlist`. Stored in `schema_meta`; each isolate sees a change
  within 5 s. After switching it on, wait about 60 s (one cron pass, so a job already running finishes) before the final
  export.
- Cutover rollback: if the new API is abandoned, switch maintenance off on the Worker's D1 (`POST /v1/admin/maintenance
  {"on": false}` against the Worker, or `UPDATE schema_meta SET value = 'off' WHERE key = 'maintenance'`), otherwise the
  Worker stays read-only and its cron stays idle.
- `POST /v1/admin/rekey` — after setting a new `STORAGE_KEK` with the old one as `STORAGE_KEK_OLD`: seals every webhook
  secret again under the new key and moves never-downloaded pending storage copies to it. Idempotent; it reports
  counts. When `unopenable` and `inFlight` are 0 (copies in flight settle within an hour), unset `STORAGE_KEK_OLD`.
  On large tables run it on the Node API: a Worker request has a subrequest limit, and each row is one or more queries.

Known limit: relay tickets are single-use per relay (each relay keeps its own nonces), so with several relays behind
`RELAY_URLS` a ticket could open one socket at each. Acceptable while one relay is live at a time.

Secrets for the servers: `node scripts/selfhost/gen-secrets.mjs <new file>` (owner, on the server) writes the five
secrets to a new mode-0600 file and prints only the instruction signer address; `node scripts/set-api-secrets.mjs
--from-file <file> --rotate <NAME…>` sends the same values to the Worker without printing them.

## CI

`.github/workflows/ci.yml` runs `npm run type-check` and `npm test` for this package on every push and pull request.
