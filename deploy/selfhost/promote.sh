#!/usr/bin/env bash
# Promote this standby (server B) to primary: restore the latest Litestream replica, check it, start the stack, print
# the DNS records to change. Refuses while there is any sign of the primary (server A) still running: two APIs would
# write two ledgers. A must be powered off, or its stack removed and its cron jobs disabled (README.md "Failover").
#   sudo ./promote.sh [--force]
# --force skips those checks and asks you to type PRIMARY_HOSTNAME: only when A is cut off for good.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

FORCE=0
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "unknown argument $a" >&2; exit 2 ;;
  esac
done
check_replica

SITE_DOMAIN="$(envval SITE_DOMAIN cloudana.io)"
APP_DOMAIN="$(envval APP_DOMAIN app.cloudana.io)"
API_DOMAIN="$(envval API_DOMAIN api.cloudana.io)"
RELAY_DOMAIN="$(envval RELAY_DOMAIN relay.cloudana.io)"
KEEPER_DOMAIN="$(envval KEEPER_DOMAIN keeper.cloudana.io)"
SITES_DOMAIN="$(envval SITES_DOMAIN cloudana.run)"
PRIMARY_IP="$(envval PRIMARY_IP)"
PRIMARY_HOSTNAME="$(envval PRIMARY_HOSTNAME)"
QUIET="$(envval REPLICA_QUIET_SECONDS 120)"

# 1. Signs of life from A, three rounds over ~30 s. Any HTTP answer (an error status or a bad certificate included)
# counts as alive; only no connection or a timeout counts as down. Asked at A's own address when PRIMARY_IP is set
# (DNS may already point here).
signs=()
probe_round() {
  local name code
  for name in "$API_DOMAIN" "$KEEPER_DOMAIN" "$RELAY_DOMAIN"; do
    local resolve=()
    [ -n "$PRIMARY_IP" ] && resolve=(--resolve "$name:443:$PRIMARY_IP")
    code="$(curl -ksS -o /dev/null -m 15 -w '%{http_code}' "${resolve[@]}" "https://$name/health" 2>/dev/null || true)"
    if [ -n "$code" ] && [ "$code" != 000 ]; then signs+=("https://$name/health answered HTTP $code"); fi
  done
  if [ -n "$PRIMARY_IP" ] && timeout 10 bash -c "exec 3<>/dev/tcp/$PRIMARY_IP/443" 2>/dev/null; then
    signs+=("$PRIMARY_IP:443 accepts connections")
  fi
}
for round in 1 2 3; do
  probe_round
  [ ${#signs[@]} -gt 0 ] && break
  [ "$round" -lt 3 ] && sleep 10
done

# 2. Is A still replicating? A replica written in the last REPLICA_QUIET_SECONDS means a writer is alive.
updated="$(replica_updated_at || true)"
if [ -z "$updated" ]; then
  signs+=("cannot read the replica's generations (litestream generations failed)")
elif [ $(( $(date +%s) - updated )) -lt "$QUIET" ]; then
  signs+=("the replica was written $(( $(date +%s) - updated )) s ago (less than REPLICA_QUIET_SECONDS=$QUIET)")
fi

if [ ${#signs[@]} -gt 0 ]; then
  printf 'Signs that the primary is still running:\n' >&2
  printf '  - %s\n' "${signs[@]}" >&2
  if [ "$FORCE" != 1 ]; then
    echo "REFUSED. Power A off, or on A: docker compose -f deploy/selfhost/compose.yaml down and remove its cron jobs." >&2
    exit 1
  fi
  [ -n "$PRIMARY_HOSTNAME" ] || die "--force needs PRIMARY_HOSTNAME in .env (the name you will be asked to type)"
  [ -t 0 ] || die "--force needs a terminal: you must type the primary's hostname"
  read -r -p "A must never come back. Type the primary's hostname ($PRIMARY_HOSTNAME) to continue: " typed
  [ "$typed" = "$PRIMARY_HOSTNAME" ] || die "not confirmed"
fi

# 3. Restore. A database already here is kept aside, never overwritten.
install -d -o 1000 -g 1000 "$DATA_DIR/api" "$DATA_DIR/api/artifacts" "$DATA_DIR/relay"
if [ -e "$DATA_DIR/api/cloudana.sqlite" ]; then
  aside="$DATA_DIR/api/before-promote-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$aside"
  mv "$DATA_DIR/api"/cloudana.sqlite* "$aside"/
  echo "kept the old database in $aside"
fi
"${COMPOSE[@]}" run --rm --no-deps -T litestream restore -config /etc/litestream.yml /data/cloudana.sqlite

# 4. Check before anything serves it (the images are built first: dbcheck runs the API image).
"${COMPOSE[@]}" build
"${COMPOSE[@]}" --profile tools run --rm -T dbcheck

# 5. Start and wait for the API.
"${COMPOSE[@]}" up -d
for i in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T api node -e "fetch('http://127.0.0.1:7002/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
    echo "API healthy after ${i}x5 s"; break
  fi
  [ "$i" = 60 ] && { echo "API not healthy after 5 min: docker compose logs api" >&2; exit 1; }
  sleep 5
done

# 6. DNS (IPv4 only for now: README.md "IPv6").
ip4="$(envval PUBLIC_IPV4)"
[ -n "$ip4" ] || ip4="$(ip -4 route get 9.9.9.9 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src") print $(i+1)}')"
cat <<TXT

Promoted. Change these records at the DNS provider of each zone (TTL 300); leave MX, TXT, SRV and the Microsoft 365
CNAMEs alone, and remove any AAAA records for these names. Check the address is this server's public one (detected
addresses are private behind NAT).
TXT
for name in "$SITE_DOMAIN." "$APP_DOMAIN." "$API_DOMAIN." "$RELAY_DOMAIN." "$KEEPER_DOMAIN." "*.$SITES_DOMAIN."; do
  printf '  %-28s A     %s\n' "$name" "${ip4:-<public IPv4 of this server>}"
done
cat <<TXT

Then: nodes reconnect on their own (they fetch a new relay ticket); watch https://$API_DOMAIN/v1/network nodesOnline.
Point LITESTREAM_REPLICA_URL at a target that is not this server and restart litestream (README.md "After a promotion").
TXT
