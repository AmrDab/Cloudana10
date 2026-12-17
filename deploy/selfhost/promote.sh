#!/usr/bin/env bash
# Promote this standby (server B) to primary: restore the latest Litestream replica, check it, start the stack, print
# the DNS records to change. Refuses while the primary still answers /health: two running APIs would write two
# ledgers. --force only when the primary is cut off for good (powered off, network removed) and cannot come back.
#   sudo ./promote.sh [--force]
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

FORCE=0
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown argument $a" >&2; exit 2 ;;
  esac
done

SITE_DOMAIN="$(envval SITE_DOMAIN cloudana.io)"
APP_DOMAIN="$(envval APP_DOMAIN app.cloudana.io)"
API_DOMAIN="$(envval API_DOMAIN api.cloudana.io)"
RELAY_DOMAIN="$(envval RELAY_DOMAIN relay.cloudana.io)"
KEEPER_DOMAIN="$(envval KEEPER_DOMAIN keeper.cloudana.io)"
SITES_DOMAIN="$(envval SITES_DOMAIN cloudana.run)"
PRIMARY_IP="$(envval PRIMARY_IP)"

# 1. Is the primary still alive? Asked at its own address when PRIMARY_IP is set (DNS may already point here). Any
# HTTP answer, an error status included, means a process is still running there; only no connection or a timeout
# counts as down.
resolve=()
[ -n "$PRIMARY_IP" ] && resolve=(--resolve "$API_DOMAIN:443:$PRIMARY_IP")
code="$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "${resolve[@]}" "https://$API_DOMAIN/health" 2>/dev/null || true)"
if [ -n "$code" ] && [ "$code" != 000 ]; then
  if [ "$FORCE" != 1 ]; then
    echo "REFUSED: the primary still answers https://$API_DOMAIN/health${PRIMARY_IP:+ at $PRIMARY_IP} (HTTP $code)." >&2
    echo "Stop it first (on A: docker compose -f deploy/selfhost/compose.yaml down), or cut it off and use --force." >&2
    exit 1
  fi
  echo "WARNING: the primary answers, continuing because of --force. Make sure it can never come back." >&2
fi

# 2. Restore. A database already here is kept aside, never overwritten.
install -d -o 1000 -g 1000 "$DATA_DIR/api" "$DATA_DIR/api/artifacts" "$DATA_DIR/relay"
if [ -e "$DATA_DIR/api/cloudana.sqlite" ]; then
  aside="$DATA_DIR/api/before-promote-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$aside"
  mv "$DATA_DIR/api"/cloudana.sqlite* "$aside"/
  echo "kept the old database in $aside"
fi
"${COMPOSE[@]}" run --rm --no-deps litestream restore -config /etc/litestream.yml /data/cloudana.sqlite

# 3. Check before anything serves it.
"${COMPOSE[@]}" run --rm --no-deps -v "$HERE/scripts:/scripts:ro" --entrypoint node api \
  /scripts/db-check.mjs /data/cloudana.sqlite /app/client/api/schema.sql

# 4. Start and wait for the API.
"${COMPOSE[@]}" up -d --build
for i in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T api node -e "fetch('http://127.0.0.1:7002/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
    echo "API healthy after ${i}x5 s"; break
  fi
  [ "$i" = 60 ] && { echo "API not healthy after 5 min: docker compose logs api" >&2; exit 1; }
  sleep 5
done

# 5. DNS.
ip4="$(envval PUBLIC_IPV4)"
ip6="$(envval PUBLIC_IPV6)"
[ -n "$ip4" ] || ip4="$(ip -4 route get 9.9.9.9 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src") print $(i+1)}')"
[ -n "$ip6" ] || ip6="$(ip -6 route get 2620:fe::fe 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src") print $(i+1)}')"
cat <<TXT

Promoted. Change these records at the DNS provider of each zone (TTL 300); leave MX, TXT, SRV and the Microsoft 365
CNAMEs alone. Check that the addresses are this server's public ones (detected: behind NAT they are not).
TXT
for name in "$SITE_DOMAIN." "$APP_DOMAIN." "$API_DOMAIN." "$RELAY_DOMAIN." "$KEEPER_DOMAIN." "*.$SITES_DOMAIN."; do
  [ -n "$ip4" ] && printf '  %-28s A     %s\n' "$name" "$ip4"
  [ -n "$ip6" ] && printf '  %-28s AAAA  %s\n' "$name" "$ip6"
done
cat <<TXT

Then: nodes reconnect on their own (they fetch a new relay ticket); watch https://$API_DOMAIN/v1/network nodesOnline.
Point LITESTREAM_REPLICA_URL at a target that is not this server and restart litestream (README.md "After a promotion").
TXT
