# Cloudana Python SDK

The official Python client for the [Cloudana API](https://api.cloudana.io): deploy static sites, containers,
endpoints and machines on the Cloudana network, wait for them, read their logs, stop them, and check spend webhooks.
Cloudana is infrastructure: it runs your workloads and never runs, picks or brands an AI model. To serve a model,
deploy your own image.

- Python ≥ 3.10, standard library only (`urllib`, `json`, `hmac`, `hashlib`): no runtime dependencies.
- Synchronous, typed (`py.typed`, TypedDicts in `cloudana.types`).
- Install: `pip install cloudana`.

## Get an API key

The account owner creates keys while signed in with their wallet (console Keys page, or `POST /v1/keys`) and hands one
to you. Never ask for a wallet private key. For deploying you need the `read` and `deployments` scopes (`jobs` for
compute jobs). **For an agent, ask for a key with its own monthly cap** (`monthlyCapUsd` at creation): spend of the
deployments it creates then stops at that cap, whatever the rest of the account does, and only the owner can lift it.

```sh
export CLOUDANA_API_KEY=cld_sk_...
```

## Quickstart

```python
from cloudana import Cloudana

cld = Cloudana()  # api_key defaults to the CLOUDANA_API_KEY environment variable

body = {
    "name": "hello",
    "kind": "container",
    "spec": {"image": "nginxinc/nginx-unprivileged:1.27", "ports": [{"container": 8080}], "cpu": 500, "memMb": 512, "storageMb": 1024},
}

quote = cld.deployments.quote(body)  # price and checks; nothing held
d = cld.deployments.create(body)  # holds the first hour
w = cld.deployments.wait(d["id"], for_="running", timeout_sec=600)
print(f"running at {w['deployment']['url']}" if w["reached"] else f"not yet: {w['outcome']}")
cld.deployments.stop(d["id"])
```

Full examples: [`examples/deploy_container.py`](examples/deploy_container.py) (quote, create, wait, print the URL,
stop) and [`examples/verify_webhook.py`](examples/verify_webhook.py) (an HTTP receiver that checks signatures).

## API

`Cloudana(api_key=None, *, base_url="https://api.cloudana.io", max_retries=2, max_retry_after=60, timeout=90)`

`base_url` may list several origins (a list or a comma-separated string): a network error or a 5xx sends the request
to the next one (a POST only with an idempotency key, unless the connection never opened) and the client stays on the
origin that answered; a 4xx is never sent elsewhere. https only; plain http just for localhost.

| Method | Route |
|---|---|
| `account.get()` | `GET /v1/account` — balance and held credits (µCLD) |
| `account.spend_cap()` | `GET /v1/account/spend-cap` |
| `account.charges(limit=None, offset=None)` | `GET /v1/account/charges` — hosting bills and job fees, newest first |
| `network.get()` | `GET /v1/network` — nodes, regions, prices (public) |
| `templates.list()` | `GET /v1/templates` (public) |
| `deployments.quote(body)` | `POST /v1/quote` |
| `deployments.create(body, idempotency_key=None)` | `POST /v1/deployments` |
| `deployments.get(id)` | `GET /v1/deployments/{id}` |
| `deployments.list(labels=None)` | `GET /v1/deployments?label=k=v...` |
| `deployments.wait(id, for_="running", timeout_sec=300)` | `GET /v1/deployments/{id}/wait`, looped |
| `deployments.logs(id, tail=None)` | `GET /v1/deployments/{id}/logs` |
| `deployments.stop(id, purge=False)` | `DELETE /v1/deployments/{id}` |
| `deployments.start(id, idempotency_key=None)` | `POST /v1/deployments/{id}/start` |
| `deployments.set_labels(id, labels)` | `PUT /v1/deployments/{id}/labels` |
| `deployments.create_endpoint_key(id, name)` | `POST /v1/deployments/{id}/keys` |
| `jobs.create(body, idempotency_key=None)` / `jobs.get(id)` | `POST /v1/jobs` / `GET /v1/jobs/{id}` |
| `jobs.cancel(id)` | `POST /v1/jobs/{id}/cancel` — only before a node starts the work; 409 after |
| `request(method, path, body=None, query=None, idempotency_key=None)` | any other route, e.g. `request("GET", "/v1/jobs")` |
| `webhooks.verify(secret, signature_header, raw_body, tolerance_sec=300)` | spend webhook signatures |

`account.charges` and `jobs.cancel` need `cloudana` 0.2.0 or later.

Methods return the API's JSON answer as a dict without the envelope's `status: "success"`. Keys are the API's own
(camelCase, e.g. `priceUcldPerHour`). The complete API is in [`llms-full.txt`](https://api.cloudana.io/llms-full.txt)
and the OpenAPI document at `https://api.cloudana.io/v1/doc`.

### Retrying a create safely

`deployments.create`, `deployments.start` and `jobs.create` hold credits, so each always sends an `Idempotency-Key`: a
new UUID unless you pass one. The key comes back as `result["idempotencyKey"]` (and on a raised error as
`e.idempotency_key`). Calling again with the same key and the same body returns the first answer
(`result["idempotentReplayed"]` is True) and creates or holds nothing twice. Keys are kept 24 hours.

```python
r = cld.deployments.create(body, idempotency_key="web-v1")
```

### Waiting

`deployments.wait` uses the server-side wait (at most 60 s per request) in a loop until the deployment reaches `for_`
(`"running"`, `"stopped"` or `"deleted"`), ends in a state that will not get there (`outcome` `"terminal"`, e.g.
`failed`), or `timeout_sec` passes (`outcome` `"timeout"`, not an exception).

### Errors and retries

Failures raise `CloudanaError` with `status`, `code` (the API's: `validation_failed`, `unauthorized`, `forbidden`,
`not_found`, `conflict`, `unprocessable`, `rate_limited`, ...), `message`, `details`, `retry_after` (seconds) and
`request_id`. With no answer, `status` is 0 and `code` is `network_error` or `timeout`. Redirects are never
followed (a followed redirect could carry the key to another host): a 3xx raises code `unexpected_redirect`.

The client retries (up to `max_retries`, default 2):

- 429 and 503, waiting `Retry-After` when the API sends one (a wait longer than `max_retry_after`, default 60, is
  not waited out: the error is raised with `retry_after` set);
- 409 "still in progress" for a request with an Idempotency-Key;
- network errors, timeouts and 500/502/504 only when a repeat cannot double anything: GET, PUT, DELETE, or a POST
  with an Idempotency-Key.

4xx answers are never retried. A 422 `unprocessable` means credits or a spend cap are short: tell the account owner.

### Webhooks

The owner can register one https webhook (wallet session) that hears `spend_cap.80`, `spend_cap.100`,
`key_cap.80`, `key_cap.100` and `deployment.stopped`. Check each delivery against the raw body:

```python
from cloudana import webhooks

ok = webhooks.verify(secret, headers.get("Cloudana-Signature"), raw_body)
```

It checks HMAC-SHA256 over `"<t>.<body>"` in constant time and refuses a timestamp more than `tolerance_sec`
(default 300) away from now.

## Develop

```sh
python -m unittest discover -s tests -v   # urllib mocked; no network
mypy                                       # strict, config in pyproject.toml
```

## License

Apache License 2.0, see [LICENSE](LICENSE).
