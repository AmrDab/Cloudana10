# Coder workspaces on Cloudana

For a [Coder](https://coder.com) admin who wants workspaces to run on Cloudana machines. Cloudana does not bundle or
modify Coder. Your Coder deployment provisions Cloudana machines through the API, and each machine runs Coder's own
agent, which it downloads from your deployment.

## How it works
- The **`coder-workspace` template** is a Cloudana machine (an Ubuntu 24.04 box in a gVisor sandbox, with `/root` on
  an encrypted volume; docs/WORKSTATIONS.md §11) running machine image 1.1.0 or later in **Coder mode**:
  - the entrypoint downloads `<CODER_AGENT_URL>/bin/coder-linux-amd64` over HTTPS;
  - it runs `coder agent` as the user `cloudana`, whose home is `/root/cloudana` on the volume, and restarts it with
    backoff if it exits.
- The agent dials out to Coder, so nothing on the machine listens to the internet. Terminals, IDEs and port forwarding
  go through Coder's tunnel. `cloudana ssh <id>` still works as on any machine.
- **`CODER_AGENT_URL`** is plain env and required: the template refuses a spec without it.
- **`CODER_AGENT_TOKEN`** is a sealed secret:
  - the `cloudana` CLI seals it to the key of the node that holds the machine, bound to the deployment;
  - the API and its database only ever store ciphertext;
  - the agent token is never logged.
- **Coder issues a new agent token on every workspace build**, so each start must carry the new one. Checked in
  terraform-provider-coder: `agentAuthToken` makes a fresh UUID unless a prebuild is being claimed. `cloudana start <id>
  --secret-env CODER_AGENT_TOKEN` seals it and starts the stopped machine again on its node, so `/root` is kept.

| Coder | Cloudana |
|---|---|
| first start of a workspace | `POST /v1/deployments` (template `coder-workspace`), then `cloudana secrets set <id> --secret-env CODER_AGENT_TOKEN` |
| start | `cloudana start <id> --secret-env CODER_AGENT_TOKEN` (`POST /v1/deployments/{id}/start` with `sealedEnv`) |
| stop | `cloudana stop <id>` (`DELETE /v1/deployments/{id}`): the volume is kept for `keepDays` |
| delete | `DELETE /v1/deployments/{id}?purge=1`: the volume is wiped |

## Setup
1. In the Cloudana console, go to **Keys → New key** and create a key with the scopes **read** and **deployments**.
   Give it to your Coder provisioner as the environment variable `CLOUDANA_API_KEY`. Don't put it in the template: a
   destroy-time provisioner can't read Terraform variables, and env keeps the key out of the state.
2. Install on the provisioner: bash, curl, Node ≥ 20 and the CLI (`cd cli && npm ci && npm run build && npm link`).
   `cloudana` must be on `PATH`.
3. Add `cloudana.sh` and `main.tf` below to a Coder template, then create workspaces from it.

`cloudana.sh`:
```bash
#!/usr/bin/env bash
# cloudana.sh start|stop|delete <name>: called by main.tf. Needs CLOUDANA_API_KEY, curl, node and the cloudana CLI.
set -euo pipefail
api="${CLOUDANA_API:-https://api.cloudana.io}"
action="$1" name="$2"
# The newest deployment with this name (coder-<workspace id>: one per workspace). `cloudana list` is newest first.
id="$(cloudana list | awk -v n="$name" '$4 == n { print $1; exit }')"
auth() { printf 'Authorization: Bearer %s\n' "$CLOUDANA_API_KEY"; } # sent with -H @-: the key stays out of argv

case "$action" in
start)
  if [ -n "$id" ]; then
    # Start the stopped machine again with this build's token. A machine whose volume is gone gets replaced.
    if out="$(cloudana start "$id" --secret-env CODER_AGENT_TOKEN 2>&1)"; then echo "$out"; exit 0; fi
    echo "$out" >&2
    echo "$out" | grep -Eq 'no longer kept|purged|keepDays 0|never reached a node' || exit 1
  fi
  body="$(node -e '
    const e = process.env, [cpu, memMb] = { S: [1000, 2048], M: [2000, 4096], L: [4000, 8192] }[e.SIZE || "S"];
    console.log(JSON.stringify({ templateId: "coder-workspace", name: process.argv[1], kind: "workstation", spec: {
      image: "ghcr.io/amrdab/cloudana-machine:1.1.0", ports: [{ container: 22, protocol: "tcp" }], cpu, memMb,
      storageMb: 10240, gpu: { count: 0 }, tier: "on-demand", maxHours: 720,
      access: { ssh: { publicKey: e.SSH_PUBLIC_KEY } }, volume: { sizeGb: Number(e.VOLUME_GB || 20), keepDays: 30 },
      env: { CODER_AGENT_URL: e.CODER_AGENT_URL }, workdir: "/root", sshPort: 22,
      ...(e.REGION && { placement: { region: e.REGION } }) } }));' "$name")"
  id="$(auth | curl -fsS -X POST "$api/v1/deployments" -H @- -H 'Content-Type: application/json' -d "$body" |
    node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).id))')"
  cloudana secrets set "$id" --secret-env CODER_AGENT_TOKEN # waits for a node, seals, sends
  ;;
stop) if [ -n "$id" ]; then cloudana stop "$id"; fi ;;
delete) if [ -n "$id" ]; then auth | curl -fsS -X DELETE "$api/v1/deployments/$id?purge=1" -H @- >/dev/null; fi ;;
*) echo "usage: cloudana.sh start|stop|delete <name>" >&2; exit 2 ;;
esac
```

`main.tf`:
```hcl
terraform {
  required_providers {
    coder = { source = "coder/coder" }
    tls   = { source = "hashicorp/tls" }
  }
}

data "coder_workspace" "me" {}

data "coder_parameter" "size" {
  name    = "size"
  default = "S"
  option {
    name  = "S · 1 vCPU, 2 GB"
    value = "S"
  }
  option {
    name  = "M · 2 vCPU, 4 GB"
    value = "M"
  }
  option {
    name  = "L · 4 vCPU, 8 GB"
    value = "L"
  }
}

resource "coder_agent" "main" {
  os   = "linux"
  arch = "amd64"
  auth = "token"
}

# A machine needs an SSH key; Coder reaches the box through its agent, so this one is never used to log in.
resource "tls_private_key" "ssh" {
  algorithm = "ED25519"
}

locals {
  name   = "coder-${data.coder_workspace.me.id}"
  script = "${path.module}/cloudana.sh"
}

# Lives as long as the workspace: deleting the workspace purges the machine and its volume.
resource "terraform_data" "home" {
  input = { name = local.name, script = local.script }
  provisioner "local-exec" {
    when    = destroy
    command = "bash '${self.input.script}' delete '${self.input.name}'"
  }
}

# Exists while the workspace runs: start creates or starts the machine, stop stops it (volume kept).
resource "terraform_data" "machine" {
  count      = data.coder_workspace.me.start_count
  depends_on = [terraform_data.home]
  input      = { name = local.name, script = local.script }
  provisioner "local-exec" {
    command = "bash '${self.input.script}' start '${self.input.name}'"
    environment = {
      CODER_AGENT_TOKEN = coder_agent.main.token
      CODER_AGENT_URL   = data.coder_workspace.me.access_url
      SSH_PUBLIC_KEY    = tls_private_key.ssh.public_key_openssh
      SIZE              = data.coder_parameter.size.value
      # REGION = "us-east" # once the US East node is live (docs/REGIONS.md)
    }
  }
  provisioner "local-exec" {
    when    = destroy
    command = "bash '${self.input.script}' stop '${self.input.name}'"
  }
}
```

## Prices
A Coder workspace costs the same as a machine (docs/PRICES_USD.md "Machines"). These figures use the default rates and
a 20 GB volume, while it runs:

| Size | Per hour | Per month (730 h) |
|---|---|---|
| S · 1 vCPU, 2 GB | $0.0154 | $11.24 |
| M · 2 vCPU, 4 GB | $0.0278 | $20.29 |
| L · 4 vCPU, 8 GB | $0.0526 | $38.40 |

A stopped workspace pays only for its kept volume: $0.001/h per 10 GB, so 20 GB is $1.46 a month. During the beta,
usage is paid from the balance, which free test credits fill.

## Limits (today)
- **CPU only, amd64.** No GPUs on machines.
- **Region.** Machines go to any verified node that can take them (`sandbox`, `encrypted-volumes`, relay). Set
  `REGION = "us-east"` once the data-center node in Virginia is live.
- **One run is at most `maxHours` (720 h = 30 days)**, and then the machine stops. A stopped volume is kept for
  `keepDays` (at most 30) and then erased; the script then makes a new machine with an empty home.
- **Only the volume is encrypted and kept**: `/root` and cloudana's home `/root/cloudana`. Packages installed with apt
  live in the container's layer and are gone after a stop. Put setup in the Coder agent's `startup_script`.
- **The key is powerful.** Anyone holding the `deployments` key can stop, start and purge these machines, and start one
  with their own sealed token. Nodes on agent 1.16.0 or later take only `CODER_AGENT_TOKEN` from the sealed payload, so
  a sealed `CODER_AGENT_URL` cannot point the agent at another Coder deployment; on an older agent it still can. Keep
  the key only on the provisioner.
- The node operator (a verified fleet) can see a container's environment, the token included, as with every sealed
  secret. A token is only good for its build: the next start issues a new one.

## Verified and unverified
- **Verified in Cloudana's CI and tests:**
  - Coder mode in the machine image (images/machine/smoke-test.sh, runc and gVisor, with a stand-in agent);
  - the template, sealed secrets and `sealedEnv` on start (client/api tests/machines.test.ts);
  - the CLI's sealing (cli/tests/secrets.test.ts).
- **Checked against Coder's source:**
  - the agent download path and `CODER_AGENT_AUTH` / `CODER_AGENT_URL` (provisionersdk/scripts/bootstrap_linux.sh);
  - `CODER_AGENT_TOKEN` as env (the docker example template);
  - a new token per build (terraform-provider-coder `provider/agent.go`);
  - `access_url` and `start_count` (the `coder_workspace` data source docs).
- **Unverified:**
  - `main.tf` and `cloudana.sh` have not been run against a real Coder deployment;
  - it is not known which tools Coder's provisioner image ships (bash, curl, node);
  - it is assumed that Coder attaches the agent to `terraform_data.machine` because that resource uses the agent's
    token.
