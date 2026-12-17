/**
 * Offline GeoIP for the Node runtime (GEOIP_DB_PATH): request.cf's country, US state, continent and ASN from MMDB files,
 * for services/regions.ts where no Cloudflare edge sets them. Accepts GeoIP2-format databases — DB-IP Lite (city or
 * country, and ASN; CC BY 4.0) or MaxMind GeoLite2 (City or Country, and ASN) — one path or a comma list; for each field
 * the first file that has it wins. A country-only database has no US state, so US nodes map to "other": use a city one.
 *
 * Node only: src/index.ts imports this file lazily when GEOIP_DB_PATH is set; the Worker never imports it.
 */
import { readFileSync } from "node:fs";
import { Reader, type Response } from "mmdb-lib";
import type { GeoInfo, GeoLookup } from "../services/regions.js";

type MmdbRecord = {
  country?: { iso_code?: string };
  registered_country?: { iso_code?: string };
  continent?: { code?: string };
  subdivisions?: Array<{ iso_code?: string }>;
  autonomous_system_number?: number;
};

/** Opens every file in `paths` (comma list); throws when one cannot be read or parsed (fail fast at start-up). */
export function openGeoLookup(paths: string): GeoLookup {
  const readers = paths
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => new Reader<Response>(readFileSync(p)));
  if (readers.length === 0) throw new Error("GEOIP_DB_PATH names no file");
  return (ip) => {
    const out: GeoInfo = {};
    for (const reader of readers) {
      let rec: MmdbRecord | null = null;
      try {
        rec = reader.get(ip) as MmdbRecord | null;
      } catch {
        rec = null; // not an address this database covers (e.g. IPv6 in an IPv4-only file)
      }
      if (!rec) continue;
      out.country ??= rec.country?.iso_code ?? rec.registered_country?.iso_code ?? undefined;
      out.continent ??= rec.continent?.code ?? undefined;
      out.regionCode ??= rec.subdivisions?.[0]?.iso_code ?? undefined;
      if (out.asn == null && typeof rec.autonomous_system_number === "number") out.asn = rec.autonomous_system_number;
    }
    return out.country || out.continent || out.asn != null ? out : null;
  };
}
