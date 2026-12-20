import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cloudana, CloudanaError } from "../src/index.js";

interface Call {
  url: string;
  method: string;
  redirect: RequestRedirect | undefined;
  headers: Record<string, string>;
  body: string | undefined;
}

type Reply = Response | Error | ((call: Call) => Response | Promise<Response>);

/** A fetch that records each call and answers from a queue. */
function mockFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init?.body as string | undefined,
    };
    calls.push(call);
    const r = replies.shift();
    if (r === undefined) throw new Error("mockFetch: no reply queued");
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(call) : r;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const success = (data: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) => json(status, { status: "success", ...data }, headers);
const failure = (status: number, code: string, message: string, headers: Record<string, string> = {}, details?: unknown) =>
  json(status, { status: "error", error: { code, message, ...(details !== undefined && { details }) } }, headers);

const DEP_ID = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const apiKey = () => `test-${randomUUID()}`;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const body = { name: "web", kind: "container" as const, spec: { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 } };
const created = { id: DEP_ID, priceUcldPerHour: 55500, priceUsdPerHour: 0.00555, usdPerCld: 0.1, deploymentStatus: "queued" };
const dep = (status: string) => ({ id: DEP_ID, name: "web", kind: "container", status, labels: {} });

/** Runs `fn` while the fake clock advances; resolves or rejects with its outcome. */
async function settle<T>(p: Promise<T>): Promise<T> {
  p.catch(() => undefined);
  await vi.runAllTimersAsync();
  return p;
}

describe("request building", () => {
  it("sends GETs to the base URL with the key and strips the envelope", async () => {
    const key = apiKey();
    const m = mockFetch(success({ address: "0xabc", balanceUcld: 10, heldUcld: 2 }));
    const c = new Cloudana({ apiKey: key, fetch: m.fetch });
    expect(await c.account.get()).toEqual({ address: "0xabc", balanceUcld: 10, heldUcld: 2 });
    expect(m.calls[0]).toMatchObject({ url: "https://api.cloudana.io/v1/account", method: "GET", body: undefined });
    expect(m.calls[0]!.headers.authorization).toBe(`Bearer ${key}`);
    expect(m.calls[0]!.headers["content-type"]).toBeUndefined();
  });

  it("uses baseUrl without its trailing slash", async () => {
    const m = mockFetch(success({ monthlyCapUcld: null }));
    await new Cloudana({ apiKey: apiKey(), baseUrl: "http://127.0.0.1:7002/", fetch: m.fetch }).account.spendCap();
    expect(m.calls[0]!.url).toBe("http://127.0.0.1:7002/v1/account/spend-cap");
  });

  it("pages the account's charges with limit and offset", async () => {
    const m = mockFetch(success({ charges: [], pagination: { total: 0, limit: 10, offset: 20, hasMore: false } }));
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.charges({ limit: 10, offset: 20 });
    expect(r.pagination.total).toBe(0);
    expect(m.calls[0]).toMatchObject({ url: "https://api.cloudana.io/v1/account/charges?limit=10&offset=20", method: "GET" });
  });

  it("builds each typed method's method, path, query and body", async () => {
    const m = mockFetch(
      success({ nodesOnline: 1 }),
      success({ data: [] }),
      success({ pricePerHourUcld: 1 }),
      success({ deployment: dep("running"), events: [] }),
      success({ deployments: [] }),
      success({ logs: "", tail: 50 }),
      success({ deploymentStatus: "stopped" }),
      success({ deploymentStatus: "stopped" }),
      success({ labels: { env: "prod" } }),
      success({ key: { id: "k", key: "x" } }, 201),
      success({ job: { id: "j1" } }),
      success({ job: { id: "j1", status: "failed" } }),
      success({ keys: [] }),
    );
    const c = new Cloudana({ apiKey: apiKey(), fetch: m.fetch });
    await c.network.get();
    await c.templates.list();
    await c.deployments.quote(body);
    await c.deployments.get(DEP_ID);
    await c.deployments.list({ labels: { env: "prod", team: "ml" } });
    await c.deployments.logs(DEP_ID, { tail: 50 });
    await c.deployments.stop(DEP_ID);
    await c.deployments.stop(DEP_ID, { purge: true });
    await c.deployments.setLabels(DEP_ID, { env: "prod" });
    await c.deployments.createEndpointKey(DEP_ID, "client-1");
    await c.jobs.get("j1");
    await c.jobs.cancel("j1");
    await c.request("GET", `/v1/deployments/${DEP_ID}/keys`);
    const seen = m.calls.map((x) => `${x.method} ${x.url.replace("https://api.cloudana.io", "")}${x.body ? ` ${x.body}` : ""}`);
    expect(seen).toEqual([
      "GET /v1/network",
      "GET /v1/templates",
      `POST /v1/quote ${JSON.stringify(body)}`,
      `GET /v1/deployments/${DEP_ID}`,
      "GET /v1/deployments?label=env%3Dprod&label=team%3Dml",
      `GET /v1/deployments/${DEP_ID}/logs?tail=50`,
      `DELETE /v1/deployments/${DEP_ID}`,
      `DELETE /v1/deployments/${DEP_ID}?purge=1`,
      `PUT /v1/deployments/${DEP_ID}/labels {"labels":{"env":"prod"}}`,
      `POST /v1/deployments/${DEP_ID}/keys {"name":"client-1"}`,
      "GET /v1/jobs/j1",
      "POST /v1/jobs/j1/cancel",
      `GET /v1/deployments/${DEP_ID}/keys`,
    ]);
    expect(m.calls[2]!.headers["content-type"]).toBe("application/json");
  });

  it("encodes ids in paths and refuses a path without a leading slash", async () => {
    const m = mockFetch(success({ deployment: {}, events: [] }));
    const c = new Cloudana({ apiKey: apiKey(), fetch: m.fetch });
    await c.deployments.get("a/../b");
    expect(m.calls[0]!.url).toBe("https://api.cloudana.io/v1/deployments/a%2F..%2Fb");
    await expect(c.request("GET", "v1/account")).rejects.toThrow(TypeError);
  });
});

describe("auth header", () => {
  const saved = process.env.CLOUDANA_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLOUDANA_API_KEY;
    else process.env.CLOUDANA_API_KEY = saved;
  });

  it("reads CLOUDANA_API_KEY when no apiKey is given", async () => {
    const key = apiKey();
    process.env.CLOUDANA_API_KEY = key;
    const m = mockFetch(success({}));
    await new Cloudana({ fetch: m.fetch }).account.get();
    expect(m.calls[0]!.headers.authorization).toBe(`Bearer ${key}`);
  });

  it("prefers the apiKey option to the environment", async () => {
    process.env.CLOUDANA_API_KEY = apiKey();
    const key = apiKey();
    const m = mockFetch(success({}));
    await new Cloudana({ apiKey: key, fetch: m.fetch }).account.get();
    expect(m.calls[0]!.headers.authorization).toBe(`Bearer ${key}`);
  });

  it("sends no Authorization header without a key (public routes)", async () => {
    delete process.env.CLOUDANA_API_KEY;
    const m = mockFetch(success({ nodesOnline: 0 }));
    await new Cloudana({ fetch: m.fetch }).network.get();
    expect(m.calls[0]!.headers.authorization).toBeUndefined();
  });
});

describe("idempotency keys", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("generates a UUID key for create and returns it", async () => {
    const m = mockFetch(success(created, 201));
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body);
    expect(r.idempotencyKey).toMatch(UUID_V4);
    expect(m.calls[0]!.headers["idempotency-key"]).toBe(r.idempotencyKey);
    expect(r).toMatchObject({ ...created, idempotentReplayed: false });
    expect(m.calls[0]!.body).toBe(JSON.stringify(body));
  });

  it("generates a new key per call", async () => {
    const m = mockFetch(success(created, 201), success(created, 201));
    const c = new Cloudana({ apiKey: apiKey(), fetch: m.fetch });
    const a = await c.deployments.create(body);
    const b = await c.deployments.create(body);
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
  });

  it("reuses a given key and reports a replay", async () => {
    const m = mockFetch(success(created, 201, { "Idempotent-Replayed": "true" }));
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body, { idempotencyKey: "web-v1" });
    expect(m.calls[0]!.headers["idempotency-key"]).toBe("web-v1");
    expect(r).toMatchObject({ idempotencyKey: "web-v1", idempotentReplayed: true });
  });

  it("retries a create after a network error with the same key and the same bytes", async () => {
    const m = mockFetch(new TypeError("fetch failed"), success(created, 201));
    const r = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body));
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]!.headers["idempotency-key"]).toBe(m.calls[0]!.headers["idempotency-key"]);
    expect(m.calls[1]!.body).toBe(m.calls[0]!.body);
    expect(r.id).toBe(DEP_ID);
  });

  it("puts the key on the error so the caller can retry later", async () => {
    const m = mockFetch(new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed"));
    const err = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudanaError);
    expect(err).toMatchObject({ status: 0, code: "network_error" });
    expect((err as CloudanaError).idempotencyKey).toBe(m.calls[0]!.headers["idempotency-key"]);
    expect(m.calls).toHaveLength(3);
  });

  it("sends keys on start and jobs.create too", async () => {
    const m = mockFetch(success({ deploymentStatus: "assigned" }), success({ jobId: "j", priceUcld: 1001, balanceUcld: 5 }));
    const c = new Cloudana({ apiKey: apiKey(), fetch: m.fetch });
    const s = await c.deployments.start(DEP_ID);
    const j = await c.jobs.create({ workType: "matmul", n: 8, matrixA: Array(64).fill(1), matrixB: Array(64).fill(2) });
    expect(m.calls[0]).toMatchObject({ method: "POST", url: `https://api.cloudana.io/v1/deployments/${DEP_ID}/start`, body: undefined });
    expect(m.calls[0]!.headers["idempotency-key"]).toBe(s.idempotencyKey);
    expect(m.calls[1]!.headers["idempotency-key"]).toBe(j.idempotencyKey);
    expect(s.idempotencyKey).toMatch(UUID_V4);
  });

  it("waits out a 409 'still in progress' for its key", async () => {
    const m = mockFetch(failure(409, "conflict", "A request with this Idempotency-Key is still in progress", { "Retry-After": "1" }), success(created, 201));
    const r = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body));
    expect(m.calls).toHaveLength(2);
    expect(r.id).toBe(DEP_ID);
  });
});

describe("retries", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("honours Retry-After on 429", async () => {
    const m = mockFetch(failure(429, "rate_limited", "Too many requests", { "Retry-After": "7" }, { retryAfterSec: 7 }), success({ balanceUcld: 1 }));
    const start = Date.now();
    const r = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.get());
    expect(r).toEqual({ balanceUcld: 1 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(7000);
    expect(m.calls).toHaveLength(2);
  });

  it("retries a POST without a key on 429 (the API refused it before running it)", async () => {
    const m = mockFetch(failure(429, "rate_limited", "Too many requests", { "Retry-After": "1" }), success({ ok: true }));
    await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).request("POST", "/v1/deployments/x/report"));
    expect(m.calls).toHaveLength(2);
  });

  it("honours Retry-After on 503", async () => {
    const m = mockFetch(failure(503, "service_unavailable", "store unreadable", { "Retry-After": "5" }), success({ address: "0x1" }));
    const start = Date.now();
    await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.get());
    expect(Date.now() - start).toBeGreaterThanOrEqual(5000);
    expect(m.calls).toHaveLength(2);
  });

  it("gives up after maxRetries with the last error", async () => {
    const m = mockFetch(
      failure(429, "rate_limited", "Too many requests", { "Retry-After": "1" }),
      failure(429, "rate_limited", "Too many requests", { "Retry-After": "1" }),
      failure(429, "rate_limited", "Too many requests", { "Retry-After": "1" }),
    );
    const err = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.get()).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 1 });
    expect(m.calls).toHaveLength(3);
  });

  it("does not wait out a Retry-After above maxRetryAfterSec", async () => {
    const m = mockFetch(failure(429, "rate_limited", "Too many requests", { "Retry-After": "3600" }));
    const err = await settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch, maxRetryAfterSec: 60 }).account.get()).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, retryAfter: 3600 });
    expect(m.calls).toHaveLength(1);
  });

  it("retries network errors on GET but not on a POST without a key", async () => {
    const get = mockFetch(new TypeError("fetch failed"), success({ nodesOnline: 3 }));
    expect(await settle(new Cloudana({ fetch: get.fetch }).network.get())).toEqual({ nodesOnline: 3 });
    expect(get.calls).toHaveLength(2);

    const post = mockFetch(new TypeError("fetch failed"), success({}));
    const err = await settle(new Cloudana({ apiKey: apiKey(), fetch: post.fetch }).request("POST", "/v1/deployments/x/report", {})).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0, code: "network_error" });
    expect(post.calls).toHaveLength(1);
  });

  it("retries 5xx only when a repeat is safe", async () => {
    const get = mockFetch(failure(502, "upstream_failed", "node did not answer"), success({ logs: "ok" }));
    await settle(new Cloudana({ apiKey: apiKey(), fetch: get.fetch }).deployments.logs(DEP_ID));
    expect(get.calls).toHaveLength(2);

    const post = mockFetch(failure(500, "internal", "boom"));
    const err = await settle(new Cloudana({ apiKey: apiKey(), fetch: post.fetch }).request("POST", "/v1/deployments/x/report")).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 500, code: "internal" });
    expect(post.calls).toHaveLength(1);
  });

  it("never retries 4xx answers", async () => {
    const m = mockFetch(failure(422, "unprocessable", "Insufficient credits: the first hour costs 55500 µCLD"));
    await expect(settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body))).rejects.toMatchObject({ status: 422 });
    expect(m.calls).toHaveLength(1);
  });

  it("maxRetries: 0 turns retries off", async () => {
    const m = mockFetch(failure(429, "rate_limited", "Too many requests", { "Retry-After": "1" }));
    await expect(settle(new Cloudana({ apiKey: apiKey(), fetch: m.fetch, maxRetries: 0 }).account.get())).rejects.toMatchObject({ status: 429 });
    expect(m.calls).toHaveLength(1);
  });
});

describe("error mapping", () => {
  it("maps the error envelope to CloudanaError", async () => {
    const m = mockFetch(failure(404, "not_found", "deployment not found", { "X-Request-Id": "req-1" }));
    const err = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.get(DEP_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudanaError);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ name: "CloudanaError", status: 404, code: "not_found", message: "deployment not found", requestId: "req-1" });
    expect((err as CloudanaError).retryAfter).toBeUndefined();
  });

  it("keeps details", async () => {
    const issues = [{ path: ["spec", "ports"], message: "Required" }];
    const m = mockFetch(failure(400, "validation_failed", "spec.ports: Required", {}, issues));
    await expect(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.quote(body)).rejects.toMatchObject({ status: 400, code: "validation_failed", details: issues });
  });

  it("takes retryAfter from details.retryAfterSec when there is no header", async () => {
    const m = mockFetch(failure(429, "rate_limited", "Too many requests", {}, { retryAfterSec: 60 }));
    await expect(new Cloudana({ apiKey: apiKey(), fetch: m.fetch, maxRetries: 0 }).account.get()).rejects.toMatchObject({ retryAfter: 60 });
  });

  it("handles an answer that is not JSON", async () => {
    const m = mockFetch(new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(new Cloudana({ apiKey: apiKey(), fetch: m.fetch, maxRetries: 0 }).account.get()).rejects.toMatchObject({ status: 502, code: "http_502" });
  });

  it("reports a timeout as code timeout", async () => {
    const hang = (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const c = new Cloudana({ apiKey: apiKey(), fetch: hang as unknown as typeof fetch, timeoutMs: 20, maxRetries: 0 });
    await expect(c.account.get()).rejects.toMatchObject({ status: 0, code: "timeout" });
  });

  it("reports a caller's abort as code aborted, without retrying", async () => {
    const m = mockFetch(success({}));
    const ctl = new AbortController();
    ctl.abort();
    await expect(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.get({ signal: ctl.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(m.calls).toHaveLength(0);
  });
});

describe("redirects", () => {
  it("asks fetch not to follow redirects and refuses a 3xx without retrying", async () => {
    const m = mockFetch(new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/v1/account" } }));
    const err = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.create(body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudanaError);
    expect(err).toMatchObject({ status: 302, code: "unexpected_redirect" });
    expect((err as CloudanaError).idempotencyKey).toBe(m.calls[0]!.headers["idempotency-key"]);
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]!.redirect).toBe("manual");
  });

  it("refuses a browser's opaque redirect (status 0)", async () => {
    const opaque = { type: "opaqueredirect", status: 0, ok: false, headers: new Headers(), text: async () => "" } as unknown as Response;
    const m = mockFetch(opaque);
    await expect(new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).account.get()).rejects.toMatchObject({ status: 0, code: "unexpected_redirect" });
    expect(m.calls).toHaveLength(1);
  });

  it("with the real fetch, a 302 to another host is not followed and that host never sees the key", async () => {
    const seen: Record<"api" | "other", IncomingHttpHeaders[]> = { api: [], other: [] };
    const listen = (name: "api" | "other", location?: () => string) =>
      new Promise<Server>((resolve) => {
        const srv = createServer((req, res) => {
          seen[name].push(req.headers);
          req.resume();
          req.on("end", () => {
            if (location) res.writeHead(302, { Location: location(), "Content-Length": "0" }).end();
            else res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
          });
        });
        srv.listen(0, "127.0.0.1", () => resolve(srv));
      });
    const port = (s: Server) => (s.address() as AddressInfo).port;
    const other = await listen("other");
    const api = await listen("api", () => `http://localhost:${port(other)}/v1/account`);
    try {
      const key = apiKey();
      const c = new Cloudana({ apiKey: key, baseUrl: `http://127.0.0.1:${port(api)}` });
      await expect(c.account.get()).rejects.toMatchObject({ status: 302, code: "unexpected_redirect" });
      await expect(c.deployments.create(body)).rejects.toMatchObject({ status: 302, code: "unexpected_redirect" });
      expect(seen.api).toHaveLength(2);
      expect(seen.api[0]!.authorization).toBe(`Bearer ${key}`);
      expect(seen.other).toEqual([]);
    } finally {
      await Promise.all([api, other].map((s) => new Promise((r) => s.close(r))));
    }
  });
});

describe("deployments.wait", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  /** A server wait that holds for its timeout (advancing the clock) and answers timeout. */
  const held = (call: Call) => {
    vi.setSystemTime(Date.now() + Number(new URL(call.url).searchParams.get("timeout")) * 1000);
    return success({ reached: false, outcome: "timeout", deployment: dep("queued") });
  };

  it("loops the server wait until the state is reached", async () => {
    const m = mockFetch(held, held, success({ reached: true, outcome: "reached", deployment: dep("running") }));
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.wait(DEP_ID, { for: "running", timeoutSec: 300 });
    expect(r).toMatchObject({ reached: true, outcome: "reached" });
    expect(m.calls.map((x) => new URL(x.url).search)).toEqual(["?for=running&timeout=60", "?for=running&timeout=60", "?for=running&timeout=60"]);
  });

  it("asks for no more than the time left and returns the timeout at the deadline", async () => {
    const m = mockFetch(held, held, held);
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.wait(DEP_ID, { for: "stopped", timeoutSec: 130 });
    expect(r).toMatchObject({ reached: false, outcome: "timeout" });
    expect(m.calls.map((x) => new URL(x.url).searchParams.get("timeout"))).toEqual(["60", "60", "10"]);
    expect(new URL(m.calls[0]!.url).searchParams.get("for")).toBe("stopped");
  });

  it("returns a terminal outcome at once", async () => {
    const m = mockFetch(success({ reached: false, outcome: "terminal", deployment: dep("failed") }));
    const r = await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.wait(DEP_ID);
    expect(r.outcome).toBe("terminal");
    expect(m.calls).toHaveLength(1);
    expect(new URL(m.calls[0]!.url).searchParams.get("for")).toBe("running");
  });

  it("uses one short server wait for a short timeout", async () => {
    const m = mockFetch(held);
    await new Cloudana({ apiKey: apiKey(), fetch: m.fetch }).deployments.wait(DEP_ID, { timeoutSec: 5 });
    expect(m.calls.map((x) => new URL(x.url).searchParams.get("timeout"))).toEqual(["5"]);
  });
});

describe("several base URLs", () => {
  const A = "https://api-a.test";
  const B = "https://api-b.test";
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

  it("a network error or a 5xx moves to the next origin without waiting, and later calls stay there", async () => {
    const m = mockFetch(refused(), success({ deployments: [] }), success({ deployments: [] }));
    const c = new Cloudana({ apiKey: apiKey(), baseUrl: `${A}, ${B}/`, fetch: m.fetch });
    expect(c.baseUrls).toEqual([A, B]);
    await c.deployments.list();
    await c.deployments.list();
    expect(m.calls.map((x) => x.url)).toEqual([`${A}/v1/deployments`, `${B}/v1/deployments`, `${B}/v1/deployments`]);
    expect(c.baseUrl).toBe(B);

    const five = mockFetch(failure(502, "bad_gateway", "down"), success({ deployments: [] }));
    const d = new Cloudana({ apiKey: apiKey(), baseUrl: [A, B], fetch: five.fetch });
    await d.deployments.list();
    expect(five.calls.map((x) => x.url)).toEqual([`${A}/v1/deployments`, `${B}/v1/deployments`]);
  });

  it("a 4xx is an answer: never sent to another origin", async () => {
    const m = mockFetch(failure(404, "not_found", "no such deployment"));
    await expect(new Cloudana({ apiKey: apiKey(), baseUrl: [A, B], fetch: m.fetch }).deployments.get(DEP_ID)).rejects.toMatchObject({ status: 404 });
    expect(m.calls).toHaveLength(1);
  });

  it("an unkeyed POST that may have arrived stays put; one whose connection never opened moves", async () => {
    const hung = mockFetch(new TypeError("socket hang up"));
    await expect(new Cloudana({ apiKey: apiKey(), baseUrl: [A, B], fetch: hung.fetch }).request("POST", "/v1/quote", body)).rejects.toMatchObject({ code: "network_error" });
    expect(hung.calls).toHaveLength(1);

    const five = mockFetch(failure(500, "internal", "boom"));
    await expect(new Cloudana({ apiKey: apiKey(), baseUrl: [A, B], fetch: five.fetch }).request("POST", "/v1/quote", body)).rejects.toMatchObject({ status: 500 });
    expect(five.calls).toHaveLength(1);

    const never = mockFetch(refused(), success({ pricePerHourUcld: 1 }));
    await new Cloudana({ apiKey: apiKey(), baseUrl: [A, B], fetch: never.fetch }).request("POST", "/v1/quote", body);
    expect(never.calls.map((x) => x.url)).toEqual([`${A}/v1/quote`, `${B}/v1/quote`]);
  });

  it("https only, plain http just for localhost", () => {
    expect(() => new Cloudana({ baseUrl: "http://api.example.com" })).toThrow(/must be https/);
    expect(() => new Cloudana({ baseUrl: [A, "http://b.example.com"] })).toThrow(/must be https/);
    expect(() => new Cloudana({ baseUrl: " , " })).toThrow(/empty/);
    expect(new Cloudana({ baseUrl: "http://localhost:7002,http://[::1]:7002" }).baseUrls).toEqual(["http://localhost:7002", "http://[::1]:7002"]);
  });
});
