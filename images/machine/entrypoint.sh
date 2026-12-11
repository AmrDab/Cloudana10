#!/bin/sh
# Cloudana machine entrypoint (runs as root under tini): install the tenant's key for root and cloudana, make host keys
# on the first start, set up root's home (often a fresh encrypted volume mounted over /root), then run sshd in the
# foreground.
#
# Coder mode (image 1.1.0, docs/WORKSTATIONS.md §11): with CODER_AGENT_URL (https) and CODER_AGENT_TOKEN set, a
# supervisor beside sshd downloads the Coder agent from the deployment (<url>/bin/coder-linux-<arch>, as Coder's own
# bootstrap script does) and runs `coder agent` as cloudana, restarting it with backoff. The agent dials out to Coder;
# nothing listens. Without both variables the box is exactly the SSH-only machine of 1.0.x. The token is never logged.
set -eu

key="${SSH_PUBLIC_KEY:-${PUBLIC_KEY:-}}"
if [ -z "$key" ]; then
  echo "cloudana-machine: SSH_PUBLIC_KEY (or PUBLIC_KEY) is not set; there is no way to log in, so not starting" >&2
  exit 1
fi
umask 022
for user in root cloudana; do
  printf '%s\n' "$key" > "/etc/ssh/authorized_keys/$user"
  chmod 0644 "/etc/ssh/authorized_keys/$user"
done

# /root is the volume's mount point: on a fresh volume, give it to root with the default dotfiles.
if [ "$(stat -c %u /root)" != 0 ]; then chown 0:0 /root; fi
if [ ! -e /root/.profile ]; then cp -a /etc/skel/. /root/; fi
# After the copy: `cp -a /etc/skel/.` also copies skel's own mode (0755) onto /root.
chmod 0700 /root

# Host keys live on the (encrypted) volume, so a machine started again keeps its identity and known_hosts stays
# valid; a fresh volume makes them once.
hk=/root/.cloudana/ssh-host
mkdir -p "$hk"
chmod 0700 /root/.cloudana "$hk"
if ls "$hk"/ssh_host_*_key >/dev/null 2>&1; then
  cp -p "$hk"/ssh_host_* /etc/ssh/
else
  ssh-keygen -A >/dev/null
  cp -p /etc/ssh/ssh_host_* "$hk"/
fi

# Coder mode. A bad value turns it off (SSH still works) and the log says which variable, never its value.
coder_url="${CODER_AGENT_URL:-}"
coder_token="${CODER_AGENT_TOKEN:-}"
unset CODER_AGENT_TOKEN
coder_url="${coder_url%/}"
if [ -n "$coder_url$coder_token" ]; then
  if [ -z "$coder_url" ] || [ -z "$coder_token" ]; then
    echo "cloudana-machine: Coder mode off: CODER_AGENT_URL and CODER_AGENT_TOKEN are both needed" >&2
    coder_url=
  elif [ "${#coder_url}" -gt 2048 ] ||
    ! printf '%s\n' "$coder_url" | grep -Eqx 'https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~%/-]*)?'; then
    echo "cloudana-machine: Coder mode off: CODER_AGENT_URL must be https://host[:port][/path] (no credentials, query or fragment)" >&2
    coder_url=
  elif ! printf '%s\n' "$coder_token" | grep -Eqx '[A-Za-z0-9_-]{16,256}'; then
    echo "cloudana-machine: Coder mode off: CODER_AGENT_TOKEN must be 16-256 characters of A-Z a-z 0-9 _ -" >&2
    coder_url=
  fi
fi

# Download the agent into a root-owned file (cloudana runs it but cannot replace it); accept it only if it is an ELF.
coder_fetch() {
  case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) arch="$(uname -m)" ;; esac
  tmp=/usr/local/bin/.coder.download
  rm -f "$tmp"
  if ! curl -fsS --proto =https --tlsv1.2 --connect-timeout 20 --max-time 600 -o "$tmp" "$coder_url/bin/coder-linux-$arch"; then
    echo "cloudana-machine: could not download the Coder agent from $coder_url/bin/coder-linux-$arch" >&2
    return 1
  fi
  if [ ! -s "$tmp" ] || [ "$(head -c 4 "$tmp" | od -An -tx1 | tr -d ' \n')" != 7f454c46 ]; then
    echo "cloudana-machine: $coder_url/bin/coder-linux-$arch is not a Linux executable; is CODER_AGENT_URL the Coder deployment's URL?" >&2
    rm -f "$tmp"
    return 1
  fi
  chmod 0755 "$tmp" && mv -f "$tmp" /usr/local/bin/coder
}

# Fetch (each time: a Coder upgrade is picked up on the next restart) and run the agent as cloudana; back off 5 s,
# doubling to 5 min, reset after a run of 5 min or more. The token reaches the agent's environment only.
coder_supervise() {
  delay=5
  while :; do
    if coder_fetch; then
      started="$(date +%s)"
      rc=0
      # Exported in a subshell, not passed as `env VAR=…` arguments: the token never appears in a command line.
      (
        unset SSH_PUBLIC_KEY PUBLIC_KEY
        export HOME=/root/cloudana USER=cloudana LOGNAME=cloudana SHELL=/bin/bash CODER_AGENT_AUTH=token \
          CODER_AGENT_URL="$coder_url" CODER_AGENT_TOKEN="$coder_token"
        exec setpriv --reuid=cloudana --regid=cloudana --init-groups /usr/local/bin/coder agent
      ) </dev/null 1>&2 || rc=$?
      if [ $(($(date +%s) - started)) -ge 300 ]; then delay=5; fi
      echo "cloudana-machine: Coder agent exited (status $rc); restarting in ${delay}s" >&2
    else
      echo "cloudana-machine: retrying the Coder agent in ${delay}s" >&2
    fi
    sleep "$delay"
    delay=$((delay * 2))
    if [ "$delay" -gt 300 ]; then delay=300; fi
  done
}

if [ -n "$coder_url" ]; then
  # cloudana's home moves onto the volume (/root/cloudana), so a workspace keeps its files across a stop and start;
  # /root becomes 0711 so cloudana can reach it (it still cannot list /root).
  chmod 0711 /root
  if [ ! -d /root/cloudana ]; then
    mkdir /root/cloudana
    cp -a /etc/skel/. /root/cloudana/
    chown -R 1000:1000 /root/cloudana
  fi
  chmod 0700 /root/cloudana
  [ "$(getent passwd cloudana | cut -d: -f6)" = /root/cloudana ] || usermod -d /root/cloudana cloudana
  echo "cloudana-machine: Coder mode: agent for $coder_url runs as cloudana (home /root/cloudana)" >&2
  # Detached twice so tini (PID 1) adopts and reaps it; sshd stays the container's main process.
  (coder_supervise </dev/null &)
fi
unset coder_token

mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e
