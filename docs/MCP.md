# MCP server

Cloudana has a remote MCP (Model Context Protocol) server. MCP clients such as Claude Code, Claude Desktop and Cursor
can use it to deploy and manage workloads on Cloudana directly.

It is plumbing over the REST API. Cloudana does not run, pick or brand a model behind it: the model is whatever your
client uses, and the tools act on your Cloudana account with your API key.

## URL

```
https://api.cloudana.io/mcp
```

Transport: Streamable HTTP. Protocol versions `2025-06-18` and `2025-03-26`.

## Auth

Every request needs `Authorization: Bearer <credential>`. Use a developer API key (`cld_sk_…`) that the account owner
creates in the console (Keys page) or with `POST /v1/keys`.

- Scopes: `read` and `deployments` for deploying and monitoring. `read` alone for a look-only agent.
- Give the agent its own key with its own monthly cap (`monthlyCapUsd` when you create it,
  [SPEND_CAPS.md](SPEND_CAPS.md)). Then the agent cannot spend more than that, whatever it does.
- A key limited to one deployment (`deploymentId`) works too: the tools then reach only that deployment.
- Revoke the key (`DELETE /v1/keys/{id}`) to cut the agent off.

The tools call the REST API with your key. Every check of a direct call applies unchanged: scopes, deployment-limited
keys, spend caps, idempotency keys and rate limits. A key can never reach key management, credits, payments or
provider state, through MCP or otherwise.

Without a credential, or with an unknown, expired or revoked one, the server answers 401.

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

Claude Desktop's custom connectors need OAuth, which this server does not have yet. Until then, use the `mcp-remote`
bridge in `claude_desktop_config.json` (Node.js required):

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

Any client that speaks Streamable HTTP and can send a header works. Test with the MCP Inspector:

```sh
npx @modelcontextprotocol/inspector --cli https://api.cloudana.io/mcp --transport http \
  --header "Authorization: Bearer cld_sk_…" --method tools/list
```

## Limits

- No OAuth yet: the key goes in a header. Keep it out of shared config files and commits.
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
tools), `client/api/tests/mcp.test.ts`.
