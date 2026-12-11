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
# Options (environment):
#   CLOUDANA_DOCKER_GB      size of Docker's xfs loop file (default: half the free space on /, at least 40)
#   CLOUDANA_AGENT_VERSION  agent image tag (default below)
#   CLOUDANA_FIREWALL=1     also enable ufw: deny inbound except SSH (port 22). Off by default so a rented server's
#                           own firewall rules and access are left alone.
set -euo pipefail

AGENT_VERSION="${CLOUDANA_AGENT_VERSION:-1.15.0}"
MACHINE_IMAGE="ghcr.io/amrdab/cloudana-machine:1.0.1"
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
cat > /etc/systemd/system/cloudana-node.service <<UNIT
[Unit]
Description=Cloudana node agent (container)
After=docker.service network-online.target
Requires=docker.service
ConditionPathExists=/etc/cloudana/fleet.env
[Service]
Restart=always
RestartSec=10
ExecStartPre=-/usr/bin/docker rm -f cloudana-node
ExecStart=/usr/bin/docker run --rm --name cloudana-node --network host --privileged --user root \\
  --env-file /etc/cloudana/fleet.env -e CLOUDANA_ALLOW_CONTAINERS=1 -e CLOUDANA_ENCRYPTED_VOLUMES=1 \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v /var/lib/docker:/var/lib/docker:ro,rslave \\
  -v /var/lib/cloudana/volumes:/var/lib/cloudana/volumes:rshared \\
  -v cloudana-key:/app/dist/node-agent/.data \\
  ghcr.io/amrdab/cloudana-node-agent:${AGENT_VERSION}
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
printf 'CLOUDANA_FLEET_TOKEN=%s\n' "$T" > /etc/cloudana/fleet.env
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
