#!/usr/bin/env bash
# Defence in depth for outbound calls the API makes for users (webhooks, endpoint probes): the api container
# (fixed address in compose.yaml) may reach the compose network and the internet, never private, link-local or
# cloud-metadata ranges. Rules live in their own chain, jumped to from DOCKER-USER (Docker never flushes it).
# Idempotent; run at boot after Docker (README.md "Firewall", systemd unit there).
#   sudo ./egress-firewall.sh
set -euo pipefail
API_IP=172.30.80.20
STACK_NET=172.30.80.0/24
CHAIN=CLOUDANA-EGRESS

iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
iptables -A "$CHAIN" -d "$STACK_NET" -j RETURN
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4; do
  iptables -A "$CHAIN" -d "$net" -j REJECT --reject-with icmp-net-prohibited
done
iptables -C DOCKER-USER -s "$API_IP" -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER -s "$API_IP" -j "$CHAIN"
echo "egress rules for $API_IP applied"
