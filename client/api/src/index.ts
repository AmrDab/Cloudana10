/**
 * Node runtime entry point: the same API as the Cloudflare Worker (app.ts), on plain Node with embedded SQLite.
 *
 * What it is for: local development without Cloudflare, tests, and an independently operated orchestrator
 * (DECENTRALIZATION_ROADMAP.md phase 2 — "the orchestrator becomes replaceable"). It mounts exactly the routers the
 * Worker mounts and runs the same cron duties on a timer. The Akash/k3s/ssh2 orchestration that used to live only
 * here was removed on 2026-10-19 (ENGINEERING_BASELINE.md §5): it was never deployed and nothing reached it.
 *
 * Storage: the D1/KV-shaped interface the Worker uses, backed by node:sqlite (lib/sqlite-d1.ts), so services behave
 * identically on both runtimes. What the Worker gets from Cloudflare bindings comes from the environment here
 * (client/api/README.md "Run without Cloudflare"): job artifacts in a directory (ARTIFACTS_DIR), the Node relay over HTTP
 * (RELAY_INTERNAL_URL), region and ASN from an offline GeoIP file (GEOIP_DB_PATH), the client IP from our proxy
 * (TRUST_PROXY). Each unset → the feature is off (artifacts stay in SQLite, relayed deployments are not probed, regions
 * stay as stored).
 */
import "dotenv/config";

import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { buildApp } from "./app.js";
import { getEnv } from "./config/env.js";
import { initStorage, getD1 } from "./lib/storage.js";
import { createSqliteD1, createSqliteKV } from "./lib/sqlite-d1.js";
import { fsArtifacts, setArtifactStore } from "./lib/artifacts.js";
import { relayOverHttp, setRelay } from "./lib/relay.js";
import { setGeoLookup } from "./services/regions.js";
import { maintenanceOn } from "./lib/maintenance.js";
import { publicHttpsTransport } from "./lib/public-https.js";
import { setWebhookTransport } from "./services/webhooks.service.js";
import { metricsMiddleware, serializeMetrics } from "./middleware/metrics.js";
import { log } from "./lib/logger.js";

const L = log.api;

// Fail fast on a misconfigured runtime instead of discovering it per request.
const env = getEnv();

// Storage must exist before any router runs — the Worker does this per request.
initStorage(createSqliteD1(new URL("../schema.sql", import.meta.url)), createSqliteKV());

// The Worker's bindings, from the environment (each unset → that feature is off, as on a Worker without the binding).
if (env.ARTIFACTS_DIR) {
  setArtifactStore(fsArtifacts(env.ARTIFACTS_DIR));
  L.dim(`Job artifacts: ${env.ARTIFACTS_DIR}`);
}
if (env.RELAY_INTERNAL_URL) {
  if (!env.INTERNAL_API_KEY) throw new Error("RELAY_INTERNAL_URL needs INTERNAL_API_KEY (the relay refuses calls without it)");
  setRelay(relayOverHttp(env.RELAY_INTERNAL_URL, env.INTERNAL_API_KEY));
  L.dim(`Relay: ${env.RELAY_INTERNAL_URL}`);
}
// Spend webhooks reach public addresses only (the Worker's fetch cannot reach private networks; Node's could).
setWebhookTransport(publicHttpsTransport());
if (env.GEOIP_DB_PATH) {
  // Loaded only here: the GeoIP reader (mmdb-lib) never reaches the Worker bundle.
  const { openGeoLookup } = await import("./lib/geoip.js");
  setGeoLookup(openGeoLookup(env.GEOIP_DB_PATH));
  L.dim(`GeoIP: ${env.GEOIP_DB_PATH}`);
}

const app = buildApp({
  runtime: "node",
  pre: [metricsMiddleware],
  // Node cannot import .txt (agent-docs.ts is for the bundlers): the same files, read here.
  agentDocs: {
    llmsTxt: readFileSync(new URL("../../public/llms.txt", import.meta.url), "utf8"),
    llmsFullTxt: readFileSync(new URL("../../public/llms-full.txt", import.meta.url), "utf8"),
  },
  checks: async () => {
    try {
      await getD1().prepare("SELECT 1").first();
      return { sqlite: "connected" };
    } catch (err) {
      return { sqlite: err instanceof Error ? err.message : "disconnected" };
    }
  },
});

// Prometheus metrics (Node only — Workers have no process-wide counters).
app.get("/metrics", (c) =>
  c.text(serializeMetrics(), 200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }),
);

/**
 * The Worker's cron (worker.ts scheduled(), every minute) on a timer: node duties (dead-node requeue, start
 * timeouts, preemption, matmul assignment), finished jobs' matrices into the artifact store, challenge sweeps, storage
 * copies, the price controller, the deposit watcher and spend webhook deliveries. One failing duty never blocks the
 * others; overlapping runs are skipped; maintenance mode runs none.
 */
let cronRunning = false;
async function cronTick(): Promise<void> {
  if (cronRunning) return;
  cronRunning = true;
  try {
    // A database of the other network (CHAIN_ID vs schema_meta.chain_id) runs no job.
    const gate = await (await import("./lib/schema.js")).schemaGate();
    if (gate !== "ok") {
      console.error(`[cron] skipped: database ${gate === "mismatch" ? "belongs to another network" : "not verified yet (mainnet)"}`);
      return;
    }
    if (await maintenanceOn({ fresh: true })) {
      console.warn("[cron] skipped: maintenance mode");
      return;
    }
    const [{ runDutiesCron }, { runPriceControllerCron }, { runDepositWatcherCron }, { moveJobArtifacts, sweepChallenges }, { runStorageCron }, { deliverWebhooks }] = await Promise.all([
      import("./services/deployment-duties.service.js"),
      import("./services/pricing.service.js"),
      import("./services/deposit-watcher.service.js"),
      import("./services/jobs.service.js"),
      import("./services/storage.service.js"),
      import("./services/webhooks.service.js"),
    ]);
    const jobs: Array<[string, () => Promise<unknown>]> = [
      ["duties", () => runDutiesCron()],
      ["artifacts", () => moveJobArtifacts()],
      ["challenges", () => sweepChallenges()],
      ["storage", () => runStorageCron()],
      ["price", () => runPriceControllerCron()],
      ["deposits", () => runDepositWatcherCron()],
      ["webhooks", () => deliverWebhooks()],
    ];
    for (const [name, run] of jobs) {
      try {
        await run();
      } catch (err) {
        L.warn(`[cron] ${name} failed:`, err);
      }
    }
  } finally {
    cronRunning = false;
  }
}
if (env.NODE_CRON_ENABLED) {
  setInterval(() => void cronTick(), 60_000).unref();
  void cronTick();
} else {
  L.dim("Cron duties disabled (NODE_CRON_ENABLED=false)");
}

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  L.success(`Cloudana API (node runtime) listening on http://localhost:${info.port}`);
  L.dim(`OpenAPI: http://localhost:${info.port}/v1/swagger`);
});
