import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { DEFAULT_INTERVAL_SECONDS, healthServer, intervalSeconds, runPass, startLoop, type WorkerEntry } from "../src/node";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe("interval", () => {
  it("defaults to 300 s and refuses nonsense", () => {
    expect(intervalSeconds(undefined)).toBe(DEFAULT_INTERVAL_SECONDS);
    expect(intervalSeconds("")).toBe(300);
    expect(intervalSeconds("60")).toBe(60);
    expect(() => intervalSeconds("5")).toThrow(/>= 10/);
    expect(() => intervalSeconds("1.5e2x")).toThrow();
  });

  it("runs a pass at start and then once per interval", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const pass = vi.fn(async () => undefined);
    const loop = startLoop(pass, 300_000);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pass).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(pass).toHaveBeenCalledTimes(4);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(pass).toHaveBeenCalledTimes(4);
  });
});

describe("no overlap", () => {
  it("skips ticks while a pass is still running", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<ReturnType<typeof deferred>> = [];
    const pass = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const g = deferred();
      gates.push(g);
      await g.promise;
      inFlight--;
    });
    const loop = startLoop(pass, 1_000);
    await vi.advanceTimersByTimeAsync(3_500); // three ticks while the first pass hangs
    expect(pass).toHaveBeenCalledTimes(1);
    expect(loop.running()).toBe(true);
    expect(lines.filter((l) => l.includes("tick skipped"))).toHaveLength(3);
    gates[0].resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);
    gates[1].resolve();
    await loop.stop();
  });

  it("a failing pass is logged and the loop keeps going", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const pass = vi.fn().mockRejectedValueOnce(new Error("rpc down")).mockResolvedValue(undefined);
    const loop = startLoop(pass, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(lines.some((l) => l.includes("rpc down"))).toBe(true);
    await loop.stop();
  });

  it("runPass waits for everything scheduled() handed to waitUntil", async () => {
    const g = deferred();
    let done = false;
    const entry: WorkerEntry = {
      scheduled: (_e, _env, ctx) => ctx.waitUntil(g.promise.then(() => void (done = true))),
      fetch: async () => new Response(null),
    };
    const p = runPass(entry, {} as Env);
    await Promise.resolve();
    expect(done).toBe(false);
    g.resolve();
    await p;
    expect(done).toBe(true);
  });
});

describe("health", () => {
  const KEY = "test-" + randomBytes(16).toString("hex"); // generated: no secret-looking literal in the source
  const env = { INTERNAL_API_KEY: KEY, CHAIN_ID: "84532" } as unknown as Env; // no API_URL / RPC: health reports it

  async function get(path: string, headers: Record<string, string> = {}) {
    const server = healthServer(worker, env).listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      const body: any = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
      return { status: res.status, body };
    } finally {
      server.close();
    }
  }

  it("answers with public counts only, 503 while misconfigured", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await get("/health");
    expect(r.status).toBe(503);
    expect(r.body.ok).toBe(false);
    expect(r.body.chainId).toBe(84532);
    expect(r.body.healthError).toBeUndefined();
    expect(r.body.lastError).toBeUndefined();
  });

  it("returns the full body with the internal key, and not with a wrong one", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const full = await get("/health", { "x-internal-key": KEY });
    expect(full.body.healthError).toMatch(/missing binding/);
    const wrong = await get("/health", { "x-internal-key": KEY + "x" });
    expect(wrong.body.healthError).toBeUndefined();
  });

  it("404s anything but GET /health", async () => {
    expect((await get("/")).status).toBe(404);
  });
});
