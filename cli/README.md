# cloudana (CLI)

Deploy a folder as a static site, or a container, endpoint or machine from a spec, on the Cloudana network; then
list, wait for, label, read the logs of and stop deployments, start a stopped workstation or machine again, and seal
secrets for a deployment. Every command speaks JSON for agents and scripts (`--json`).

```sh
cd cli && npm install && npm run build      # → dist/cli/src/cli.js (node ≥ 20; @noble/* for sealing)
node dist/cli/src/cli.js login --key cld_sk_…        # key from the console: Keys → New key, scopes "read" and "deployments"
node dist/cli/src/cli.js deploy ./dist --name my-site
node dist/cli/src/cli.js deploy --spec web.json --label env=prod   # any kind: the body of POST /v1/deployments
node dist/cli/src/cli.js quote web.json                # what that create would hold, and whether it would go through
node dist/cli/src/cli.js list [--label env=prod]
node dist/cli/src/cli.js get <id>
node dist/cli/src/cli.js wait <id> --for running --timeout 600
node dist/cli/src/cli.js logs <id> --tail 200
node dist/cli/src/cli.js labels <id> env=prod team=ml  # replace them all; without pairs: show them; --clear: remove
node dist/cli/src/cli.js account                       # balance, held credits, monthly spend cap
node dist/cli/src/cli.js stop <id>
node dist/cli/src/cli.js start <id>                  # a stopped workstation or machine, again on its node (first hour held)
node dist/cli/src/cli.js start <id> --secret-env CODER_AGENT_TOKEN   # … with new sealed secrets for this run
node dist/cli/src/cli.js secrets set <id> --secret-env CODER_AGENT_TOKEN   # seal what its start waits for
node dist/cli/src/cli.js ssh <id>                    # SSH to a relayed workstation (Node ≥ 22; runs your ssh)
```

- `deploy --spec <file|->` sends the file (or stdin) as the body of `POST /v1/deployments` (`{ "name", "kind", "spec",
  "templateId"?, "labels"? }`, docs in `client/public/llms-full.txt` §5); `--name` and `--label k=v` (repeatable)
  override it. `quote` takes the same body and flags. Both `deploy` forms send an `Idempotency-Key`: a fresh UUID, or
  `--idempotency-key <key>`; it is printed in the result and in errors, so a retry with it never creates or holds twice.
- `deploy` waits for the deployment to run (`GET /v1/deployments/{id}/wait`, up to `--timeout`, default 120 s) and
  prints its `https://<id>.cloudana.run` URL; `--no-wait` returns after the API accepted it. `wait` loops the server's
  60 s wait up to `--timeout` (default 300 s) for `--for running|stopped|deleted` (default running).
- `ssh <id>` runs the local `ssh` with this CLI as its ProxyCommand (`-l <user>`, extra ssh options after `--`);
  `--print` prints the plain line instead: `ssh -o 'ProxyCommand=cloudana ssh --proxy %h' root@<id>.cloudana.run`.
  `ssh --proxy <host>` is that ProxyCommand: it pipes stdin/stdout through `wss://<host>/_cld/ssh` and the relay to the
  workstation's sshd (docs/WORKSTATIONS.md §9). SSH stays end to end; the key needs the `read` and `deployments` scopes.
  The key is only ever sent to `<deployment id>.<sites domain>` (`cloudana.run`, or `CLOUDANA_SITES_DOMAIN` /
  `sitesDomain` in the config for another stack); any other host is refused before a connection opens.

- `secrets set` and `start --secret K=V` / `--secret-env K` seal the values here, with `shared/sealed.ts` (v2, bound to
  the deployment), to the key of the node that holds it, after checking that key derives to that node's address; the
  API only stores ciphertext. `--secret-env K` reads K from the environment, so the value is in neither the command line
  nor the shell history. Keys outside the template's `secretEnv` are refused. `secrets set` waits up to 5 minutes for a
  node while the deployment is queued. Coder workspaces use both (docs/CODER.md).
- A static site is every file in the folder (paths relative, forward slashes), `index.html` at the root required,
  2 MB decoded at most (the API's cap).
- The key is kept in `~/.cloudana/config.json` (mode 0600) or read from `CLOUDANA_API_KEY`; `CLOUDANA_API` or
  `--api` points at another API origin (local stack: `http://127.0.0.1:8791`). A comma list
  (`https://api.a.example,https://api.b.example`) is tried in order: a network error or a 5xx moves to the next origin
  (writes only when safe to repeat), and the CLI stays on the one that answered. https only, plain http for localhost.
- The responses this tool reads are hand-typed (`src/api.ts`) and will be generated from `GET /v1/doc` once the
  surface grows (ENGINEERING_BACKLOG B-22).

## For agents and scripts

- `--json` on any command (or `CLOUDANA_JSON=1` in the environment): stdout carries exactly one JSON document, the
  API's data without the envelope's `status` (`list` → `{ "deployments": […] }`, `get` → `{ "deployment", "events" }`,
  `deploy` → the create answer plus `idempotencyKey` and, once it runs, `deployment`; `account` → `GET /v1/account`
  plus `spendCap`). Progress and retry notices go to stderr. `ssh` works with `--json` only as `--print`
  (`{ "command" }`); `ssh --proxy` never prints JSON (its stdout is the SSH channel).
- A failure prints `{ "error": { "code", "message", "status"?, "details"?, "idempotencyKey"? } }` on stdout and exits
  non-zero. `code` and `status` are the API's when it answered (`details` too); the CLI's own codes include `usage`,
  `no_api_key`, `network_error`, `bad_response`, `timeout` and `terminal` (a wait that ran out or ended: `details`
  holds `{ outcome, deployment }`), and `error` for a local failure such as a folder without `index.html`.
- `--quiet` (`-q`) drops progress messages. `--yes` (`-y`) and `--json` never wait on the terminal: reading
  `--spec -` / `quote -` from a terminal is then a usage error, and `ssh --yes` runs ssh with `BatchMode=yes`.
- Retries: 429 and 503 are tried again after the API's `Retry-After` (at most 60 s, at most 3 tries in all); a request
  that got no answer is sent again only when it is a read or a create with an `Idempotency-Key` (whose 409 "still in
  progress" is retried the same way).

| Exit code | Meaning |
|---|---|
| 0 | ok |
| 1 | error: the API refused (400, 409, 5xx…), the network failed, or the input (folder, spec file) is wrong |
| 2 | usage: unknown command or flag, missing argument |
| 3 | auth: 401 or 403 from the API, or no API key |
| 4 | not found (404) |
| 5 | insufficient credits or spend cap, or an Idempotency-Key reused with another body (422) |
| 6 | rate limited (429 after retries) |
| 7 | timed out: `wait`, or `deploy` still not running after `--timeout` |

```sh
export CLOUDANA_API_KEY=cld_sk_…   # from the owner
cloudana quote web.json --json | jq '.holdUcld <= .balanceUcld and .spendCap.allowed'
out=$(cloudana deploy --spec web.json --label env=ci --no-wait --json) || {
  echo "$out" | jq .error   # a retry with --idempotency-key "$(echo "$out" | jq -r .error.idempotencyKey)" creates nothing twice
  exit 1
}
id=$(echo "$out" | jq -r .id)
res=$(cloudana wait "$id" --timeout 600 --json); code=$?
[ "$code" -eq 7 ] && echo "still starting"
echo "$res" | jq -r '.deployment.url // .error.message'
cloudana logs "$id" --tail 50
cloudana stop "$id" --json
```

## Package

`npm pack` builds (`prepack`) and packs `dist/` (the CLI and `shared/sealed.js`), the README and the repository's
Apache-2.0 LICENSE; `prepublishOnly` runs the type-check and the tests. Published on npm as `cloudana`: `npm install -g cloudana`.
