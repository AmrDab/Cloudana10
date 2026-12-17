#!/usr/bin/env bash
# Copies the API's artifacts ($CLOUDANA_DATA_DIR/api/artifacts) to server B with rsync over SSH. Copy only by default;
# ARTIFACTS_SYNC_DELETE=1 also removes on B what the API removed. One run at a time (flock). Cron (README.md):
#   */15 * * * * root /opt/cloudana/deploy/selfhost/artifacts-sync.sh >> /var/log/cloudana-artifacts-sync.log 2>&1
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

TARGET="$(envval ARTIFACTS_SYNC_TARGET)"
[ -n "$TARGET" ] || { echo "ARTIFACTS_SYNC_TARGET is not set in .env" >&2; exit 1; }
KEY="$(envval ARTIFACTS_SYNC_SSH_KEY "$SECRETS_DIR/artifacts-sync/id_ed25519")"
delete=()
[ "$(envval ARTIFACTS_SYNC_DELETE)" = 1 ] && delete=(--delete-after)

exec 9>/run/lock/cloudana-artifacts-sync.lock
flock -n 9 || { echo "$(date -u +%FT%TZ) previous sync still running"; exit 0; }

# StrictHostKeyChecking=yes: B's host key must already be in root's known_hosts (README.md first start).
rsync -a --partial "${delete[@]}" \
  -e "ssh -i $KEY -o BatchMode=yes -o StrictHostKeyChecking=yes" \
  "$DATA_DIR/api/artifacts/" "$TARGET"
echo "$(date -u +%FT%TZ) artifacts synced to $TARGET"
