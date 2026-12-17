#!/usr/bin/env bash
# Defence in depth for outbound calls the API makes for users (webhooks, endpoint probes). The api container (fixed
# address in compose.yaml) may open new connections only to:
#   - the relay's internal port (relay:8790)
#   - DNS (port 53; Docker's resolver forwards to the host's upstream servers, which may sit in private ranges)
#   - public internet addresses
# Everything else is rejected: the rest of the stack, private / link-local / CGNAT / metadata ranges (FORWARD, via
# DOCKER-USER, which Docker never flushes), and the host itself, its bridge gateway and public addresses included
# (INPUT). Replies on connections others opened to the API (Caddy, gateway, keeper) pass. The compose network has
# IPv6 disabled, so there is no IPv6 path to cover. Idempotent; run at boot after Docker (README.md "Firewall").
#   sudo ./egress-firewall.sh
set -euo pipefail
API_IP=172.30.80.20
RELAY_IP=172.30.80.30
STACK_NET=172.30.80.0/24
FWD=CLOUDANA-API-FWD
IN=CLOUDANA-API-IN

reset_chain() { iptables -N "$1" 2>/dev/null || iptables -F "$1"; }

# FORWARD (container -> other containers, other hosts)
reset_chain "$FWD"
iptables -A "$FWD" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A "$FWD" -d "$RELAY_IP" -p tcp --dport 8790 -j RETURN
iptables -A "$FWD" -p udp --dport 53 -j RETURN
iptables -A "$FWD" -p tcp --dport 53 -j RETURN
iptables -A "$FWD" -d "$STACK_NET" -j REJECT --reject-with icmp-admin-prohibited
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4; do
  iptables -A "$FWD" -d "$net" -j REJECT --reject-with icmp-admin-prohibited
done
iptables -C DOCKER-USER -s "$API_IP" -j "$FWD" 2>/dev/null || iptables -I DOCKER-USER -s "$API_IP" -j "$FWD"

# INPUT (container -> this host: bridge gateway, public addresses, anything listening here)
reset_chain "$IN"
iptables -A "$IN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A "$IN" -p udp --dport 53 -j RETURN
iptables -A "$IN" -p tcp --dport 53 -j RETURN
iptables -A "$IN" -j REJECT --reject-with icmp-admin-prohibited
iptables -C INPUT -s "$API_IP" -j "$IN" 2>/dev/null || iptables -I INPUT -s "$API_IP" -j "$IN"

echo "egress rules for the api container ($API_IP) applied"
