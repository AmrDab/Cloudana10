# Day one: the Computus R440, Cloudana's first data-center node

The plan for bringing the rented server onto the network the day Computus hands it over, written so nothing waits on
building. It uses only what is on `main`; nothing here deploys the API or the contracts.

**The server (from the order, 2026-12-10):** Dell R440, 2× Xeon Silver 4208 (16 cores, 32 threads), 32 GB RAM, 900 GB
disk, Ubuntu 24.04, root SSH with the key `cloudana-computus-1`, in Manassas, Virginia (region `us-east`).
**What we promised Computus:** tenants run sandboxed (gVisor), reached only through the relay; outbound mail ports
blocked; abuse reports answered within 2 business days at `abuse@afklabs.org`. No outbound gateway and no extra IPv4s
until after the pilot.

## 0. Before the hand-over (owner, any day now)

| ✔ | Step | Why |
|---|---|---|
| ☐ | `abuse@afklabs.org` receives mail: send a test from another address (docs/ABUSE.md "Set-up") | the 2-business-day promise to Computus |
| ☐ | On the laptop that answers abuse: `npx wrangler login` works and `CLOUDANA_INTERNAL_KEY` is at hand | `scripts/abuse/lookup.mjs` and `stop.mjs` need both |
| ☐ | Console → Provide → **Datacenter fleet** → create the fleet, set the payout wallet, copy the token (shown once; never paste it into a chat or email) | the server joins with it |
| ☐ | The API's `RECOMMENDED_AGENT_VERSION` is the agent the installer pins (1.17.1) and is deployed | automatic updates offer that version |
| ☐ | Ask Computus how to reach the server's console (iDRAC/IPMI or their remote hands) if SSH is lost | recovery without a ticket queue |

## 1. First login and the host (15 min)

```
ssh root@<server ip>            # the cloudana-computus-1 key
lsb_release -d; nproc; free -g; lsblk; df -h /
timedatectl                     # "System clock synchronized: yes" (the agent refuses instructions > 60 s off)
systemctl is-enabled unattended-upgrades   # "enabled": security updates install themselves; reboots are planned (§6)
ip -br addr                     # write the public IPv4/IPv6 down: abuse reports name them (docs/ABUSE.md §1)
```

Expect 32 threads, about 31 GB, Ubuntu 24.04. If the 900 GB is split across volumes, the installer puts Docker's
xfs file on `/` (half its free space, at least 40 GB); set `CLOUDANA_DOCKER_GB` if `/` is small.

Passwords off for SSH. Keep this session open and test from a second terminal before closing it:

```
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' \
  > /etc/ssh/sshd_config.d/10-cloudana.conf
sshd -t && systemctl reload ssh
```

## 2. Install (20 min)

```
curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/install-ubuntu.sh | CLOUDANA_FIREWALL=1 bash
```

`CLOUDANA_FIREWALL=1` denies all inbound traffic except SSH: the node needs no open ports (it dials out to the relay).
The installer ends with checks. Each must hold:

- `docker 28` or newer;
- driver `overlay2`, and the runtimes include `runsc`;
- `/var/lib/docker` is `xfs` with `prjquota` (per-container disk caps);
- the gVisor test container prints a kernel version (gVisor's own, e.g. `4.4.0`), not the host's.

Then, on the server only:

```
cloudana-set-token              # paste the fleet token; the agent starts
echo 'CLOUDANA_ANY_IMAGE=1' >> /etc/cloudana/fleet.env   # any public image on this verified node (docs/SERVICES.md)
systemctl restart cloudana-node
docker logs -f cloudana-node
```

The log must show `auto-update: on`, a `capabilities: …` line that includes `container`, `sandbox`, `egress-v2`,
`egress-log`, `encrypted-volumes`, `any-image` and `auto-update`, `Joined fleet <id> — earnings go to <payout
wallet>`, and `relay: connected to …`. A capability missing from that line names the check that failed a few
lines above it.

Then run the day-one check, which tests all of the above plus SSH, the firewall, the token file and, from a gVisor
container on the tenant network, that outbound mail and the metadata address are blocked while HTTPS works:

```
curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/check-node.sh | bash
```

It prints PASS / WARN / FAIL per line and ends `0 failed` on a good node. `agent-tag.good` shows a WARN for the first
10 minutes after a start; run it again after that. Every FAIL line says what to do.

## 3. Make it a verified us-east node (owner, 5 min)

```
curl -X POST  https://api.cloudana.io/v1/admin/fleets/<fleet id>/verified -H "x-internal-key: $CLOUDANA_INTERNAL_KEY"
curl -X POST  https://api.cloudana.io/v1/admin/fleets/<fleet id>/region   -H "x-internal-key: $CLOUDANA_INTERNAL_KEY" \
     -H 'content-type: application/json' -d '{"region":"us-east"}'
curl -s https://api.cloudana.io/v1/network     # regions: us-east with nodesOnline 1
```

Verified (docs/TRUST_TIERS.md §3) is what lets machines, containers and endpoints land on it; the region makes the
console's "US East · Virginia" choice place work here. For Coder workspaces, set `REGION = "us-east"` in the template
(docs/CODER.md).

## 4. Smoke tests from a user account (30 min, test credits)

| Test | Pass |
|---|---|
| A machine, size S, region us-east: `cloudana ssh`, write a file in `/root`, stop, start | file still there; `uname -r` is gVisor's |
| An any-image container, e.g. `docker.io/library/nginx:1.27`, region us-east | `https://<id>.cloudana.run` answers |
| A CPU endpoint from the "AI - CPU" templates with a small model | health check green, a request answers |
| Inside the machine: `timeout 6 bash -c '</dev/tcp/smtp.gmail.com/587'` and `curl -m5 http://169.254.169.254/` (the machine image has no `nc`) | both fail (mail ports and private ranges dropped)  `check-node.sh` already tests this from a bare container; this row repeats it inside a real customer machine |
| Inside the machine: `curl -sI https://example.com` | works (ordinary egress allowed) |
| Abuse trace: `CLOUDANA_INTERNAL_KEY=… node scripts/abuse/lookup.mjs --node <0x node> --at <now> --dst <example.com's IP>` | names the test machine under **Verified** |
| Abuse switch on your own test deployment: `node scripts/abuse/stop.mjs <id> "drill"`, then lift the suspension (`DELETE /v1/admin/accounts/{address}/suspend`) | everything of that wallet stops; the suspension lifts |

Delete the test deployments afterwards.

## 5. Abuse reports

Follow docs/ABUSE.md: acknowledge within 1 business day, act and answer within 2; CSAM, active malware or an attack in
progress is stopped first. Reports from Computus name the server's IP and a time; the egress log (§1 there) turns that
into a deployment. Keep a copy of every report and answer (docs/ABUSE.md §4).

## 6. Watching it

There is no paging yet. Until there is:

- An external uptime monitor on `https://api.cloudana.io/v1/network`, alerting when the response no longer contains
  the `us-east` region (any free keyword monitor works).
- Weekly on the server: `df -h / /var/lib/docker`, `docker logs --since 168h cloudana-node 2>&1 | grep -iE 'error|refus|fail' | tail`,
  `cat /etc/cloudana/agent-tag /etc/cloudana/agent-tag.good` (the two agree once an update has settled).
- Before a reboot or maintenance: drain the node in the console (Provide → Nodes → Drain, or
  `POST /v1/nodes/mine/<address>/drain`), wait for its deployments to move, reboot, then undrain.

## 7. Capacity

RAM runs out first. The node keeps 2 threads and 4 GB for itself, which leaves 28 GB: fourteen S machines (2 GB), seven M (4 GB) or three L (8 GB), at most 14 containers in all (docs/NODE_SLICING.md).
Disk is the Docker xfs file plus encrypted machine volumes in `/var/lib/cloudana/volumes` (20 GB each, kept up to 30
days after a stop).

## Not on day one

The outbound WireGuard gateway and extra IPv4s (Computus wants to agree on filtering, logging and tracing first), GPU
work (no GPU), and live settlement on Base (OWNER_RUNBOOK steps 3–6; until then usage is paid from test credits).
