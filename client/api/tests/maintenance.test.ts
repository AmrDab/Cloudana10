/**
 * Maintenance mode (lib/maintenance.ts): POST /v1/admin/maintenance {on} stores the switch in schema_meta; while on, every
 * non-GET/HEAD request except admin routes and node heartbeats answers 503 maintenance, the keeper's epoch close is
 * refused, the cron skips its jobs (maintenanceOn fresh), and GET /health reports it.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { MAINTENANCE_CACHE_MS, maintenanceOn, resetMaintenanceCache } from "../src/lib/maintenance.js";

const KEY = randomBytes(32).toString("hex");
let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.77.0.${++seq % 250}`);
  return app.request(path, { ...init, headers });
}
const admin = (path: string, body?: unknown, key = KEY, extra: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { "X-Internal-Key": key, "Content-Type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
const setMode = (on: boolean) => admin("/v1/admin/maintenance", { on });

beforeAll(async () => {
  await setupV1Db({ INTERNAL_API_KEY: KEY, DEV_MODE: "true" });
  app = buildApp({ runtime: "node" });
});
afterEach(async () => {
  await setMode(false);
});

describe("POST /v1/admin/maintenance", () => {
  it("needs X-Internal-Key and a boolean", async () => {
    expect((await call("/v1/admin/maintenance", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"on":true}' })).status).toBe(401);
    expect((await admin("/v1/admin/maintenance", { on: true }, "wrong-key-wrong-key")).status).toBe(401);
    expect((await admin("/v1/admin/maintenance", { on: "yes" })).status).toBe(400);
    expect(await maintenanceOn({ fresh: true })).toBe(false);
  });

  it("stores the switch; /health reports it; the cron's fresh read sees it", async () => {
    expect((await (await call("/health")).json()).maintenance).toBe(false);
    const res = await setMode(true);
    expect(await res.json()).toEqual({ status: "success", maintenance: true });
    expect((await getD1().prepare("SELECT value FROM schema_meta WHERE key = 'maintenance'").first<{ value: string }>())?.value).toBe("on");
    const health = await call("/health");
    expect(health.status).toBe(200);
    expect((await health.json()).maintenance).toBe(true);
    expect(await maintenanceOn({ fresh: true })).toBe(true);
    await setMode(false);
    expect(await maintenanceOn({ fresh: true })).toBe(false);
  });

  it("another isolate sees a change within the cache window", async () => {
    resetMaintenanceCache();
    const t0 = Date.now();
    expect(await maintenanceOn({ now: t0 })).toBe(false);
    // Another isolate switched it on (written straight to the database).
    await getD1().prepare("INSERT INTO schema_meta (key, value) VALUES ('maintenance', 'on') ON CONFLICT(key) DO UPDATE SET value = 'on'").run();
    expect(await maintenanceOn({ now: t0 + 1 })).toBe(false); // cached
    expect(await maintenanceOn({ now: t0 + MAINTENANCE_CACHE_MS })).toBe(true);
  });
});

describe("while maintenance is on", () => {
  it("refuses writes with 503 maintenance; reads go on", async () => {
    const jwt = await generateToken("0x" + "c1".repeat(20));
    await setMode(true);
    const write = await call("/v1/dev/credits", { method: "POST", headers: { Authorization: `Bearer ${jwt}` } });
    expect(write.status).toBe(503);
    expect(write.headers.get("Retry-After")).toBe("60");
    expect((await write.json()).error.code).toBe("maintenance");
    for (const [method, path] of [["PUT", "/v1/account/webhook"], ["DELETE", "/v1/keys/x"], ["PATCH", "/v1/deployments/x"], ["POST", "/mcp"], ["POST", "/oauth/token"]]) {
      expect((await call(path, { method, headers: { Authorization: `Bearer ${jwt}` } })).status, `${method} ${path}`).toBe(503);
    }
    expect((await call("/v1/network")).status).toBe(200);
    expect((await call("/v1/account", { headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
    expect((await call("/health", { method: "HEAD" })).status).toBe(200);
    await setMode(false);
    expect((await call("/v1/dev/credits", { method: "POST", headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
  });

  it("lets node heartbeats and admin routes through, but not the epoch close", async () => {
    await setMode(true);
    // Unsigned, so the node check answers 401: the request got past the maintenance gate.
    expect((await call("/v1/nodes/heartbeat", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call("/v1/nodes/announce", { method: "POST", body: "{}" })).status).toBe(503);
    expect((await admin("/v1/admin/nodes/0x" + "d".repeat(40) + "/suspend", { reason: "test" })).status).toBe(404);
    const close = await admin("/v1/admin/epochs/close");
    expect(close.status).toBe(503);
    expect((await close.json()).error.code).toBe("maintenance");
    // A non-admin route called with the internal key (the gateway's ssh lookup, with the visitor's bearer) is an internal
    // caller: through. A wrong key there is just a write.
    const visitor = { Authorization: `Bearer ${await generateToken("0x" + "c2".repeat(20))}` };
    expect((await admin("/v1/deployments/none/ssh", {}, KEY, visitor)).status).not.toBe(503);
    expect((await admin("/v1/deployments/none/ssh", {}, "x".repeat(32), visitor)).status).toBe(503);
  });
});
