#!/usr/bin/env bash
# Downloads this month's DB-IP Lite City and ASN databases (MMDB, CC BY 4.0: "IP geolocation by DB-IP") into
# $CLOUDANA_DATA_DIR/geoip and restarts the API when they changed. The files stay out of git. Monthly cron (README.md):
#   0 4 3 * * root /opt/cloudana/deploy/selfhost/geoip-update.sh >> /var/log/cloudana-geoip.log 2>&1
# .env: GEOIP_DB_PATH=/geoip/dbip-city-lite.mmdb,/geoip/dbip-asn-lite.mmdb
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

dir="$DATA_DIR/geoip"
month="$(date -u +%Y-%m)"
install -d -o 1000 -g 1000 "$dir"
changed=0
for db in city asn; do
  tmp="$(mktemp "$dir/.dbip-$db.XXXXXX")"
  if curl -fsSL -m 300 "https://download.db-ip.com/free/dbip-$db-lite-$month.mmdb.gz" | gunzip > "$tmp" && [ -s "$tmp" ]; then
    if ! cmp -s "$tmp" "$dir/dbip-$db-lite.mmdb"; then
      chmod 644 "$tmp" && mv "$tmp" "$dir/dbip-$db-lite.mmdb" && changed=1
    else
      rm -f "$tmp"
    fi
  else
    rm -f "$tmp"
    echo "$(date -u +%FT%TZ) dbip-$db-lite-$month not available yet; keeping the current file" >&2
  fi
done
if [ "$changed" = 1 ]; then
  "${COMPOSE[@]}" restart api
  echo "$(date -u +%FT%TZ) GeoIP updated to $month, api restarted"
fi
