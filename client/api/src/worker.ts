/**
 * Cloudflare Workers entry point — api.cloudana.io.
 *
 * Storage: Cloudflare D1 (SQL) + KV (key-value), bound per request.
 * Everything else (middleware, security policy, routers, OpenAPI) comes from
 * app.ts and is shared with the Node runtime (index.ts), which mounts the same
 * routers and adds only /metrics and a 60 s cron tick.
 */
import type { MiddlewareHandler } from "hono";
import { buildApp, type AppEnv } from "./app.js";
import { initStorage, getD1 } from "./lib/storage.js";
import { resetEnv } from "./config/env.js";
import { relayFromBinding, setRelay } from "./lib/relay.js";
import { r2Artifacts, setArtifactStore } from "./lib/artifacts.js";
import { setRateLimiters, setStrictCounter } from "./middleware/rate-limit.js";
import { agentDocs } from "./agent-docs.js";

/** RPC surface of relay/src/rate-limiter.ts RateLimiterDO. */
type StrictStub = { hit(limit: number, windowSec: number): Promise<{ success: boolean; remaining: number }> };

type Bindings = {
  DB: D1Database;
  CLOUDANA_KV: KVNamespace;
  /** Node relay Durable Objects (script_name = cloudana-relay); absent → relayed deployments are not probed. */
  RELAY?: DurableObjectNamespace;
  /** Job artifacts (R2 cloudana-artifacts); absent → finished jobs keep their matrices in D1. */
  ARTIFACTS?: R2Bucket;
  /** Strict rate-limit counters (RateLimiterDO on cloudana-relay); absent → the approximate RL_* bindings / KV. */
  RATE_LIMITER?: DurableObjectNamespace;
  [key: string]: unknown;
};

/** Copy the Worker's string bindings into process.env (getEnv reads it), re-parsing when one changed. */
function bridgeEnv(env: Record<string, unknown>): void {
  let changed = false;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && process.env[key] !== value) {
      process.env[key] = value;
      changed = true;
    }
  }
  if (changed) resetEnv();
}

/** Bridge Worker bindings into the process-style config the services expect. */
const bindBindings: MiddlewareHandler<AppEnv<Bindings>> = async (c, next) => {
  bridgeEnv(c.env);
  initStorage(c.env.DB, c.env.CLOUDANA_KV);
  setRelay(c.env.RELAY ? relayFromBinding(c.env.RELAY) : null);
  setArtifactStore(c.env.ARTIFACTS ? r2Artifacts(c.env.ARTIFACTS) : null);
  setRateLimiters(c.env);
  const ns = c.env.RATE_LIMITER;
  setStrictCounter(ns ? { hit: (key, limit, windowSec) => (ns.get(ns.idFromName(key)) as unknown as StrictStub).hit(limit, windowSec) } : null);
  await next();
};

const app = buildApp<Bindings>({
  runtime: "cloudflare-workers",
  pre: [bindBindings],
  agentDocs,
  checks: async () => {
    try {
      await getD1().prepare("SELECT 1").first();
      return { d1: "connected" };
    } catch (err) {
      return { d1: err instanceof Error ? err.message : "disconnected" };
    }
  },
});

/**
 * Cron (wrangler.toml [triggers], every minute): node duties (requeue dead nodes, preempt, assign
 * matmul work) moved off the heartbeat; finished jobs' matrices into R2; the price controller (steps at
 * most once per hour); the v2 Settlement Deposited watcher (inactive until SETTLEMENT_ADDRESS is set); and spend webhook
 * deliveries (webhooks.service). Each binds env/storage
 * itself; one failing job never blocks the others.
 */
async function scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext): Promise<void> {
  // The same config the requests see (CHAIN_ID decides which database is acceptable), before the schema check.
  bridgeEnv(env);
  initStorage(env.DB, env.CLOUDANA_KV);
  // New columns land on the first request after a deploy; a cron tick before it must not hit "no such column". A
  // database of the other network runs no job at all (no duties, deposits or price steps against it).
  const gate = await (await import("./lib/schema.js")).schemaGate();
  if (gate !== "ok") {
    console.error(`[cron] skipped: this Worker's database ${gate === "mismatch" ? "belongs to another network (CHAIN_ID vs schema_meta.chain_id)" : "is not verified yet (mainnet)"}`);
    return;
  }
  // Maintenance mode (lib/maintenance.ts): every job below writes, so none runs while the database is frozen.
  if (await (await import("./lib/maintenance.js")).maintenanceOn({ fresh: true })) {
    console.warn("[cron] skipped: maintenance mode");
    return;
  }
  setRelay(env.RELAY ? relayFromBinding(env.RELAY) : null);
  setArtifactStore(env.ARTIFACTS ? r2Artifacts(env.ARTIFACTS) : null);
  const [{ runDutiesCron }, { runPriceControllerCron }, { runDepositWatcherCron }, { moveJobArtifacts, sweepChallenges }, { runStorageCron }, { deliverWebhooks }] = await Promise.all([
    import("./services/deployment-duties.service.js"),
    import("./services/pricing.service.js"),
    import("./services/deposit-watcher.service.js"),
    import("./services/jobs.service.js"),
    import("./services/storage.service.js"),
    import("./services/webhooks.service.js"),
  ]);
  const jobs: Array<[string, () => Promise<unknown>]> = [
    ["duties", () => runDutiesCron(env as never)],
    ["artifacts", () => moveJobArtifacts()],
    ["challenges", () => sweepChallenges()],
    ["storage", () => runStorageCron(env)],
    ["price", () => runPriceControllerCron(env)],
    ["deposits", () => runDepositWatcherCron(env as never)],
    ["webhooks", () => deliverWebhooks()],
  ];
  ctx.waitUntil(
    Promise.all(
      jobs.map(([name, run]) => run().catch((err) => console.error(`[cron] ${name} failed:`, err))),
    ),
  );
}

export default { fetch: app.fetch, scheduled };
