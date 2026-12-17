/**
 * Regions (docs/REGIONS.md): where a container, workstation, machine or endpoint runs (spec.placement.region).
 *
 * A node's region is derived at announce and heartbeat from Cloudflare's view of the request (request.cf: country,
 * regionCode, continent) — regionFromCf, a pure function. An admin may set a region on a fleet
 * (POST /v1/admin/fleets/{id}/region); it wins for every node of that fleet (effectiveRegionSql). A node behind a VPN
 * gets the VPN exit's country, so verified fleets should carry an override. Off Cloudflare (Node runtime) the same fields
 * come from an offline GeoIP database (GEOIP_DB_PATH, lib/geoip.ts) looked up by the trusted client IP.
 */

/** The fixed list, in the order the console and GET /v1/network show it. Labels name the area, never a provider. */
export const REGIONS = [
  { id: "us-east", label: "US East · Virginia" },
  { id: "us-central", label: "US Central · Texas" },
  { id: "us-west", label: "US West · California" },
  { id: "ca", label: "Canada" },
  { id: "eu-west", label: "Europe West · Paris" },
  { id: "eu-central", label: "Europe Central · Frankfurt" },
  { id: "uk", label: "UK · London" },
  { id: "asia-east", label: "Asia East · Tokyo" },
  { id: "asia-south", label: "Asia South · Mumbai" },
  { id: "oceania", label: "Oceania · Sydney" },
  { id: "sa", label: "South America · São Paulo" },
  { id: "africa", label: "Africa · Johannesburg" },
  { id: "other", label: "Other" },
] as const;

export type RegionId = (typeof REGIONS)[number]["id"];
export const REGION_IDS = REGIONS.map((r) => r.id) as [RegionId, ...RegionId[]];
export const regionLabel = (id: string): string | null => REGIONS.find((r) => r.id === id)?.label ?? null;

// US states (ISO 3166-2 subdivision codes) by time zone, roughly; every other state and DC is us-east.
const US_WEST = new Set(["AK", "AZ", "CA", "CO", "HI", "ID", "MT", "NM", "NV", "OR", "UT", "WA", "WY"]);
const US_CENTRAL = new Set(["AL", "AR", "IA", "IL", "KS", "LA", "MN", "MO", "MS", "ND", "NE", "OK", "SD", "TN", "TX", "WI"]);
const US_EAST = new Set([
  "CT", "DC", "DE", "FL", "GA", "IN", "KY", "MA", "MD", "ME", "MI", "NC", "NH", "NJ", "NY", "OH", "PA", "RI", "SC", "VA", "VT", "WV",
]);
const UK = new Set(["GB", "IM", "JE", "GG"]);
const EU_WEST = new Set(["AD", "BE", "ES", "FR", "GI", "IE", "LU", "MC", "NL", "PT"]);
const ASIA_SOUTH = new Set([
  "BD", "BT", "IN", "LK", "MV", "NP", "PK",
  // The Middle East: nearer Mumbai than Tokyo.
  "AE", "BH", "IL", "IQ", "IR", "JO", "KW", "LB", "OM", "PS", "QA", "SA", "SY", "YE",
]);

/** The fields of Cloudflare's request.cf this reads. */
export type CfGeo = { country?: string | null; regionCode?: string | null; continent?: string | null };

/**
 * The region of a request as Cloudflare places it. US → us-east/us-central/us-west by state (unknown state → other);
 * CA → ca; GB (and the Crown dependencies) → uk; Western Europe → eu-west, the rest of Europe → eu-central; South Asia
 * and the Middle East → asia-south, the rest of Asia → asia-east; continents OC, SA, AF → oceania, sa, africa. Anything
 * else (Mexico, Central America, Antarctica, Tor "T1", unknown "XX", no data) → other.
 */
export function regionFromCf(cf: CfGeo | null | undefined): RegionId {
  const country = (cf?.country ?? "").toUpperCase();
  const continent = (cf?.continent ?? "").toUpperCase();
  if (country === "US") {
    const state = (cf?.regionCode ?? "").toUpperCase().replace(/^US-/, "");
    return US_WEST.has(state) ? "us-west" : US_CENTRAL.has(state) ? "us-central" : US_EAST.has(state) ? "us-east" : "other";
  }
  if (country === "CA") return "ca";
  if (UK.has(country)) return "uk";
  if (EU_WEST.has(country)) return "eu-west";
  if (ASIA_SOUTH.has(country)) return "asia-south";
  switch (continent) {
    case "EU": return "eu-central";
    case "AS": return "asia-east";
    case "OC": return "oceania";
    case "SA": return "sa";
    case "AF": return "africa";
    default: return "other";
  }
}

/** What an offline GeoIP database says about an address: request.cf's fields plus the ASN. */
export type GeoInfo = CfGeo & { asn?: number | null };
export type GeoLookup = (ip: string) => GeoInfo | null;

let geoLookup: GeoLookup | null = null;

/** Node start-up (GEOIP_DB_PATH): where requests carry no request.cf, region and ASN come from this lookup. */
export function setGeoLookup(fn: GeoLookup | null): void {
  geoLookup = fn;
}

/** request.cf when present (the Worker); else the GeoIP lookup of `ip` (Node with GEOIP_DB_PATH); else null. */
function requestGeo(raw: Request, ip?: string): { geo: GeoInfo; fromCf: boolean } | null {
  const cf = (raw as Request & { cf?: GeoInfo }).cf;
  if (cf) return { geo: cf, fromCf: true };
  if (!geoLookup || !ip || ip === "unknown") return null;
  try {
    const geo = geoLookup(ip);
    return geo ? { geo, fromCf: false } : null;
  } catch {
    return null;
  }
}

/**
 * The request's region, or null when nothing places it (no request.cf and no GeoIP answer with a country or continent:
 * local stacks, tests, private addresses) so a stored region is kept. `ip`: the trusted client IP, for the GeoIP lookup.
 */
export function requestRegion(raw: Request, ip?: string): RegionId | null {
  const r = requestGeo(raw, ip);
  if (!r || (!r.fromCf && !r.geo.country && !r.geo.continent)) return null;
  return regionFromCf(r.geo);
}

/** The request's ASN (request.cf.asn, else the GeoIP lookup of `ip`), or undefined. */
export function requestAsn(raw: Request, ip?: string): number | undefined {
  const asn = requestGeo(raw, ip)?.geo.asn;
  return typeof asn === "number" ? asn : undefined;
}

/** SQL for a node's effective region: its fleet's admin override when set, else the region derived from its requests. */
export const effectiveRegionSql = (nodes: string) =>
  `COALESCE((SELECT rf.region_override FROM fleets rf WHERE rf.id = ${nodes}.fleet_id), ${nodes}.region)`;
