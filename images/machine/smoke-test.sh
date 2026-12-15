#!/usr/bin/env bash
# Smoke test for the machine image (run by .github/workflows/machine-image.yml). Usage: smoke-test.sh <image> [runtime]
#
# 1. The flags the node agent uses for a machine (node-agent/src/workstation.ts machineArgs: the workstation hardening,
#    --cap-drop=ALL and no-new-privileges included, plus MACHINE_CAPS; under runsc on a node): log in over SSH with a
#    fresh key as root, install a package, write to /root (a bind mount, as the encrypted volume is), see the sandbox
#    under runsc, log in as cloudana (not root). Password login is refused.
# 2. The agent's plain workstation flags (--cap-drop=ALL, no-new-privileges, nothing added): sshd cannot run.
# 4. Coder mode (machine flags): against a local HTTPS stub serving a stand-in agent, the agent is downloaded, checked
#    and run as cloudana with the token in its environment and never in the log; a Coder URL that does not resolve, or
#    one that serves something other than an executable, retries with backoff while SSH keeps working; bad values turn
#    Coder mode off. Without the variables (test 1) the box is the SSH-only machine of 1.0.x.
# Why the login is root and not a user with sudo: an earlier version of this test (PR #109, runs 43884893078 and
# 43886632603) gave cloudana passwordless sudo and found it refused under no-new-privileges (runc), and refused under
# runsc even without no-new-privileges, with SETUID in the bounding set: gVisor does not raise privileges on a setuid exec.
set -euo pipefail

image="$1"
runtime="${2:-runc}"
CAPS=(CHOWN DAC_OVERRIDE FOWNER SETGID SETUID SYS_CHROOT AUDIT_WRITE)

work="$(mktemp -d)"
stub_pid=
cleanup() {
  docker rm -f m-ok m-plain m-coder m-coder-dns m-coder-notelf m-coder-off >/dev/null 2>&1 || true
  if [ -n "$stub_pid" ]; then kill "$stub_pid" 2>/dev/null || true; fi
  sudo rm -rf "$work" 2>/dev/null || rm -rf "$work"
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N "" -f "$work/id"
pub="$(cat "$work/id.pub")"
mkdir -p "$work/root"

# What workstationRunArgs passes besides the capability flags (no --storage-opt: the runner's disk has no quotas).
common=(-d --pids-limit=512 --memory 1024m --memory-swap 1024m --cpus 1 --shm-size=1g --runtime="$runtime"
  -e NVIDIA_VISIBLE_DEVICES=none -e "PUBLIC_KEY=$pub" -e "SSH_PUBLIC_KEY=$pub")
capadd=()
for c in "${CAPS[@]}"; do capadd+=("--cap-add=$c"); done

sshx() {
  local port="$1" user="$2"
  shift 2
  ssh -i "$work/id" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes \
    -o ConnectTimeout=5 -o LogLevel=ERROR ${TTY:+-tt} "$user@127.0.0.1" "$@"
}
# An interactive login: sshd allocates a pty and hands it to the user (CHOWN, FOWNER).
ptyok() { TTY=1 sshx "$1" "$2" 'tty | grep -q /dev/pts/' </dev/null >/dev/null 2>&1; }
waitssh() {
  for _ in $(seq 1 40); do
    if sshx "$1" root true 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
fail() {
  echo "FAIL: $*" >&2
  docker logs m-ok 2>&1 | grep -v -E "Accepted publickey|disconnect|Disconnected" | tail -20 >&2 || true
  exit 1
}

# One container with --cap-drop=ALL, no-new-privileges and the given capabilities: prints login · pty · apt.
probe() {
  local label="$1" port="$2"
  shift 2
  local args=()
  for c in "$@"; do args+=("--cap-add=$c"); done
  docker run --name "m-probe-$port" "${common[@]}" --cap-drop=ALL --security-opt=no-new-privileges "${args[@]}" -p "127.0.0.1:$port:22" "$image" >/dev/null
  local login=no pty=no upty=no apt=no
  if waitssh "$port"; then
    login=yes
    ptyok "$port" root && pty=yes
    ptyok "$port" cloudana && upty=yes
    sshx "$port" root 'apt-get install -y -qq --no-install-recommends jq >/dev/null 2>&1 || (apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq --no-install-recommends jq >/dev/null 2>&1)' && apt=yes
  fi
  printf '   %-28s login %-3s  root pty %-3s  cloudana pty %-3s  apt %s\n' "$label" "$login" "$pty" "$upty" "$apt"
  docker rm -f "m-probe-$port" >/dev/null 2>&1 || true
}

# Informational, before the assertions: MACHINE_CAPS alone and with each capability it leaves out.
echo "== 0. MACHINE_CAPS and one more ($runtime): login · pty login · apt-get install"
probe "MACHINE_CAPS" 2230 "${CAPS[@]}"
port=2230
for extra in FSETID KILL NET_BIND_SERVICE; do
  port=$((port + 1))
  probe "+ $extra" "$port" "${CAPS[@]}" "$extra"
done

echo "== 1. machine flags ($runtime): --cap-drop=ALL --security-opt=no-new-privileges ${capadd[*]}"
docker run --name m-ok "${common[@]}" --cap-drop=ALL --security-opt=no-new-privileges "${capadd[@]}" \
  --mount "type=bind,source=$work/root,target=/root" -p 127.0.0.1:2201:22 "$image" >/dev/null
waitssh 2201 || fail "no SSH login within 40 s"
[ "$(sshx 2201 root id -u)" = 0 ] || fail "login is not root"
ptyok 2201 root || fail "no pty for an interactive root login"
ptyok 2201 cloudana || fail "no pty for an interactive cloudana login"
sshx 2201 root 'test -f ~/.profile && touch ~/written && test "$(stat -c %u ~)" = 0' || fail "/root not set up on the mount"
# /root is 0700 and root's on the host side too: look through sudo (the runner user cannot list it).
sudo test -e "$work/root/written" || fail "file written in the box is not on the bind-mounted /root"
sshx 2201 root 'apt-get update -qq && apt-get install -y -qq --no-install-recommends jq >/dev/null && jq --version && sudo -n true' \
  || fail "apt-get install as root failed"
[ "$(sshx 2201 cloudana id -u)" = 1000 ] || fail "cloudana login is not uid 1000"
methods="$(ssh -v -p 2201 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o PubkeyAuthentication=no \
  root@127.0.0.1 true 2>&1 | tr -d '\r' | grep -m1 'Authentications that can continue' || true)"
case "$methods" in *"continue: publickey") ;; *) fail "server offers more than publickey: $methods" ;; esac
if [ "$runtime" = runsc ]; then
  # The kernel release names gVisor (dmesg needs CAP_SYSLOG in newer gVisor releases, which machines don't get).
  sshx 2201 root 'uname -r' | grep -q gvisor || fail "not running under gVisor"
  echo "   sandbox: kernel $(sshx 2201 root 'uname -r')"
fi
if sshx 2201 cloudana sudo -n true 2>"$work/sudo.err"; then fail "sudo worked as cloudana with no-new-privileges"; fi
# No Coder variables: nothing of Coder mode happens (1.0.x behaviour).
plain="$(sshx 2201 root 'echo "agent:$(test -e /usr/local/bin/coder && echo yes || echo no) home:$(getent passwd cloudana | cut -d: -f6)"')"
[ "$plain" = "agent:no home:/home/cloudana" ] || fail "without CODER_* the box is not the plain machine: $plain"
if docker logs m-ok 2>&1 | grep -qi coder; then fail "Coder output without CODER_* set"; fi
# A fresh volume: root's home is private (the skel copy must not leave it 0755).
[ "$(sshx 2201 root 'stat -c %a /root')" = 700 ] || fail "/root is not 0700 on a fresh volume"
if sshx 2201 cloudana 'ls /root' >/dev/null 2>&1; then fail "cloudana can list /root"; fi
echo "   ok: ssh as root (key only), apt install, /root on the mount, cloudana is uid 1000, passwords refused, no Coder mode"
echo "   sudo as cloudana refused, as expected: $(tail -1 "$work/sudo.err")"

echo "== 2. plain workstation flags ($runtime): --cap-drop=ALL --security-opt=no-new-privileges, nothing added"
docker run --name m-plain "${common[@]}" --cap-drop=ALL --security-opt=no-new-privileges -p 127.0.0.1:2202:22 "$image" >/dev/null
if waitssh 2202; then fail "sshd ran with every capability dropped (expected it cannot)"; fi
echo "   ok: no login, as expected. Container log:"
docker logs m-plain 2>&1 | tail -5 | sed 's/^/     /'

echo "== 4. Coder mode ($runtime, machine flags)"
token="$(cat /proc/sys/kernel/random/uuid)" # a fresh stand-in token each run
# A local "Coder deployment": HTTPS with a throwaway CA (added to the box's bundle by a read-only mount) serving the
# image's own dash as /bin/coder-linux-amd64. Run as `coder agent`, dash executes ./agent from its working directory
# (/root), a script that records who ran it and what it was given, then waits like an agent.
stub="$work/stub"
mkdir -p "$stub/www/bin" "$stub/www/notelf/bin" "$work/croot"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=smoke CA" -keyout "$stub/ca.key" -out "$stub/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=coder-stub.test" -keyout "$stub/srv.key" -out "$stub/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:coder-stub.test\n' > "$stub/san.ext"
openssl x509 -req -in "$stub/srv.csr" -CA "$stub/ca.pem" -CAkey "$stub/ca.key" -CAcreateserial -days 1 -extfile "$stub/san.ext" \
  -out "$stub/srv.pem" 2>/dev/null
docker run --rm --entrypoint cat "$image" /etc/ssl/certs/ca-certificates.crt > "$stub/bundle.pem"
cat "$stub/ca.pem" >> "$stub/bundle.pem"
docker run --rm --entrypoint cat "$image" /usr/bin/dash > "$stub/www/bin/coder-linux-amd64"
echo "this is not an executable" > "$stub/www/notelf/bin/coder-linux-amd64"
cat > "$stub/serve.py" <<'PY'
import functools, http.server, ssl, sys
d = sys.argv[1]
srv = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), functools.partial(http.server.SimpleHTTPRequestHandler, directory=d + "/www"))
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(d + "/srv.pem", d + "/srv.key")
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
PY
python3 "$stub/serve.py" "$stub" 2>"$stub/serve.log" &
stub_pid=$!
cat > "$work/croot/agent" <<'SH'
printf '%s %s %s %s\n' "$(id -u)" "$CODER_AGENT_AUTH" "$CODER_AGENT_URL" "${#CODER_AGENT_TOKEN}" > "$HOME/agent-ran"
exec sleep 3600
SH
coder_run() { # name port url [extra docker args…]
  local name="$1" port="$2" url="$3"
  shift 3
  docker run --name "$name" "${common[@]}" --cap-drop=ALL --security-opt=no-new-privileges "${capadd[@]}" \
    --add-host coder-stub.test:host-gateway --mount "type=bind,source=$stub/bundle.pem,target=/etc/ssl/certs/ca-certificates.crt,readonly" \
    -e "CODER_AGENT_URL=$url" -e "CODER_AGENT_TOKEN=$token" "$@" -p "127.0.0.1:$port:22" "$image" >/dev/null
}
# waitlog <container> <count> <pattern>: the pattern appears <count> times in the log within 60 s.
waitlog() {
  for _ in $(seq 1 60); do
    [ "$(docker logs "$1" 2>&1 | grep -c -- "$3")" -ge "$2" ] && return 0
    sleep 1
  done
  return 1
}
coder_fail() { echo "--- $1 log:" >&2; docker logs "$1" 2>&1 | tail -20 >&2; fail "$2"; }

coder_run m-coder 2203 https://coder-stub.test:8443/ --mount "type=bind,source=$work/croot,target=/root"
waitssh 2203 || coder_fail m-coder "Coder mode: no SSH login within 40 s"
# The mount is root's and cloudana's now (0711 / 0700): read it as root.
for _ in $(seq 1 60); do sudo test -s "$work/croot/cloudana/agent-ran" && break; sleep 1; done
sudo test -s "$work/croot/cloudana/agent-ran" || { cat "$stub/serve.log" >&2; coder_fail m-coder "Coder mode: the agent did not run"; }
ran="$(sudo cat "$work/croot/cloudana/agent-ran")"
[ "$ran" = "1000 token https://coder-stub.test:8443 ${#token}" ] || coder_fail m-coder "Coder mode: agent ran as/with '$ran'"
sshx 2203 root 'test "$(stat -c %U:%a /usr/local/bin/coder)" = root:755 && test "$(stat -c %a /root)" = 711' \
  || coder_fail m-coder "Coder mode: agent binary or /root modes wrong"
[ "$(sshx 2203 cloudana 'echo ~; ls /root 2>/dev/null | wc -l')" = "$(printf '/root/cloudana\n0')" ] \
  || coder_fail m-coder "Coder mode: cloudana's home is not /root/cloudana, or cloudana can list /root"
if docker logs m-coder 2>&1 | grep -q "$token"; then coder_fail m-coder "Coder mode: the token is in the log"; fi
echo "   ok: agent downloaded over HTTPS, root-owned, run as cloudana (uid 1000) with token auth; home on the volume; token not logged"

coder_run m-coder-dns 2204 https://coder.invalid
waitlog m-coder-dns 2 "retrying the Coder agent" || coder_fail m-coder-dns "unreachable Coder URL: no retries"
docker logs m-coder-dns 2>&1 | grep -q "retrying the Coder agent in 10s" || coder_fail m-coder-dns "unreachable Coder URL: no backoff"
waitssh 2204 || coder_fail m-coder-dns "unreachable Coder URL: SSH down"
if docker logs m-coder-dns 2>&1 | grep -q "$token"; then coder_fail m-coder-dns "the token is in the log"; fi
echo "   ok: unreachable Coder URL retries with backoff (5 s, 10 s, …) and SSH keeps working"

coder_run m-coder-notelf 2205 https://coder-stub.test:8443/notelf
waitlog m-coder-notelf 1 "is not a Linux executable" || coder_fail m-coder-notelf "a non-executable download was not refused"
waitssh 2205 && sshx 2205 root 'test ! -e /usr/local/bin/coder' || coder_fail m-coder-notelf "a non-executable download was installed"
echo "   ok: a download that is not an executable is refused and not installed"

coder_run m-coder-off 2206 http://coder-stub.test:8443
waitssh 2206 || coder_fail m-coder-off "invalid Coder URL: SSH down"
docker logs m-coder-off 2>&1 | grep -q "Coder mode off: CODER_AGENT_URL must be https" || coder_fail m-coder-off "an http URL did not turn Coder mode off"
[ "$(sshx 2206 cloudana 'echo ~')" = /home/cloudana ] || coder_fail m-coder-off "Coder mode off but cloudana's home moved"
echo "   ok: an http:// URL turns Coder mode off; the box is the plain machine"

if [ "$runtime" = runsc ]; then
  # Which capability is each one for? Drop one at a time (informational: the assertions above are the test).
  echo "== 3. MACHINE_CAPS minus one ($runtime): login · pty login · apt-get install"
  port=2210
  for drop in "${CAPS[@]}"; do
    port=$((port + 1))
    args=()
    for c in "${CAPS[@]}"; do [ "$c" = "$drop" ] || args+=("$c"); done
    probe "without $drop" "$port" "${args[@]}"
  done
fi
echo "smoke test passed ($runtime)"
