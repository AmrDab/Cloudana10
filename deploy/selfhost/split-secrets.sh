#!/usr/bin/env bash
# Splits the one secrets file written by scripts/selfhost/gen-secrets.mjs into per-service files, so each container
# sees only its own secrets (compose.yaml). Prints names, never values. Files are root-owned, mode 600.
#   api.env       INSTRUCTION_SIGNING_KEY JWT_SECRET STORAGE_KEK RELAY_TICKET_SECRET INTERNAL_API_KEY
#                 (+ STORAGE_KEK_OLD JWT_SECRET_PREVIOUS JWT_SECRET_PREVIOUS_UNTIL STRIPE_SECRET_KEY
#                    STRIPE_WEBHOOK_SECRET PINATA_JWT when present)
#   relay.env     RELAY_TICKET_SECRET INTERNAL_API_KEY
#   internal.env  INTERNAL_API_KEY (gateway and keeper; the keeper's chain keys stay in keeper.env, written by hand)
# Run again after every rotation, then `docker compose up -d` (README.md "Secrets").
#   sudo ./split-secrets.sh [path/to/secrets.env]
# a relative path is relative to where you ran the script: resolve it before lib.sh changes directory
arg="${1:-}"
[ -z "$arg" ] || arg="$(realpath -- "$arg")"
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

src="${arg:-$SECRETS_DIR/secrets.env}"
[ -r "$src" ] || { echo "cannot read $src" >&2; exit 1; }
umask 077

has() { grep -qE "^$1=." "$src"; }

# write <file> <required names...> -- <optional names...>
write() {
  local out="$SECRETS_DIR/$1" optional=0 k names=()
  shift
  local tmp
  tmp="$(mktemp "$SECRETS_DIR/.split.XXXXXX")"
  for k in "$@"; do
    if [ "$k" = "--" ]; then optional=1; continue; fi
    if has "$k"; then
      grep -E "^$k=" "$src" | tail -n 1 >> "$tmp"
      names+=("$k")
    elif [ "$optional" = 0 ]; then
      rm -f "$tmp"
      echo "$k is missing from $src: nothing written for $out" >&2
      exit 1
    fi
  done
  chown root:root "$tmp" 2>/dev/null || true
  chmod 600 "$tmp"
  mv "$tmp" "$out"
  echo "wrote $out: ${names[*]}"
}

write api.env INSTRUCTION_SIGNING_KEY JWT_SECRET STORAGE_KEK RELAY_TICKET_SECRET INTERNAL_API_KEY \
  -- STORAGE_KEK_OLD JWT_SECRET_PREVIOUS JWT_SECRET_PREVIOUS_UNTIL STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET PINATA_JWT
write relay.env RELAY_TICKET_SECRET INTERNAL_API_KEY
write internal.env INTERNAL_API_KEY
