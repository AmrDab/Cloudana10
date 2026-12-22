# Retries, waiting, labels and quotes

Four things that make the deployments API safe for scripts and AI agents to drive: retry a create without paying
twice, wait for a state instead of polling, tag what you run, and price a deployment before you create it.

Examples use `$CLD` for a wallet session token or an API key (`cld_sk_…`) and `https://api.cloudana.io`.

## Idempotency keys

`POST /v1/deployments`, `POST /v1/jobs` and `POST /v1/deployments/{id}/start` hold credits. Send an
`Idempotency-Key` header (1–255 printable ASCII characters, e.g. a UUID) and a retry of the same request is safe:

- **Same key, same request** (method, path and body byte for byte): the first answer is returned again, status and
  body, with the header `Idempotent-Replayed: true`. Nothing is created or held a second time.
- **Same key, different request**: **422**. Use a new key for a new request.
- **Same key while the first request is still running**: **409** with `Retry-After: 1`. Retry after that.
- **5xx answers are not kept**: the key is freed, so the same request can be retried. 2xx and 4xx answers are kept.
- Keys are kept **24 hours** per account. Two accounts using the same key never see each other's answers.
- A request that stopped without an answer (the server died mid-request) frees its key after 60 seconds; until
  then a retry gets 409.

```sh
curl -X POST https://api.cloudana.io/v1/deployments \
  -H "Authorization: Bearer $CLD" -H "Content-Type: application/json" \
  -H "Idempotency-Key: 6f1c2a5e-web-v1" \
  -d '{"name":"web","kind":"container","spec":{"image":"nginx:alpine","ports":[{"container":80}],"cpu":500,"memMb":512,"storageMb":1024}}'
```

Without the header nothing changes: every POST creates.

## Wait for a state

`GET /v1/deployments/{id}/wait?for=running|stopped|deleted&timeout=1..60` (seconds, default 30) holds the request
open and answers as soon as one of these is true, reading the deployment every ~1.5 s:

| `outcome` | `reached` | When |
|---|---|---|
| `reached` | true | the deployment is in the state you asked for |
| `terminal` | false | it ended in a way that will not get there on its own: `failed` or `stopped` while waiting for `running`; `failed` while waiting for `stopped` |
| `timeout` | false | `timeout` seconds passed (still **200**, not an error) |

The states: `running` = serving. `stopped` = status stopped (billing has ended). `deleted` = stopped or failed and
every node that held it has confirmed the stop, so nothing of it runs anywhere (after `DELETE /v1/deployments/{id}`).
An endpoint's status is its replicas' status, as everywhere else.

The answer is `{ reached, outcome, deployment }`; `deployment` is the same view as in the list. Same ownership as
`GET /v1/deployments/{id}` (another account's id is 404). An API key needs the `read` scope.

```sh
curl "https://api.cloudana.io/v1/deployments/$ID/wait?for=running&timeout=60" -H "Authorization: Bearer $CLD"
```

## Labels

Your own key/value tags on a deployment:

- At most **16**. Keys: 1–63 characters of `a-z 0-9 . _ -`, starting and ending with a letter or digit. Values: up
  to 63 characters of `A-Z a-z 0-9 . _ -` (empty allowed).
- Set them at create with `"labels": { "env": "prod", "team": "ml" }`, replace them all with
  `PUT /v1/deployments/{id}/labels` (`{ "labels": {} }` removes them; an API key needs the `deployments` scope).
- Every deployment view carries `labels` (`{}` when none).
- Filter the list: `GET /v1/deployments?label=env=prod&label=team=ml` returns only deployments carrying **all** of
  them.

```sh
curl -X PUT https://api.cloudana.io/v1/deployments/$ID/labels \
  -H "Authorization: Bearer $CLD" -H "Content-Type: application/json" -d '{"labels":{"env":"prod"}}'
curl "https://api.cloudana.io/v1/deployments?label=env=prod" -H "Authorization: Bearer $CLD"
```

## Quote

`POST /v1/quote` takes exactly the body of `POST /v1/deployments`, checks it the same way (a bad body gets the same
4xx as the create would) and holds or writes nothing. It answers:

| Field | Meaning |
|---|---|
| `pricePerHourUcld`, `pricePerHourUsd` | the hourly price for all replicas, as the create would answer it |
| `holdUcld` | what the create holds now: the first hour |
| `balanceUcld` | your spendable balance |
| `capacityNow` | a live node could take it right now, by placement's own rules (an endpoint: one replica) |
| `spendCap` | `{ allowed, monthlyCapUcld \| null, monthToDateUcld }`: whether the hold stays within your [monthly cap](SPEND_CAPS.md) (`allowed` is true without a cap) |

A create goes through when `holdUcld ≤ balanceUcld` and `spendCap.allowed`. `capacityNow: false` does not refuse a
create: the deployment is queued until a node can take it, for up to 24 h, then fails and the hold is released. An API key needs the `read` scope.

```sh
curl -X POST https://api.cloudana.io/v1/quote \
  -H "Authorization: Bearer $CLD" -H "Content-Type: application/json" \
  -d '{"name":"web","kind":"container","spec":{"image":"nginx:alpine","ports":[{"container":80}],"cpu":500,"memMb":512,"storageMb":1024}}'
```

## Limits, said plainly

- A quote is a snapshot: prices, balance, cap and nodes can change before you create.
- The idempotency body match is byte for byte: the same JSON with keys in another order is a different request (422).
- A request whose server died mid-way and that already created something can run again once its 60 s lease ends:
  the key protects retries of answered requests and of requests still running, not that case.

## Code

`client/api/src/middleware/idempotency.ts` (keys; expired ones are deleted hourly by the duties cron),
`routes/v1/deployments.ts` (wait, labels, quote), `services/deployments.service.ts` (`prepareDeployment`, shared by
create and quote; `waitOutcome`; labels), `services/deployment-duties.service.ts` (`capacityNow`, `quoteDeployment`),
`tests/agent-api.test.ts`.
