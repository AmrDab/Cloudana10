/**
 * Provider dashboard data: the heartbeat usage report (validated, cut to the node's own deployments), uptime per node,
 * node events (announce, back online), GET /v1/nodes/mine/{address}/stats (owner only, earnings by epoch status, no
 * tenant identity) and the cron prune.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { BEATS_PER_HOUR, HOUR_MS, announceMessages, formatDuration, hourOf, markOfflineNodes, pruneNodeStats, uptimeShare } from "../src/services/node-stats.service.js";

let app: ReturnType<typeof buildApp>;
let ipSeq = 0;
let userSeq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.9.${Math.floor(ipSeq / 250) % 250}.${ipSeq++ % 250}`);
  return app.request(path, { ...init, headers });
}

async function signed(node: PrivateKeyAccount, path: string, payload: unknown = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return call(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature },
    body,
  });
}

const db = () => getD1();
const addr = (n: PrivateKeyAccount) => n.address.toLowerCase();

async function announce(node: PrivateKeyAccount, o: { workTypes?: string[]; agentVersion?: string } = {}) {
  const res = await signed(node, "/v1/nodes/announce", {
    manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" },
    benchmarkMmacPerSec: 100,
    workTypes: o.workTypes ?? ["matmul", "hosting"],
    pubkey: node.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: o.agentVersion ?? "1.12.3",
  });
  expect(res.status).toBe(200);
}

async function user() {
  const a = "0x" + (++userSeq).toString(16).padStart(40, "a");
  return { addr: a, jwt: await generateToken(a) };
}

/** An announced node bound to `payout` (bound_at as given, default an hour ago). */
async function boundNode(payout: string, boundAt = Date.now() - HOUR_MS) {
  const node = privateKeyToAccount(generatePrivateKey());
  await announce(node);
  await db().prepare("UPDATE nodes SET payout = ?, bound_at = ? WHERE address = ?").bind(payout, boundAt, addr(node)).run();
  return node;
}

async function heartbeat(node: PrivateKeyAccount, body: Record<string, unknown> = {}) {
  const res = await signed(node, "/v1/nodes/heartbeat", { agentVersion: "1.12.3", ...body });
  expect(res.status).toBe(200);
}

async function mine(jwt: string) {
  const res = await call("/v1/nodes/mine", { headers: { Authorization: `Bearer ${jwt}` } });
  expect(res.status).toBe(200);
  return (await res.json()).nodes as Record<string, any>[];
}

const stats = (jwt: string, address: string) => call(`/v1/nodes/mine/${address}/stats`, { headers: { Authorization: `Bearer ${jwt}` } });

/** A deployment row on `node` (status running unless given). */
async function deployment(node: string, o: { owner?: string; name?: string; status?: string; kind?: string; workstation?: number; template?: string | null; parent?: string | null; spec?: unknown; price?: number } = {}) {
  const id = randomUUID();
  await db()
    .prepare(
      "INSERT INTO deployments (id, owner, template_id, name, kind, spec_json, price_ucld_per_hour, status, node, started_at, created_at, workstation, parent_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      o.owner ?? "0x" + "77".repeat(20),
      o.template ?? null,
      o.name ?? "tenant-app",
      o.kind ?? "container",
      JSON.stringify(o.spec ?? { image: "nginx:1", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 }),
      o.price ?? 1000,
      o.status ?? "running",
      node,
      Date.now() - 60_000,
      Date.now() - 120_000,
      o.workstation ?? 0,
      o.parent ?? null,
    )
    .run();
  return id;
}

const usageOf = async (node: PrivateKeyAccount) =>
  db().prepare("SELECT usage_json, usage_at FROM nodes WHERE address = ?").bind(addr(node)).first<{ usage_json: string | null; usage_at: number | null }>();
const eventsOf = async (node: PrivateKeyAccount) =>
  ((await db().prepare("SELECT level, message FROM node_events WHERE address = ? ORDER BY at, rowid").bind(addr(node)).all<{ level: string; message: string }>()).results ?? []);

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", NODE_ACTIVE_SECONDS: "45" });
  app = buildApp({ runtime: "node" });
});

describe("usage report", () => {
  it("is stored with its deployments cut to those live on this node, and shown on /nodes/mine", async () => {
    const owner = await user();
    const node = await boundNode(owner.addr);
    const other = await boundNode((await user()).addr);
    const mineId = await deployment(addr(node));
    const assignedId = await deployment(addr(node), { status: "assigned" });
    const stoppedId = await deployment(addr(node), { status: "stopped" });
    const foreignId = await deployment(addr(other));
    const usage = {
      load1: 1.25, threads: 8, memUsedMb: 3000, memTotalMb: 16000, diskUsedGb: 40.5, diskTotalGb: 100,
      deployments: [mineId, assignedId, stoppedId, foreignId, randomUUID()].map((id, i) => ({ id, cpuPct: 10 + i, memMb: 100 + i })),
      extra: "dropped",
    };
    await heartbeat(node, { usage });
    const row = await usageOf(node);
    const stored = JSON.parse(row!.usage_json!);
    expect(stored.deployments.map((d: { id: string }) => d.id)).toEqual([mineId, assignedId]);
    expect(stored).toMatchObject({ load1: 1.25, threads: 8, memUsedMb: 3000, memTotalMb: 16000, diskUsedGb: 40.5, diskTotalGb: 100 });
    expect(stored.extra).toBeUndefined();
    expect(row!.usage_at).toBeGreaterThan(Date.now() - 10_000);

    const [n] = await mine(owner.jwt);
    // Short ids, as on the stats endpoint (the full id is the tenant's public URL).
    expect(n.usage.deployments).toEqual([{ id: mineId.slice(0, 8), cpuPct: 10, memMb: 100 }, { id: assignedId.slice(0, 8), cpuPct: 11, memMb: 101 }]);
    expect(n.usageAt).toBe(row!.usage_at);
    expect(n.agentVersion).toBe("1.12.3");
    expect(n).not.toHaveProperty("latestAgentVersion"); // the API has no constant for the newest agent
  });

  it("without deployments (a node that runs no containers) is stored as sent", async () => {
    const node = await boundNode((await user()).addr);
    await heartbeat(node, { usage: { load1: 0.5, memUsedMb: 100, memTotalMb: 200 } });
    expect(JSON.parse((await usageOf(node))!.usage_json!)).toEqual({ load1: 0.5, memUsedMb: 100, memTotalMb: 200 });
  });

  it("that is invalid is ignored: the beat still counts and the last valid report stays", async () => {
    const node = await boundNode((await user()).addr);
    await heartbeat(node, { usage: { load1: 2 } });
    const valid = await usageOf(node);
    const many = Array.from({ length: 33 }, () => ({ id: randomUUID(), cpuPct: 1, memMb: 1 }));
    for (const usage of [
      { load1: -1 },
      { memUsedMb: 1e12 },
      { threads: 1.5 },
      { load1: "1" },
      { deployments: many },
      { deployments: [{ id: "cld-not-a-uuid", cpuPct: 1, memMb: 1 }] },
      { deployments: [{ id: randomUUID(), cpuPct: -5, memMb: 1 }] },
      "garbage",
    ]) {
      await heartbeat(node, { usage });
      expect(await usageOf(node), JSON.stringify(usage).slice(0, 60)).toEqual(valid);
    }
    const beats = await db().prepare("SELECT SUM(beats) AS n FROM node_uptime WHERE address = ?").bind(addr(node)).first<{ n: number }>();
    expect(beats!.n).toBe(9);
  });
});

describe("uptime", () => {
  const H = HOUR_MS;
  const t0 = 1_000 * H; // an hour boundary

  it("counts whole hours at 240 beats and the current hour pro rata", () => {
    expect(BEATS_PER_HOUR).toBe(240);
    const now = t0 + H / 2; // 23 whole hours + half the current one in a 24 h window
    expect(uptimeShare(23 * 240 + 120, now, 24, 0)).toBe(1);
    expect(uptimeShare((23 * 240 + 120) / 2, now, 24, 0)).toBeCloseTo(0.5, 10);
    expect(uptimeShare(0, now, 24, 0)).toBe(0);
  });

  it("does not penalise a new node: only time since `since` is expected", () => {
    const now = t0 + H / 2;
    expect(uptimeShare(60, now, 24 * 30, now - H / 4)).toBe(1); // bound 15 min ago, 60 beats
    expect(uptimeShare(30, now, 24 * 30, now - H / 4)).toBeCloseTo(0.5, 10);
  });

  it("is capped at 100% and null when nothing is expected yet", () => {
    expect(uptimeShare(10_000, t0 + H / 2, 24, 0)).toBe(1);
    expect(uptimeShare(5, t0, 24, t0)).toBeNull();
    expect(uptimeShare(5, t0, 24, t0 + H)).toBeNull();
  });

  it("per node on /nodes/mine: from heartbeats since binding (or the first bucket); null without data", async () => {
    const owner = await user();
    const now = Date.now();
    const cur = hourOf(now);
    // Bound 60 days ago, buckets only for the last 47 whole hours (half the beats each), none in the current hour.
    const old = await boundNode(owner.addr, now - 60 * 24 * H);
    for (let h = cur - 47; h < cur; h++) {
      await db().prepare("INSERT INTO node_uptime (address, hour, beats) VALUES (?, ?, 120)").bind(addr(old), h).run();
    }
    // A bucket from before binding (a re-bound node): not counted.
    const fresh = await boundNode(owner.addr, (cur - 2) * H);
    await db().prepare("INSERT INTO node_uptime (address, hour, beats) VALUES (?, ?, 240), (?, ?, 240), (?, ?, 240)").bind(addr(fresh), cur - 5, addr(fresh), cur - 2, addr(fresh), cur - 1).run();
    const none = await boundNode(owner.addr);
    const nodes = await mine(owner.jwt);
    const by = Object.fromEntries(nodes.map((n) => [n.address, n.uptime]));
    const partial = (now - cur * H) / H;
    expect(by[addr(old)].h24).toBeCloseTo((23 * 120) / ((23 + partial) * 240), 2);
    // d7 / d30 count from the first bucket, not from a binding 60 days back.
    expect(by[addr(old)].d7).toBeCloseTo((47 * 120) / ((47 + partial) * 240), 2);
    expect(by[addr(old)].d30).toBeCloseTo(by[addr(old)].d7, 6);
    expect(by[addr(fresh)].d30).toBeCloseTo((2 * 240) / ((2 + partial) * 240), 2);
    expect(by[addr(none)]).toEqual({ h24: null, d7: null, d30: null });
  });

  it("caps each hour at the expected beats: a burst cannot cover an outage", async () => {
    const owner = await user();
    const cur = hourOf(Date.now());
    const node = await boundNode(owner.addr, (cur - 2) * H);
    // Hour 1 double-beaten, hour 2 offline: 50%, not 100%.
    await db().prepare("INSERT INTO node_uptime (address, hour, beats) VALUES (?, ?, 480)").bind(addr(node), cur - 2).run();
    const nodes = await mine(owner.jwt);
    const up = nodes.find((n) => n.address === addr(node))!.uptime;
    const partial = (Date.now() - cur * H) / H;
    expect(up.h24).toBeCloseTo(240 / ((2 + partial) * 240), 2);
  });

  it("heartbeats fill the current hour's bucket", async () => {
    const node = await boundNode((await user()).addr);
    await heartbeat(node);
    await heartbeat(node);
    const rows = (await db().prepare("SELECT hour, beats FROM node_uptime WHERE address = ?").bind(addr(node)).all()).results;
    expect(rows).toEqual([{ hour: hourOf(Date.now()), beats: 2 }]);
  });
});

describe("node events", () => {
  it("a heartbeat after a silence adds one 'back online' event", async () => {
    const node = await boundNode((await user()).addr);
    await announce(node); // bound now: the start is logged
    await heartbeat(node);
    expect(await eventsOf(node)).toEqual([expect.objectContaining({ message: expect.stringMatching(/^agent started/) })]);
    await db().prepare("UPDATE nodes SET last_seen = ? WHERE address = ?").bind(Date.now() - 2 * HOUR_MS - 5 * 60_000, addr(node)).run();
    await heartbeat(node);
    await heartbeat(node);
    const events = await eventsOf(node);
    expect(events.slice(1)).toEqual([{ level: "warn", message: "back online after 2 h 5 min" }]);
  });

  it("the cron logs 'went offline' once per outage; the next beat clears it", async () => {
    const node = await boundNode((await user()).addr);
    await announce(node);
    await heartbeat(node);
    const seen = Date.now() - 10 * 60_000;
    await db().prepare("UPDATE nodes SET last_seen = ? WHERE address = ?").bind(seen, addr(node)).run();
    const offlineAt = async () => (await db().prepare("SELECT offline_at FROM nodes WHERE address = ?").bind(addr(node)).first<{ offline_at: number | null }>())!.offline_at;
    expect(await markOfflineNodes(Date.now(), 45)).toBeGreaterThanOrEqual(1);
    expect(await markOfflineNodes(Date.now(), 45)).toBe(0); // once per outage
    expect(await offlineAt()).not.toBeNull();
    await heartbeat(node);
    expect(await offlineAt()).toBeNull();
    expect((await eventsOf(node)).slice(1)).toEqual([
      { level: "warn", message: `went offline · last heartbeat ${new Date(seen).toISOString().slice(0, 16)}Z` },
      { level: "warn", message: "back online after 10 min" },
    ]);
  });

  it("nodes silent for longer than the event retention are marked without an event", async () => {
    const node = await boundNode((await user()).addr);
    await announce(node);
    await db().prepare("UPDATE nodes SET last_seen = ? WHERE address = ?").bind(Date.now() - 40 * 24 * HOUR_MS, addr(node)).run();
    await markOfflineNodes(Date.now(), 45);
    expect((await eventsOf(node)).map((e) => e.message)).toEqual([expect.stringMatching(/^agent started/)]);
  });

  it("announce: started, version change, capability change; unbound nodes log nothing", async () => {
    const unbound = privateKeyToAccount(generatePrivateKey());
    await announce(unbound);
    await announce(unbound);
    expect(await eventsOf(unbound)).toEqual([]);

    const node = await boundNode((await user()).addr);
    await announce(node);
    await announce(node, { agentVersion: "1.13.0" });
    await announce(node, { agentVersion: "1.13.0", workTypes: ["matmul", "container"] });
    await announce(node, { agentVersion: "1.13.0", workTypes: ["matmul", "container"] });
    expect((await eventsOf(node)).map((e) => e.message)).toEqual([
      "agent started · 1.12.3 · 2 capabilities",
      "agent 1.12.3 → 1.13.0",
      "capabilities +container −hosting",
      "agent started · 1.13.0 · 2 capabilities",
    ]);
  });

  it("message helpers", () => {
    expect(formatDuration(30_000)).toBe("1 min");
    expect(formatDuration(59 * 60_000)).toBe("59 min");
    expect(formatDuration(3 * 24 * HOUR_MS + 7 * HOUR_MS)).toBe("3 d 7 h");
    expect(announceMessages(null, { agentVersion: "1.13.0", workTypes: ["matmul"] })).toEqual(["agent started · 1.13.0 · 1 capabilities"]);
    expect(announceMessages({ agent_version: "1.12.3", work_types: '["matmul"]' }, { agentVersion: "1.13.0", workTypes: ["matmul", "gpu"] })).toEqual([
      "agent 1.12.3 → 1.13.0",
      "capabilities +gpu",
    ]);
  });
});

describe("GET /v1/nodes/mine/{address}/stats", () => {
  it("is the owner's only: another wallet and an unknown node get 404, a bad address 400", async () => {
    const owner = await user();
    const node = await boundNode(owner.addr);
    expect((await stats(owner.jwt, node.address)).status).toBe(200);
    expect((await stats((await user()).jwt, node.address)).status).toBe(404);
    expect((await stats(owner.jwt, privateKeyToAccount(generatePrivateKey()).address)).status).toBe(404);
    expect((await stats(owner.jwt, "0x123")).status).toBe(400);
    expect((await call(`/v1/nodes/mine/${node.address}/stats`)).status).toBe(401);
  });

  it("splits earnings by epoch status, matching earnedUcld", async () => {
    const owner = await user();
    const node = await boundNode(owner.addr);
    const job = async () => {
      const id = randomUUID();
      await db().prepare("INSERT INTO work_jobs (id, owner, work_type, status, node, created_at) VALUES (?, 'someone', 'matmul', 'done', ?, 1)").bind(id, addr(node)).run();
      return id;
    };
    const entry = (jobId: string, epoch: number, amount: number, o: { lane?: string; status?: string; address?: string } = {}) =>
      db()
        .prepare("INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) VALUES (?, ?, ?, ?, ?, 'matmul', ?, 0, ?, 1)")
        .bind(randomUUID(), jobId, epoch, o.address ?? owner.addr, o.lane ?? "A", amount, o.status ?? "pending")
        .run();
    const epoch = (id: number, status: string) => db().prepare("INSERT INTO epochs (id, status) VALUES (?, ?)").bind(id, status).run();
    const base = 900_000 + userSeq * 10;
    await epoch(base + 2, "closed");
    await epoch(base + 3, "vetoed");
    await epoch(base + 4, "posted");
    await epoch(base + 5, "settled");
    const j = await job();
    await entry(j, base + 1, 1); // no epoch row: pending
    await entry(j, base + 1, 2, { lane: "B" });
    await entry(j, base + 2, 10, { status: "posted" });
    await entry(j, base + 3, 20, { status: "posted" });
    await entry(j, base + 4, 100, { status: "posted" });
    await entry(j, base + 5, 1000, { status: "settled" });
    await entry(j, base + 1, 5000, { status: "clawed" }); // excluded
    await entry(j, base + 1, 5000, { lane: "treasury", address: "treasury" }); // excluded
    await entry(j, base + 1, 5000, { address: "0x" + "99".repeat(20) }); // another wallet: excluded
    // Hosting: lane A of a bill this node served.
    const bill = randomUUID();
    await db().prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES (?, 'd', 'o', ?, ?, 1, 1)").bind(bill, addr(node), owner.addr).run();
    await entry(bill, base + 5, 4000, { status: "settled" });

    const body = await (await stats(owner.jwt, node.address)).json();
    expect(body.earnings).toEqual({ pendingUcld: 3, closedUcld: 30, postedUcld: 100, settledUcld: 5000 });
    const [n] = await mine(owner.jwt);
    expect(n.earnedUcld).toBe(3 + 30 + 100 + 5000);
  });

  it("lists running deployments by short id, kind, size, usage and earning, with nothing about their owners", async () => {
    const owner = await user();
    const node = await boundNode(owner.addr);
    await announce(node);
    const tenant = "0x" + "5e".repeat(20);
    const secretSpec = { image: "nginx:1", ports: [{ container: 80 }], cpu: 1500, memMb: 2048, storageMb: 1024, env: { API_TOKEN: "s3cr3t-value" } };
    const container = await deployment(addr(node), { owner: tenant, name: "acme-prod-db", spec: secretSpec, price: 2001 });
    const machine = await deployment(addr(node), { owner: tenant, workstation: 1, template: "machine-ubuntu", spec: { image: "ubuntu", cpu: 2000, memMb: 4096 } });
    const ws = await deployment(addr(node), { owner: tenant, workstation: 1, spec: { image: "jupyter", cpu: 1000, memMb: 1024 } });
    const replica = await deployment(addr(node), { owner: tenant, parent: randomUUID() });
    const site = await deployment(addr(node), { owner: tenant, kind: "static", spec: { files: [] }, price: 50 });
    await deployment(addr(node), { owner: tenant, status: "stopped" }); // not running: not listed
    await db().prepare("INSERT INTO deployment_events (id, deployment_id, at, level, message) VALUES (?, ?, ?, 'info', 'tenant log line')").bind(randomUUID(), container, Date.now()).run();
    await heartbeat(node, { usage: { load1: 1, deployments: [{ id: container, cpuPct: 42.5, memMb: 700 }] } });

    const res = await stats(owner.jwt, node.address);
    const raw = await res.text();
    for (const leak of [tenant, "acme-prod-db", "API_TOKEN", "s3cr3t-value", "tenant log line", "tenant-app", container]) expect(raw).not.toContain(leak);
    const body = JSON.parse(raw);
    const by = Object.fromEntries(body.deployments.map((d: Record<string, unknown>) => [d.id, d]));
    expect(Object.keys(by).sort()).toEqual([container, machine, ws, replica, site].map((id) => id.slice(0, 8)).sort());
    expect(by[container.slice(0, 8)]).toMatchObject({ kind: "container", cpu: 1500, memMb: 2048, usage: { cpuPct: 42.5, memMb: 700 }, earningUcldPerHour: 1719 }); // splitFee: 0.86F capped at 0.98F − ⌈0.12F⌉
    expect(by[machine.slice(0, 8)]).toMatchObject({ kind: "machine", cpu: 2000, memMb: 4096, usage: null });
    expect(by[ws.slice(0, 8)].kind).toBe("workstation");
    expect(by[replica.slice(0, 8)].kind).toBe("endpoint");
    expect(by[site.slice(0, 8)]).toMatchObject({ kind: "static", cpu: 0, memMb: 0, earningUcldPerHour: 43 });
    expect(typeof by[site.slice(0, 8)].startedAt).toBe("number");
    expect(body.hours).toEqual([{ hour: hourOf(Date.now()), beats: expect.any(Number) }]);
    expect(body.events[0]).toMatchObject({ level: "info", message: expect.stringMatching(/^agent started/) });
    expect(Object.keys(body.events[0]).sort()).toEqual(["at", "level", "message"]);
  });
});

describe("prune", () => {
  it("drops uptime buckets older than 35 days and events older than 30 days", async () => {
    const now = Date.now();
    const a = "0x" + "12".repeat(20);
    await db()
      .prepare("INSERT INTO node_uptime (address, hour, beats) VALUES (?, ?, 1), (?, ?, 1)")
      .bind(a, hourOf(now) - 35 * 24 - 1, a, hourOf(now) - 34 * 24)
      .run();
    await db()
      .prepare("INSERT INTO node_events (id, address, at, level, message) VALUES (?, ?, ?, 'info', 'old'), (?, ?, ?, 'info', 'new')")
      .bind(randomUUID(), a, now - 31 * 24 * HOUR_MS, randomUUID(), a, now - 29 * 24 * HOUR_MS)
      .run();
    expect(await pruneNodeStats(now)).toBe(2);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM node_uptime WHERE address = ?").bind(a).first<{ n: number }>())!.n).toBe(1);
    expect((await db().prepare("SELECT message FROM node_events WHERE address = ?").bind(a).all()).results).toEqual([{ message: "new" }]);
  });
});
