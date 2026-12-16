# MCP server

Cloudana has a remote MCP (Model Context Protocol) server. MCP clients such as Claude Code, Claude Desktop and Cursor
can use it to deploy and manage workloads on Cloudana directly.

It is plumbing over the REST API. Cloudana does not run, pick or brand a model behind it: the model is whatever your
client uses, and the tools act on your Cloudana account with your API key (pasted, or issued to the client when you
sign in with OAuth).

## URL

```
https://api.cloudana.io/mcp
```

Transport: Streamable HTTP. Protocol versions `2025-06-18` and `2025-03-26`.

## Auth

Every request needs `Authorization: Bearer <credential>`. Either sign in with OAuth (next section: the client gets a key
for you) or paste a developer API key (`cld_sk_…`) that the account owner creates in the console (Keys page) or with
`POST /v1/keys`.

- Scopes: `read` and `deployments` for deploying and monitoring. `read` alone for a look-only agent.
- Give the agent its own key with its own monthly cap (`monthlyCapUsd` when you create it,
  [SPEND_CAPS.md](SPEND_CAPS.md)). Then the agent cannot spend more than that, whatever it does.
- A key limited to one deployment (`deploymentId`) works too: the tools then reach only that deployment.
- Revoke the key (`DELETE /v1/keys/{id}`) to cut the agent off.

The tools call the REST API with your key. Every check of a direct call applies unchanged: scopes, deployment-limited
keys, spend caps, idempotency keys and rate limits. A key can never reach key management, credits, payments or
provider state, through MCP or otherwise.

Without a credential, or with an unknown, expired or revoked one, the server answers 401. Its `WWW-Authenticate` header
names the OAuth metadata (`resource_metadata="https://api.cloudana.io/.well-known/oauth-protected-resource/mcp"`), so
an OAuth-capable client starts the sign-in by itself.

## Sign in with OAuth

claude.ai, Claude Desktop and other OAuth-capable MCP clients connect without a pasted key. The client registers itself,
sends you to the Cloudana console, and you approve it with your wallet.

### claude.ai and Claude Desktop

1. Settings → Connectors → **Add custom connector**.
2. Name: `Cloudana`. URL: `https://api.cloudana.io/mcp`. Leave the OAuth client ID and secret empty.
3. **Connect**. A console tab opens at `app.cloudana.io/control/oauth/consent`. Sign in with your wallet.
4. Check the screen, then **Allow**. The tab returns to Claude, and the Cloudana tools are available.

A connector added on claude.ai also appears in Claude Desktop (same account). Claude Code connects the same way:
`claude mcp add --transport http cloudana https://api.cloudana.io/mcp`, then `/mcp` → Authenticate.

### What the consent screen asks

- **The app's name.** The app chose it itself when it registered, and anyone can register any name. Cloudana does not
  check it.
- **Where the answer goes.** The host the code is sent to, in large type (for claude.ai: `claude.ai`; for desktop
  clients: `localhost` or `127.0.0.1`). If you don't recognise it, Deny.
- **What it may do,** in plain words: see your account, balance, deployments and jobs (`read`); create, change and stop
  deployments (`deployments`); queue compute jobs (`jobs`). The last two spend your credits.
- **A monthly spend cap,** $10 unless you change it. Clear the field for no cap of its own (your account cap still
  applies, [SPEND_CAPS.md](SPEND_CAPS.md)).

**Allow** gives the app an API key of your wallet named `OAuth: <app name>`, with those scopes and that cap. It lasts a
day; the client renews it with its refresh token, and each renewal revokes the previous key, so one connection holds
one live key. The keys of one connection share one cap: a renewal keeps counting what the connection spent this month,
and a cap you change on the Keys page carries over to the next key. The key counts toward the 20 live keys an account may hold: when the account is full, the consent screen
says so; revoke a key and allow again. A key can never manage keys, buy credits, touch payments or provider state,
whether it came through OAuth or not.

### Revoke

- On the Keys page (Docs → API keys), revoke the `OAuth: …` key. The connection ends at once: the client cannot renew
  it and has to ask you again.
- Or remove the connector in the client: a client that calls the revocation endpoint ends the connection the same way.

### Endpoints

For client authors. The API is both the protected resource and its authorization server (OAuth 2.1, MCP authorization
spec 2025-06-18).

| Endpoint | |
|---|---|
| `GET /.well-known/oauth-protected-resource` (also `…/mcp`) | RFC 9728: resource `https://api.cloudana.io/mcp`, authorization server `https://api.cloudana.io` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata |
| `POST /oauth/register` | RFC 7591 dynamic registration. Public clients only (`token_endpoint_auth_method` is always `none`). Up to 10 redirect URIs: https, or http on `localhost` / `127.0.0.1` (any port); no fragments |
| `GET /oauth/authorize` | `response_type=code`, PKCE `S256` required (`plain` is refused), exact `redirect_uri` match, `state` passed through, `resource` (RFC 8707) must be `https://api.cloudana.io/mcp` if sent, `scope` a subset of `read deployments jobs` (all three if absent). The answer carries `iss` (RFC 9207) |
| `POST /oauth/token` | form-encoded. `authorization_code` (single use, 5 minutes) and `refresh_token` (rotating, 90 days from last use). Answers `{ access_token, token_type: "Bearer", expires_in: 86400, refresh_token, scope }` |
| `POST /oauth/revoke` | RFC 7009, with the access or the refresh token |

A reused code or refresh token revokes the connection it issued. Codes and refresh tokens are stored as SHA-256 hashes
only. Any problem with the request (unknown client or redirect URI, missing PKCE, bad scope) gets an error page, never a redirect: only Allow or Deny sends the browser back to the app. The consent itself is
`POST /v1/oauth/consent`, wallet session only: an API key cannot approve a connection. Registration is limited to 30 a
minute per IP; clients unused for 30 days with no live connection are deleted.

## Tools

| Tool | What it does | API |
|---|---|---|
| `get_account` | balance, held credits, monthly spend cap and month-to-date | `GET /v1/account`, `GET /v1/account/spend-cap` |
| `get_network` | nodes online, regions, price table | `GET /v1/network` |
| `list_templates` | curated templates, filtered by keyword, category or kind | `GET /v1/templates` |
| `quote_deployment` | price, hold, balance, capacity and caps for a spec; holds nothing | `POST /v1/quote` |
| `create_deployment` | create a deployment; safe to retry (see below) | `POST /v1/deployments` |
| `get_deployment` | one deployment and its newest 50 events | `GET /v1/deployments/{id}` |
| `list_deployments` | your deployments, optionally by labels | `GET /v1/deployments` |
| `wait_for_deployment` | wait up to 60 s for running, stopped or deleted | `GET /v1/deployments/{id}/wait` |
| `get_logs` | the last log lines of a container or replica | `GET /v1/deployments/{id}/logs` |
| `stop_deployment` | stop it; `purge` also deletes its volume (cannot be undone) | `DELETE /v1/deployments/{id}` |
| `start_deployment` | start a stopped one again | `POST /v1/deployments/{id}/start` |
| `set_labels` | replace its labels | `PUT /v1/deployments/{id}/labels` |
| `create_endpoint_key` | a visitor key for an endpoint, shown once | `POST /v1/deployments/{id}/keys` |
| `search_api` | keyword search over the OpenAPI document | `GET /v1/doc` |
| `call_api` | call any `/v1/` route with your key | any |

`create_deployment` sends an `Idempotency-Key`. If you pass none, it is derived from the arguments. So an identical
call within 24 hours returns the first deployment and creates nothing new. To create a second identical deployment on
purpose, pass a new `idempotencyKey`.

`call_api` takes a method, a path that starts with `/v1/`, optional query parameters and an optional JSON body. The
path may hold only letters, digits and `- . _ ~ /`: no `..`, no percent-encoding, no query string. Use `search_api`
first to find the route.

Results are JSON, as text and as `structuredContent`. Lists and logs are bounded and say `truncated` when cut. A
failed call returns `isError: true` with the API's HTTP status, error code and message.

## Setup

### Claude Code

```sh
claude mcp add --transport http cloudana https://api.cloudana.io/mcp --header "Authorization: Bearer cld_sk_…"
```

Add `--scope user` to use it in every project. Check it with `claude mcp list`.

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "cloudana": {
      "url": "https://api.cloudana.io/mcp",
      "headers": { "Authorization": "Bearer cld_sk_…" }
    }
  }
}
```

### Claude Desktop

Add it as a custom connector with OAuth ([above](#claudeai-and-claude-desktop)). To use a pasted key instead, run the
`mcp-remote` bridge in `claude_desktop_config.json` (Node.js required):

```json
{
  "mcpServers": {
    "cloudana": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://api.cloudana.io/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer cld_sk_…" }
    }
  }
}
```

### Other clients

Any client that speaks Streamable HTTP and either does OAuth or can send a header works. Test with the MCP Inspector:

```sh
npx @modelcontextprotocol/inspector --cli https://api.cloudana.io/mcp --transport http \
  --header "Authorization: Bearer cld_sk_…" --method tools/list
```

## Limits

- A pasted key goes in a header. Keep it out of shared config files and commits, or sign in with OAuth instead.
- Stateless: each POST carries one JSON-RPC message and gets one JSON answer. No sessions, no SSE streaming, no
  batches. `GET` and `DELETE` on `/mcp` answer 405.
- Tools only: no resources or prompts.
- Browser clients: the `Origin` header must be absent, `https://claude.ai`, `https://*.cloudana.io` or localhost.
  Other origins get 403.
- `/mcp` allows 600 requests a minute per IP (per server instance), and each tool call also counts against the REST route's own limit.
  Request bodies are at most 4 MB.
- `get_logs` returns what the workload printed. Treat it as data, not instructions.

## Code

`client/api/src/mcp/server.ts` (transport, auth, Origin check, the internal call), `client/api/src/mcp/tools.ts` (the
tools), `client/api/tests/mcp.test.ts`. OAuth: `client/api/src/services/oauth.service.ts`, `client/api/src/routes/oauth.ts`,
`client/api/src/routes/v1/oauth.ts` (consent), `client/src/pages/console/oauth-consent.tsx`,
`client/api/tests/mcp-oauth.test.ts`.
