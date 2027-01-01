/**
 * Agent-safe API (docs/AGENT_API.md): idempotency keys on the POSTs that hold credits, GET /deployments/{id}/wait,
 * labels, and POST /quote.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { setupV1Db, verifiedFleet } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { setSpendCap } from "../src/services/spend-caps.service.js";
import { IN_FLIGHT_LEASE_MS, IDEMPOTENCY_TTL_MS, sweepIdempotencyKeys } from "../src/middleware/idempotency.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;
let walletSeq = 0;
const call = (path: string, init: RequestInit = {}) => {
  const h = new Headers(init.headers);
  h.set("cf-connecting-ip", `198.51.100.${++seq % 250}`);
  return app.request(path, { ...init, headers: h });
};
const send = (token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const sql = (q: string, ...binds: unknown[]) => getD1().prepare(q).bind(...binds).run();
async function user(credits = 100_000_000) {
  const addr = "0x" + (++walletSeq).toString(16).padStart(40, "a");
  if (credits) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}
async function mint(jwt: string, scopes: string[]): Promise<string> {
  const r = await send(jwt, "POST", "/v1/keys", { name: "agent", scopes });
  expect(r.status).toBe(201);
  return (await r.json()).key.token;
}
const CONTAINER = { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 };
const SITE = { files: [{ path: "index.html", contentBase64: btoa("<h1>hi</h1>") }] };
const ENDPOINT = { image: "nginx:alpine", port: 80, health: { path: "/health" }, cpu: 500, memMb: 512, storageMb: 1024, replicas: 2, auth: "public" };
const n = 8;
const JOB = { workType: "matmul", n, matrixA: Array.from({ length: n * n }, (_, i) => i % 7), matrixB: Array.from({ length: n * n }, (_, i) => i % 5) };
const count = async (q: string, ...binds: unknown[]) => (await getD1().prepare(q).bind(...binds).first<{ n: number }>())!.n;
const created = async (r: Response) => {
  expect(r.status).toBe(201);
  return (await r.json()).id as string;
};

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", NODE_ACTIVE_SECONDS: "60" });
  app = buildApp({ runtime: "node" });
});

describe("Idempotency-Key", () => {
  it("a retried POST /deployments replays the first answer: one deployment, credits held once", async () => {
    const u = await user();
    const body = { name: "web", kind: "container", spec: CONTAINER };
    const first = await send(u.jwt, "POST", "/v1/deployments", body, { "Idempotency-Key": "create-web-1" });
    expect(first.status).toBe(201);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    const { id, priceUcldPerHour: price } = await first.json();
    const again = await send(u.jwt, "POST", "/v1/deployments", body, { "Idempotency-Key": "create-web-1" });
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await again.json()).id).toBe(id);
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(1);
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(price);
    // Without a key every POST creates.
    await created(await send(u.jwt, "POST", "/v1/deployments", body));
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(2);
  });

  it("concurrent requests with one key create one deployment", async () => {
    const u = await user();
    const body = { name: "race", kind: "container", spec: CONTAINER };
    const answers = await Promise.all([1, 2, 3].map(() => send(u.jwt, "POST", "/v1/deployments", body, { "Idempotency-Key": "race" })));
    for (const a of answers) expect([201, 409]).toContain(a.status);
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(1);
  });

  it("the same key with a different request is 422 and creates nothing", async () => {
    const u = await user();
    await created(await send(u.jwt, "POST", "/v1/deployments", { name: "a", kind: "container", spec: CONTAINER }, { "Idempotency-Key": "k1" }));
    const other = await send(u.jwt, "POST", "/v1/deployments", { name: "b", kind: "container", spec: CONTAINER }, { "Idempotency-Key": "k1" });
    expect(other.status).toBe(422);
    expect((await other.json()).error.message).toMatch(/different request/);
    // Another path with the key is a different request too.
    expect((await send(u.jwt, "POST", "/v1/jobs", JOB, { "Idempotency-Key": "k1" })).status).toBe(422);
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM work_jobs WHERE owner = ?", u.addr)).toBe(0);
  });

  it("a request still in flight is 409 with Retry-After; after the lease a retry runs it", async () => {
    const u = await user();
    const raw = JSON.stringify({ name: "slow", kind: "container", spec: CONTAINER });
    const hash = createHash("sha256").update(`POST /v1/deployments\n${raw}`).digest("hex");
    const now = Date.now();
    await sql("INSERT INTO idempotency_keys (owner, key, request_hash, status, body, created_at, expires_at) VALUES (?, 'busy', ?, NULL, NULL, ?, ?)", u.addr, hash, now, now + IDEMPOTENCY_TTL_MS);
    const busy = await send(u.jwt, "POST", "/v1/deployments", raw, { "Idempotency-Key": "busy" });
    expect(busy.status).toBe(409);
    expect(busy.headers.get("Retry-After")).toBe("1");
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(0);
    // The first run died without an answer: once its lease is over, the same request may run.
    await sql("UPDATE idempotency_keys SET created_at = ? WHERE owner = ? AND key = 'busy'", now - IN_FLIGHT_LEASE_MS - 1, u.addr);
    await created(await send(u.jwt, "POST", "/v1/deployments", raw, { "Idempotency-Key": "busy" }));
    expect((await send(u.jwt, "POST", "/v1/deployments", raw, { "Idempotency-Key": "busy" })).headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("different owners with the same key do not collide", async () => {
    const a = await user();
    const b = await user();
    const body = { name: "same", kind: "container", spec: CONTAINER };
    const idA = await created(await send(a.jwt, "POST", "/v1/deployments", body, { "Idempotency-Key": "shared-key" }));
    const resB = await send(b.jwt, "POST", "/v1/deployments", body, { "Idempotency-Key": "shared-key" });
    const idB = await created(resB);
    expect(resB.headers.get("Idempotent-Replayed")).toBeNull();
    expect(idB).not.toBe(idA);
  });

  it("4xx answers are kept and replayed; a malformed key is 400", async () => {
    const u = await user();
    const bad = { name: "x", kind: "static", spec: { files: [{ path: "a.html", contentBase64: btoa("x") }] } };
    const first = await send(u.jwt, "POST", "/v1/deployments", bad, { "Idempotency-Key": "bad-1" });
    expect(first.status).toBe(400);
    const again = await send(u.jwt, "POST", "/v1/deployments", bad, { "Idempotency-Key": "bad-1" });
    expect(again.status).toBe(400);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await again.json()).toEqual(await first.json());
    for (const key of ["", "x".repeat(256), "é"]) {
      expect((await send(u.jwt, "POST", "/v1/deployments", bad, { "Idempotency-Key": key })).status, JSON.stringify(key)).toBe(400);
    }
  });

  it("POST /jobs: a retry queues one job and holds its price once", async () => {
    const u = await user();
    const first = await send(u.jwt, "POST", "/v1/jobs", JOB, { "Idempotency-Key": "job-1" });
    expect(first.status).toBe(200);
    const { jobId, priceUcld } = await first.json();
    const again = await send(u.jwt, "POST", "/v1/jobs", JOB, { "Idempotency-Key": "job-1" });
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await again.json()).jobId).toBe(jobId);
    expect(await count("SELECT COUNT(*) AS n FROM work_jobs WHERE owner = ?", u.addr)).toBe(1);
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(priceUcld);
  });

  it("POST /deployments/{id}/start: a retry holds the first hour once", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "again", kind: "container", spec: CONTAINER }));
    expect((await send(u.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(0);
    const start = () => send(u.jwt, "POST", `/v1/deployments/${id}/start`, {}, { "Idempotency-Key": "start-1" });
    expect((await start()).status).toBe(200);
    const replay = await start();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const price = (await getD1().prepare("SELECT price_ucld_per_hour AS p FROM deployments WHERE id = ?").bind(id).first<{ p: number }>())!.p;
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(price);
  });

  it("expired keys are swept", async () => {
    const u = await user();
    await sql("INSERT INTO idempotency_keys (owner, key, request_hash, status, body, created_at, expires_at) VALUES (?, 'old', 'h', 200, '{}', 1, 2)", u.addr);
    expect(await sweepIdempotencyKeys()).toBeGreaterThanOrEqual(1);
    expect(await count("SELECT COUNT(*) AS n FROM idempotency_keys WHERE owner = ?", u.addr)).toBe(0);
  });
});

describe("GET /deployments/{id}/wait", () => {
  const setStatus = (id: string, status: string, extra = "") => sql(`UPDATE deployments SET status = ?${extra} WHERE id = ?`, status, id);
  const mockClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  // Yield for the async request without advancing the virtual clock during setup.
  const waitForPoll = () => vi.waitUntil(() => vi.getTimerCount() === 1, { interval: 0 });
  afterEach(() => vi.useRealTimers());

  it("answers at once when the state is already reached", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER }));
    await setStatus(id, "running");
    mockClock();
    const r = await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=10`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ reached: true, outcome: "reached", deployment: { id, status: "running" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns once the state changes while it waits", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER }));
    mockClock();
    const pending = send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=10`);
    // Wait for the first read to observe the queued deployment before changing it.
    await waitForPoll();
    const polling = Date.now();
    await setStatus(id, "running");
    await vi.advanceTimersToNextTimerAsync();
    const body = await (await pending).json();
    expect(body).toMatchObject({ reached: true, outcome: "reached" });
    expect(Date.now() - polling).toBeLessThan(4000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out with reached false (200), and says when it ended instead", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER }));
    mockClock();
    const pending = send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=1`);
    await waitForPoll();
    const polling = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ reached: false, outcome: "timeout", deployment: { status: "queued" } });
    expect(Date.now() - polling).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
    await setStatus(id, "failed");
    expect(await (await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running`)).json()).toMatchObject({ reached: false, outcome: "terminal", deployment: { status: "failed" } });
    expect(await (await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=stopped`)).json()).toMatchObject({ reached: false, outcome: "terminal" });
  });

  it("deleted waits for the node to confirm the stop", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER }));
    await sql("UPDATE deployments SET status = 'stopped', node = '0x" + "9".repeat(40) + "', stop_acked_at = NULL WHERE id = ?", id);
    expect(await (await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=stopped&timeout=1`)).json()).toMatchObject({ reached: true });
    mockClock();
    const pending = send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=deleted&timeout=1`);
    await waitForPoll();
    await vi.advanceTimersToNextTimerAsync();
    expect(await (await pending).json()).toMatchObject({ reached: false, outcome: "timeout" });
    await sql("UPDATE deployments SET stop_acked_at = ? WHERE id = ?", Date.now(), id);
    expect(await (await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=deleted&timeout=1`)).json()).toMatchObject({ reached: true, outcome: "reached" });
  });

  it("checks ownership and its query; a read key may wait", async () => {
    const u = await user();
    const other = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER }));
    expect((await send(other.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=1`)).status).toBe(404);
    expect((await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=up`)).status).toBe(400);
    expect((await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=61`)).status).toBe(400);
    expect((await send(u.jwt, "GET", `/v1/deployments/${id}/wait?for=running&timeout=0`)).status).toBe(400);
    const reader = await mint(u.jwt, ["read"]);
    await setStatus(id, "running");
    expect((await send(reader, "GET", `/v1/deployments/${id}/wait?for=running&timeout=1`)).status).toBe(200);
  });
});

describe("labels", () => {
  it("are stored at create, shown in every view, and validated", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "l", kind: "container", spec: CONTAINER, labels: { env: "prod", "team.ml": "a_b-1" } }));
    expect((await (await send(u.jwt, "GET", `/v1/deployments/${id}`)).json()).deployment.labels).toEqual({ env: "prod", "team.ml": "a_b-1" });
    const listed = (await (await send(u.jwt, "GET", "/v1/deployments")).json()).deployments;
    expect(listed[0].labels).toEqual({ env: "prod", "team.ml": "a_b-1" });
    const plain = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "p", kind: "static", spec: SITE }));
    expect((await (await send(u.jwt, "GET", `/v1/deployments/${plain}`)).json()).deployment.labels).toEqual({});

    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
    for (const labels of [{ Env: "x" }, { "-a": "x" }, { "a-": "x" }, { ["a".repeat(64)]: "x" }, { a: "x".repeat(64) }, { a: "has space" }, { a: 1 }, tooMany]) {
      const r = await send(u.jwt, "POST", "/v1/deployments", { name: "bad", kind: "container", spec: CONTAINER, labels });
      expect(r.status, JSON.stringify(labels).slice(0, 60)).toBe(400);
    }
    const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, ""]));
    await created(await send(u.jwt, "POST", "/v1/deployments", { name: "ok", kind: "container", spec: CONTAINER, labels: sixteen }));
  });

  it("filter the list: repeat label= for all of them", async () => {
    const u = await user();
    const a = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "a", kind: "container", spec: CONTAINER, labels: { env: "prod", team: "ml" } }));
    const b = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "b", kind: "container", spec: CONTAINER, labels: { env: "prod", team: "web" } }));
    await created(await send(u.jwt, "POST", "/v1/deployments", { name: "c", kind: "container", spec: CONTAINER, labels: { env: "dev" } }));
    await created(await send(u.jwt, "POST", "/v1/deployments", { name: "d", kind: "container", spec: CONTAINER }));
    const ids = async (q: string) => ((await (await send(u.jwt, "GET", `/v1/deployments${q}`)).json()).deployments as { id: string }[]).map((d) => d.id).sort();
    expect(await ids("?label=env=prod")).toEqual([a, b].sort());
    expect(await ids("?label=env=prod&label=team=ml")).toEqual([a]);
    expect(await ids("?label=env=staging")).toEqual([]);
    expect(await ids("")).toHaveLength(4);
    for (const q of ["?label=env", "?label=Env=prod", "?label=env=has%20space"]) expect((await send(u.jwt, "GET", `/v1/deployments${q}`)).status, q).toBe(400);
  });

  it("PUT /deployments/{id}/labels replaces them; owner only; deployments scope", async () => {
    const u = await user();
    const id = await created(await send(u.jwt, "POST", "/v1/deployments", { name: "a", kind: "container", spec: CONTAINER, labels: { env: "prod", old: "1" } }));
    const r = await send(u.jwt, "PUT", `/v1/deployments/${id}/labels`, { labels: { env: "dev" } });
    expect(r.status).toBe(200);
    expect((await r.json()).labels).toEqual({ env: "dev" });
    expect((await (await send(u.jwt, "GET", `/v1/deployments/${id}`)).json()).deployment.labels).toEqual({ env: "dev" });
    expect((await send(u.jwt, "PUT", `/v1/deployments/${id}/labels`, { labels: { BAD: "x" } })).status).toBe(400);
    expect((await send((await user()).jwt, "PUT", `/v1/deployments/${id}/labels`, { labels: {} })).status).toBe(404);
    expect((await send(await mint(u.jwt, ["read"]), "PUT", `/v1/deployments/${id}/labels`, { labels: {} })).status).toBe(403);
    expect((await send(await mint(u.jwt, ["deployments"]), "PUT", `/v1/deployments/${id}/labels`, { labels: {} })).status).toBe(200);
    expect((await (await send(u.jwt, "GET", `/v1/deployments/${id}`)).json()).deployment.labels).toEqual({});
  });
});

describe("POST /quote", () => {
  it("quotes what create then holds, and holds nothing itself", async () => {
    for (const [kind, spec] of [["container", CONTAINER], ["static", SITE], ["endpoint", ENDPOINT]] as const) {
      const u = await user(50_000_000);
      const body = { name: "q", kind, spec };
      const q = await send(u.jwt, "POST", "/v1/quote", body);
      expect(q.status, kind).toBe(200);
      const quote = await q.json();
      expect(quote.balanceUcld).toBe(50_000_000);
      expect((await getBalanceUcld(u.addr)).heldUcld).toBe(0);
      expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(0);
      const c = await send(u.jwt, "POST", "/v1/deployments", body);
      expect(c.status, kind).toBe(201);
      const made = await c.json();
      expect(quote.pricePerHourUcld).toBe(made.priceUcldPerHour);
      expect(quote.pricePerHourUsd).toBe(made.priceUsdPerHour);
      expect(quote.holdUcld).toBe((await getBalanceUcld(u.addr)).heldUcld);
      expect(quote.spendCap).toEqual({ allowed: true, monthlyCapUcld: null, monthToDateUcld: 0 });
    }
  });

  it("refuses a body exactly as create does", async () => {
    const u = await user();
    const cases: unknown[] = [
      { name: "x", kind: "static", spec: { files: [{ path: "a.html", contentBase64: btoa("x") }] } },
      { name: "x", kind: "container", spec: { image: "nginx:alpine", cpu: -1 } },
      { name: "", kind: "container", spec: CONTAINER },
      { name: "x", kind: "container", spec: { ...CONTAINER, placement: { fleetId: "flt_" + "0".repeat(16) } } },
      { name: "x", kind: "container", spec: CONTAINER, labels: { BAD: "x" } },
    ];
    for (const body of cases) {
      const q = await send(u.jwt, "POST", "/v1/quote", body);
      const c = await send(u.jwt, "POST", "/v1/deployments", body);
      expect(q.status, JSON.stringify(body).slice(0, 80)).toBe(c.status);
      expect(q.status).toBeGreaterThanOrEqual(400);
      expect((await q.json()).error).toEqual((await c.json()).error);
    }
    await sql("INSERT INTO account_suspensions (address, suspended_at, reason) VALUES (?, ?, 'test')", u.addr, Date.now());
    const body = { name: "x", kind: "container", spec: CONTAINER };
    expect((await send(u.jwt, "POST", "/v1/quote", body)).status).toBe(403);
    expect((await send(u.jwt, "POST", "/v1/deployments", body)).status).toBe(403);
  });

  it("says when the monthly cap would refuse the hold", async () => {
    const u = await user();
    await setSpendCap(u.addr, 1);
    const body = { name: "x", kind: "container", spec: CONTAINER };
    const quote = await (await send(u.jwt, "POST", "/v1/quote", body)).json();
    expect(quote.spendCap).toEqual({ allowed: false, monthlyCapUcld: 1, monthToDateUcld: 0 });
    expect((await send(u.jwt, "POST", "/v1/deployments", body)).status).toBe(422);
  });

  it("capacityNow: true only when a live node could take it now", async () => {
    const u = await user();
    const quote = async (kind: string, spec: unknown) => (await (await send(u.jwt, "POST", "/v1/quote", { name: "x", kind, spec })).json()).capacityNow;
    expect(await quote("static", SITE)).toBe(false);
    expect(await quote("container", CONTAINER)).toBe(false);
    const node = (addr: string, caps: string[], fleet: string | null, manifest: object, seen = Date.now()) =>
      sql(
        "INSERT INTO nodes (address, payout, work_types, manifest_json, last_seen, fleet_id) VALUES (?, ?, ?, ?, ?, ?)",
        addr, "0x" + "e".repeat(40), JSON.stringify(caps), JSON.stringify(manifest), seen, fleet,
      );
    await node("0x" + "1".repeat(39) + "a", ["hosting"], null, {});
    expect(await quote("static", SITE)).toBe(true);
    expect(await quote("container", CONTAINER)).toBe(false); // a hosting node takes no containers
    await verifiedFleet("flt_agentapi");
    // nginx:alpine is not a curated image: it needs a node that runs any image.
    await node("0x" + "1".repeat(39) + "b", ["container"], "flt_agentapi", { cpuThreads: 1, ramGB: 2 });
    expect(await quote("container", CONTAINER)).toBe(false);
    await sql("UPDATE nodes SET work_types = ? WHERE address = ?", JSON.stringify(["container", "any-image"]), "0x" + "1".repeat(39) + "b");
    expect(await quote("container", CONTAINER)).toBe(true);
    expect(await quote("container", { ...CONTAINER, cpu: 4000 })).toBe(false); // does not fit the node
    await sql("UPDATE nodes SET last_seen = ? WHERE address LIKE '0x1111%'", Date.now() - 3_600_000);
    expect(await quote("static", SITE)).toBe(false); // offline
  });

  it("a read key may quote; it still cannot create", async () => {
    const u = await user();
    const reader = await mint(u.jwt, ["read"]);
    const body = { name: "x", kind: "container", spec: CONTAINER };
    expect((await send(reader, "POST", "/v1/quote", body)).status).toBe(200);
    expect((await send(reader, "POST", "/v1/deployments", body)).status).toBe(403);
    expect((await call("/v1/quote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
  });
});
