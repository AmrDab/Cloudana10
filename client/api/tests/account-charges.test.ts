/**
 * GET /v1/account/charges: hosting bills and captured job fees, newest first, only the caller's own; amounts are the
 * rows'; limit/offset paging. And POST /v1/dev/credits now shows in GET /v1/payments/history.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { setupV1Db } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;
const get = (token: string, path: string) =>
  app.request(path, { headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": `198.51.100.${++seq % 250}` } });
const wallet = (c: string) => "0x" + c.repeat(40);
const ME = wallet("a");
const OTHER = wallet("b");

async function deployment(id: string, owner: string, name: string, key: string | null = null) {
  await getD1()
    .prepare(
      "INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, created_at, created_by_key) " +
        "VALUES (?, ?, ?, 'static', '{}', 50, 'running', 0, ?)",
    )
    .bind(id, owner, name, key)
    .run();
}
const bill = (id: string, dep: string, owner: string, fee: number, at: number) =>
  getD1().prepare("INSERT INTO deployment_bills (id, deployment_id, owner, fee_ucld, billed_at) VALUES (?, ?, ?, ?, ?)").bind(id, dep, owner, fee, at).run();
const job = (id: string, owner: string, price: number, capturedAt: number | null) =>
  getD1()
    .prepare("INSERT INTO work_jobs (id, owner, work_type, n, price_ucld, status, created_at, fee_captured_at) VALUES (?, ?, 'matmul', 32, ?, ?, 0, ?)")
    .bind(id, owner, price, capturedAt ? "done" : "queued", capturedAt)
    .run();

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  app = buildApp({ runtime: "node" });
  await deployment("dep_site", ME, "my-site", "key_ci");
  await deployment("dep_api", ME, "my-api");
  await deployment("dep_theirs", OTHER, "their-site");
  await bill("bill_1", "dep_site", ME, 50, 1_000);
  await bill("bill_2", "dep_api", ME, 120, 3_000);
  await bill("bill_3", "dep_site", ME, 50, 5_000);
  await bill("bill_x", "dep_theirs", OTHER, 999, 4_000);
  await job("job_1", ME, 33, 2_000);
  await job("job_2", ME, 40, 6_000);
  await job("job_held", ME, 70, null); // queued: held, not charged
  await job("job_x", OTHER, 777, 2_500);
});

describe("GET /v1/account/charges", () => {
  it("lists the caller's bills and captured job fees, newest first, with the rows' amounts", async () => {
    const res = await get(await generateToken(ME), "/v1/account/charges");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.charges).toEqual([
      { kind: "job", id: "job_2", jobId: "job_2", name: "matmul", amountUcld: 40, at: new Date(6_000).toISOString(), apiKeyId: null },
      { kind: "hosting", id: "bill_3", deploymentId: "dep_site", name: "my-site", amountUcld: 50, at: new Date(5_000).toISOString(), apiKeyId: "key_ci" },
      { kind: "hosting", id: "bill_2", deploymentId: "dep_api", name: "my-api", amountUcld: 120, at: new Date(3_000).toISOString(), apiKeyId: null },
      { kind: "job", id: "job_1", jobId: "job_1", name: "matmul", amountUcld: 33, at: new Date(2_000).toISOString(), apiKeyId: null },
      { kind: "hosting", id: "bill_1", deploymentId: "dep_site", name: "my-site", amountUcld: 50, at: new Date(1_000).toISOString(), apiKeyId: "key_ci" },
    ]);
    expect(body.pagination).toEqual({ total: 5, limit: 50, offset: 0, hasMore: false });
  });

  it("never shows another wallet's charges", async () => {
    const body = await (await get(await generateToken(OTHER), "/v1/account/charges")).json();
    expect(body.charges.map((c: { id: string }) => c.id)).toEqual(["bill_x", "job_x"]);
    const empty = await (await get(await generateToken(wallet("c")), "/v1/account/charges")).json();
    expect(empty).toMatchObject({ charges: [], pagination: { total: 0, hasMore: false } });
  });

  it("pages with limit and offset", async () => {
    const jwt = await generateToken(ME);
    const p1 = await (await get(jwt, "/v1/account/charges?limit=2")).json();
    expect(p1.charges.map((c: { id: string }) => c.id)).toEqual(["job_2", "bill_3"]);
    expect(p1.pagination).toEqual({ total: 5, limit: 2, offset: 0, hasMore: true });
    const p3 = await (await get(jwt, "/v1/account/charges?limit=2&offset=4")).json();
    expect(p3.charges.map((c: { id: string }) => c.id)).toEqual(["bill_1"]);
    expect(p3.pagination.hasMore).toBe(false);
    expect((await get(jwt, "/v1/account/charges?limit=0")).status).toBe(400);
    expect((await get(jwt, "/v1/account/charges?limit=201")).status).toBe(400);
  });

  it("answers a read key, and nobody signed out", async () => {
    const jwt = await generateToken(ME);
    const minted = await app.request("/v1/keys", {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.251" },
      body: JSON.stringify({ name: "ci", scopes: ["read"] }),
    });
    expect(minted.status).toBe(201);
    const key = (await minted.json()).key.token as string;
    const res = await get(key, "/v1/account/charges");
    expect(res.status).toBe(200);
    expect((await res.json()).pagination.total).toBe(5);
    expect((await app.request("/v1/account/charges")).status).toBe(401);
  });
});

describe("test credits in the payments history", () => {
  it("POST /v1/dev/credits writes a 'Test credits' row", async () => {
    const jwt = await generateToken(wallet("d"));
    const res = await app.request("/v1/dev/credits", { method: "POST", headers: { Authorization: `Bearer ${jwt}` } });
    expect((await res.json()).balanceUcld).toBe(10_000_000);
    const hist = await (await get(jwt, "/v1/payments/history")).json();
    expect(hist.transactions).toHaveLength(1);
    expect(hist.transactions[0]).toMatchObject({ type: "credit", amount: 10, source: "test", description: "Test credits: +10 CLD" });
  });
});
