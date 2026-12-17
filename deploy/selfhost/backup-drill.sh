#!/usr/bin/env bash
# Restore drill: the latest Litestream replica into a temporary directory, then db-check (SQLite integrity, every
# schema.sql table present, row counts) in the `dbcheck` tool container (no network, no fixed address, so it runs
# next to the live stack). Touches nothing of the running stack. Run it monthly and after every change to
# litestream.yml (README.md "Backups"). Exit 1 when the restore or the check fails.
#   sudo ./backup-drill.sh
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
check_replica

TMP="$(mktemp -d /tmp/cloudana-drill.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
chown 1000:1000 "$TMP"

echo "== replica generations"
"${COMPOSE[@]}" run --rm --no-deps -T litestream generations -config /etc/litestream.yml /data/cloudana.sqlite

echo "== restore latest into $TMP"
start=$(date +%s)
"${COMPOSE[@]}" run --rm --no-deps -T -v "$TMP:/restore" litestream \
  restore -config /etc/litestream.yml -o /restore/cloudana.sqlite /data/cloudana.sqlite
echo "restored in $(( $(date +%s) - start )) s, $(du -h "$TMP/cloudana.sqlite" | cut -f1)"

echo "== check"
"${COMPOSE[@]}" --profile tools run --rm -T -v "$TMP:/restore" dbcheck /restore/cloudana.sqlite /app/client/api/schema.sql
echo "backup drill: ok"
