/**
 * Self-hosted API (Node runtime, GEOIP_DB_PATH): without request.cf, a node's region and ASN come from an offline MMDB
 * file (DB-IP Lite / GeoLite2 format) looked up by the trusted client IP. No file → today's behaviour (null, region kept).
 * request.cf, when present, still wins.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { resetEnv } from "../src/config/env.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { openGeoLookup } from "../src/lib/geoip.js";
import { requestAsn, requestRegion, setGeoLookup } from "../src/services/regions.js";
import { buildMmdb } from "./helpers/mmdb.js";

let dir: string;
let city: string;
let asn: string;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  await setupV1Db({ TRUST_PROXY: "true" });
  app = buildApp({ runtime: "node" });
  dir = mkdtempSync(path.join(tmpdir(), "cloudana-geoip-"));
  city = path.join(dir, "city.mmdb");
  asn = path.join(dir, "asn.mmdb");
  writeFileSync(
    city,
    buildMmdb([
      ["203.0.113.0/24", { continent: { code: "NA" }, country: { iso_code: "US" }, subdivisions: [{ iso_code: "VA" }] }],
      ["198.51.100.0/24", { continent: { code: "EU" }, country: { iso_code: "DE" } }],
      ["192.0.2.0/24", { continent: { code: "AS" }, country: { iso_code: "IN" } }],
    ]),
  );
  writeFileSync(asn, buildMmdb([["203.0.113.0/24", { autonomous_system_number: 64500, autonomous_system_organization: "Example" }]], "Test-ASN"));
});
afterEach(() => setGeoLookup(null));
afterAll(() => {
  delete process.env.TRUST_PROXY;
  resetEnv();
  rmSync(dir, { recursive: true, force: true });
});

const plain = () => new Request("http://api.test/");

describe("openGeoLookup", () => {
  it("maps country, US state, continent and ASN to the request.cf fields; merges a city and an ASN file", () => {
    const look = openGeoLookup(`${city}, ${asn}`);
    expect(look("203.0.113.7")).toEqual({ country: "US", continent: "NA", regionCode: "VA", asn: 64500 });
    expect(look("198.51.100.1")).toEqual({ country: "DE", continent: "EU" });
    expect(look("10.0.0.1")).toBeNull(); // not in the file
    expect(look("2001:db8::1")).toBeNull(); // IPv6 in an IPv4-only file: no answer, no throw
  });

  it("fails fast on a file that cannot be read", () => {
    expect(() => openGeoLookup(path.join(dir, "missing.mmdb"))).toThrow();
  });
});

describe("requestRegion / requestAsn without request.cf", () => {
  it("are null without a GeoIP lookup (today's behaviour)", () => {
    expect(requestRegion(plain(), "203.0.113.7")).toBeNull();
    expect(requestAsn(plain(), "203.0.113.7")).toBeUndefined();
  });

  it("use the lookup of the trusted client IP, mapped as regionFromCf maps Cloudflare's view", () => {
    setGeoLookup(openGeoLookup(`${city},${asn}`));
    expect(requestRegion(plain(), "203.0.113.7")).toBe("us-east");
    expect(requestAsn(plain(), "203.0.113.7")).toBe(64500);
    expect(requestRegion(plain(), "198.51.100.1")).toBe("eu-central");
    expect(requestRegion(plain(), "192.0.2.1")).toBe("asia-south");
    // Unknown address or unknown IP: nothing places it, so the stored region is kept.
    expect(requestRegion(plain(), "10.0.0.1")).toBeNull();
    expect(requestRegion(plain(), "unknown")).toBeNull();
    expect(requestRegion(plain())).toBeNull();
  });

  it("request.cf (the Worker) still wins over the lookup", () => {
    setGeoLookup(openGeoLookup(city));
    const req = plain();
    Object.defineProperty(req, "cf", { value: { country: "GB", continent: "EU", asn: 13335 } });
    expect(requestRegion(req, "203.0.113.7")).toBe("uk");
    expect(requestAsn(req, "203.0.113.7")).toBe(13335);
  });
});

async function announce(node: PrivateKeyAccount, forwardedFor: string) {
  const path = "/v1/nodes/announce";
  const body = JSON.stringify({ manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" }, benchmarkMmacPerSec: 100, workTypes: ["matmul"] });
  const ts = String(Date.now());
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature,
      // Spoofed by the client: ignored behind the proxy. The proxy's entry is the last one.
      "cf-connecting-ip": "198.51.100.1",
      "x-forwarded-for": forwardedFor,
    },
    body,
  });
}

describe("a node announcing through the proxy", () => {
  it("gets the region and ASN of the address the proxy saw", async () => {
    setGeoLookup(openGeoLookup(`${city},${asn}`));
    const node = privateKeyToAccount(generatePrivateKey());
    expect((await announce(node, "192.0.2.9, 203.0.113.50")).status).toBe(200);
    const row = await getD1().prepare("SELECT region, asn FROM nodes WHERE address = ?").bind(node.address.toLowerCase()).first<{ region: string; asn: number }>();
    expect(row).toEqual({ region: "us-east", asn: 64500 });
  });
});
