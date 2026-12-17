/**
 * Maintenance mode (read-only switch for a cutover): POST /v1/admin/maintenance {on} stores schema_meta('maintenance').
 * While on, the API answers every write (non-GET/HEAD) with 503 `maintenance`, except:
 * - node heartbeats, which then write liveness only (nodes.last_seen, plus the node_nonces row every signed node
 *   request writes): routes/v1/nodes.ts;
 * - the gateway's internal calls (X-Internal-Key on a non-admin route: POST /v1/deployments/{id}/ssh);
 * - admin routes (X-Internal-Key), which an operator runs by hand: maintenance itself, rekey, epochs/{id}/vetoed,
 *   epochs/{id}/entries/{entryId}/claw, claws/{jobId}/reverse, refunds/{id}/cancel, nodes/accounts suspend, fleets
 *   verified/region, deployments abuse/stop, templates/refresh, egress queries and waitlist. Run none of them after the
 *   final export.
 * The keeper's ledger writes (epochs/close, epochs/{id}/posted, epochs/{id}/settled) are refused, so the keeper retries
 * them against the new API, and the cron runs no job (every one of them writes). GET /health reports the flag.
 * Works on both runtimes: each isolate re-reads the flag at most every MAINTENANCE_CACHE_MS (5 s). After switching it on,
 * wait about 60 s (one cron pass, so a job that started before the switch has finished) before the final export.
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
/** The keeper's ledger writes: refused while on, so the final export holds every epoch state the keeper reported. */
const KEEPER_WRITE = /^\/v1\/admin\/epochs\/(close|[^/]+\/(posted|settled))$/;

async function internalCaller(header: string | undefined): Promise<boolean> {
  const key = getEnv().INTERNAL_API_KEY;
  return !!key && !!header && (await safeEqual(header, key));
}

export const maintenanceGate: MiddlewareHandler = async (c, next) => {
  const path = c.req.path;
  if (READS.has(c.req.method) || path === HEARTBEAT) return next();
  // Admin routes, and the gateway's internal calls (POST /v1/deployments/{id}/ssh), carry X-Internal-Key.
  if (!KEEPER_WRITE.test(path) && (path.startsWith("/v1/admin/") || (await internalCaller(c.req.header("x-internal-key"))))) return next();
  if (!(await maintenanceOn())) return next();
  c.header("Retry-After", "60");
  return fail(c, "maintenance", "The API is in maintenance (read-only); writes are refused for a few minutes. Try again shortly.");
};
