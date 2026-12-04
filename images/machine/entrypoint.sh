#!/bin/sh
# Cloudana machine entrypoint (runs as root under tini): install the tenant's key for root and cloudana, make host keys
# on the first start, set up root's home (often a fresh encrypted volume mounted over /root), then run sshd in the
# foreground.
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
chmod 0700 /root
if [ ! -e /root/.profile ]; then cp -a /etc/skel/. /root/; fi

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

mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e
