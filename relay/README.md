# cloudana-relay

Holds every node's one outbound WebSocket (docs/V4_RELAY_CONTRACT.md). One `RelayNode` Durable Object per node
(`idFromName(nodeAddress)`); the gateway and the API reach it through a `script_name` binding. Its only public route
is `GET /connect?ticket=…` (a single-use HMAC ticket from `POST /v1/nodes/relay/ticket`). Deploy it rarely: a deploy
drops every node socket (agents reconnect on their own).

- `src/hub.ts` — the protocol (streams, window, cancel, errors); pure, unit-tested in `test/hub.test.ts`.
- `src/node.ts` — the Durable Object glue (accept, single-use nonce, hibernation, kick, status, proxy).
- `src/index.ts` — the Worker: checks the ticket, hands the upgrade to the node's object.
- `src/server.ts` — the same contract on Node, no Cloudflare ([Run on Node](#run-on-node)).

## Tests

```bash
npm test                 # hub protocol, the Node server, the real agent client against it (Node)
npx tsc --noEmit
```

`test/server.test.ts` covers tickets (accept, reject, replay, replay after a restart), newest-socket-wins, ping/pong,
kick/status and the key on the internal surface. `test/server.agent.test.ts` connects the real agent `RelayClient`
(`node-agent/src/relay.ts`, Node builtins only) with a real ticket and drives HTTP, SSE, cancel, raw SSH and WebSocket
streams through `/proxy` and `/stream`, then the full chain from the Node gateway (`gateway/src/server.ts`). It is
excluded from `tsc` (the agent's sources import with `.ts` extensions); vitest runs it as-is.

In workerd with the real agent: put `RELAY_TICKET_SECRET=<any 32+ chars>` in `relay/.dev.vars`, run
`npx wrangler dev --port 8799 --ip 127.0.0.1` here, then `../node-agent/node_modules/.bin/tsx test/workerd.e2e.ts`.
The hub ↔ agent protocol test without Cloudflare is `node-agent/src/relay.e2e.selftest.ts` (part of `npm run selftest`).

## Deploy

```bash
npx wrangler deploy                         # relay.cloudana.io (custom domain)
npx wrangler secret put RELAY_TICKET_SECRET # same value as on cloudana-api; the owner sets it
```
Deploy this before any Worker that binds it (`cloudana-api`, `cloudana-gateway`).

## Run on Node

`src/server.ts` serves the Durable Object's contract from one Node process (`ws` for WebSockets, `node:sqlite` for
nonces), reusing `hub.ts`, `stream.ts` and `bridge.ts` unchanged:

- **Public**: `GET /connect?ticket=…` (WebSocket). The ticket is checked exactly as the Worker does
  (`shared/relay-ticket.ts`, `RELAY_TICKET_SECRET`); its nonce is single use, kept in SQLite until the ticket would have
  expired (so a restart does not reopen a replay window). One socket per node: a new one closes the old with 4000
  `replaced`. The agent's text `"ping"` is answered `"pong"`; a node socket silent for 90 s (3 missed pings) is dropped
  and the agent reconnects. `GET /health` → `ok`.
- **Internal**: `/proxy`, `/stream` (WebSocket upgrade), `/status`, `/kick` with the same `x-relay-*` headers and answers
  as the Durable Object (`x-relay-node` names the node), plus `x-internal-key: <INTERNAL_API_KEY>`, compared in
  constant time; 401 without it. The key header is stripped before anything reaches a node or an app. On
  `RELAY_INTERNAL_PORT` when set (then 404 on the public port), else on the public port.
- A node frame the hub cannot take closes that node's socket (1002); the process never crashes on it. A visitor
  socket that stops reading is closed with 1013 once 4 MiB are queued for it, and its stream with it. A `/stream`
  handshake that is not a valid WebSocket one (GET, `Sec-WebSocket-Key`, version 13) is refused before any stream opens.
- Logs are JSON lines on stdout/stderr (node addresses, never tickets or keys). SIGTERM/SIGINT close every node socket
  with 1001 (agents reconnect with backoff) and the servers, then exit.

```bash
npm ci
RELAY_TICKET_SECRET=… INTERNAL_API_KEY=… npm run start:node    # public + internal on :8788
curl http://127.0.0.1:8788/health
```

| Var | Default | Meaning |
|---|---|---|
| `RELAY_TICKET_SECRET` | — (required, ≥ 32 chars) | Same value as the API's |
| `INTERNAL_API_KEY` | — (required) | Same value as the API's and the gateway's |
| `RELAY_PORT` | `8788` | Public port (`/connect`, `/health`) |
| `RELAY_INTERNAL_PORT` | unset (= `RELAY_PORT`) | Separate port for `/proxy /stream /status /kick`; keep it off the internet |
| `RELAY_HOST` | `0.0.0.0` | Bind address for both |
| `RELAY_DB_PATH` | `./data/relay.sqlite` | Used-nonce store (`/data/relay.sqlite` in the container: mount a volume) |

Behind Caddy, only `/connect` and `/health` need to be public (`wss://relay.cloudana.io/connect`); the API and the
gateway call the internal surface directly. Container: `docker build -f relay/Dockerfile.node -t cloudana-relay .` from
the repo root (node:22-slim, runs as `node`, `EXPOSE 8788`, health check on `/health`). Node 22.13+ (no flag for
`node:sqlite`; it prints an ExperimentalWarning on 22).

Not ported: `RateLimiterDO` (the API's strict counter). The API on Node keeps its counters in its own process, so it
needs no relay RPC.
