#!/usr/bin/env bash
# Restore drill: the latest Litestream replica into a temporary directory, then db-check (SQLite integrity, every
# schema.sql table present, row counts). Touches nothing of the running stack. Run it monthly and after every change
# to litestream.yml (README.md "Backups"). Exit 1 when the restore or the check fails.
#   sudo ./backup-drill.sh
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

TMP="$(mktemp -d /tmp/cloudana-drill.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
chown 1000:1000 "$TMP"

echo "== replica generations"
"${COMPOSE[@]}" run --rm --no-deps litestream generations -config /etc/litestream.yml /data/cloudana.sqlite

echo "== restore latest into $TMP"
start=$(date +%s)
"${COMPOSE[@]}" run --rm --no-deps -v "$TMP:/restore" litestream \
  restore -config /etc/litestream.yml -o /restore/cloudana.sqlite /data/cloudana.sqlite
echo "restored in $(( $(date +%s) - start )) s, $(du -h "$TMP/cloudana.sqlite" | cut -f1)"

echo "== check"
"${COMPOSE[@]}" run --rm --no-deps -v "$TMP:/restore" -v "$HERE/scripts:/scripts:ro" --entrypoint node api \
  /scripts/db-check.mjs /restore/cloudana.sqlite /app/client/api/schema.sql
echo "backup drill: ok"
