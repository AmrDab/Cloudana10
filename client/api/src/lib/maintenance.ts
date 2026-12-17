/**
 * Maintenance mode (read-only switch for a cutover): POST /v1/admin/maintenance {on} stores schema_meta('maintenance').
 * While on, the API answers every write (non-GET/HEAD) with 503 `maintenance`, except admin routes (X-Internal-Key) and
 * node heartbeats (which then write last_seen only: routes/v1/nodes.ts); the keeper's epoch close is refused too, and
 * the cron runs no job (every one of them writes). GET
 * /health reports it. Works on both runtimes: each isolate re-reads the flag at most every MAINTENANCE_CACHE_MS (5 s),
 * so on the Worker wait that long after switching it on before treating the database as frozen.
 */
import type { MiddlewareHandler } from "hono";
import { getD1 } from "./storage.js";
import { fail } from "./http.js";
import { safeEqual } from "./safe-equal.js";
import { getEnv } from "../config/env.js";

export const MAINTENANCE_CACHE_MS = 5_000;

let cached: { on: boolean; at: number } | null = null;

/** Whether maintenance mode is on; `fresh` skips the per-isolate cache (the cron). A failed read counts as off. */
export async function maintenanceOn(opts: { fresh?: boolean; now?: number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now();
  if (!opts.fresh && cached && now - cached.at < MAINTENANCE_CACHE_MS) return cached.on;
  const row = await getD1()
    .prepare("SELECT value FROM schema_meta WHERE key = 'maintenance'")
    .first<{ value: string }>()
    .catch(() => null);
  const on = row?.value === "on";
  cached = { on, at: now };
  return on;
}

export async function setMaintenance(on: boolean): Promise<void> {
  await getD1()
    .prepare("INSERT INTO schema_meta (key, value) VALUES ('maintenance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(on ? "on" : "off")
    .run();
  cached = { on, at: Date.now() };
}

/** Tests: forget the cached flag. */
export function resetMaintenanceCache(): void {
  cached = null;
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Writes that go on during maintenance: heartbeats keep nodes online and learning; admin calls switch it back off. */
const HEARTBEAT = "/v1/nodes/heartbeat";
/** An admin route that writes the ledger: refused while on, so a final export sees every epoch the API closed. */
const EPOCH_CLOSE = "/v1/admin/epochs/close";

async function internalCaller(header: string | undefined): Promise<boolean> {
  const key = getEnv().INTERNAL_API_KEY;
  return !!key && !!header && (await safeEqual(header, key));
}

export const maintenanceGate: MiddlewareHandler = async (c, next) => {
  const path = c.req.path;
  if (READS.has(c.req.method) || path === HEARTBEAT) return next();
  // Admin routes, and the gateway's internal calls (POST /v1/deployments/{id}/ssh), carry X-Internal-Key.
  if (path !== EPOCH_CLOSE && (path.startsWith("/v1/admin/") || (await internalCaller(c.req.header("x-internal-key"))))) return next();
  if (!(await maintenanceOn())) return next();
  c.header("Retry-After", "60");
  return fail(c, "maintenance", "The API is in maintenance (read-only); writes are refused for a few minutes. Try again shortly.");
};
