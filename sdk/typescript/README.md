# Cloudana TypeScript SDK

The official TypeScript client for the [Cloudana API](https://api.cloudana.io): deploy static sites, containers,
endpoints and machines on the Cloudana network, wait for them, read their logs, stop them, and check spend webhooks.
Cloudana is infrastructure: it runs your workloads and never runs, picks or brands an AI model. To serve a model,
deploy your own image.

- Zero runtime dependencies. Uses the global `fetch` and Web Crypto: Node ≥ 20, Bun, Deno, Cloudflare Workers and
  browsers.
- ESM with type definitions.
- Install: `npm install @cloudana/sdk`.

## Get an API key

The account owner creates keys while signed in with their wallet (console Keys page, or `POST /v1/keys`) and hands one
to you. Never ask for a wallet private key. For deploying you need the `read` and `deployments` scopes (`jobs` for
compute jobs). **For an agent, ask for a key with its own monthly cap** (`monthlyCapUsd` at creation): spend of the
deployments it creates then stops at that cap, whatever the rest of the account does, and only the owner can lift it.

```sh
export CLOUDANA_API_KEY=cld_sk_…
```

## Quickstart

```ts
import { Cloudana, type CreateDeploymentBody } from "@cloudana/sdk";

const cld = new Cloudana(); // apiKey defaults to process.env.CLOUDANA_API_KEY

const body: CreateDeploymentBody = {
  name: "hello",
  kind: "container",
  spec: { image: "nginxinc/nginx-unprivileged:1.27", ports: [{ container: 8080 }], cpu: 500, memMb: 512, storageMb: 1024 },
};

const quote = await cld.deployments.quote(body); // price and checks; nothing held
const d = await cld.deployments.create(body); // holds the first hour
const w = await cld.deployments.wait(d.id, { for: "running", timeoutSec: 600 });
console.log(w.reached ? `running at ${w.deployment.url}` : `not yet: ${w.outcome}`);
await cld.deployments.stop(d.id);
```

Full examples: [`examples/deploy-container.ts`](examples/deploy-container.ts) (quote, create, wait, print the URL,
stop) and [`examples/verify-webhook.ts`](examples/verify-webhook.ts) (an HTTP receiver that checks signatures).

## API

`new Cloudana({ apiKey?, baseUrl?, maxRetries?, maxRetryAfterSec?, timeoutMs?, fetch? })`

`baseUrl` may list several origins (an array or a comma list): a network error or a 5xx sends the request to the next
one (a POST only with an Idempotency-Key, unless the connection never opened) and the client stays on the origin that
answered; a 4xx is never sent elsewhere. https only; plain http just for localhost.

| Method | Route |
|---|---|
| `account.get()` | `GET /v1/account` — balance and held credits (µCLD) |
| `account.spendCap()` | `GET /v1/account/spend-cap` |
| `account.charges({ limit?, offset? })` | `GET /v1/account/charges` — hosting bills and job fees, newest first |
| `network.get()` | `GET /v1/network` — nodes, regions, prices (public) |
| `templates.list()` | `GET /v1/templates` (public) |
| `deployments.quote(body)` | `POST /v1/quote` |
| `deployments.create(body, { idempotencyKey? })` | `POST /v1/deployments` |
| `deployments.get(id)` | `GET /v1/deployments/{id}` |
| `deployments.list({ labels? })` | `GET /v1/deployments?label=k=v…` |
| `deployments.wait(id, { for?, timeoutSec? })` | `GET /v1/deployments/{id}/wait`, looped |
| `deployments.logs(id, { tail? })` | `GET /v1/deployments/{id}/logs` |
| `deployments.stop(id, { purge? })` | `DELETE /v1/deployments/{id}` |
| `deployments.start(id, { idempotencyKey? })` | `POST /v1/deployments/{id}/start` |
| `deployments.setLabels(id, labels)` | `PUT /v1/deployments/{id}/labels` |
| `deployments.createEndpointKey(id, name)` | `POST /v1/deployments/{id}/keys` |
| `jobs.create(body, { idempotencyKey? })` / `jobs.get(id)` | `POST /v1/jobs` / `GET /v1/jobs/{id}` |
| `jobs.cancel(id)` | `POST /v1/jobs/{id}/cancel` — only before a node starts the work; 409 after |
| `request(method, path, body?, { query?, idempotencyKey? })` | any other route, e.g. `request("GET", "/v1/jobs")` |
| `webhooks.verify(secret, signatureHeader, rawBody, { toleranceSec? })` | spend webhook signatures |

`account.charges` and `jobs.cancel` need `@cloudana/sdk` 0.2.0 or later.

Every method returns the API's JSON answer without the envelope's `status: "success"`, typed from the API's route
schemas (`src/types.ts`). Every method also takes a last `{ signal }` option to abort. The complete API is in
[`llms-full.txt`](https://api.cloudana.io/llms-full.txt) and the OpenAPI document at `https://api.cloudana.io/v1/doc`.

### Retrying a create safely

`deployments.create`, `deployments.start` and `jobs.create` hold credits, so each always sends an `Idempotency-Key`: a
new UUID unless you pass one. The key comes back as `idempotencyKey` (and on a thrown error as `err.idempotencyKey`).
Calling again with the same key and the same body returns the first answer (`idempotentReplayed: true`) and creates or
holds nothing twice. Keys are kept 24 hours.

```ts
const r = await cld.deployments.create(body, { idempotencyKey: "web-v1" });
```

### Waiting

`deployments.wait` uses the server-side wait (at most 60 s per request) in a loop until the deployment reaches `for`
(`"running"` by default, or `"stopped"`, `"deleted"`), ends in a state that will not get there (`outcome: "terminal"`,
e.g. `failed`), or `timeoutSec` passes (default 300; `outcome: "timeout"`, not an error).

### Errors and retries

Failures throw `CloudanaError` with `status`, `code` (the API's: `validation_failed`, `unauthorized`, `forbidden`,
`not_found`, `conflict`, `unprocessable`, `rate_limited`, …), `message`, `details`, `retryAfter` (seconds) and
`requestId`. With no answer, `status` is 0 and `code` is `network_error`, `timeout` or `aborted`. Redirects are
never followed (a followed redirect could carry the key to another host): a 3xx throws code `unexpected_redirect`.

The client retries (up to `maxRetries`, default 2):

- 429 and 503, waiting `Retry-After` when the API sends one (a wait longer than `maxRetryAfterSec`, default 60, is
  not waited out: the error is thrown with `retryAfter` set);
- 409 "still in progress" for a request with an Idempotency-Key;
- network errors, timeouts and 500/502/504 only when a repeat cannot double anything: GET, PUT, DELETE, or a POST
  with an Idempotency-Key.

4xx answers are never retried. A 422 `unprocessable` means credits or a spend cap are short: tell the account owner.

### Webhooks

The owner can register one https webhook (wallet session) that hears `spend_cap.80`, `spend_cap.100`,
`key_cap.80`, `key_cap.100` and `deployment.stopped`. Check each delivery against the raw body:

```ts
import { webhooks } from "@cloudana/sdk";

const ok = await webhooks.verify(secret, request.headers.get("Cloudana-Signature"), await request.text());
```

It checks HMAC-SHA256 over `"<t>.<body>"` in constant time and refuses a timestamp more than `toleranceSec` (default
300) away from now.

## Develop

```sh
npm install
npm run type-check   # builds dist/, then checks tests and examples
npm test             # vitest, fetch mocked
```

## License

Apache License 2.0, see [LICENSE](LICENSE).
