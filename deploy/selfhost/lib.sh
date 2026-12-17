# shellcheck shell=bash disable=SC2034
# (the variables set here are used by the scripts that source this file)
# Shared by the scripts in deploy/selfhost (sourced, not run).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
[ -f .env ] || { echo "deploy/selfhost/.env is missing (cp .env.example .env)" >&2; exit 1; }
# One value from .env without sourcing it (last uncommented NAME=value wins), else the given default.
envval() {
  local v
  v="$(sed -n "s/^$1=//p" .env | tail -n 1)"
  printf '%s' "${v:-${2:-}}"
}
COMPOSE=(docker compose -f "$HERE/compose.yaml")
SECRETS_DIR="$(envval CLOUDANA_SECRETS_DIR /etc/cloudana)"
DATA_DIR="$(envval CLOUDANA_DATA_DIR /var/lib/cloudana)"

die() { echo "$*" >&2; exit 1; }

# The replica target must be authenticated: S3 over TLS, or SFTP only to a private (WireGuard) address, because
# Litestream 0.3 does not verify an SFTP server's host key (litestream.yml).
check_replica() {
  local url endpoint host
  url="$(envval LITESTREAM_REPLICA_URL)"
  endpoint="$(envval LITESTREAM_S3_ENDPOINT)"
  case "$url" in
    s3://*)
      case "$endpoint" in http://*) die "LITESTREAM_S3_ENDPOINT must be https:// (got $endpoint)" ;; esac ;;
    sftp://*)
      host="${url#sftp://}"; host="${host#*@}"; host="${host%%[:/]*}"
      [[ "$host" =~ ^10\. || "$host" =~ ^192\.168\. || "$host" =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]] ||
        die "sftp replica host $host is not a private (WireGuard) address; use the tunnel address or S3 over TLS" ;;
    "") die "LITESTREAM_REPLICA_URL is not set in .env" ;;
    *) die "LITESTREAM_REPLICA_URL must be s3:// or sftp:// (got ${url%%://*}://)" ;;
  esac
}

# Unix time of the newest WAL segment in the replica (the "end" column of `litestream generations`), or nothing.
replica_updated_at() {
  local end
  end="$("${COMPOSE[@]}" run --rm --no-deps -T litestream generations -config /etc/litestream.yml /data/cloudana.sqlite 2>/dev/null |
    awk 'NR > 1 && $NF ~ /^[0-9]{4}-/ { print $NF }' | sort | tail -n 1)"
  if [ -n "$end" ]; then date -u -d "$end" +%s; fi
}
