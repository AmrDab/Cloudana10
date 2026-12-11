# cloudana (CLI)

Deploy a folder as a static site on the Cloudana network, then list, inspect and stop deployments, start a
stopped workstation or machine again, and seal secrets for a deployment.

```sh
cd cli && npm install && npm run build      # → dist/cli/src/cli.js (node ≥ 20; @noble/* for sealing)
node dist/cli/src/cli.js login --key cld_sk_…        # key from the console: Keys → New key, scopes "read" and "deployments"
node dist/cli/src/cli.js deploy ./dist --name my-site
node dist/cli/src/cli.js list
node dist/cli/src/cli.js get <id>
node dist/cli/src/cli.js stop <id>
node dist/cli/src/cli.js start <id>                  # a stopped workstation or machine, again on its node (first hour held)
node dist/cli/src/cli.js start <id> --secret-env CODER_AGENT_TOKEN   # … with new sealed secrets for this run
node dist/cli/src/cli.js secrets set <id> --secret-env CODER_AGENT_TOKEN   # seal what its start waits for
node dist/cli/src/cli.js ssh <id>                    # SSH to a relayed workstation (Node ≥ 22; runs your ssh)
```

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
  2 MB decoded at most (the API's cap). `deploy` waits for the node to serve it and prints the `https://<id>.cloudana.run`
  URL; `--no-wait` returns after the API accepted it.
- The key is kept in `~/.cloudana/config.json` (mode 0600) or read from `CLOUDANA_API_KEY`; `CLOUDANA_API` or
  `--api` points at another API origin (local stack: `http://127.0.0.1:8791`).
- Exit codes: 0 ok · 1 the API or the folder refused (the message is the API's) · 2 usage.
- Containers, endpoints and jobs stay in the console for now; the responses this tool reads are hand-typed
  (`src/api.ts`) and will be generated from `GET /v1/doc` once the surface grows (ENGINEERING_BACKLOG B-22).
