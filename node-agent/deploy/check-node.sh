#!/bin/bash
# Day-one check for a provider node installed with install-ubuntu.sh (run as root, on the server):
#
#   curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/check-node.sh | sudo bash
#
# Read-only apart from two throwaway test containers. Prints PASS / WARN / FAIL per check and exits 1 if any check
# fails. Covers docs/DATACENTER_DAY_ONE.md §1–2 and the network half of §4: Docker, gVisor, disk caps, the systemd
# unit, the fleet token file, the agent's boot log, SSH and firewall settings, and, from a gVisor container on the
# tenant network, that outbound mail and the cloud metadata address are blocked while ordinary HTTPS works.
# Options (environment): CLOUDANA_CHECK_NET=0 skips the two network tests (no outbound access needed then).
set -uo pipefail

ETC="${CLOUDANA_ETC:-/etc/cloudana}"   # overridable for tests
fails=0; warns=0
pass() { printf '  PASS  %s\n' "$1"; }
warn() { printf '  WARN  %s\n' "$1"; warns=$((warns + 1)); }
fail() { printf '  FAIL  %s\n' "$1"; fails=$((fails + 1)); }
section() { printf '\n%s\n' "$1"; }

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 2; }

section "System"
if [ -r /etc/os-release ]; then
  . /etc/os-release
  [ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ] && pass "Ubuntu 24.04" || warn "OS is ${PRETTY_NAME:-unknown}, the installer is tested on Ubuntu 24.04"
fi
if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then pass "clock synchronised (NTP)"; else fail "clock not synchronised: timedatectl set-ntp true"; fi
free_gb=$(df --output=avail -B1G / 2>/dev/null | tail -1 | tr -d ' ')
if [ -n "$free_gb" ] && [ "$free_gb" -ge 20 ]; then pass "${free_gb} GB free on /"; else warn "only ${free_gb:-?} GB free on /"; fi

section "SSH and firewall"
if command -v sshd >/dev/null 2>&1; then
  pa=$(sshd -T 2>/dev/null | awk '$1=="passwordauthentication"{print $2}')
  [ "$pa" = no ] && pass "SSH passwords off" || fail "SSH password login is ${pa:-unknown}: see docs/DATACENTER_DAY_ONE.md §1"
fi
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
  ufw status verbose 2>/dev/null | grep -q 'deny (incoming)' && pass "ufw active, inbound denied by default" || warn "ufw active but inbound is not denied by default"
else
  warn "ufw not active (fine only if the provider firewalls inbound traffic; install with CLOUDANA_FIREWALL=1 to turn it on)"
fi

section "Docker"
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  fail "Docker is not running"
else
  ver=$(docker version --format '{{.Server.Version}}' 2>/dev/null)
  [ "${ver%%.*}" -ge 28 ] 2>/dev/null && pass "Docker $ver" || fail "Docker ${ver:-?}, need 28 or newer"
  drv=$(docker info --format '{{.Driver}}' 2>/dev/null)
  [ "$drv" = overlay2 ] && pass "storage driver overlay2" || fail "storage driver is ${drv:-?}, need overlay2 (rerun the installer)"
  docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"runsc"' && pass "gVisor runtime (runsc) registered" || fail "runsc runtime missing (rerun the installer)"
  fs=$(findmnt -no FSTYPE,OPTIONS /var/lib/docker 2>/dev/null)
  case "$fs" in
    xfs*prjquota*|xfs*pquota*) pass "/var/lib/docker is xfs with project quotas" ;;
    *) fail "/var/lib/docker is '${fs:-not a mount}', need xfs with pquota (per-container disk caps)" ;;
  esac
  host_k=$(uname -r)
  box_k=$(timeout 60 docker run --rm --runtime=runsc alpine uname -r 2>/dev/null)
  if [ -n "$box_k" ] && [ "$box_k" != "$host_k" ]; then pass "gVisor container runs its own kernel ($box_k)"; else fail "gVisor test container failed or ran the host kernel (${box_k:-no output})"; fi
  docker network inspect cld-tenant >/dev/null 2>&1 && pass "tenant network cld-tenant exists" || fail "tenant network cld-tenant missing (the agent creates it at boot; check its log)"
fi

section "Agent service"
if systemctl is-active --quiet cloudana-node 2>/dev/null; then pass "cloudana-node service active"; else fail "cloudana-node service not active: systemctl status cloudana-node"; fi
[ "$(systemctl show -p Restart --value cloudana-node 2>/dev/null)" = always ] && pass "service restarts on exit" || fail "service is not Restart=always (rerun the installer)"
if [ -f "$ETC/fleet.env" ]; then
  mode=$(stat -c %a "$ETC/fleet.env")
  [ "$mode" = 600 ] && pass "fleet.env is private (600)" || fail "fleet.env mode is $mode, want 600"
  grep -q '^CLOUDANA_FLEET_TOKEN=cft_' "$ETC/fleet.env" && pass "fleet token set" || fail "no fleet token: cloudana-set-token"
  grep -q '^CLOUDANA_ANY_IMAGE=1' "$ETC/fleet.env" && pass "any-image on" || warn "CLOUDANA_ANY_IMAGE=1 not set (verified nodes run any public image; docs/DATACENTER_DAY_ONE.md §2)"
else
  fail "$ETC/fleet.env missing: cloudana-set-token"
fi
tag=$({ tr -d '[:space:]' < "$ETC/agent-tag"; } 2>/dev/null)
[ -n "$tag" ] && pass "agent tag $tag" || fail "$ETC/agent-tag missing (rerun the installer)"
good=$({ tr -d '[:space:]' < "$ETC/agent-tag.good"; } 2>/dev/null)
if [ -n "$good" ] && [ "$good" = "$tag" ]; then pass "tag $tag has stayed up 10 minutes"; else warn "agent-tag.good is '${good:-unset}' (normal in the first 10 minutes after a start)"; fi

section "Agent boot log"
log=$(docker logs cloudana-node 2>&1 | tail -n 400)
if [ -z "$log" ]; then
  fail "no log from the cloudana-node container"
else
  grep -q 'auto-update: on' <<<"$log" && pass "auto-update on" || warn "auto-update not on: $(grep -o 'auto-update: off.*' <<<"$log" | tail -1)"
  caps=$(grep -o 'capabilities: [^·]*' <<<"$log" | tail -1)
  if [ -z "$caps" ]; then
    fail "no capabilities line yet"
  else
    # "relay" is announced to the API, not printed here; "relay connected" below covers it.
    for c in container sandbox egress-v2 egress-log encrypted-volumes; do
      grep -qw -- "$c" <<<"$caps" && pass "capability $c" || fail "capability $c missing: the lines above 'capabilities:' in docker logs cloudana-node say why"
    done
    grep -qw -- any-image <<<"$caps" && pass "capability any-image" || warn "capability any-image missing"
  fi
  grep -q 'Joined fleet' <<<"$log" && pass "$(grep -o 'Joined fleet [^ ]*' <<<"$log" | tail -1)" || fail "not joined to a fleet (token wrong or revoked?)"
  grep -q 'relay: connected' <<<"$log" && pass "relay connected" || fail "relay not connected"
fi

if [ "${CLOUDANA_CHECK_NET:-1}" != 0 ] && docker network inspect cld-tenant >/dev/null 2>&1; then
  section "Tenant network (from a gVisor container, like a customer's)"
  # Same DNS as a customer container: the agent mounts public resolvers (gVisor can't reach Docker's 127.0.0.11).
  resolv="${CLOUDANA_VOLUME_DIR:-/var/lib/cloudana/volumes}/resolv.conf"
  dns=(); [ -f "$resolv" ] && dns=(-v "$resolv:/etc/resolv.conf:ro")
  box() { timeout 40 docker run --rm --runtime=runsc --network cld-tenant "${dns[@]}" alpine sh -c "$1" >/dev/null 2>&1; }
  box 'nc -z -w5 smtp.gmail.com 587' && fail "outbound mail port 587 is open from the tenant network" || pass "outbound mail (587) blocked"
  box 'nc -z -w5 smtp.gmail.com 25' && fail "outbound mail port 25 is open from the tenant network" || pass "outbound mail (25) blocked"
  box 'wget -q -T5 -O- http://169.254.169.254/' && fail "cloud metadata address reachable from the tenant network" || pass "metadata address blocked"
  box 'wget -q -T10 -O /dev/null https://example.com/' && pass "ordinary HTTPS works" || fail "HTTPS from the tenant network fails (DNS or egress broken)"
fi

printf '\n%d failed, %d warnings\n' "$fails" "$warns"
[ "$fails" -eq 0 ]
