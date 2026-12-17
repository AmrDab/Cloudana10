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
