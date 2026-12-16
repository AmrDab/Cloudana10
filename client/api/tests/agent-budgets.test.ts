/**
 * Budgets for API keys (docs/SPEND_CAPS.md): a key's own monthly cap, set and changed by the wallet only and enforced
 * where the account cap is (create, start again, the hourly re-hold); keys limited to one deployment; spend webhooks
 * (URL rules, wallet-only routes, signed deliveries, each cap alert once a month, deployment.stopped).
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { setupV1Db, verifiedFleet } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { setRelay } from "../src/lib/relay.js";
import { generateToken, withinDeployment } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { keyCapRefusal, keyMonthToDateUcld, monthStart, setSpendCap, spendCapRefusal } from "../src/services/spend-caps.service.js";
import { usdToUcld } from "../src/services/deployment-spec.js";
import { resetEnv } from "../src/config/env.js";
import { deliverWebhooks, queueEvent, webhookUrlProblem } from "../src/services/webhooks.service.js";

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
  getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<{ status: string; status_reason: string | null; held_ucld: number; price_ucld_per_hour: number; created_by_key: string | null }>();
const beat = async (n: PrivateKeyAccount) => expect((await signed(n, "/v1/nodes/heartbeat", { relay: true, agentVersion: "1.6.0" })).status).toBe(200);
let walletSeq = 0;
const wallet = () => "0x" + (++walletSeq).toString(16).padStart(40, "b");
async function mint(jwt: string, body: Record<string, unknown>) {
  const res = await authed(jwt, "POST", "/v1/keys", { name: `k${++seq}`, scopes: ["read", "deployments"], ...body });
  return { res, key: res.status === 201 ? ((await res.json()).key as { id: string; token: string; monthlyCapUcld: number | null; deploymentId: string | null }) : null };
}
async function owner(credits = 100_000_000) {
  const addr = wallet();
  if (credits) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}
const events = (who: string) =>
  getD1().prepare("SELECT type, once_key, data_json, attempts, delivered_at, done_at FROM webhook_events WHERE owner = ? ORDER BY created_at, rowid").bind(who).all<{ type: string; once_key: string | null; data_json: string; attempts: number; delivered_at: number | null; done_at: number | null }>().then((r) => r.results ?? []);
const hook = (who: string) => getD1().prepare("INSERT INTO account_webhooks (owner, url, secret, created_at, updated_at) VALUES (?, 'https://hooks.example.com/x', 'whsec_test', 0, 0)").bind(who).run();

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", RELAY_TICKET_SECRET: SECRET, INTERNAL_API_KEY: "k".repeat(32), SITES_DOMAIN: "example.run" });
  await verifiedFleet("flt_test");
  app = buildApp({ runtime: "node" });
  setRelay(async () => new Response('{"ok":true}', { status: 200 }));
});
afterEach(() => vi.unstubAllGlobals());

describe("a key's own monthly cap", () => {
  it("is set at creation (µCLD or dollars, rounded up), shown in the list with month-to-date spend, changed and removed by the wallet only", async () => {
    const o = await owner(0);
    const { key } = await mint(o.jwt, { monthlyCapUsd: 2.5 });
    expect(key!.monthlyCapUcld).toBe(usdToUcld(2.5));
    expect((await mint(o.jwt, { monthlyCapUsd: 1, monthlyCapUcld: 1 })).res.status).toBe(400);
    expect((await mint(o.jwt, { monthlyCapUcld: -1 })).res.status).toBe(400);

    let list = (await (await authed(o.jwt, "GET", "/v1/keys")).json()).keys as Array<{ id: string; monthlyCapUcld: number | null; monthToDateUcld: number; deploymentId: string | null }>;
    expect(list.find((k) => k.id === key!.id)).toMatchObject({ monthlyCapUcld: usdToUcld(2.5), monthToDateUcld: 0, deploymentId: null });

    // A key can change neither its own cap nor another key's, nor list keys.
    const other = (await mint(o.jwt, {})).key!;
    expect((await authed(key!.token, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 10 ** 12 })).status).toBe(403);
    expect((await authed(key!.token, "DELETE", `/v1/keys/${key!.id}/cap`)).status).toBe(403);
    expect((await authed(key!.token, "PUT", `/v1/keys/${other.id}/cap`, { monthlyCapUcld: 1 })).status).toBe(403);
    expect((await authed(key!.token, "GET", "/v1/keys")).status).toBe(403);

    let res = await authed(o.jwt, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 777 });
    expect(res.status).toBe(200);
    expect((await res.json()).key).toMatchObject({ id: key!.id, monthlyCapUcld: 777, monthToDateUcld: 0 });
    expect((await authed(o.jwt, "PUT", `/v1/keys/${key!.id}/cap`, {})).status).toBe(400);
    res = await authed(o.jwt, "DELETE", `/v1/keys/${key!.id}/cap`);
    expect((await res.json()).key.monthlyCapUcld).toBeNull();
    // Someone else's key: not found.
    const stranger = await owner(0);
    expect((await authed(stranger.jwt, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 5 })).status).toBe(404);
    list = (await (await authed(o.jwt, "GET", "/v1/keys")).json()).keys;
    expect(list.find((k) => k.id === key!.id)!.monthlyCapUcld).toBeNull();
  });

  it("refuses a create through the key that would pass its cap (422, nothing held); the account cap still applies to an uncapped key", async () => {
    const o = await owner();
    const { key } = await mint(o.jwt, { monthlyCapUcld: 1 });
    let res = await authed(key!.token, "POST", "/v1/deployments", { name: "web", kind: "container", spec: CONTAINER });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/API key spend cap reached.*cap of 1 µCLD/);
    expect((await getBalanceUcld(o.addr)).heldUcld).toBe(0);
    // The wallet itself is not bound by a key's cap.
    expect((await authed(o.jwt, "POST", "/v1/deployments", { name: "web", kind: "container", spec: CONTAINER })).status).toBe(201);

    const free = (await mint(o.jwt, {})).key!;
    await setSpendCap(o.addr, 1);
    res = await authed(free.token, "POST", "/v1/deployments", { name: "web", kind: "container", spec: CONTAINER });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/Monthly spend cap reached/);
  });

  it("records the creating key; its month-to-date spend is its deployments' bills this month plus their holds", async () => {
    const o = await owner();
    const { key } = await mint(o.jwt, { monthlyCapUcld: 10 ** 9 });
    const res = await authed(key!.token, "POST", "/v1/deployments", { name: "llm", kind: "endpoint", spec: ENDPOINT });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    expect((await row(id))!.created_by_key).toBe(key!.id);
    const replica = (await getD1().prepare("SELECT id, held_ucld FROM deployments WHERE parent_id = ?").bind(id).first<{ id: string; held_ucld: number }>())!;
    expect((await row(replica.id))!.created_by_key).toBe(key!.id);
    const now = Date.now();
    const bill = (bid: string, dep: string, fee: number, at: number) =>
      getD1().prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES (?, ?, ?, NULL, NULL, ?, ?)").bind(bid, dep, o.addr, fee, at).run();
    await bill(`kb1-${id}`, replica.id, 300, now);
    await bill(`kb2-${id}`, replica.id, 9_000, monthStart(now) - 1); // last month
    // A deployment the wallet created does not count to the key.
    const mine = await authed(o.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER });
    await bill(`kb3-${id}`, (await mine.json()).id, 5_000, now);
    expect(await keyMonthToDateUcld(key!.id, now)).toBe(300 + replica.held_ucld);
    const list = (await (await authed(o.jwt, "GET", "/v1/keys")).json()).keys as Array<{ id: string; monthToDateUcld: number }>;
    expect(list.find((k) => k.id === key!.id)!.monthToDateUcld).toBe(300 + replica.held_ucld);
  });

  it("refuses starting again a deployment the key created when it would pass the key's cap (422)", async () => {
    const o = await owner();
    const { key } = await mint(o.jwt, { monthlyCapUcld: 49 });
    const id = crypto.randomUUID();
    await getD1()
      .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at, created_by_key) VALUES (?, ?, 'x', 'container', '{}', 50, 'stopped', 0, ?, ?)")
      .bind(id, o.addr, Date.now(), key!.id)
      .run();
    let res = await authed(o.jwt, "POST", `/v1/deployments/${id}/start`, {});
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/API key spend cap reached/);
    await authed(o.jwt, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 50 });
    res = await authed(o.jwt, "POST", `/v1/deployments/${id}/start`, {});
    expect(res.status).toBe(200);
  });

  it("a capped key may start again only deployments it created (403); uncapped keys and the wallet as before", async () => {
    const o = await owner();
    const capped = (await mint(o.jwt, { monthlyCapUcld: 10 ** 9 })).key!;
    const uncapped = (await mint(o.jwt, {})).key!;
    const stopped = async (createdByKey: string | null) => {
      const id = crypto.randomUUID();
      await getD1()
        .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at, created_by_key) VALUES (?, ?, 'x', 'container', '{}', 50, 'stopped', 0, ?, ?)")
        .bind(id, o.addr, Date.now(), createdByKey)
        .run();
      return id;
    };
    const byWallet = await stopped(null);
    const byOther = await stopped(uncapped.id);
    for (const id of [byWallet, byOther]) {
      const res = await authed(capped.token, "POST", `/v1/deployments/${id}/start`, {});
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toMatch(/only deployments it created/);
      expect((await row(id))!.status).toBe("stopped");
    }
    expect((await authed(capped.token, "POST", `/v1/deployments/${await stopped(capped.id)}/start`, {})).status).toBe(200);
    expect((await authed(uncapped.token, "POST", `/v1/deployments/${byWallet}/start`, {})).status).toBe(200);
    expect((await authed(o.jwt, "POST", `/v1/deployments/${byOther}/start`, {})).status).toBe(200);
    // Another owner's deployment answers like a missing one, not 403: no existence oracle across accounts.
    const stranger = await owner();
    const theirs = crypto.randomUUID();
    await getD1()
      .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at) VALUES (?, ?, 'x', 'container', '{}', 50, 'stopped', 0, ?)")
      .bind(theirs, stranger.addr, Date.now())
      .run();
    expect((await authed(capped.token, "POST", `/v1/deployments/${theirs}/start`, {})).status).toBe(404);
    expect((await authed(capped.token, "POST", `/v1/deployments/${crypto.randomUUID()}/start`, {})).status).toBe(404);
  });

  it("POST /v1/quote reports the calling key's cap (null for the wallet) and queues no alert", async () => {
    const o = await owner();
    await hook(o.addr);
    const { key } = await mint(o.jwt, { monthlyCapUcld: 1 });
    let res = await authed(key!.token, "POST", "/v1/quote", { name: "web", kind: "container", spec: CONTAINER });
    expect(res.status).toBe(200);
    expect((await res.json()).keyCap).toEqual({ allowed: false, monthlyCapUcld: 1, monthToDateUcld: 0 });
    res = await authed(o.jwt, "POST", "/v1/quote", { name: "web", kind: "container", spec: CONTAINER });
    expect((await res.json()).keyCap).toBeNull();
    expect(await events(o.addr)).toEqual([]);
  });

  it("the hourly re-hold bills the hour served, then stops the deployment as 'API key spend cap reached'", async () => {
    const o = await owner();
    await hook(o.addr);
    const { key } = await mint(o.jwt, { monthlyCapUcld: 10 ** 9 });
    const res = await authed(key!.token, "POST", "/v1/deployments", { name: "llm", kind: "endpoint", spec: ENDPOINT });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    // Only this endpoint's replica is waiting for the node.
    await getD1().prepare("UPDATE deployments SET status = 'stopped', held_ucld = 0 WHERE status = 'queued' AND (parent_id IS NULL OR parent_id <> ?)").bind(id).run();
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
    await getD1().prepare("UPDATE nodes SET payout = ?, fleet_id = 'flt_test' WHERE address = ?").bind(wallet(), node.address.toLowerCase()).run();
    await beat(node);
    const replica = (await getD1().prepare("SELECT id FROM deployments WHERE parent_id = ?").bind(id).first<{ id: string }>())!.id;
    expect((await signed(node, `/v1/nodes/deployments/${replica}/status`, { status: "running" })).status).toBe(200);
    const fee = (await row(replica))!.price_ucld_per_hour;
    await authed(o.jwt, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 2 * fee });
    await getD1().prepare("UPDATE deployments SET last_billed_at = last_billed_at - ? WHERE id = ?").bind(2 * 3_600_000 + 60_000, replica).run();
    await beat(node);
    const end = (await row(replica))!;
    expect(end.status).toBe("stopped");
    expect(end.status_reason).toBe("API key spend cap reached");
    expect(end.held_ucld).toBe(0);
    expect((await getBalanceUcld(o.addr)).heldUcld).toBe(0);
    const billed = await getD1().prepare("SELECT COALESCE(SUM(fee_ucld), 0) AS s FROM deployment_bills WHERE deployment_id = ?").bind(replica).first<{ s: number }>();
    expect(billed!.s).toBe(2 * fee);
    // The webhook hears of it: 80 % and 100 % of the key's cap, and the stop with its reason.
    const sent = await events(o.addr);
    expect(sent.map((e) => e.type)).toEqual(expect.arrayContaining(["key_cap.80", "key_cap.100", "deployment.stopped"]));
    expect(JSON.parse(sent.find((e) => e.type === "key_cap.100")!.data_json)).toMatchObject({ keyId: key!.id, monthlyCapUcld: 2 * fee });
    expect(JSON.parse(sent.find((e) => e.type === "deployment.stopped")!.data_json)).toMatchObject({ deploymentId: id, replicaId: replica, reason: "API key spend cap reached" });
  });
});

describe("keys limited to one deployment", () => {
  it("are refused at creation for a deployment that is not the owner's, and cannot carry a cap", async () => {
    const o = await owner();
    const other = await owner();
    const theirs = (await (await authed(other.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER })).json()).id as string;
    expect((await mint(o.jwt, { deploymentId: theirs })).res.status).toBe(404);
    expect((await mint(o.jwt, { deploymentId: "not-a-uuid" })).res.status).toBe(400);
    const mine = (await (await authed(o.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER })).json()).id as string;
    expect((await mint(o.jwt, { deploymentId: mine, monthlyCapUcld: 5 })).res.status).toBe(400);
    const { key } = await mint(o.jwt, { deploymentId: mine });
    expect(key!.deploymentId).toBe(mine);
    expect((await authed(o.jwt, "PUT", `/v1/keys/${key!.id}/cap`, { monthlyCapUcld: 5 })).status).toBe(400);
  });

  it("work on that deployment's routes, within their scopes, and get 403 everywhere else", async () => {
    const o = await owner();
    const mine = (await (await authed(o.jwt, "POST", "/v1/deployments", { name: "w", kind: "container", spec: CONTAINER })).json()).id as string;
    const other = (await (await authed(o.jwt, "POST", "/v1/deployments", { name: "w2", kind: "container", spec: CONTAINER })).json()).id as string;
    const { key } = await mint(o.jwt, { deploymentId: mine, scopes: ["read", "deployments"] });
    const readOnly = (await mint(o.jwt, { deploymentId: mine, scopes: ["read"] })).key!;
    const t = key!.token;

    expect((await authed(t, "GET", `/v1/deployments/${mine}`)).status).toBe(200);
    expect((await authed(t, "GET", `/v1/deployments/${mine}/`)).status).not.toBe(403);
    expect((await authed(t, "GET", `/v1/deployments/${mine}/logs`)).status).not.toBe(403);
    expect((await authed(readOnly.token, "DELETE", `/v1/deployments/${mine}`)).status).toBe(403); // scope still applies

    const refused: Array<[string, string, unknown?]> = [
      ["GET", "/v1/deployments"],
      ["POST", "/v1/deployments", { name: "x", kind: "container", spec: CONTAINER }],
      ["GET", `/v1/deployments/${other}`],
      ["DELETE", `/v1/deployments/${other}`],
      ["GET", `/v1/deployments/${mine.slice(0, -1)}`], // a prefix of the id
      ["GET", `/v1/deployments/${mine}0`], // the id with more after it
      ["GET", `/v1/deployments/${mine}%2F..%2F${other}`], // encoded slashes
      ["GET", `/v1/deployments/${mine}/%2e%2e/${other}`], // encoded dots
      ["GET", `/v1/deployments/${mine}/%2F/x`],
      ["GET", `/v1/deployments/${mine}//logs`],
      ["GET", `/v1/deployments/${mine.toUpperCase()}`],
      ["GET", "/v1/account"],
      ["GET", "/v1/account/spend-cap"],
      ["GET", "/v1/jobs"],
      ["POST", "/v1/ipfs/pin", {}],
      ["GET", "/v1/keys"],
    ];
    for (const [method, path, body] of refused) {
      const res = await authed(t, method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
      expect((await res.json()).error.message).toMatch(/works only on/);
    }
    // Stop is allowed, last (it ends the deployment).
    expect((await authed(t, "DELETE", `/v1/deployments/${mine}`)).status).toBe(200);
  });

  it("withinDeployment: exact id, sub-routes only, no tricks", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    expect(withinDeployment(`/v1/deployments/${id}`, id)).toBe(true);
    expect(withinDeployment(`/v1/deployments/${id}/`, id)).toBe(true);
    expect(withinDeployment(`/v1/deployments/${id}/logs`, id)).toBe(true);
    expect(withinDeployment(`/v1/deployments/${id}/keys/abc`, id)).toBe(true);
    for (const p of [
      "/v1/deployments",
      `/v1/deployments/${id}x`,
      `/v1/deployments/${id.slice(0, 8)}`,
      `/v1/deployments/${id}%2Fstop`,
      `/v1/deployments/${id}/../other`,
      `/v1/deployments/${id}/./logs`,
      `/v1/deployments/${id}//logs`,
      `/v1/deployments/${id}/%2e%2e`,
      `/v1/x/deployments/${id}`,
      `/v1/deploymentsx/${id}`,
      `/v1/account`,
    ]) {
      expect([p, withinDeployment(p, id)]).toEqual([p, false]);
    }
  });
});

describe("spend webhook routes", () => {
  it("accept only https URLs with a public host name", () => {
    expect(webhookUrlProblem("https://hooks.example.com/cloudana?t=1")).toBeNull();
    expect(webhookUrlProblem("https://api.acme.io:443/x")).toBeNull(); // the default port, written out
    for (const bad of [
      "http://hooks.example.com/x",
      "ftp://hooks.example.com/x",
      "not a url",
      "https://127.0.0.1/x",
      "https://10.0.0.5/x",
      "https://2130706433/x",
      "https://0x7f000001/x",
      "https://[::1]/x",
      "https://[fd00::1]/x",
      "https://localhost/x",
      "https://api.localhost/x",
      "https://printer.local/x",
      "https://db.internal/x",
      "https://router.home.arpa/x",
      "https://intranet/x",
      "https://127.0.0.1.nip.io/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "https://hooks.example.com:22/x",
      "https://hooks.example.com/" + "a".repeat(2048),
    ]) {
      expect([bad, webhookUrlProblem(bad)]).not.toEqual([bad, null]);
    }
  });

  it("register (secret once), read, change, test and remove — wallet session only", async () => {
    const o = await owner(0);
    expect((await (await authed(o.jwt, "GET", "/v1/account/webhook")).json())).toMatchObject({ url: null });
    expect((await authed(o.jwt, "PUT", "/v1/account/webhook", { url: "http://hooks.example.com/x" })).status).toBe(400);
    expect((await authed(o.jwt, "POST", "/v1/account/webhook/test")).status).toBe(404);

    let res = await authed(o.jwt, "PUT", "/v1/account/webhook", { url: "https://hooks.example.com/a" });
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created).toMatchObject({ url: "https://hooks.example.com/a" });
    expect(created.secret).toMatch(/^whsec_/);
    res = await authed(o.jwt, "PUT", "/v1/account/webhook", { url: "https://hooks.example.com/b" });
    expect((await res.json())).toMatchObject({ url: "https://hooks.example.com/b", secret: null });
    const got = await (await authed(o.jwt, "GET", "/v1/account/webhook")).json();
    expect(got).toMatchObject({ url: "https://hooks.example.com/b" });
    expect(got.secret).toBeUndefined();

    // Keys reach none of it, not even with every scope.
    const { key } = await mint(o.jwt, { scopes: ["read", "jobs", "deployments"] });
    for (const [m, p] of [["GET", "/v1/account/webhook"], ["PUT", "/v1/account/webhook"], ["DELETE", "/v1/account/webhook"], ["POST", "/v1/account/webhook/test"]]) {
      expect([m, p, (await authed(key!.token, m, p, m === "PUT" ? { url: "https://evil.example.com/" } : undefined)).status]).toEqual([m, p, 403]);
    }

    // The test send: signed with the secret shown at creation, over "<t>.<body>".
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return new Response("ok", { status: 200 });
    });
    res = await authed(o.jwt, "POST", "/v1/account/webhook/test");
    expect(await res.json()).toEqual({ status: "success", delivered: true, responseStatus: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://hooks.example.com/b");
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(seen[0].headers.get("Cloudana-Signature")!)!;
    expect(v1).toBe(createHmac("sha256", created.secret).update(`${t}.${seen[0].body}`).digest("hex"));
    expect(JSON.parse(seen[0].body)).toMatchObject({ type: "webhook.test", data: expect.any(Object) });
    expect(Object.keys(JSON.parse(seen[0].body)).sort()).toEqual(["createdAt", "data", "id", "type"]);

    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    expect(await (await authed(o.jwt, "POST", "/v1/account/webhook/test")).json()).toEqual({ status: "success", delivered: false, responseStatus: 500 });
    vi.stubGlobal("fetch", async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.1:443");
    });
    expect(await (await authed(o.jwt, "POST", "/v1/account/webhook/test")).json()).toEqual({ status: "success", delivered: false, responseStatus: null });

    expect((await (await authed(o.jwt, "DELETE", "/v1/account/webhook")).json()).removed).toBe(true);
    expect((await (await authed(o.jwt, "DELETE", "/v1/account/webhook")).json()).removed).toBe(false);
  });

  it("cannot be registered without a key to seal the secret (STORAGE_KEK unset outside DEV_MODE)", async () => {
    const o = await owner(0);
    process.env.DEV_MODE = "false";
    resetEnv();
    try {
      expect((await authed(o.jwt, "PUT", "/v1/account/webhook", { url: "https://hooks.example.com/a" })).status).toBe(503);
    } finally {
      process.env.DEV_MODE = "true";
      resetEnv();
    }
  });
});

describe("spend alerts", () => {
  it("spend_cap.80 and spend_cap.100 are queued once per month, only for an owner with a webhook", async () => {
    const o = await owner(0);
    const now = Date.UTC(2026, 11, 15, 12);
    await setSpendCap(o.addr, 1_000, now);
    expect(await spendCapRefusal(o.addr, 900, now)).toBeNull();
    expect(await events(o.addr)).toEqual([]); // no webhook: nothing queued
    await hook(o.addr);
    expect(await spendCapRefusal(o.addr, 700, now)).toBeNull(); // 70 %: nothing
    expect(await events(o.addr)).toEqual([]);
    expect(await spendCapRefusal(o.addr, 800, now)).toBeNull(); // 80 % (about to be held)
    expect(await spendCapRefusal(o.addr, 850, now)).toBeNull();
    expect((await events(o.addr)).map((e) => e.type)).toEqual(["spend_cap.80"]);
    expect(await spendCapRefusal(o.addr, 1_001, now)).toMatch(/Monthly spend cap reached/); // refused: 100 %
    expect(await spendCapRefusal(o.addr, 5_000, now)).not.toBeNull();
    const sent = await events(o.addr);
    expect(sent.map((e) => e.type)).toEqual(["spend_cap.80", "spend_cap.100"]);
    expect(JSON.parse(sent[1].data_json)).toEqual({ monthlyCapUcld: 1_000, monthToDateUcld: 0, monthStartedAt: monthStart(now), refusedUcld: 1_001 });
    // Next month, again.
    await spendCapRefusal(o.addr, 1_000, Date.UTC(2027, 0, 2));
    expect((await events(o.addr)).map((e) => e.type)).toEqual(["spend_cap.80", "spend_cap.100", "spend_cap.80", "spend_cap.100"]);
  });

  it("key_cap alerts carry the key id; a key without a cap or a wallet-created deployment raises none", async () => {
    const o = await owner(0);
    await hook(o.addr);
    const { key } = await mint(o.jwt, { monthlyCapUcld: 100 });
    expect(await keyCapRefusal(null, 10 ** 9)).toBeNull();
    expect(await keyCapRefusal(key!.id, 80)).toBeNull();
    const sent = await events(o.addr);
    expect(sent.map((e) => e.type)).toEqual(["key_cap.80"]);
    expect(JSON.parse(sent[0].data_json)).toMatchObject({ keyId: key!.id, monthlyCapUcld: 100, monthToDateUcld: 80 });
    const free = (await mint(o.jwt, {})).key!;
    expect(await keyCapRefusal(free.id, 10 ** 9)).toBeNull();
    expect(await events(o.addr)).toHaveLength(1);
  });

  it("the cron delivers signed events, retries a failure once, then drops it", async () => {
    const o = await owner(0);
    const secret = (await (await authed(o.jwt, "PUT", "/v1/account/webhook", { url: "https://hooks.example.com/cron" })).json()).secret as string;
    // Stored sealed, never as the secret itself.
    const stored = await getD1().prepare("SELECT secret FROM account_webhooks WHERE owner = ?").bind(o.addr).first<{ secret: string }>();
    expect(stored!.secret).toMatch(/^v1\./);
    expect(stored!.secret).not.toContain(secret.slice(6));
    await queueEvent(o.addr, "deployment.stopped", { deploymentId: "d1", reason: "out of credits" }, null);
    const seen: Array<{ url: string; sig: string; body: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, sig: new Headers(init.headers).get("Cloudana-Signature")!, body: String(init.body) });
      return new Response(null, { status: 204 });
    });
    await deliverWebhooks();
    let sent = await events(o.addr);
    expect(sent[0]).toMatchObject({ attempts: 1, delivered_at: expect.any(Number), done_at: expect.any(Number) });
    const mine = seen.find((x) => x.url === "https://hooks.example.com/cron")!;
    expect(JSON.parse(mine.body)).toMatchObject({ type: "deployment.stopped", data: { deploymentId: "d1", reason: "out of credits" } });
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(mine.sig)!;
    expect(v1).toBe(createHmac("sha256", secret).update(`${t}.${mine.body}`).digest("hex"));

    await queueEvent(o.addr, "deployment.stopped", { deploymentId: "d2", reason: "monthly spend cap reached" }, null);
    vi.stubGlobal("fetch", async () => {
      throw new Error("ECONNREFUSED");
    });
    await deliverWebhooks();
    sent = await events(o.addr);
    expect(sent[1]).toMatchObject({ attempts: 1, delivered_at: null, done_at: null }); // waits for its one retry
    await deliverWebhooks();
    sent = await events(o.addr);
    expect(sent[1]).toMatchObject({ attempts: 2, delivered_at: null, done_at: expect.any(Number) }); // dropped
    await deliverWebhooks();
    expect((await events(o.addr))[1].attempts).toBe(2);
  });

  it("deployment.stopped when credits run out on the hourly re-hold", async () => {
    const o = await owner(10_000);
    await hook(o.addr);
    const id = crypto.randomUUID();
    const node = privateKeyToAccount(generatePrivateKey());
    const announced = await signed(node, "/v1/nodes/announce", {
      manifest: { cpuThreads: 16, ramGB: 64, gpus: GPUS, os: "linux" },
      benchmarkMmacPerSec: 100,
      workTypes: ["matmul", "hosting", "container", "relay"],
      pubkey: node.publicKey.slice(2),
      publicHost: "127.0.0.1",
      agentVersion: "1.6.0",
    });
    expect(announced.status).toBe(200);
    const addr = node.address.toLowerCase();
    await getD1().prepare("UPDATE nodes SET payout = ?, fleet_id = 'flt_test' WHERE address = ?").bind(wallet(), addr).run();
    // Running, its hour held, two hours due, credits for none after the first.
    const fee = 10_000;
    await getD1()
      .prepare(
        "INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at, node, started_at, last_billed_at, relayed) " +
          "VALUES (?, ?, 'x', 'container', ?, ?, 'running', ?, ?, ?, ?, ?, 1)",
      )
      .bind(id, o.addr, JSON.stringify(CONTAINER), fee, fee, Date.now(), addr, Date.now() - 7_300_000, Date.now() - 7_300_000)
      .run();
    await getD1().prepare("UPDATE balances SET balance_ucld = 0, held_ucld = ? WHERE address = ?").bind(fee, o.addr).run();
    await beat(node);
    expect((await row(id))!.status_reason).toBe("out of credits");
    const stopped = (await events(o.addr)).filter((e) => e.type === "deployment.stopped");
    expect(stopped).toHaveLength(1);
    expect(JSON.parse(stopped[0].data_json)).toMatchObject({ deploymentId: id, reason: "out of credits" });
  });
});
