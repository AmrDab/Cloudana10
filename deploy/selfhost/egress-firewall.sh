#!/usr/bin/env bash
# Defence in depth for outbound calls the API makes for users (webhooks, endpoint probes). The api container (fixed
# address in compose.yaml) may open new connections only to:
#   - the relay's internal port (relay:8790)
#   - DNS (port 53) on the host's configured resolvers only (DNS_RESOLVERS in .env, else read from
#     /run/systemd/resolve/resolv.conf or /etc/resolv.conf; these are the servers Docker's resolver forwards to)
#   - public internet addresses
# Everything else is rejected: the rest of the stack, private / link-local / CGNAT / metadata ranges (FORWARD, via
# DOCKER-USER, which Docker never flushes), and the host itself, its bridge gateway and public addresses included
# (INPUT). Replies on connections others opened to the API (Caddy, gateway, keeper) pass. The compose network has
# IPv6 disabled, so there is no IPv6 path to cover. Idempotent. Runs at boot before Docker starts any container
# (systemd unit in README.md "Firewall"); it creates DOCKER-USER itself when Docker has not yet.
#   sudo ./egress-firewall.sh
set -euo pipefail
API_IP=172.30.80.20
RELAY_IP=172.30.80.30
STACK_NET=172.30.80.0/24
FWD=CLOUDANA-API-FWD
IN=CLOUDANA-API-IN

env_file="$(dirname "$0")/.env"
resolvers="$( [ -f "$env_file" ] && sed -n 's/^DNS_RESOLVERS=//p' "$env_file" | tail -n 1 || true)"
if [ -z "$resolvers" ]; then
  conf=/etc/resolv.conf
  [ -f /run/systemd/resolve/resolv.conf ] && conf=/run/systemd/resolve/resolv.conf
  resolvers="$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ && $2 !~ /^127\./ { print $2 }' "$conf" | paste -sd, -)"
fi
[ -n "$resolvers" ] || { echo "no IPv4 DNS resolver found: set DNS_RESOLVERS in deploy/selfhost/.env" >&2; exit 1; }

# Traffic between containers on the same bridge reaches iptables only with br_netfilter on.
modprobe br_netfilter 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-iptables=1

reset_chain() { iptables -N "$1" 2>/dev/null || iptables -F "$1"; }
allow_dns() {
  local chain="$1" r list
  IFS=, read -ra list <<< "$resolvers"
  for r in "${list[@]}"; do
    iptables -A "$chain" -d "$r" -p udp --dport 53 -j RETURN
    iptables -A "$chain" -d "$r" -p tcp --dport 53 -j RETURN
  done
}

# FORWARD (container -> other containers, other hosts)
reset_chain "$FWD"
iptables -A "$FWD" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A "$FWD" -d "$RELAY_IP" -p tcp --dport 8790 -j RETURN
allow_dns "$FWD"
iptables -A "$FWD" -d "$STACK_NET" -j REJECT --reject-with icmp-admin-prohibited
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4; do
  iptables -A "$FWD" -d "$net" -j REJECT --reject-with icmp-admin-prohibited
done
iptables -N DOCKER-USER 2>/dev/null || true
iptables -C DOCKER-USER -s "$API_IP" -j "$FWD" 2>/dev/null || iptables -I DOCKER-USER -s "$API_IP" -j "$FWD"

# INPUT (container -> this host: bridge gateway, public addresses, anything listening here)
reset_chain "$IN"
iptables -A "$IN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
allow_dns "$IN"
iptables -A "$IN" -j REJECT --reject-with icmp-admin-prohibited
iptables -C INPUT -s "$API_IP" -j "$IN" 2>/dev/null || iptables -I INPUT -s "$API_IP" -j "$IN"

echo "egress rules for the api container ($API_IP) applied; DNS allowed to: $resolvers"
