---
name: cloudana
description: Deploy a container, web app, static site, endpoint or Linux machine on Cloudana, check its status or logs, and stop or start it again, through the Cloudana API (api.cloudana.io) with a developer API key. Use when the user asks to host, deploy, run or manage something on Cloudana, or mentions cloudana.run URLs or cld_sk_ keys.
---

# Cloudana

Cloudana is an open network of compute nodes. You send a workload (files, a container image, an endpoint, a machine);
the API places it on a node, serves it at `https://<id>.cloudana.run` and bills it by the hour in CLD credits.
Cloudana never runs, picks or brands an AI model: whatever runs is the image or code the user provides.

Full reference (every field, limit and error code): https://cloudana.io/llms-full.txt
(also at https://api.cloudana.io/llms-full.txt). OpenAPI: https://api.cloudana.io/v1/doc

If the Cloudana MCP server is connected (tools such as `create_deployment`, `get_deployment`, `stop_deployment`), use
its tools instead of curl: they take the same bodies and apply the same rules. See
https://github.com/AmrDab/Cloudana10/blob/main/docs/MCP.md.

If the `cloudana` CLI is available (`npm install -g cloudana`), it does the same from a shell: add `--json` to any
command for one JSON document on stdout (`{"error":{…}}` on failure) and branch on its exit code (0 ok, 2 usage,
3 auth, 4 not found, 5 credits or spend cap, 6 rate limited, 7 timed out). `cloudana deploy --spec body.json` sends an
Idempotency-Key and prints it (`--idempotency-key` to retry with it); `cloudana wait <id> --timeout 600`,
`cloudana quote body.json`, `cloudana logs <id>`, `cloudana list --label env=prod`, `cloudana account`.

## 1. Get a key from the owner

- Ask the account owner for a developer API key (`cld_sk_…`) with scopes `read` and `deployments`
  (add `jobs` only for compute jobs). They create it in the console (Keys page) or with `POST /v1/keys`.
- Never ask for a wallet private key or seed phrase. You do not need one.
- Keep the key out of logs and commits. Use it from an environment variable:

```sh
export K=cld_sk_…
API=https://api.cloudana.io
```

A key cannot: add credits, claim test credits, change the monthly spend cap, manage keys, or see a workstation's
connect details and logs. If you hit one of those, tell the owner.

## 2. The calls you need

All bodies are JSON (`-H "Content-Type: application/json"`). Success is `{"status":"success",…}`; failure is
`{"status":"error","error":{"code","message"}}`. Read `error.message`: it names the field or the reason.

1. Check credits (µCLD; 1 CLD = 1,000,000 µCLD; $1 = 10 CLD on the testnet):
   `curl -sS $API/v1/account -H "Authorization: Bearer $K"` → `balanceUcld`, `heldUcld`
2. Create: `POST $API/v1/deployments` with `{"name","kind","spec"}` → `id`, `priceUcldPerHour`, `priceUsdPerHour`.
   The first hour is held at once.
3. Status: `GET $API/v1/deployments/{id}` → `deployment.status`, `deployment.url`, `events` (newest 50).
4. List: `GET $API/v1/deployments` → newest 100.
5. Logs: `GET $API/v1/deployments/{id}/logs?tail=200` (containers and endpoint replicas; 20 per minute per deployment).
6. Stop: `DELETE $API/v1/deployments/{id}` (billing stops now; `?purge=1` also deletes its volume).
7. Start again: `POST $API/v1/deployments/{id}/start` (stopped ones; not endpoints).
8. Prices and regions: `GET $API/v1/network` (public) → `prices`, `usdPerCld`, `regions`.
9. Spend history: `GET $API/v1/account/charges` → `charges`, newest first (`limit` up to 200, `offset`).
10. Cancel a compute job: `POST $API/v1/jobs/{id}/cancel` (only before a node starts it, and its hold is released; otherwise 409; an already-failed job returns 200 unchanged).

## 3. Specs that work

Static site (needs `index.html`; at most 2 MB of files; $0.0014/h):

```sh
B64=$(base64 < index.html | tr -d '\n')
curl -sS -X POST $API/v1/deployments -H "Authorization: Bearer $K" -H "Content-Type: application/json" \
  -d '{"name":"site","kind":"static","spec":{"files":[{"path":"index.html","contentBase64":"'"$B64"'"}]}}'
```

Container (any public image with an explicit tag; must not run as root; first port is served at the URL):

```json
{"name":"web","kind":"container","spec":{"image":"nginxinc/nginx-unprivileged:1.27","ports":[{"container":8080}],
 "cpu":500,"memMb":1024,"storageMb":1024,"health":{"path":"/"}}}
```

`cpu` is millicores (1000 = 1 vCPU). This one is $0.00555/h. Optional: `env`, `command`,
`volume: {"sizeGb","keepDays"}` with `workdir`, `gpu: {"count","class": "standard"|"large"|"h100"}`,
`placement: {"region": "us-east"}`, named ports `{"container":9090,"name":"admin"}` → `https://<id>--admin.cloudana.run`.

Endpoint (your image behind 1 to 8 replicas; `auth` `"key"` by default):

```json
{"name":"api","kind":"endpoint","spec":{"image":"ghcr.io/you/api:1.0","port":8000,"replicas":2,"auth":"key",
 "cpu":2000,"memMb":4096,"storageMb":10240,"health":{"path":"/health"}}}
```

Then `POST $API/v1/deployments/{id}/keys` with `{"name":"client-1"}` → `key.key` (`cld_ek_…`, shown once). Callers
send `Authorization: Bearer cld_ek_…` to `https://<id>.cloudana.run`.

Machine (Linux box over SSH, root inside a sandbox, encrypted `/root`; S size with 20 GB volume is $0.0135/h). Get the
current image from `GET $API/v1/templates/machine-ubuntu` (`data.image`):

```json
{"name":"box","kind":"workstation","templateId":"machine-ubuntu","spec":{"image":"ghcr.io/amrdab/cloudana-machine:1.1.0",
 "ports":[{"container":22}],"cpu":1000,"memMb":2048,"storageMb":10240,"gpu":{"count":0},"tier":"on-demand",
 "maxHours":24,"access":{"ssh":{"publicKey":"ssh-ed25519 AAAA… user@host"}},"volume":{"sizeGb":20,"keepDays":3},
 "workdir":"/root","sshPort":22}}
```

It stops after `maxHours` (1 to 720); extend with `PATCH $API/v1/deployments/{id}` `{"maxHours":48}`. Connect with
the CLI: `cloudana ssh <id>` (`npm install -g cloudana`; `ssh` needs Node 22+, reads `CLOUDANA_API_KEY`).

## 4. Wait for it

Call `GET $API/v1/deployments/{id}/wait?for=running&timeout=60` (repeat on `outcome: "timeout"`), or poll
`GET /v1/deployments/{id}` every 5 to 10 seconds:

- `queued` → `assigned` → `running`: done; give the user `deployment.url`.
- A `warn` event "waiting for a capable node" or "waiting for a node in a verified fleet": no online node can run it
  yet. Say so; it stays queued for up to 24 h (only the held first hour is reserved, nothing is charged), then fails
  and the hold is released.
- `failed`: read `deployment.statusReason`, `deployment.logs` and the events, fix the spec, deploy again.
- `unreachable`: 3 probes failed in a row; billing pauses. Check logs.

Static sites start in seconds; image pulls can take minutes. A start that never reports is retried on another node
(after 10 minutes for static, 60 for containers); after 3 tries it fails and the hold is released.

## 5. Money rules

- Only `running` time is billed, per full hour; the next hour is held each hour. Stopping pays the elapsed part.
- 422 `unprocessable` means not enough credits or the owner's monthly spend cap. Do not retry; tell the owner.
  Test credits: the owner claims 10 CLD a day in the console.
- Send `-H "Idempotency-Key: <uuid>"` on every create and start, and reuse it when you retry: a retry returns the
  first answer and never creates or charges twice.
- Before a create, `POST $API/v1/quote` with the same body tells you the price, the hold, the balance, and whether
  the owner's cap and your key's own cap allow it (`spendCap.allowed`, `keyCap.allowed`).
- Stop what you no longer need: `DELETE /v1/deployments/{id}`.

## 6. Errors

`validation_failed` (400, fix the field named in the message) · `unauthorized` (401, bad key) · `forbidden` (403,
missing scope or wallet-only route) · `not_found` (404) · `conflict` (409, wrong state now) · `payload_too_large`
(413) · `unprocessable` (422, credits or cap) · `rate_limited` (429, wait `Retry-After`) · `upstream_failed` (502) ·
`service_unavailable` / `not_configured` (503).
