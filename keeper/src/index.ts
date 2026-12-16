/**
 * cloudana-keeper — Cloudflare Worker. Cron (every 5 min): one settlement pass (see run.ts); on Base mainnet the
 * guardian watcher (watch.ts) runs first in the same pass. Fetch: GET /health only. Nothing else is served.
 * CHAIN_ID selects the contract and leaf format (config.ts).
 */
import { formatEther } from "viem";
import { createApi } from "./api";
import { createChain, createMainnetChain } from "./chain";
import { loadConfig, type Env, type KeeperConfig } from "./config";
import { parkedEpochs, runOnce, stuckEpochs, type Deps, type RunSummary } from "./run";
import { isInternal, publicHealth, type HealthBody } from "./health";
import type { WatchState } from "./watch";

export type { Env } from "./config";

// Best-effort: lives as long as this isolate does. Durable "last run" state would need KV (not in the spec).
let lastRun: RunSummary | null = null;
let lastError: string | null = null;
let running: Promise<RunSummary> | null = null;
const watchState: WatchState = {};

const log = (msg: string, data?: Record<string, unknown>) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg, ...(data ?? {}) }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

function deps(env: Env): { cfg: KeeperConfig; deps: Deps; checkChainId(): Promise<void> } {
  const cfg = loadConfig(env);
  const api = createApi(env.API_URL, env.INTERNAL_API_KEY);
  const base = { rpcUrl: cfg.rpcUrl, chainId: cfg.chainId, settlement: cfg.settlement, posterKey: cfg.posterKey };
  if (cfg.kind === "mainnet") {
    const chain = createMainnetChain({ ...base, vetoerKey: cfg.vetoerKey! });
    return {
      cfg,
      checkChainId: () => chain.checkChainId(),
      deps: {
        kind: "mainnet", api, chain, log, chainId: cfg.chainId, claimChunk: cfg.claimChunk,
        watch: { state: watchState, minBalanceWei: cfg.minBalanceWei, unverifiedPasses: cfg.unverifiedPasses },
      },
    };
  }
  const chain = createChain(base);
  return { cfg, checkChainId: () => chain.checkChainId(), deps: { api, chain, log, chainId: cfg.chainId, claimChunk: cfg.claimChunk } };
}

async function run(env: Env): Promise<RunSummary> {
  if (running) return running; // overlapping cron ticks in one isolate share the pass
  running = (async () => {
    try {
      const d = deps(env);
      await d.checkChainId();
      const r = await runOnce(d.deps);
      lastRun = r;
      lastError = null;
      return r;
    } catch (e: any) {
      lastError = e?.message ?? String(e);
      log("run failed", { error: lastError });
      throw e;
    } finally {
      running = null;
    }
  })();
  return running;
}

async function health(req: Request, env: Env): Promise<Response> {
  const body: HealthBody = {
    ok: true,
    now: new Date().toISOString(),
    settlement: env.SETTLEMENT_ADDRESS ?? null,
    chainId: Number(env.CHAIN_ID),
    lastRun: lastRun
      ? { startedAt: lastRun.startedAt, finishedAt: lastRun.finishedAt, closedNow: lastRun.closedNow, epochs: lastRun.epochs, alerts: lastRun.alerts }
      : null,
    lastError,
  };
  try {
    const { cfg, deps: d } = deps(env);
    body.settlement = cfg.settlement;
    body.contract = cfg.kind === "mainnet" ? "CloudanaSettlementMainnet" : "CloudanaSettlementV2";
    const [bal, params, closed, posted] = await Promise.all([
      d.chain.getPosterBalance(),
      d.chain.getParams(),
      d.api.list("closed"),
      d.api.list("posted"),
    ]);
    body.posterBalanceEth = formatEther(bal);
    body.posterBalanceWei = bal.toString();
    const open = [...closed, ...posted].map((e) => e.epoch);
    body.unsettledEpochs = open.length;
    if (open.length) {
      const oldest = Math.min(...open);
      const endedAt = (oldest + 1) * Number(params.epochSeconds);
      body.oldestUnsettledEpoch = oldest;
      body.oldestUnsettledAgeSeconds = Math.max(0, Math.floor(Date.now() / 1000) - endedAt);
    } else {
      body.oldestUnsettledEpoch = null;
      body.oldestUnsettledAgeSeconds = 0;
    }
  } catch (e: any) {
    body.ok = false;
    body.healthError = e?.message ?? String(e);
  }
  // A skip other than "no leaves" means an epoch is not settling (e.g. fees above free escrow) and will be retried
  // forever: not healthy, though no call failed.
  const stuck = stuckEpochs(lastRun);
  if (stuck.length) {
    body.ok = false;
    body.stuckEpochs = stuck.length;
    body.stuckReason = stuck[0].reason;
  }
  // vetoed epochs waiting for the API to re-close them with a new root (not a failure by itself)
  body.parkedEpochs = parkedEpochs(lastRun).length;
  // any KEEPER_ALERT raised by the last pass (veto, late keeper, low balance, foreign tx, failed claim, ...)
  body.alerts = lastRun?.alerts?.length ?? 0;
  if (lastRun?.alerts?.length) body.ok = false;
  if (lastError) body.ok = false;
  const view = isInternal(req.headers.get("x-internal-key"), env.INTERNAL_API_KEY) ? body : publicHealth(body);
  return new Response(JSON.stringify(view, null, 2), {
    status: body.ok ? 200 : 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(run(env).catch(() => undefined));
  },
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return health(req, env);
    return new Response("not found", { status: 404 });
  },
};
