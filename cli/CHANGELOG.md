# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-22

### Added

- `--api` (and `CLOUDANA_API`) may list several origins, comma-separated, that fail over in order: a network error or a
  5xx moves the request to the next origin when it is safe to repeat (or the connection never opened); a 4xx never does.

### Breaking

- The API URL (`--api`, `CLOUDANA_API`, the saved config) must be https; plain http is accepted only for localhost /
  127.0.0.1 / [::1] (the key is in every request).

### Fixed

- `cloudana --version` prints the version (it was refused as an unknown option, exit 2). With `--json`: `{"version": …}`.
- `cloudana login --api` refuses a URL that later commands would refuse, instead of saving it.

## [0.1.0] - 2026-12-16

### Added

- First release: deploy a folder as a static site or any deployment from a spec, quote, list, get, wait, logs, labels,
  account, stop, start, seal secrets, and SSH to a workstation through the relay.
- `--json` (or `CLOUDANA_JSON=1`) for agents and scripts: one JSON document on stdout, stable exit codes.
- A fresh Idempotency-Key on every deploy, printed so a retry never creates twice; retries for 429/503 and for network
  errors on calls that are safe to repeat.
