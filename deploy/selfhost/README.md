# Cloudana self-hosted (no Cloudflare)

**Status:** Packaging only; production still runs on Cloudflare (PR #202, milestones CF1–CF5).

Runbook for running every Cloudana service on our own servers. Plan and reasons: the migration plan of 2026-12-16
("Cloudana without Cloudflare"). Two servers at two providers: **A** is the primary and serves everything. **B** is the
standby: it holds the database replica and an artifacts copy, and becomes primary with `promote.sh`.

```
           DNS (not Cloudflare)
                  |
 server A: caddy :80/:443 ── api :7002 (SQLite, one writer) ── litestream ──> S3 bucket (TLS), or B over WireGuard
                     │       relay :8788 (+ :8790 internal)   gateway :8789   keeper :8790
                     └─ site + console (dist/public)
                                             artifacts-sync.sh (rsync, cron) ──> server B
```

| File | What it is |
|---|---|
| `compose.yaml` | caddy, api, relay, gateway, keeper, litestream |
| `Caddyfile` | TLS (ACME DNS-01, wildcard), `client/public/_redirects` ported, reverse proxy with WebSockets |
| `caddy/Dockerfile` | Caddy built with xcaddy and one DNS provider module |
| `litestream.yml` | continuous copy of the API's SQLite |
| `.env.example` | every setting by name (no values); secrets live in root-only files |
| `promote.sh` | standby B → primary |
| `backup-drill.sh` | restore the latest replica into a temp dir and check it |
| `artifacts-sync.sh` | rsync of the artifacts to B (cron) |
| `geoip-update.sh` | monthly DB-IP Lite City + ASN download (cron) |
| `egress-firewall.sh` | limits what the API container can reach (relay, DNS, public internet) |
| `split-secrets.sh` | one secrets file into per-service files |
| `replica-age-check.sh` | alerts when the database replica falls behind (cron) |
| `scripts/db-check.mjs` | integrity, schema tables, row counts (compose tool service `dbcheck`) |

Images: `client/api/Dockerfile.node`, `relay/Dockerfile.node`, `gateway/Dockerfile.node`, `keeper/Dockerfile.node`
(all `node:22-slim`, non-root `node` user, uid 1000).

## 1. Provision a fresh Ubuntu server (A and B alike)

Ubuntu 24.04 LTS, 4+ vCPU, 8+ GB RAM, 80+ GB SSD, a provider that filters DDoS at its edge (Hetzner, OVH).

```sh
# as root, after logging in with an SSH key
apt update && apt -y full-upgrade && apt -y install unattended-upgrades ufw git rsync sqlite3 curl
dpkg-reconfigure -plow unattended-upgrades
adduser --disabled-password --gecos "" ops && usermod -aG sudo ops
install -d -m 700 -o ops -g ops /home/ops/.ssh && cp ~/.ssh/authorized_keys /home/ops/.ssh/ && chown ops: /home/ops/.ssh/authorized_keys
# SSH: keys only, no root login
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/; s/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh
```

Docker Engine with the compose plugin, from Docker's apt repository (docs.docker.com/engine/install/ubuntu, the
"Install using the apt repository" steps), then `docker compose version` (v2.24 or newer: `compose.yaml` uses
`env_file` with `required`).

```sh
git clone https://github.com/AmrDab/Cloudana10.git /opt/cloudana
```

### Firewall: only 80/443 and SSH

```sh
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp            # better: ufw allow from <admin-ip> to any port 22 proto tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp           # HTTP/3
ufw enable
```

Docker writes its own iptables rules and published ports skip ufw. Only `caddy` publishes ports (80, 443), which
are open anyway; every other service uses `expose` (the internal network only). Keep it that way. Add the same rules
in the provider's own firewall (Hetzner Cloud Firewall, OVH Edge Network Firewall) as a second layer that Docker cannot
bypass. On B, also allow SSH from A (rsync) and, with the SFTP replica, UDP 51820 from A (WireGuard).

**Outbound from the API.** The API calls user-supplied URLs (webhooks, probes). `egress-firewall.sh` lets the api
container (fixed at 172.30.80.20) open connections only to the relay's internal port (172.30.80.30:8790), DNS and
public addresses. It rejects the rest of the stack, private, link-local, CGNAT and cloud-metadata ranges (FORWARD via
`DOCKER-USER`), and the host itself: bridge gateway, public IPs, anything listening there (INPUT). The compose network
is IPv4 only. This is defence in depth on top of the API's own URL checks. Set `DNS_RESOLVERS` in `.env` to the
provider's resolver addresses (comma list) so the boot-time run does not depend on DHCP timing; the script falls back
to the host's resolv.conf. It must run before Docker starts any container:

```ini
# /etc/systemd/system/cloudana-egress.service
[Unit]
Description=Cloudana API egress firewall
After=network-pre.target ufw.service systemd-resolved.service
Before=docker.service
Wants=network-pre.target
[Service]
Type=oneshot
ExecStart=/opt/cloudana/deploy/selfhost/egress-firewall.sh
[Install]
WantedBy=multi-user.target
```
`systemctl daemon-reload && systemctl enable --now cloudana-egress`. If this unit fails, block Docker from starting
without it: `systemctl edit docker` and add `[Unit]` `Requires=cloudana-egress.service` `After=cloudana-egress.service`.
Re-running it is safe (the chains are rebuilt, the jumps added only when missing). It assumes Docker's iptables
backend (the default). Check once the stack runs:

```sh
sudo docker compose exec api node -e "fetch('http://keeper:8790/health').then(()=>console.log('OPEN: fix the rules'),()=>console.log('blocked: ok'))"
sudo docker compose exec api node -e "fetch('http://169.254.169.254/').then(()=>console.log('OPEN: fix the rules'),()=>console.log('blocked: ok'))"
sudo docker compose exec api node -e "fetch('https://example.com').then(r=>console.log('internet', r.status))"
```

### DDoS

Cloudflare absorbed floods in front of everything. Now: the provider's network-level filtering (included at
Hetzner/OVH) handles volumetric attacks. The API's own per-IP limits handle abuse at the application. Caddy holds the
TLS and HTTP connections. A sustained layer-7 flood against one server is not absorbed: then put that provider's
mitigation in front, or move DNS to B (`promote.sh` after stopping A). Tenant sites on `*.cloudana.run` share
the same ingress, so abuse reports for them arrive at this provider: answer them with the gateway logs.

## 2. Secrets (root-only, never in git, never printed)

All in `CLOUDANA_SECRETS_DIR` (default `/etc/cloudana`, mode 700, files 600, owner root). Each container gets
only its own file(s):

| File | Contents | Read by | Who makes it |
|---|---|---|---|
| `secrets.env` | every generated secret (source for the split; no container reads it) | none | `node scripts/selfhost/gen-secrets.mjs` on the server (Phase 0 of the plan); `node scripts/set-api-secrets.mjs --from-file` pushes the same values to the Worker |
| `api.env` | `INSTRUCTION_SIGNING_KEY JWT_SECRET STORAGE_KEK RELAY_TICKET_SECRET INTERNAL_API_KEY` (+ `STORAGE_KEK_OLD`, `JWT_SECRET_PREVIOUS*`, Stripe, Pinata when present) | api | `sudo ./split-secrets.sh` |
| `relay.env` | `RELAY_TICKET_SECRET INTERNAL_API_KEY` | relay | `sudo ./split-secrets.sh` |
| `internal.env` | `INTERNAL_API_KEY` | gateway, keeper | `sudo ./split-secrets.sh` |
| `keeper.env` | `POSTER_PRIVATE_KEY` (+ `VETOER_PRIVATE_KEY` on Base mainnet) | keeper | owner, by hand |
| `litestream.env` | `LITESTREAM_ACCESS_KEY_ID LITESTREAM_SECRET_ACCESS_KEY` (S3), or empty for SFTP | litestream | owner |
| `caddy.env` | `DNS_API_TOKEN` (deSEC token, or Hetzner DNS API token) | caddy | owner |
| `litestream/id_ed25519` | SSH key for the SFTP replica on B (dir 700 and key 600, owned by uid 1000) | litestream | `ssh-keygen -t ed25519 -N "" -f …` |
| `artifacts-sync/id_ed25519` | SSH key for rsync to B (root) | artifacts-sync.sh | `ssh-keygen` |

After generating or rotating: `sudo ./split-secrets.sh` (prints names only), then `sudo docker compose up -d`.

B needs the same `secrets.env` (then `split-secrets.sh` there) and `keeper.env` (copy over SSH, never through chat or mail). Write a file
without echoing its contents, e.g. `install -m 600 /dev/null /etc/cloudana/caddy.env && nano /etc/cloudana/caddy.env`.
Run compose as root (`sudo`), since it reads these files.

## 3. Configure

```sh
cd /opt/cloudana/deploy/selfhost
cp .env.example .env && nano .env
```

Uncomment and set at least `ACME_EMAIL`, `CADDY_DNS_PROVIDER` + `CADDY_DNS_MODULE`, `SITES_DOMAIN`,
`CHAIN_NETWORK`, `CHAIN_ID`, `CHAIN_RPC_URL`, `RPC_URL`, `SETTLEMENT_ADDRESS`, `RELAY_URL`, `API_URLS`,
`RELAY_URLS`, `LITESTREAM_REPLICA_URL`, and the economics values from `client/api/wrangler.toml [vars]` (the
Worker's production settings). Leave a name commented rather than empty.

DNS provider for the certificates (ACME DNS-01):

| Provider | `CADDY_DNS_PROVIDER` | `CADDY_DNS_MODULE` | `DNS_API_TOKEN` |
|---|---|---|---|
| deSEC (desec.io, free, recommended) | `desec` | `github.com/caddy-dns/desec` | token from desec.io → Token management |
| Hetzner DNS | `hetzner` | `github.com/caddy-dns/hetzner` | API token of the DNS console (check the module's README for the token type of the version built) |

Another provider: add a `(dns_<name>)` snippet to the `Caddyfile` using that module's syntax.

## 4. First start

```sh
# site and console (repository root; the bundle must point at the public API)
cd /opt/cloudana && npm ci --legacy-peer-deps && VITE_API_URL=https://api.cloudana.io npm run build

# data directories for uid 1000 (the images' node user)
install -d -o 1000 -g 1000 /var/lib/cloudana/api /var/lib/cloudana/api/artifacts /var/lib/cloudana/relay /var/lib/cloudana/geoip
# GeoIP (regions and ASN without Cloudflare): DB-IP Lite City + ASN, CC BY 4.0. Never in git. The attribution
# "IP geolocation by DB-IP" (linking https://db-ip.com) must appear on the site (footer or notices).
# .env: GEOIP_DB_PATH=/geoip/dbip-city-lite.mmdb,/geoip/dbip-asn-lite.mmdb
sudo /opt/cloudana/deploy/selfhost/geoip-update.sh

cd deploy/selfhost
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs -f caddy      # certificates for every name, via DNS-01
```

Check through Caddy before DNS points here (`--resolve` sends the request to this server):

```sh
for h in api.cloudana.io relay.cloudana.io keeper.cloudana.io cloudana.io; do
  curl -sS -o /dev/null -w "$h %{http_code}\n" --resolve "$h:443:127.0.0.1" "https://$h/health"
done
curl -sS -o /dev/null -w "%{http_code}\n" --resolve "x.cloudana.run:443:127.0.0.1" https://x.cloudana.run/
curl -sSI --resolve "cloudana.io:443:127.0.0.1" https://cloudana.io/app/provide.html?node=1   # 301 to /control/provide?node=1
```

Cron, `/etc/cron.d/cloudana-geoip` (DB-IP publishes at the start of each month):

```
0 4 3 * * root /opt/cloudana/deploy/selfhost/geoip-update.sh >> /var/log/cloudana-geoip.log 2>&1
```

Updates: `cd /opt/cloudana && git pull && cd deploy/selfhost && sudo docker compose up -d --build`
(rebuild the site first when `client/` changed).

## 5. Backups

**Database.** `litestream` copies every change of `/var/lib/cloudana/api/cloudana.sqlite` within a second to
`LITESTREAM_REPLICA_URL`, with a daily snapshot and 7 days of history:

- **Default: S3-compatible over TLS**, at a third provider so it survives losing A or B (Hetzner Object Storage,
  Backblaze B2, Wasabi; not Cloudflare R2). `LITESTREAM_REPLICA_URL=s3://<bucket>/cloudana`,
  `LITESTREAM_S3_ENDPOINT=https://…`, `LITESTREAM_S3_REGION`, keys (scoped to that bucket) in `litestream.env`. TLS
  authenticates the store; the scripts refuse an `http://` endpoint.
- **Alternative: SFTP to B, only over WireGuard.** Litestream 0.3.13 (pinned in `compose.yaml`) does not verify an
  SFTP server's host key, so the SFTP connection must run inside a WireGuard tunnel between A and B, whose keys
  authenticate B. Set up `wg0` on both (`apt install wireguard`, one peer each, e.g. A 10.77.0.1, B 10.77.0.2,
  `AllowedIPs` the peer's /32 only, UDP 51820 open between the two public IPs only). On B: a user `replica` with A's
  `litestream/id_ed25519.pub` in its `authorized_keys`, directory `/var/lib/cloudana-replica`, and sshd also listening
  on 10.77.0.2. Then `LITESTREAM_REPLICA_URL=sftp://replica@10.77.0.2:22/var/lib/cloudana-replica/cloudana`,
  `LITESTREAM_SFTP_KEY_PATH=/litestream-ssh/id_ed25519`. The scripts refuse an sftp host outside private ranges.

**Drill** (monthly, and after any change to `litestream.yml`; on a standby run `sudo docker compose build` once
first, the check uses the API image): `sudo ./backup-drill.sh` restores the latest
replica into a temp dir and prints integrity, missing tables and row counts. Compare the counts with the live database
(`sudo docker compose --profile tools run --rm dbcheck`: the API image without a network or fixed address, so it
runs next to the live api).

**Replica age.** `replica-age-check.sh` (cron every 5 min on the primary) fails and logs to syslog when the newest
replicated WAL segment is older than `REPLICA_MAX_AGE_MINUTES` (15); on success it pings `REPLICA_HEARTBEAT_URL`, a
dead-man's-switch check (e.g. a self-hosted Uptime Kuma push monitor or healthchecks.io) that alerts when pings stop:

```
*/5 * * * * root /opt/cloudana/deploy/selfhost/replica-age-check.sh >> /var/log/cloudana-replica.log 2>&1
```

**Artifacts.** `artifacts-sync.sh` rsyncs `/var/lib/cloudana/api/artifacts/` to B (`ARTIFACTS_SYNC_TARGET`,
e.g. `cloudana@<B>:/var/lib/cloudana/api/artifacts/`, so a promoted B already has them in place). Once:
`ssh-keyscan <B> >> /root/.ssh/known_hosts` (then compare the fingerprint with B's own `ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub`). Cron on A, `/etc/cron.d/cloudana-artifacts`:

```
*/15 * * * * root /opt/cloudana/deploy/selfhost/artifacts-sync.sh >> /var/log/cloudana-artifacts-sync.log 2>&1
```

## 6. Monitoring

- `scripts/monitor/check.mjs` (GitHub Actions `uptime.yml`, every 15 min) checks the API, the regions, and every URL
  in the repository variable `MONITOR_HEALTH_URLS`, e.g.
  `https://relay.cloudana.io/health,https://keeper.cloudana.io/health,https://<id>.cloudana.run/,https://<B>/health`.
  A failed run is the alert. The standby URL needs something answering on B (e.g. a one-line Caddy `respond /health 200`).
- `keeper.cloudana.io/health` returns status and counts only (503 when an epoch is stuck or the last pass raised an alert);
  the full body needs `x-internal-key`.
- Keeper alerts are log lines: `sudo docker compose logs keeper | grep KEEPER_ALERT`.
- Containers restart on their own (`restart: unless-stopped`; the api and keeper images have a HEALTHCHECK).

## 7. Cutover from Cloudflare (Phase 3 of the plan)

Rehearse everything once on A under staging names, then repeat it in an announced ~30 min window. A day before: TTL
300 on every record that will change.

1. **Maintenance on.** The Worker API goes read-only:
   ```sh
   KEY="$(sed -n 's/^INTERNAL_API_KEY=//p' /etc/cloudana/internal.env)"   # the same value as the Worker's (Phase 0)
   curl -fsS -X POST -H "x-internal-key: $KEY" -H "content-type: application/json" \
     -d '{"on":true}' https://api.cloudana.io/v1/admin/maintenance
   sleep 5   # the switch is cached for 5 s: wait before the final export
   ```
2. **D1 → SQLite.** From `client/api` on a machine with wrangler logged in:
   ```sh
   npx wrangler d1 export cloudana-db --remote --output cloudana-d1.sql
   scp cloudana-d1.sql ops@<A>:/tmp/
   ```
   On A, into an empty file with the API stopped (an API that already started would have created the schema):
   ```sh
   cd /opt/cloudana/deploy/selfhost && sudo docker compose stop api litestream keeper
   sudo mkdir -p /var/lib/cloudana/api/pre-import && sudo sh -c 'mv /var/lib/cloudana/api/cloudana.sqlite* /var/lib/cloudana/api/pre-import/ 2>/dev/null || true'
   sudo sqlite3 /var/lib/cloudana/api/cloudana.sqlite < /tmp/cloudana-d1.sql
   sudo sqlite3 /var/lib/cloudana/api/cloudana.sqlite "PRAGMA journal_mode=WAL; PRAGMA integrity_check;"
   sudo chown 1000:1000 /var/lib/cloudana/api/cloudana.sqlite*
   ```
3. **KV state that matters.** The deposit watcher's cursor lives in Cloudflare KV, not D1. Without it the
   watcher starts at the chain head and skips deposits made during the window:
   ```sh
   npx wrangler kv key get "deposit-watcher:cursor" --namespace-id 9b7d684cf36a4d7680b5c374d1228246 --remote
   # on A (key "deposit-watcher:cursor:8453" on mainnet):
   sudo sqlite3 /var/lib/cloudana/api/cloudana.sqlite "CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER); INSERT OR REPLACE INTO kv_store VALUES ('deposit-watcher:cursor','<block>',NULL);"
   ```
   Credits are de-duplicated by `processed_tx`, so a cursor a little behind is safe. The rest of KV is caches
   and rate-limit counters.
4. **R2 → disk.** `rclone` with an R2 remote (S3 provider Cloudflare, an R2 API token):
   `rclone sync r2:cloudana-artifacts /var/lib/cloudana/api/artifacts --checksum` then
   `chown -R 1000:1000 /var/lib/cloudana/api/artifacts`. Object keys become relative paths (the filesystem
   ArtifactStore in `client/api/src/lib/artifacts.ts`). Without rclone: `npx wrangler r2 object get` per key.
5. **Start and check.** `sudo docker compose up -d`, then `client/api/scripts/dev/e2e-v1.ts` against the server via
   `--resolve`, row counts (`dbcheck`) against the export, `GET /v1/network`.
6. **DNS.** Point `cloudana.io`, `app`, `api`, `relay`, `keeper` and `*.cloudana.run` at A (A records; remove AAAA
   records for these names, see "IPv6"; the records `promote.sh` prints are the same list). Nodes reconnect on their own: they fetch a new relay ticket from the API.
7. **Checks, then maintenance off on A** (same call with `{"on":false}` against A). Watch nodes online, a console
   sign-in, a deploy, SSH through `*.cloudana.run`, the next keeper pass (`keeper.cloudana.io/health`).
8. Keep the Cloudflare Workers deployed but in maintenance mode for 14 days, then delete them.

### Rollback

- **Before step 7** (nothing written on A): point DNS back at the Workers (restore the Cloudflare custom-domain and
  proxied records), turn maintenance off on the Worker. Nothing to copy back.
- **After writes on A:** maintenance on at A, export the SQLite (`sqlite3 cloudana.sqlite .dump > back.sql`, keep only
  `INSERT` statements), load it into D1 with `npx wrangler d1 execute cloudana-db --remote --file back.sql` after
  emptying the tables, copy new artifacts back with `rclone copy`, the deposit cursor back with `wrangler kv key put`,
  then DNS back and maintenance off on the Worker. Rehearse this too; it is slower than going forward.

## 8. Failover: promote B

When A is down and will stay down:

1. Make sure A cannot come back on its own. Every service has `restart: unless-stopped`, so a rebooted A (or a
   restarted Docker) brings the whole stack back, keeper included. Either power A off in the provider panel and keep it
   off (or remove its network), or, if you can still log in: `cd /opt/cloudana/deploy/selfhost && sudo docker compose
   down` (removes the containers: nothing restarts) and delete `/etc/cron.d/cloudana-*` (artifacts-sync would
   otherwise keep writing to B).
2. On B: `cd /opt/cloudana && git pull && cd deploy/selfhost && sudo ./promote.sh`. B has the same `.env` plus
   `PRIMARY_IP=<A's public IPv4>` and `PRIMARY_HOSTNAME=<A's hostname>`. It refuses while there is any sign of A:
   any HTTP answer from A's api, keeper or relay `/health` (three rounds over ~30 s, certificate errors count as
   answers), A's port 443 accepting connections, or a replica written in the last `REPLICA_QUIET_SECONDS` (120).
   `--force` skips that only after step 1, and asks you to type `PRIMARY_HOSTNAME`.
3. Change the DNS records it prints. Nodes, CLI and SDKs that list both API origins fail over by themselves.

### After a promotion

- B now replicates to `LITESTREAM_REPLICA_URL`. With the S3 default nothing changes (a new generation starts). If it
  pointed at B itself (SFTP over WireGuard), set it to a target that is not this server (the rebuilt A, or a bucket)
  and `sudo docker compose up -d litestream`. Install the `replica-age-check.sh` cron on B.
- Point `ARTIFACTS_SYNC_TARGET` at the new standby and install the cron there.
- Rebuild A as the new standby (sections 1 to 3, no `up`).

## 9. DNS and registrar off Cloudflare (Phase 4, owner)

1. **cloudana.io zone.** Create the zone at the new DNS provider (deSEC recommended; it is also the ACME DNS-01
   provider above). Add a second provider as secondary nameservers if it supports zone transfers.
   Copy **every** record exactly, above all Microsoft 365 mail: `MX` (`…mail.protection.outlook.com`), the SPF `TXT`
   (`v=spf1 include:spf.protection.outlook.com …`), `autodiscover` `CNAME`, the DKIM `selector1._domainkey` and
   `selector2._domainkey` `CNAME`s, `_dmarc` `TXT`, any `MS=` verification `TXT`, `SRV` records (`_sip`, `_sipfederationtls`)
   if present. Export them from the Cloudflare dashboard (DNS → Records → Export) and compare line by line.
   Records that were orange-cloud proxied become plain A records to server A (no AAAA yet, see "IPv6"). Then change the nameservers at the
   registrar. Send a test mail both ways afterwards and check the Microsoft 365 admin center's domain health.
2. **cloudana.run** is registered at Cloudflare Registrar, which only allows Cloudflare nameservers, so the domain
   must be **transferred** to another registrar (e.g. INWX, Gandi, Porkbun). Check the 60-day lock (no transfer
   within 60 days of registration or a previous transfer), unlock it and get the auth code in the Cloudflare dashboard,
   start the transfer at the new registrar, approve it. Recreate `*.cloudana.run` (A to A) at the new DNS
   provider **before** the transfer completes, so the nameserver change does not take sites down.
3. Check: `nslookup -type=NS cloudana.io` and `cloudana.run` show no Cloudflare nameservers; the Cloudflare dashboard
   shows zero requests for 14 days; then close the Cloudflare account.

## IPv6 (later)

The stack is IPv4 only for now: Caddy publishes 80/443 on IPv4 (`0.0.0.0`), the compose network has IPv6 off, and
`promote.sh` prints A records only. Publish no AAAA records for these names until IPv6 is enabled end to end: Caddy
listening on IPv6, a firewall (ufw and the provider's) with matching IPv6 rules, `egress-firewall.sh` extended with
ip6tables rules for the api container, and the API, relay and gateway checked with IPv6 client addresses.
