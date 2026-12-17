# cloudana-gateway

Serves hosted Cloudana deployments at `https://{deploymentId}.cloudana.run/…` (and `{deploymentId}--{port}.cloudana.run`
for a container's named ports). Two runtimes share one request handler, `handle()` in `src/index.ts`:

- **Cloudflare Worker** (`src/index.ts` default export, `wrangler.toml`), today's production;
- **Node** (`src/server.ts`), the self-hosted replacement (see [Run on Node](#run-on-node)).

```
visitor → *.cloudana.run (this gateway)
            │  GET {API_URL}/v1/deployments/{id}/route   (X-Internal-Key; cached 5 s while running, 2 s otherwise)
            │  → { state, kind, relayed, targets, endpoint, streams, ports, auth, keys }
            ├─ relayed: the node's relay  /proxy  (HTTP)  or  /stream  (WebSocket / SSH byte streams)
            └─ legacy direct node: GET/HEAD http://<node>:<port>/path (10 s to headers)
```

What it does:

- **Static sites**: GET/HEAD only, cookie-less, every response sandboxed (`Content-Security-Policy: sandbox allow-scripts
  allow-forms allow-popups`); relayed 200s are cached per id and path for 5 minutes (B-21).
- **Containers and workstations** (relayed): every method, their own cookies (host-only, never for a parent domain) and
  headers, because `cloudana.run` is a separate registrable domain from `cloudana.io`. WebSocket upgrades pass through
  to the app when the node announces `relay-streams`.
- **GPU endpoints**: `Authorization: Bearer cld_ek_…` checked against the route's key hashes, 600 requests per key per
  minute, requests start at a random replica and are retried on another only when none was reached. Errors are JSON.
- **SSH**: `wss://{id}.cloudana.run/_cld/ssh` (what `cloudana ssh <id>` opens); the API checks the bearer token on every
  connect, the gateway opens a raw byte stream to the workstation's sshd. The token never reaches the relay or node.
- Always: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, a `Location` pointing at
  the node's own address is rewritten to the public host, legacy origins on private ranges are refused (502), and a
  small Cloudana page answers when nothing is running: 404 (unknown, stopped, failed) or 503 with `Retry-After`.

Protocol details: `docs/V4_RELAY_CONTRACT.md`, `docs/V4_ENDPOINTS_CONTRACT.md`.

## Configuration

| Var | Default | Meaning |
|---|---|---|
| `API_URL` | `https://api.cloudana.io` | Cloudana API that answers `/v1/deployments/{id}/route` and `/ssh` |
| `SITES_DOMAIN` | `cloudana.run` (`wrangler.toml` and Node; the Worker code's fallback is `sites.cloudana.io`) | Deployments live at `*.{SITES_DOMAIN}`; must match the API's `SITES_DOMAIN` |
| `INTERNAL_API_KEY` | — (secret) | Same value as the API's; sent as `X-Internal-Key` |
| `FIRST_PARTY_DOMAIN` | `cloudana.io` | The console/API domain; tenant apps under it would stay sandboxed and cookie-less |

## Deploy on Cloudflare (today)

`wrangler.toml` routes `*.cloudana.run/*` to this Worker (DNS: one proxied wildcard record `*  AAAA 100::`, covered by
the free Universal certificate). It binds `RELAY` (the `RelayNode` Durable Object in `cloudana-relay`, deploy that
first) and `KEY_LIMIT` (600 per 60 s). Secret: `INTERNAL_API_KEY` (`scripts/set-relay-secrets.mjs`).

```bash
npm ci && npx wrangler deploy
```

Local Worker: `npm run dev`, then `curl -H "Host: <id>.cloudana.run" http://127.0.0.1:8787/`.

## Run on Node

`src/server.ts` wraps the same `handle()` in a `node:http` server and gives it Node stand-ins for what the Worker
gets from Cloudflare:

| Worker | Node |
|---|---|
| `caches.default` | `MemoryCache`: honours `max-age` (route 5 s / 2 s, static sites 300 s), LRU-capped by `GATEWAY_CACHE_MAX_BYTES` |
| `RELAY` binding | HTTP to the Node relay's internal surface (`RELAY_INTERNAL_URL` `/proxy`, `/stream`) with `x-relay-node` and `x-internal-key` |
| `KEY_LIMIT` binding | `MemoryRateLimiter`, the same 600 per key per 60 s (fixed window, exact within the process) |
| `ctx.waitUntil` | fire-and-forget, failures logged |
| a 101 `Response` | the http `upgrade` event runs `handle()`; when it opens a relay stream, the visitor's socket is spliced to the relay's (the WebSocket handshake is end to end, visitor ↔ relay) |

Bodies are passed on as sent: the Node server uses a `node:http` client, not the built-in `fetch`, which would decompress
an app's gzip body but keep its `Content-Encoding`. Legacy direct origins (a host a node reported) are fetched only when
the name is not single-label and every address it resolves to is public (IPv4: no loopback, private, link-local, CGNAT,
unspecified or reserved; IPv6: global unicast only, without NAT64, 6to4, Teredo or documentation ranges) and is not the
API's own origin. They go through a separate `originFetch` dep; the API and the relay use the unguarded one. Upgrade requests that are not spliced to the relay get
an ordinary streamed response; malformed WebSocket handshakes get 400 before the API is asked.

```bash
npm ci
API_URL=https://api.cloudana.io SITES_DOMAIN=cloudana.run INTERNAL_API_KEY=… \
RELAY_INTERNAL_URL=http://127.0.0.1:8788 npm run start:node      # listens on GATEWAY_PORT (8789)
curl -H "Host: <id>.cloudana.run" http://127.0.0.1:8789/
curl http://127.0.0.1:8789/health                                  # "ok" (any Host that is not a deployment)
```

| Var | Default | Meaning |
|---|---|---|
| `GATEWAY_PORT` / `GATEWAY_HOST` | `8789` / `0.0.0.0` | Listen address (plain HTTP: TLS is Caddy's) |
| `RELAY_INTERNAL_URL` | — | The relay's internal surface, e.g. `http://relay:8790`; unset → relayed deployments answer 503 |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Peers whose `X-Forwarded-*` are believed (comma list of exact addresses, or `*`) |
| `GATEWAY_CACHE_MAX_BYTES` | `67108864` (64 MiB) | Total size of the in-memory cache |

plus `API_URL`, `SITES_DOMAIN`, `INTERNAL_API_KEY`, `FIRST_PARTY_DOMAIN` as above.

**Behind Caddy.** Caddy terminates TLS for `*.cloudana.run` and proxies to `GATEWAY_PORT`, keeping `Host` and setting
`X-Forwarded-Proto` / `X-Forwarded-For` itself (it ignores client-sent copies unless told to trust them). The gateway
believes those headers only from `TRUSTED_PROXIES`: set it to Caddy's address, or `*` when the gateway port is
reachable from Caddy alone (not published on the host). From any other peer the gateway drops `X-Forwarded-*`,
`Forwarded` and `X-Real-IP` and uses `http` as the scheme. Caddy proxies WebSocket upgrades as they are.

Container: `docker build -f gateway/Dockerfile.node -t cloudana-gateway .` from the repo root (node:22-slim, runs as
`node`, `EXPOSE 8789`, health check on `/health`).

## Tests

`npm test` (vitest):

- `test/gateway.test.ts`, `test/streams.test.ts`: `handle()` with a mocked `fetch`, relay and cache: host parsing,
  private-range rejection, header policy, caching, endpoints, SSH and WebSocket decisions, every error page.
- `test/server.test.ts`: the Node server against a fake API and a fake relay: HTTP proxying, encoded bodies untouched,
  `X-Forwarded-*` trust, route and static caches, upgrade passthrough (SSH and WebSocket), the per-key rate limit.

The full chain on Node (gateway → relay → the real agent client → an app) runs in `relay/test/server.agent.test.ts`.
