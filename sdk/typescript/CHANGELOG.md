# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - unreleased

### Added

- First release: a client for the Cloudana API with account, spend cap, charges, network, templates, deployments (quote,
  create, get, list by labels, wait, logs, stop, start, labels, endpoint keys) and jobs (create, get, cancel), plus a generic
  request method for every other route.
- Automatic Idempotency-Key on creates and starts, returned so callers can retry safely.
- Retries for 429/503 honouring Retry-After (bounded), and for network errors on calls that are safe to repeat.
- Spend webhook signature verification (HMAC-SHA256, constant time, timestamp tolerance).
