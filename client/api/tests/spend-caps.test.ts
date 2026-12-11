/**
 * Monthly hosting spend caps (docs/SPEND_CAPS.md): set, read and remove the cap; a create that would pass it is
 * refused; the hourly re-hold that would pass it bills the hour served and ends the deployment with nothing stranded;
 * last month's bills do not count; an API key cannot raise or remove the cap.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { setupV1Db, verifiedFleet } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { setRelay } from "../src/lib/relay.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { monthStart, monthToDateUcld, setSpendCap, spendCapRefusal } from "../src/services/spend-caps.service.js";
import { usdToUcld } from "../src/services/deployment-spec.js";

const SECRET = "r".repeat(40);
let app: ReturnType<typeof buildApp>;
let seq = 0;
const call = (path: string, init: RequestInit = {}) => {
  const h = new Headers(init.headers);
  h.set("cf-connecting-ip", `198.51.100.${++seq % 250}`);
  return app.request(path, { ...init, headers: h });
};
const authed = (token: string, method: string, path: string, body?: unknown) =>
  call(path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
async function signed(n: PrivateKeyAccount, path: string, payload: unknown = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const signature = await n.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return call(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Node": n.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature }, body });
}
const GPUS = [{ name: "NVIDIA GeForce RTX 4090", vramGB: 24 }];
const ENDPOINT = { image: "vllm/vllm-openai:v0.6.3", command: ["--model", "x"], port: 8000, health: { path: "/health", startupGraceSec: 900 }, gpu: { count: 1, minVramGb: 16 }, cpu: 4000, memMb: 16384, storageMb: 51200, replicas: 1 };
const CONTAINER = { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 };
const row = (id: string) =>
  getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<{ status: string; status_reason: string | null; held_ucld: number; price_ucld_per_hour: number }>();
const beat = async (n: PrivateKeyAccount) => expect((await signed(n, "/v1/nodes/heartbeat", { relay: true, agentVersion: "1.6.0" })).status).toBe(200);
const wallet = (c: string) => "0x" + c.repeat(40);

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", RELAY_TICKET_SECRET: SECRET, INTERNAL_API_KEY: "k".repeat(32), SITES_DOMAIN: "example.run" });
  await verifiedFleet("flt_test");
  app = buildApp({ runtime: "node" });
  setRelay(async () => new Response('{"ok":true}', { status: 200 }));
});

describe("GET/PUT/DELETE /v1/account/spend-cap", () => {
  it("sets a cap in dollars or µCLD, reads it back and removes it", async () => {
    const owner = wallet("1");
    const jwt = await generateToken(owner);
    let res = await authed(jwt, "GET", "/v1/account/spend-cap");
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body).toMatchObject({ status: "success", monthlyCapUcld: null, monthToDateUcld: 0, updatedAt: null });
    expect(body.monthStartedAt).toBe(monthStart(Date.now()));

    res = await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUsd: 25 });
    expect(res.status).toBe(200);
    expect((await res.json()).monthlyCapUcld).toBe(usdToUcld(25));

    res = await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUcld: 1234 });
    expect((await res.json()).monthlyCapUcld).toBe(1234);
    expect((await (await authed(jwt, "GET", "/v1/account/spend-cap")).json()).monthlyCapUcld).toBe(1234);

    res = await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUsd: 0 });
    expect((await res.json()).monthlyCapUcld).toBe(0);

    expect((await (await authed(jwt, "DELETE", "/v1/account/spend-cap")).json()).removed).toBe(true);
    expect((await (await authed(jwt, "DELETE", "/v1/account/spend-cap")).json()).removed).toBe(false);
    expect((await (await authed(jwt, "GET", "/v1/account/spend-cap")).json()).monthlyCapUcld).toBeNull();
  });

  it("wants exactly one of the two amounts, and never a negative one", async () => {
    const jwt = await generateToken(wallet("2"));
    expect((await authed(jwt, "PUT", "/v1/account/spend-cap", {})).status).toBe(400);
    expect((await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUsd: 5, monthlyCapUcld: 5 })).status).toBe(400);
    expect((await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUsd: -1 })).status).toBe(400);
    expect((await authed(jwt, "PUT", "/v1/account/spend-cap", { monthlyCapUcld: 1.5 })).status).toBe(400);
  });

  it("an API key can read the cap but cannot raise or remove it", async () => {
    const owner = wallet("3");
    const jwt = await generateToken(owner);
    await setSpendCap(owner, 500);
    const minted = await authed(jwt, "POST", "/v1/keys", { name: "ci", scopes: ["read", "deployments"] });
    expect(minted.status).toBe(201);
    const key = (await minted.json()).key.token as string;
    expect((await authed(key, "GET", "/v1/account/spend-cap")).status).toBe(200);
    expect((await authed(key, "PUT", "/v1/account/spend-cap", { monthlyCapUcld: 10_000_000 })).status).toBe(403);
    expect((await authed(key, "DELETE", "/v1/account/spend-cap")).status).toBe(403);
    expect((await (await authed(jwt, "GET", "/v1/account/spend-cap")).json()).monthlyCapUcld).toBe(500);
  });
});

describe("month-to-date spend", () => {
  it("counts this UTC month's bills and what is held now, not last month's bills", async () => {
    const owner = wallet("4");
    const now = Date.UTC(2026, 11, 15, 12);
    const bill = (id: string, fee: number, at: number) =>
      getD1().prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES (?, 'd', ?, NULL, NULL, ?, ?)").bind(id, owner, fee, at).run();
    await bill("b-last-month", 9_000, Date.UTC(2026, 10, 30, 23, 59));
    await bill("b-first-ms", 300, Date.UTC(2026, 11, 1));
    await bill("b-mid", 200, Date.UTC(2026, 11, 10));
    await getD1()
      .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at) VALUES ('mtd-dep', ?, 'x', 'container', '{}', 50, 'running', 50, ?)")
      .bind(owner, now)
      .run();
    expect(await monthToDateUcld(owner, now)).toBe(550);
    expect(await spendCapRefusal(owner, 450, now)).toBeNull(); // no cap
    await setSpendCap(owner, 1_000, now);
    expect(await spendCapRefusal(owner, 450, now)).toBeNull(); // 550 + 450 = 1000: at the cap is allowed
    expect(await spendCapRefusal(owner, 451, now)).toMatch(/Monthly spend cap reached/);
    expect(await monthToDateUcld(owner, Date.UTC(2027, 0, 1))).toBe(50); // a new month: only the hold
  });
});

describe("creating a deployment", () => {
  it("is refused when its first hour would pass the cap, and nothing is held", async () => {
    const owner = wallet("5");
    await creditUcld(owner, 100_000_000);
    const jwt = await generateToken(owner);
    await setSpendCap(owner, 1);
    const res = await authed(jwt, "POST", "/v1/deployments", { name: "web", kind: "container", spec: CONTAINER });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/Monthly spend cap reached.*cap of 1 µCLD/);
    expect((await getBalanceUcld(owner)).heldUcld).toBe(0);

    await setSpendCap(owner, 100_000_000);
    expect((await authed(jwt, "POST", "/v1/deployments", { name: "web", kind: "container", spec: CONTAINER })).status).toBe(201);
  });
});

describe("bill(): the hourly re-hold", () => {
  it("bills the hour served, then ends the deployment instead of holding past the cap", async () => {
    const owner = wallet("6");
    await creditUcld(owner, 100_000_000);
    const jwt = await generateToken(owner);
    const res = await authed(jwt, "POST", "/v1/deployments", { name: "llm", kind: "endpoint", spec: ENDPOINT });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    const node = privateKeyToAccount(generatePrivateKey());
    const announced = await signed(node, "/v1/nodes/announce", {
      manifest: { cpuThreads: 16, ramGB: 64, gpus: GPUS, os: "linux" },
      benchmarkMmacPerSec: 100,
      workTypes: ["matmul", "hosting", "container", "gpu", "relay", "any-image"],
      pubkey: node.publicKey.slice(2),
      publicHost: "127.0.0.1",
      agentVersion: "1.6.0",
    });
    expect(announced.status).toBe(200);
    await getD1().prepare("UPDATE nodes SET payout = ?, fleet_id = 'flt_test' WHERE address = ?").bind(wallet("e"), node.address.toLowerCase()).run();
    await beat(node);
    const replica = (await getD1().prepare("SELECT id FROM deployments WHERE parent_id = ?").bind(id).first<{ id: string }>())!.id;
    expect((await signed(node, `/v1/nodes/deployments/${replica}/status`, { status: "running" })).status).toBe(200);
    const fee = (await row(replica))!.price_ucld_per_hour;
    // Room for two hours this month: the first due hour is billed and the next held; the second is billed and the
    // third would pass the cap.
    await setSpendCap(owner, 2 * fee);
    await getD1().prepare("UPDATE deployments SET last_billed_at = last_billed_at - ? WHERE id = ?").bind(2 * 3_600_000 + 60_000, replica).run();
    const before = (await getBalanceUcld(owner)).balanceUcld;
    await beat(node);
    const end = (await row(replica))!;
    expect(end.status).toBe("stopped");
    expect(end.status_reason).toBe("monthly spend cap reached");
    expect(end.held_ucld).toBe(0);
    expect((await getBalanceUcld(owner)).heldUcld).toBe(0); // nothing stranded
    const billed = await getD1().prepare("SELECT COALESCE(SUM(fee_ucld), 0) AS s, COUNT(*) AS n FROM deployment_bills WHERE deployment_id = ?").bind(replica).first<{ s: number; n: number }>();
    expect(billed).toEqual({ s: 2 * fee, n: 2 }); // both hours served were paid, no more
    expect((await getBalanceUcld(owner)).balanceUcld).toBe(before - fee); // the second hour came from the free balance; the first from the hold
  });
});
