#!/usr/bin/env bash
# Alerts when the database replica falls behind: the newest WAL segment in LITESTREAM_REPLICA_URL must be younger
# than REPLICA_MAX_AGE_MINUTES (default 15; the API's once-a-minute cron normally writes, so a replica that stops
# moving means replication stopped; raise the limit if a quiet system alerts). On success it pings REPLICA_HEARTBEAT_URL when set (a dead-man's-switch service alerts when the pings
# stop, which also covers this server being down); on failure it logs to syslog and exits 1. Cron on the primary:
#   */5 * * * * root /opt/cloudana/deploy/selfhost/replica-age-check.sh >> /var/log/cloudana-replica.log 2>&1
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
check_replica

max_min="$(envval REPLICA_MAX_AGE_MINUTES 15)"
heartbeat="$(envval REPLICA_HEARTBEAT_URL)"
updated="$(replica_updated_at || true)"
now="$(date +%s)"
if [ -z "$updated" ]; then
  msg="cloudana replica: cannot read the replica's generations"
elif [ $(( now - updated )) -gt $(( max_min * 60 )) ]; then
  msg="cloudana replica: newest WAL segment is $(( (now - updated) / 60 )) min old (limit $max_min)"
else
  echo "$(date -u +%FT%TZ) replica ok: $(( now - updated )) s behind"
  [ -z "$heartbeat" ] || curl -fsS -m 10 -o /dev/null "$heartbeat" || echo "heartbeat ping failed" >&2
  exit 0
fi
echo "$(date -u +%FT%TZ) $msg" >&2
logger -p user.err -t cloudana "$msg" || true
exit 1
