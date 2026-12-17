# Cloudana node agent

```
npm install
npm start
```

Runs a Cloudana provider node: creates (or loads) a wallet key, detects your
hardware, benchmarks it, registers with the API, then loops — heartbeating
every 15 s, solving any assigned matmul jobs, and submitting proofs for CLD.
It acts only on instructions signed by the network's instruction key (see
"Signed instructions" below) and will not start without a pinned signer.

First run prints a bind link; open it and connect your payout wallet, then
the agent starts earning automatically. Ctrl-C prints session totals and
exits.

## Flags

- `--api <url>[,<url>…]` — API base URL, or an ordered comma-separated list
  (default `$CLOUDANA_API`, else `https://api.cloudana.io`); each must be https
  except for `127.0.0.1` / `localhost` (see "API and relay failover")
- `--name <name>` — key name, so multiple local nodes can run side by side
  (default `default`); key stored at `node-agent/.data/<name>.json`
- `--site <url>` — website base URL, used for the bind link (default
  `$CLOUDANA_SITE`, else `https://cloudana.io`)
- `--public-host <host>` — host/IP put in deployment endpoints
  (`http://<host>:<port>`); `auto` looks up your public IPv4 once at boot and
  falls back to `127.0.0.1` (default `$CLOUDANA_PUBLIC_HOST`, else `127.0.0.1`)
- `--ports <lo-hi>` — port range for hosted sites and containers (default
  `$CLOUDANA_PORTS`, else `42000-42100`)

## Environment

- `CLOUDANA_API` — API base URL, or an ordered comma-separated list, when `--api` is not given
- `CLOUDANA_INSTRUCTION_SIGNER` — overrides the pinned production signer
  (`DEFAULT_INSTRUCTION_SIGNER` in `src/instructions.ts`, shown by
  `GET /v1/nodes/instruction-key`); only needed against a local or test API.
  Takes a comma-separated list (`0xOld…,0xNew…`): an instruction signed by any
  of them is accepted, so a key rotation can pin both side by side. The agent
  exits if no valid signer is pinned or any entry is not an address.
- `CLOUDANA_FLEET_TOKEN` — datacenter fleet token (see below)
- `CLOUDANA_PUBLIC_HOST` — as `--public-host`
- `CLOUDANA_PORTS` — as `--ports`
- `CLOUDANA_ALLOW_CONTAINERS=1` — opt in to tenant containers / GPU workstations
  (fleet nodes only; needs Docker and the hardening self-check, see below)
- `CLOUDANA_IMAGE_ALLOWLIST` — comma-separated regexes of extra images this node
  may run besides the network's curated list
- `CLOUDANA_ANY_IMAGE=1` — run any image the network sends (announced as
  `any-image`; GPU endpoints bring their own image, so a GPU node needs this)
- `CLOUDANA_SITE` — as `--site`
- `CLOUDANA_AUTO_UPDATE=1` and `CLOUDANA_IMAGE_TAG_FILE` — automatic updates (set by the `cloudana-node` unit; see
  "Automatic updates")

## Signed instructions

Every heartbeat response that carries work (`assignment`, `deployments`) is
signed by the API: `sig = personal_sign(keccak256(canonicalJSON({ nodeAddress,
ts, nonce, body })))`. The agent verifies the signer against the pinned
address (or any address in the pinned list), requires `|ts − now| ≤ 60 s` and an unseen nonce, and otherwise
ignores the instruction (logged at most once a minute). A compromised DNS
entry, proxy or API cannot make this machine run anything.

Requests from the node carry `X-Node`, `X-Node-Timestamp`, `X-Nonce` (16 random
bytes) and `X-Node-Signature` over `"<METHOD> <path> <ts> <sha256(body)> <nonce>"`;
the API accepts each nonce once. If the machine's clock is off, the agent learns
the offset from the API's `Date` header and keeps going — only a bad signature is
fatal. The agent reports its version; the API refuses work below
`minAgentVersion` and the log says so.

**Usage report (1.13.0).** Once a minute the agent collects a small usage
report and the next heartbeat carries it (signed like the rest of the body) for
your dashboard: the 1-minute load average, CPU threads, used and total memory,
used and total disk under Docker's root (`docker info` → `DockerRootDir`,
default `/var/lib/docker`; the container image mounts it read-only), and, on a
node that runs containers, one `docker stats --no-stream` line per deployment:
its id, CPU % and memory in use. That is all: nothing is read from inside a
tenant's container (no processes, files, logs or traffic). A part that fails
(no Docker, say) is left out; the API keeps only deployments that are this
node's.

## Relay (no open ports)

When the API runs a relay, the agent keeps one outbound WebSocket to it
(`wss://relay.cloudana.io/connect`, opened with a single-use ticket from
`POST /v1/nodes/relay/ticket`) and visitors' requests for this node's
deployments arrive over that socket. The agent forwards each one to the
deployment on `127.0.0.1`, so a relay node needs **no open ports and no public
IP**: static sites listen on `127.0.0.1`, container and workstation web ports
are published as `-p 127.0.0.1:<port>:<container port>`, and `running` reports
carry no endpoint (a workstation reports the path of its web URL as `webPath`).
The agent announces the `relay` capability, pings every 30 s (reconnecting
with a jittered 1–30 s backoff and a fresh ticket when a pong is missing) and
sends `relay: true` on heartbeats while the socket is healthy.

If the API has no relay (the ticket request answers 404 or 503
`not_configured`), the agent re-announces without `relay` and runs in
**legacy mode**: everything below about public ports applies. It asks for a
ticket again every 5 min and switches over when the API gains a relay. A
deployment keeps the mode it started in until it stops, across agent restarts.

Workstation SSH is not relayed: its port stays public and, for relayed
workstations, is reported only when `--public-host` is a public IP; otherwise
the report says "SSH needs a node with a public IP".

**Host network.** Run in a container, the agent must share the host's network
(`docker run --network host`; the Kubernetes DaemonSet sets `hostNetwork`): it
reaches tenant containers on the host's `127.0.0.1`.

## API and relay failover (agents ≥ 1.21.0)

`CLOUDANA_API` / `--api` take an ordered list, e.g.
`CLOUDANA_API=https://api.cloudana.io,https://api2.example`. Requests go to the
current URL; a network error, a 30 s timeout or a 5xx answer moves on to the
next URL in order, and the agent sticks with whichever answered. A 4xx is an
answer and never fails over, except 401, 403 or 404 from any URL but the first:
that URL counts as failing (it may be stale or someone else's), the rest are
tried and the next request starts from the first URL again. Only a 401 from the
first URL is fatal. While on a fallback URL the agent tries the first URL again
every 10 min. One request spends at most 45 s across all URLs. Each attempt is
signed afresh (new timestamp and single-use nonce).

The agent reads `GET /v1/network` at boot and every 15 min. When the answer
comes from the first configured URL and carries
`endpoints: { api: [...], relay: [...] }`, the API URLs (https origins without a
path, stored lowercased) are appended after the configured ones (configured URLs
always come first; at most 8 in all) and the wss relay URLs are kept as extra
relay URLs, always after the ticket's. Anything else (http, ws, a path on an API
URL, credentials, an answer from any other URL) is ignored. Learned endpoints
live in memory only; a newer answer replaces them.

Relay: the ticket answer's `urls` (ordered; each must be wss, or ws to this
machine) is used when present, else its `url`, else
`wss://relay.cloudana.io/connect`, followed by the learned relay URLs. A failed
connect or an unexpected close moves to the next URL with a fresh ticket
(tickets are single-use), after the usual 1–30 s backoff; the agent then stays
on the URL that works. While on a fallback relay URL it tries the first one
again every 10 min, at the next reconnect or by closing the socket once no
stream is open. Legacy mode is unchanged.

## Hosting and containers

Every node announces `matmul` and `hosting` (static sites). `container` (and
`gpu`) are announced only when `CLOUDANA_ALLOW_CONTAINERS=1` is set, `docker
info` answers within 3 s **and** the hardening self-check passes; the network
places containers only on fleet nodes anyway. Home nodes do compute + static
hosting. Deployments arrive on the heartbeat:

- **static** — files are written to `.data/sites/<id>/` (paths with `..` or an
  absolute prefix are rejected) and served by a built-in HTTP server on a free
  port from the range: `/` → `index.html`, correct MIME types, no directory
  listings, a 404 page (`404.html` if the site ships one), `Cache-Control:
  public, max-age=60`, `X-Content-Type-Options: nosniff`.
- **container** — `docker run -d --name cld-<id> --restart unless-stopped
  --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=512
  --memory <memMb>m --memory-swap <memMb>m --storage-opt size=<storageMb>m
  --network cld-tenant --cpus <cpu/1000>
  --user <spec.user|1000:1000> -p <hostport>:<port> -e … <image> [command…]`
  (a `user` of uid 0 is refused; on a `sandbox` node `--runtime=runsc` is added,
  see "gVisor sandbox" below, and a non-GPU container without `user` runs as the
  image's own user, often root inside the sandbox, with only `IMAGE_USER_CAPS`
  added back: CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL — what nginx,
  postgres and most official images need to start),
  one free host port per container port (every port is tracked, so two
  containers never collide). Stop is `docker rm -f cld-<id>`.
  A spec with `gpu.count` gets `--gpus "device=<i>,…" --shm-size=1g` (explicit
  indices reserved like a workstation's, of the requested tier — standard, large or h100,
  shared/gpu-tier.ts — so a mixed node never hands an H100 to a standard request); a spec with `health` is reported
  `running` only once `GET http://127.0.0.1:<port><health.path>` answers 2xx/3xx
  (polled every 3 s for `health.startupGraceSec`, default 600 s). If it exits or
  the grace runs out, the report is `failed` with the last 100 lines of
  `docker logs` as `logs`. That is how **GPU endpoint replicas** arrive
  (docs/V4_ENDPOINTS_CONTRACT.md): relayed containers with `gpu` + `health`.

**Container hardening** (`CLOUDANA_ALLOW_CONTAINERS=1`). At boot the agent
first requires **Docker ≥ 28** (`docker version`): older engines let LAN hosts
reach ports published on `127.0.0.1`, which is how relayed containers are
published. It then checks that Docker's storage driver can enforce the per-container disk
cap (`--storage-opt size=`): **overlay2 on xfs mounted with project quotas**
(`pquota`/`prjquota` in the Docker root's mount options), or **btrfs** / **zfs**.
overlay2 on ext4 (the Ubuntu default) and Docker Desktop cannot cap a tenant's
writable layer, so the node refuses containers and says why; reformat
`/var/lib/docker` as xfs with `-o pquota` or use btrfs/zfs. It then
creates the user-defined bridge `cld-tenant` (inter-container communication
off — an existing network with icc on is refused) and installs iptables `DROP`
rules from its subnet to `10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` (cloud metadata) and
`100.64.0.0/10`, and from its subnet to TCP ports **25, 465 and 587** on any
destination (`-p tcp --dport <port>`: outbound mail, so tenants cannot send spam
from your IP), in `DOCKER-USER` (forwarded traffic), plus a `DROP` of new
connections from its subnet to this host (`INPUT -s <subnet> -m conntrack !
--ctstate ESTABLISHED,RELATED -j DROP`: replies to connections the host opened,
such as the relay forwarding to a container, still pass; the older rule without
the conntrack match is deleted).
Rules already present are only checked, so an operator may pre-install them;
if they are missing and cannot be installed (no root / `NET_ADMIN`, Docker
Desktop without iptables) the node refuses containers and logs why. The same
network and rule checks run again right before every container start (check
only, nothing installed): a flushed firewall or recreated network refuses the
start with `node cannot serve:` so the API places it elsewhere. Tenant env
keys `NVIDIA_*` and `CUDA_VISIBLE_DEVICES` are always stripped and
`NVIDIA_VISIBLE_DEVICES` is set to exactly the GPUs allocated (or `none`), so
a tenant cannot ask for `all`. Images must be on the network's curated list
(the API sends `imageAllowed`) or match `CLOUDANA_IMAGE_ALLOWLIST`; anything
else fails before Docker is called.

With containers on, the node also announces **`egress-v2`**: every egress rule
above, the mail ports included, was installed or found at boot, and each is
checked again before every start (docs/TRUST_TIERS.md §4).

**gVisor sandbox (`sandbox`, agents ≥ 1.10.0).** gVisor (`runsc`) puts a
user-space kernel between a tenant and your kernel, so an escape needs a gVisor
bug *and* a host bug (docs/TRUST_TIERS.md §5). At boot the agent asks Docker
which runtimes it has (`docker info --format '{{json .Runtimes}}'`). If `runsc`
is registered, every non-GPU container and workstation runs with
`--runtime=runsc` (all the flags above still apply) and the node announces
`sandbox`; before each such start it checks that `runsc` is still registered and
refuses the start (`node cannot serve:`) if not — it never falls back to the
default runtime. Without `runsc` nothing changes: containers run as before and
`sandbox` is not announced. The check is the registration only (no test
container is started, the agent has no image of its own to use); a broken
`runsc` makes the start fail, it never runs unsandboxed.

**GPU containers and GPU workstations are not sandboxed**, also on a `sandbox`
node: they keep Docker's default (NVIDIA) runtime. gVisor reaches GPUs only
through `nvproxy`, which must be configured in the Docker daemon's runtime
arguments and supports a subset of driver versions and CUDA calls, so
inference images would fail in ways the agent cannot check. `sandbox` therefore
means exactly: every container this agent starts that has no GPU runs under
gVisor. The network must not treat a GPU deployment on a `sandbox` node as
sandboxed.

Install gVisor on Ubuntu (gvisor.dev's apt repository), then register it with
Docker and restart the agent:

```
sudo apt-get update && sudo apt-get install -y apt-transport-https ca-certificates curl gnupg
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install                # adds "runsc" to /etc/docker/daemon.json
sudo systemctl restart docker
docker info --format '{{json .Runtimes}}'          # lists "runsc"
docker run --rm --runtime=runsc alpine dmesg       # first line: "Starting gVisor..."
```

The boot log then says `sandbox: gVisor (runsc) found` and the capabilities
include `sandbox`.
Sandboxed containers get a read-only `/etc/resolv.conf` with public resolvers
(1.1.1.1, 9.9.9.9; agents ≥ 1.12.1): Docker's own resolver on the tenant network does not
answer under gVisor. The agent writes it to `<CLOUDANA_VOLUME_DIR>/resolv.conf` at boot, so a
containerized agent needs that directory shared with the host (the `:rshared` mount below).

**Encrypted volumes and machines (`encrypted-volumes`, agents ≥ 1.12.0).**
Machines (Ubuntu boxes over SSH, docs/WORKSTATIONS.md §11) keep their `/root`
on a LUKS2-encrypted volume and run only on nodes that announce both `sandbox`
and `encrypted-volumes`. Set `CLOUDANA_ENCRYPTED_VOLUMES=1` (volumes live in
`CLOUDANA_VOLUME_DIR`, default `/var/lib/cloudana/volumes`); the agent must be
root and have `cryptsetup` and `mkfs.ext4` (`apt-get install cryptsetup-bin
e2fsprogs`; the agent image has both). At boot it formats, mounts, reopens and
erases a 64 MiB scratch volume; only if that works does it announce the
capability, otherwise it logs `encrypted volumes refused: <why>`. Each volume's
key comes sealed to this node on the start instruction, goes to cryptsetup on
stdin and is never written; stop closes the volume, purge (or the keep period)
erases its keyslots and deletes the file.

**Resume and reboots (1.14.0).** A `start` for a workstation whose volume is
kept (the owner started it again, `POST /v1/deployments/{id}/start`) takes it
out of `.data/volumes.json` first, reopens the existing image with the same key
and starts the container; if that start fails (a wrong key, say) the volume is
left as it was and kept as before. After a reboot an encrypted volume is closed
(the key was only ever in the kernel): at boot the agent removes such a
workstation's container, keeps the file (at least a day) and reports `failed`
with `volume locked: node restarted`; the API re-sends the start with the key on
the next heartbeat and the volume is reopened.

In a container the agent additionally needs `--privileged` (loop and
device-mapper devices) and the volume directory at the same path with shared
propagation, so the host's Docker daemon sees the mounts:
`-v /var/lib/cloudana/volumes:/var/lib/cloudana/volumes:rshared`.

A machine gets back, inside gVisor only, the capabilities its sshd and root
need (`MACHINE_CAPS` in `src/workstation.ts`: SETUID, SETGID, SYS_CHROOT,
CHOWN, FOWNER, DAC_OVERRIDE, AUDIT_WRITE); every
other flag above stays, no-new-privileges included. The agent refuses to start
the machine image anywhere else.

If the API refuses the node's `running` report (for example the endpoint is not
on the host the node announced), the agent tears the deployment down and
reports `failed` with the prefix `node cannot serve:`, so the network re-queues
it on another node instead of leaving it stuck.

In legacy mode the endpoint reported is `http://<public-host>:<first port>`. Running
deployments are recorded in `.data/deployments.json`; on restart the agent
re-serves static sites (same port when free), checks containers with
`docker ps`, and re-reports their status.

**Firewall.** Mining, heartbeats and the relay are outbound-only, so a relay
node needs no open ports at all. In legacy mode hosting is different: visitors
connect *to* your node, so the port range must be reachable — allow it in your firewall and forward it on
your router (or set `--public-host` to a host that routes to the node). Until
then the network's probes fail and the deployment shows as unreachable.

**Sealed secrets.** Secret env vars are encrypted in the browser to this
node's public key (ECIES over secp256k1 → HKDF-SHA256 → XChaCha20-Poly1305,
`shared/sealed.ts`) before they leave the user's machine, and bound to the
deployment they belong to (the deployment id is the AEAD associated data,
format v2). The API stores and forwards only ciphertext; only this node's
private key (`.data/<name>.json`) can open it, only for the deployment it was
sealed for, and any tampering or a payload moved to another deployment makes
decryption fail. Agents from 1.5.0 refuse the old unbound (v1) payloads. They
are decrypted in memory just before `docker run` — note they are then visible
to anyone with Docker access on this machine (e.g. `docker inspect`). When the
start carries `secretKeys` (signed; a workstation whose template declares
`secretEnv`, such as `coder-workspace`), agents from 1.16.0 take only those
keys from the payload and drop the rest (their names are logged, never their
values), so a sealed payload cannot override plain env such as
`CODER_AGENT_URL`. Without `secretKeys`, every key is used, as before.

## Logs (agents ≥ 1.6.0)

The owner's console (or `GET /v1/deployments/{id}/logs`) can ask for a container's last lines. The request reaches
the agent through its relay socket as the reserved deployment id `agent` (`src/ops.ts`, a loopback-only server the
relay client forwards to, like storage checks) and is answered from `docker logs --tail N` for a deployment this
agent runs; anything else is 404. Nothing is written to disk and nothing is sent unasked. Direct (public-IP) nodes
have no relay socket and therefore serve no logs.

## Egress log (agents ≥ 1.15.0)

So an abuse report about this machine's IP can be traced to one tenant deployment (docs/ABUSE.md §1), a container node
records every new outbound connection its tenant containers open (`src/egress-log.ts`): `conntrack -E -e NEW` on the
host (the image ships `conntrack`; the agent runs with `--network host --privileged`), kept to sources in the
`cld-tenant` subnet, the source IP mapped to the deployment through `docker network inspect cld-tenant`. One JSON line
per connection — `{ t, dep, proto, dst, dport }` — in `.data/egress/YYYY-MM-DD.jsonl` (the persisted volume): no
content, no byte counts, no inbound traffic. Kept 30 days and at most 200 MB (oldest day deleted first). Nothing is
sent unasked: the API's signed heartbeat key `egress` asks for a time window (optionally a destination IP and port) and
the agent posts at most 500 matches to `POST /v1/nodes/egress-result`. Without a usable `conntrack` (or with containers
off) the boot log says why and the node does not announce `egress-log`; a conntrack stream that ends is restarted.

## Automatic updates (agents ≥ 1.16.0)

A node installed with `deploy/install-ubuntu.sh` or `deploy/multipass-cloud-init.yaml` updates its agent by itself
(`src/auto-update.ts`):

- **When.** The agent announces `auto-update` only when `CLOUDANA_AUTO_UPDATE=1` and the file named by
  `CLOUDANA_IMAGE_TAG_FILE` (`/etc/cloudana/agent-tag`, mounted from the host by the unit) is a writable file. The API
  then adds `agentUpdate: { version }` to the **signed** heartbeat body, only while the node runs an older agent than
  `RECOMMENDED_AGENT_VERSION`. The agent acts only on a verified body, never on a version at or below its own, and never
  on anything that is not `x.y.z`. At the next heartbeat where no deployment start, stop or purge is in flight, no
  status report is waiting, no egress query is being answered and no job is running, it writes the version to the tag
  file, logs one line (`auto-update: 1.16.0 → 1.17.0 …`) and exits with code 0. It tries each version at most once an
  hour (remembered in `.data/auto-update.json`, which survives the restart). Containers keep running across the restart,
  as for any agent restart.
- **Restart.** systemd restarts the unit (`Restart=always`). Before each start, `cloudana-agent-image prepare` (written
  by the installer to `/usr/local/sbin`) pulls `ghcr.io/amrdab/cloudana-node-agent:<tag>` and tags it
  `cloudana-node-agent:current`, which the unit runs (`--pull never`). 10 minutes after a start, if the agent still
  runs, its tag is recorded in `/etc/cloudana/agent-tag.good`.
- **Rollback.** If the pull fails, the unit runs the last tag that worked (`agent-tag.good`), or a local copy, or the
  installer's default. If a new tag starts 3 times without staying up 10 minutes, the unit goes back to the last tag
  that worked. The old agent is then offered the new version again, at most once an hour: a bad release costs at most
  3 failed starts an hour, and the node keeps running the old agent in between.
- **Opt out.** Put `CLOUDANA_AUTO_UPDATE=0` in `/etc/cloudana/fleet.env` (`cloudana-set-token` replaces only the
  token line, so it stays when the token changes) and `systemctl restart cloudana-node`. The node then stays on the tag in `/etc/cloudana/agent-tag`; edit it
  to move by hand. Running the installer again writes its own version there unless the node already runs a newer one.
- **Pinning the network's version (owner).** `RECOMMENDED_AGENT_VERSION` in `client/api/wrangler.toml` `[vars]` is the
  version offered; deploy the API to change it (no agent build needed). Raise it only after that image is published;
  lowering it never downgrades a node; remove it to offer nothing. It is separate from `MIN_AGENT_VERSION`, the floor
  below which nodes get no work.
- Nodes installed before 1.16.0 have neither the helper nor the tag file: run the installer once more to switch them
  over. It keeps `/etc/cloudana/fleet.env` (token and settings), the Docker loop file and running containers' data,
  replaces the unit, writes `/etc/cloudana/agent-tag` and restarts the agent. For the Multipass home node:

  ```
  # 1. console: Provide → Nodes → Drain the node, wait for its deployments to move
  # 2. on the PC:
  multipass shell cloudana-node
  # 3. inside the VM:
  curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/install-ubuntu.sh | sudo bash
  cat /etc/cloudana/agent-tag                       # 1.16.0
  docker logs --since 5m cloudana-node 2>&1 | grep -E 'capabilities|fleet'   # capabilities include auto-update
  # 4. console: Undrain. Ten minutes later /etc/cloudana/agent-tag.good holds 1.16.0.
  ```

## GPU workstations

Nodes announce `gpu` when Docker answers **and** `nvidia-smi
--query-gpu=name,memory.total --format=csv,noheader` succeeds within 3 s with at
least one GPU (the names and vRAM also go into the manifest). The boot log
shows it: `capabilities: matmul, hosting, container, gpu`. Requirements on the
host: the NVIDIA driver and the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/)
(`nvidia-ctk runtime configure --runtime=docker`, then restart Docker), so that
`docker run --gpus all … nvidia-smi` works. Without either, no `gpu` is
announced and the node never receives GPU workstations.

A `kind: "workstation"` deployment runs:

```
docker volume create cld-<id>          # or reuse it if it exists
docker run -d --name cld-<id> --restart unless-stopped --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit=512 --memory <memMb>m --memory-swap <memMb>m --network cld-tenant --cpus <cpu/1000> --shm-size=1g \
  [--user <spec.user>] [--gpus "device=<i>,<j>"] -v cld-<id>:<workdir> -p <hostport>:<webport> [-p <hostport>:<sshPort|22>] \
  -e NVIDIA_VISIBLE_DEVICES=<i>,<j>|none -e … <image> [command…]
```

- **`--gpus`** — the agent hands out explicit device indices (lowest free
  first) and passes `--gpus "device=0,1"`, never `count=N` (Docker would give
  every workstation GPU 0). Indices are saved per workstation in
  `.data/deployments.json` (`gpus`), released on stop / purge / failed start,
  and on boot re-read from `docker inspect` (`HostConfig.DeviceRequests`) so a
  stale record cannot block a GPU. A start that needs more GPUs than are free
  fails with "not enough free GPUs"; on a node without GPUs, "this node has no
  usable GPU". CPU workstations (`gpu.count` 0) get no `--gpus`.
- **Volumes** — `cld-<id>` is mounted at the template's `workdir` (default
  `/workspace`). Stop (including preemption) removes the container and keeps the
  volume for `volume.keepDays` (0–30; 30 when unknown); it is listed in
  `.data/volumes.json` as `{ "id", "keepUntil" }` (ms epoch). Housekeeping on
  boot and hourly runs `docker volume rm cld-<id>` after `keepUntil`. A new
  `start` for the same id reuses the volume and cancels its removal. An
  `action: "purge"` command removes container and volume at once. The volume
  size is not enforced by Docker's default `local` driver.
- **SSH** — `access.ssh.publicKey` (`ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp* <base64>
  [comment]`, single line) is passed as both `PUBLIC_KEY` and `SSH_PUBLIC_KEY`
  (the linuxserver/openssh-server and vast/runpod convention); the image's
  sshd port (template `sshPort`, default 22) is mapped to a free host port and
  reported as `sshEndpoint: "<public-host>:<port>"` (relayed workstations: only
  when the public host is a public IP). Images without sshd only offer web access.
- **Web token** — if the template names a `tokenEnv` (`JUPYTER_TOKEN`,
  `PASSWORD`…), the agent generates a 24-byte base64url token and sets it. If
  the app accepts the token in the URL (template `tokenQuery`; Jupyter's
  `token` by default) the endpoint carries it (`http://host:port/?token=…`);
  otherwise the endpoint is plain and the token is reported as `webToken`.
  Relayed workstations report the same path and query as `webPath`
  (`/?token=…`, `/lab`, `/`) instead of an endpoint.

**Security.** The agent never logs tokens, SSH keys or env values. Tokens
travel only inside the signed status report, and are also stored in
`.data/deployments.json` (next to the node key) so a restart can re-report
them. As with containers, anyone with Docker access on the host can read them
(`docker inspect`).

## Datacenter fleet

Create a fleet in the Cloudana app (or `POST /v1/fleets`) and copy its token —
it is shown once. A node started with the token joins your wallet immediately:
no bind link, it logs `Joined fleet <id> — earnings go to <payout>`. Revoking
the fleet stops new nodes joining and unbinds every node of the fleet (their
deployments are re-queued elsewhere); `POST /v1/fleets/{id}/nodes/{address}/evict`
does the same for one node.

Docker (build from the repo root, or pull the signed image
`ghcr.io/amrdab/cloudana-node-agent:<version>` built by
`.github/workflows/build-node-agent.yml`; the key persists in the `cloudana-key` volume):

```
docker build -f node-agent/Dockerfile -t cloudana-node-agent .
docker run -d --restart unless-stopped -e CLOUDANA_FLEET_TOKEN=cft_... -e CLOUDANA_INSTRUCTION_SIGNER=0x... \
  -e CLOUDANA_PUBLIC_HOST=auto --network host -v cloudana-key:/app/dist/node-agent/.data cloudana-node-agent
```

`--network host` is required (see "Relay"); with it, legacy-mode sites listen on
the host's port range directly, so no `-p` is needed.

Containers on a fleet node additionally need Docker ≥ 28 on the host,
`-e CLOUDANA_ALLOW_CONTAINERS=1`,
`-v /var/run/docker.sock:/var/run/docker.sock`, `-v /var/lib/docker:/var/lib/docker:ro,rslave`
(so the boot check can read the Docker root's mount options), `--user root --cap-add NET_ADMIN`
(for the iptables rules) and, for GPUs, `--gpus all` so nvidia-smi can see them.

Ubuntu 24.04 server (bare metal or VPS), one command: Docker on an xfs + pquota loop file, gVisor, cryptsetup and
the agent as the `cloudana-node` systemd unit (`deploy/install-ubuntu.sh`; options at the top of the file). Then
paste the fleet token on the server itself:

```
curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/install-ubuntu.sh | sudo bash
sudo cloudana-set-token
```

A Windows or Mac PC runs the same thing in an Ubuntu VM: `deploy/multipass-cloud-init.yaml`.

Kubernetes (one agent per machine; edit the image in the manifest first):

```
kubectl create namespace cloudana
kubectl -n cloudana create secret generic cloudana-fleet --from-literal=CLOUDANA_FLEET_TOKEN=cft_...
kubectl apply -f node-agent/deploy/kubernetes-daemonset.yaml
```

## Selftest

`npm run selftest` — offline: signs and verifies a sample request; seals and
opens a secret (and checks tampering / a wrong key fail); serves a sample static
site on a free port, checks MIME, headers and path-traversal blocking, restarts
and resumes it, then stops it; builds workstation `docker run` argv (GPU/no-GPU,
SSH mapping, token env, env-key validation, hostile image/command/env kept as
single argv elements, `--runtime=runsc` on non-GPU starts of a `sandbox` node
only) and checks volume keep/purge bookkeeping; runs the hardening self-check
and pre-start check against a fake docker/iptables (range and mail-port rules,
`runsc` detection, refusals when a rule or the runtime is missing); drives the relay
client against a local hub (the `ws` package viem installs) and a local upstream:
ticket/legacy handling, forwarding, flow control, batching, cancel, every error
code and reconnect, plus relay-mode listeners and reports; checks API and relay
URL failover and learned endpoints; parses conntrack events and attributes,
writes, rotates, caps and searches the egress log — no Docker or GPU
needed.
