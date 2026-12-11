#!/bin/bash
# Cloudana provider node on a bare-metal or VPS Ubuntu 24.04 server, in one command (run as root):
#
#   curl -fsSL https://raw.githubusercontent.com/AmrDab/Cloudana10/main/node-agent/deploy/install-ubuntu.sh | sudo bash
#   sudo cloudana-set-token          # paste the fleet token (cft_…) from the console; the agent starts
#
# The same steps as multipass-cloud-init.yaml (proven on the first home node): Docker CE with the classic overlay2
# driver on an xfs + project-quota loop file (per-container disk caps), gVisor (runsc), cryptsetup (encrypted machine
# volumes), and the node agent as the systemd unit `cloudana-node`, waiting for /etc/cloudana/fleet.env. The node
# needs no inbound ports (it reaches the network outbound, through the relay). Idempotent: safe to run again.
#
# Automatic updates (node-agent/README.md): the unit runs the tag in /etc/cloudana/agent-tag, which the agent rewrites
# when the API offers a newer release (signed); a tag that fails to pull or to stay up falls back to the last one that
# worked. Opt out with CLOUDANA_AUTO_UPDATE=0 in /etc/cloudana/fleet.env. Running this again never moves a node that
# updated itself back to an older tag.
#
# Options (environment):
#   CLOUDANA_DOCKER_GB      size of Docker's xfs loop file (default: half the free space on /, at least 40)
#   CLOUDANA_AGENT_VERSION  agent image tag (default below)
#   CLOUDANA_FIREWALL=1     also enable ufw: deny inbound except SSH (port 22). Off by default so a rented server's
#                           own firewall rules and access are left alone.
set -euo pipefail

AGENT_VERSION="${CLOUDANA_AGENT_VERSION:-1.16.0}"
MACHINE_IMAGE="ghcr.io/amrdab/cloudana-machine:1.1.0"
export DEBIAN_FRONTEND=noninteractive

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
. /etc/os-release
[ "${ID:-}" = ubuntu ] || { echo "Ubuntu only (found ${ID:-unknown}); see node-agent/README.md for other systems" >&2; exit 1; }
[[ "$AGENT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "CLOUDANA_AGENT_VERSION must be x.y.z" >&2; exit 1; }

step() { printf '\n== %s\n' "$*"; }

step "packages"
for i in $(seq 1 30); do apt-get update -q && break; sleep 10; done
apt-get install -yq ca-certificates curl gnupg python3 cryptsetup-bin e2fsprogs xfsprogs

step "Docker root on xfs with project quotas (per-container disk caps)"
mkdir -p /var/lib/docker /etc/cloudana /var/lib/cloudana/volumes
chmod 700 /etc/cloudana
if ! mountpoint -q /var/lib/docker; then
  if [ -n "$(ls -A /var/lib/docker 2>/dev/null)" ]; then
    echo "/var/lib/docker already holds data and is not a separate mount: refusing to hide it under a new filesystem." >&2
    echo "Move Docker's data away (or mount an xfs pquota filesystem there yourself) and run this again." >&2
    exit 1
  fi
  if [ ! -f /var/lib/docker.xfs ]; then
    free_gb=$(( $(df --output=avail -B1G / | tail -1) ))
    size_gb="${CLOUDANA_DOCKER_GB:-$(( free_gb / 2 > 40 ? free_gb / 2 : 40 ))}"
    [ "$size_gb" -lt "$free_gb" ] || { echo "not enough free disk on / for a ${size_gb} GB Docker volume (${free_gb} GB free)" >&2; exit 1; }
    echo "creating a ${size_gb} GB sparse xfs file for Docker"
    truncate -s "${size_gb}G" /var/lib/docker.xfs
    mkfs.xfs -q /var/lib/docker.xfs
  fi
  grep -q docker.xfs /etc/fstab || echo "/var/lib/docker.xfs /var/lib/docker xfs loop,pquota 0 0" >> /etc/fstab
  mount /var/lib/docker
fi

step "Docker daemon settings: classic overlay2 (the containerd image store cannot cap container disk)"
mkdir -p /etc/docker
python3 - <<'PY'
import json, os
p = "/etc/docker/daemon.json"
d = json.load(open(p)) if os.path.exists(p) and os.path.getsize(p) else {}
d.setdefault("features", {})["containerd-snapshotter"] = False
json.dump(d, open(p, "w"), indent=2)
PY

step "Docker CE"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io
fi

step "gVisor (runsc)"
if ! command -v runsc >/dev/null; then
  curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" > /etc/apt/sources.list.d/gvisor.list
  apt-get update -q
  apt-get install -yq runsc
fi
runsc install
systemctl restart docker

step "node agent ${AGENT_VERSION}"
docker pull "ghcr.io/amrdab/cloudana-node-agent:${AGENT_VERSION}"
docker pull "$MACHINE_IMAGE"
# The tag the unit runs: this installer's, unless the node already runs a newer one (auto-update never goes back).
cur="$(tr -d '[:space:]' 2>/dev/null < /etc/cloudana/agent-tag || true)"
if [[ ! "$cur" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ "$(printf '%s\n%s\n' "$cur" "$AGENT_VERSION" | sort -V | tail -1)" = "$AGENT_VERSION" ]; then
  echo "$AGENT_VERSION" > /etc/cloudana/agent-tag
fi
echo "agent tag: $(cat /etc/cloudana/agent-tag)"
sed "s/@AGENT_VERSION@/${AGENT_VERSION}/" > /usr/local/sbin/cloudana-agent-image <<'HELPER'
#!/bin/bash
# The node agent image the cloudana-node unit runs (node-agent/README.md "Automatic updates").
#   prepare  before each start: pull the tag in /etc/cloudana/agent-tag (the agent writes it on a signed update offer)
#            and tag it cloudana-node-agent:current. A failed pull, or a tag that did not stay up 10 minutes in 3 starts,
#            runs the last tag that worked (/etc/cloudana/agent-tag.good) instead.
#   good     10 minutes after a start, if the agent still runs: record its tag as the last one that worked.
set -uo pipefail
IMAGE=ghcr.io/amrdab/cloudana-node-agent
DEFAULT=@AGENT_VERSION@
WANT_FILE=/etc/cloudana/agent-tag
GOOD_FILE=/etc/cloudana/agent-tag.good
TRIES_FILE=/var/lib/cloudana/agent-tag.tries
RUN_FILE=/run/cloudana-agent-tag
tag_in() { local t; t="$(tr -d '[:space:]' 2>/dev/null < "$1")"; [[ "$t" =~ ^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$ ]] && echo "$t"; }
have() { docker image inspect "$IMAGE:$1" >/dev/null 2>&1; }
pull() { timeout 600 docker pull -q "$IMAGE:$1" >/dev/null; }
use() {
  docker tag "$IMAGE:$1" cloudana-node-agent:current || exit 1
  echo "$1" > "$RUN_FILE"
  echo "cloudana-node: agent image $1${2:+ ($2)}"
  exit 0
}
case "${1:-}" in
  prepare)
    want="$(tag_in "$WANT_FILE")" || want="$DEFAULT"
    [ -e "$WANT_FILE" ] || echo "$want" > "$WANT_FILE" # the agent's container mounts it, so it must exist as a file
    good="$(tag_in "$GOOD_FILE")" || good=""
    if [ -n "$good" ] && [ "$want" != "$good" ]; then
      tt=""; tn=0
      read -r tt tn 2>/dev/null < "$TRIES_FILE" || true
      { [ "$tt" = "$want" ] && [[ "$tn" =~ ^[0-9]+$ ]]; } || tn=0
      if [ "$tn" -ge 3 ]; then
        { have "$good" || pull "$good"; } && use "$good" "$want did not stay up in 3 starts"
      fi
      mkdir -p "$(dirname "$TRIES_FILE")"
      echo "$want $((tn + 1))" > "$TRIES_FILE"
    fi
    pull "$want" && use "$want"
    echo "cloudana-node: pulling $IMAGE:$want failed" >&2
    [ -n "$good" ] && { have "$good" || pull "$good"; } && use "$good" "the last tag that worked"
    have "$want" && use "$want" "local copy"
    [ "$want" != "$DEFAULT" ] && { have "$DEFAULT" || pull "$DEFAULT"; } && use "$DEFAULT" "installer default"
    echo "cloudana-node: no agent image to run" >&2
    exit 1
    ;;
  good)
    [ "$(docker inspect -f '{{.State.Running}}' cloudana-node 2>/dev/null)" = true ] || exit 0
    t="$(tag_in "$RUN_FILE")" || exit 0
    echo "$t" > "$GOOD_FILE"
    rm -f "$TRIES_FILE"
    ;;
  *) echo "usage: cloudana-agent-image prepare|good" >&2; exit 2 ;;
esac
HELPER
chmod 755 /usr/local/sbin/cloudana-agent-image
cat > /etc/systemd/system/cloudana-node.service <<UNIT
[Unit]
Description=Cloudana node agent (container)
After=docker.service network-online.target
Requires=docker.service
ConditionPathExists=/etc/cloudana/fleet.env
[Service]
Restart=always
RestartSec=10
TimeoutStartSec=30min
# Automatic updates on; CLOUDANA_AUTO_UPDATE=0 in fleet.env turns them off (EnvironmentFile wins over Environment).
Environment=CLOUDANA_AUTO_UPDATE=1
EnvironmentFile=/etc/cloudana/fleet.env
ExecStartPre=-/usr/bin/docker rm -f cloudana-node
ExecStartPre=/usr/local/sbin/cloudana-agent-image prepare
ExecStart=/usr/bin/docker run --rm --pull never --name cloudana-node --network host --privileged --user root \\
  --env-file /etc/cloudana/fleet.env -e CLOUDANA_ALLOW_CONTAINERS=1 -e CLOUDANA_ENCRYPTED_VOLUMES=1 \\
  -e CLOUDANA_AUTO_UPDATE -e CLOUDANA_IMAGE_TAG_FILE=/etc/cloudana/agent-tag \\
  -v /etc/cloudana/agent-tag:/etc/cloudana/agent-tag \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v /var/lib/docker:/var/lib/docker:ro,rslave \\
  -v /var/lib/cloudana/volumes:/var/lib/cloudana/volumes:rshared \\
  -v cloudana-key:/app/dist/node-agent/.data \\
  cloudana-node-agent:current
ExecStartPost=/bin/sh -c '(sleep 600; /usr/local/sbin/cloudana-agent-image good) >/dev/null 2>&1 &'
ExecStop=/usr/bin/docker stop cloudana-node
[Install]
WantedBy=multi-user.target
UNIT

# The fleet token is typed in on the server, never passed on a command line or through a chat.
cat > /usr/local/sbin/cloudana-set-token <<'HELPER'
#!/bin/bash
set -euo pipefail
read -rsp "Paste the fleet token (cft_...) and press Enter: " T; echo
[[ "$T" =~ ^cft_[0-9a-f]{32}$ ]] || { echo "That is not a fleet token (cft_ + 32 hex)."; exit 1; }
umask 077
# Replace only the token line: settings already in the file (CLOUDANA_ANY_IMAGE=1, CLOUDANA_AUTO_UPDATE=0, ...) stay.
F=/etc/cloudana/fleet.env
TMP="$(mktemp "$F.XXXXXX")"
{ if [ -f "$F" ]; then grep -v '^CLOUDANA_FLEET_TOKEN=' "$F" || true; fi; printf 'CLOUDANA_FLEET_TOKEN=%s\n' "$T"; } > "$TMP"
mv -f "$TMP" "$F"
systemctl restart cloudana-node
echo "Saved. The agent is starting: docker logs -f cloudana-node"
HELPER
chmod 755 /usr/local/sbin/cloudana-set-token
systemctl daemon-reload
systemctl enable cloudana-node.service

if [ "${CLOUDANA_FIREWALL:-0}" = 1 ]; then
  step "firewall (ufw): inbound denied except SSH"
  apt-get install -yq ufw
  ufw allow 22/tcp
  ufw default deny incoming
  ufw default allow outgoing
  ufw --force enable
fi

step "checks"
docker version --format 'docker {{.Server.Version}}'
docker info --format '{{.Driver}} {{json .Runtimes}}'
findmnt -no FSTYPE,OPTIONS /var/lib/docker
docker run --rm --runtime=runsc alpine uname -r
cryptsetup --version
if [ -f /etc/cloudana/fleet.env ]; then
  systemctl restart cloudana-node
  echo "agent restarted with the existing fleet token: docker logs -f cloudana-node"
else
  echo
  echo "Next: run  sudo cloudana-set-token  and paste the fleet token from the console (Provide → Datacenter fleet)."
fi
