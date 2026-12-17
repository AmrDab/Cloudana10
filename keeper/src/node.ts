/**
 * cloudana-keeper on Node (self-hosted stack, deploy/selfhost): the Worker entry (index.ts) driven by a timer instead of
 * the Cloudflare cron. Every KEEPER_INTERVAL_SECONDS (default 300) it runs the same pass as scheduled(); a tick that
 * comes while a pass is still running is skipped, so passes never overlap. GET /health on KEEPER_PORT (default 8790)
 * is index.ts's own handler: status and counts for everyone, the full body with `x-internal-key`. Alerts are the
 * KEEPER_ALERT lines the pass already writes to stdout. Environment: the Worker's bindings by the same names
 * (config.ts), e.g. API_URL, CHAIN_ID, RPC_URL / RPC_URL_8453, SETTLEMENT_ADDRESS, POSTER_PRIVATE_KEY,
 * VETOER_PRIVATE_KEY (8453), INTERNAL_API_KEY.
 *
 *   npm run start:node
 */
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import worker, { type Env } from "./index";

export const DEFAULT_INTERVAL_SECONDS = 300;
export const DEFAULT_PORT = 8790;

/** The two Worker handlers the Node entry calls (index.ts default export). */
export interface WorkerEntry {
  scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> | void;
  fetch(req: Request, env: Env): Promise<Response>;
}

export interface Timers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const log = (msg: string, data?: Record<string, unknown>) => console.log(JSON.stringify({ ts: new Date().toISOString(), msg, ...(data ?? {}) }));

export function intervalSeconds(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_INTERVAL_SECONDS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 10) throw new Error(`KEEPER_INTERVAL_SECONDS ${value} is not a whole number >= 10`);
  return n;
}

/** One pass exactly as the Cloudflare cron runs it: scheduled(), then everything it handed to waitUntil(). */
export async function runPass(entry: WorkerEntry, env: Env): Promise<void> {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
  const event = { cron: "node", scheduledTime: Date.now(), type: "scheduled", noRetry: () => undefined } as unknown as ScheduledEvent;
  await entry.scheduled(event, env, ctx);
  await Promise.allSettled(pending);
}

/**
 * Runs `pass` now and then every `intervalMs`. A tick while the previous pass is still running is skipped (logged),
 * never queued. stop() clears the timer and waits for the pass in flight.
 */
export function startLoop(pass: () => Promise<void>, intervalMs: number, timers: Timers = globalThis) {
  let current: Promise<void> | null = null;
  const tick = (): Promise<void> => {
    if (current) {
      log("keeper pass still running, tick skipped");
      return current;
    }
    current = pass()
      .catch((e) => log("keeper pass failed", { error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        current = null;
      });
    return current;
  };
  void tick();
  const handle = timers.setInterval(() => void tick(), intervalMs);
  return {
    tick,
    running: () => current !== null,
    async stop() {
      timers.clearInterval(handle);
      await current;
    },
  };
}

/** GET /health (and the Worker's 404 for anything else) over node:http. Only `x-internal-key` is passed through. */
export function healthServer(entry: WorkerEntry, env: Env): Server {
  return createServer(async (req, res) => {
    try {
      const key = req.headers["x-internal-key"];
      const headers = new Headers();
      if (typeof key === "string") headers.set("x-internal-key", key);
      const r = await entry.fetch(new Request(new URL(req.url ?? "/", "http://keeper.local"), { method: req.method === "GET" || req.method === "HEAD" ? "GET" : "POST", headers }), env);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(await r.text());
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("health failed");
      log("health failed", { error: e instanceof Error ? e.message : String(e) });
    }
  });
}

export function main(processEnv: NodeJS.ProcessEnv = process.env): void {
  const env = { ...processEnv } as unknown as Env;
  const every = intervalSeconds(processEnv.KEEPER_INTERVAL_SECONDS);
  const port = Number(processEnv.KEEPER_PORT || DEFAULT_PORT);
  const loop = startLoop(() => runPass(worker, env), every * 1000);
  const server = healthServer(worker, env).listen(port, () => log("keeper listening", { port, intervalSeconds: every, chainId: Number(env.CHAIN_ID) }));
  const shutdown = async (signal: string) => {
    log("keeper stopping", { signal });
    server.close();
    await loop.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
