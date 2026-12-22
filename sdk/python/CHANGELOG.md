# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-22

### Added

- `account.charges(limit=None, offset=None)`: what the account was charged, newest first (hosting bills and job fees),
  with `Charge` and `ChargeList` types (`GET /v1/account/charges`).
- `jobs.cancel(id)`: withdraw a job no node has started yet; its hold is released (`POST /v1/jobs/{id}/cancel`, 409 once
  a node has it).
- `base_url` may list several origins (a list or a comma-separated string) that fail over in order: a network error or
  a 5xx moves the request to the next origin when it is safe to repeat (or the connection never opened); a 4xx never
  does. `base_urls` lists them; `base_url` is the origin in use.

### Breaking

- `base_url` must be https; plain http is accepted only for localhost / 127.0.0.1 / [::1] (the API key travels in every
  request).

## [0.1.0] - 2026-12-16

### Added

- First release: a client for the Cloudana API with account, spend cap, network, templates, deployments (quote,
  create, get, list by labels, wait, logs, stop, start, labels, endpoint keys) and jobs (create, get), plus a generic
  request method for every other route.
- Automatic Idempotency-Key on creates and starts, returned so callers can retry safely.
- Retries for 429/503 honouring Retry-After (bounded), and for network errors on calls that are safe to repeat.
- Spend webhook signature verification (HMAC-SHA256, constant time, timestamp tolerance).
