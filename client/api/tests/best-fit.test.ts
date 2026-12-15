/**
 * Best fit, nothing starves (docs/WORKSTATIONS.md §3). Placement stays pull-based (a node claims queued work on its own
 * heartbeat), but while a deployment is fresh (BEST_FIT_GRACE_MS) a node that fits it skips it when another live node
 * that passes every same rule is a better fit: in a verified fleet first, then on the recommended agent, then most memory
 * left, then most CPU.
 * After the grace any node that fits takes it.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { resetEnv } from "../src/config/env.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld } from "../src/services/balance.service.js";
import { BEST_FIT_GRACE_MS } from "../src/services/deployment-duties.service.js";
import { enqueueWorkJob } from "../src/services/jobs.service.js";
import { CPU_SERVING_TEMPLATES } from "../src/services/template-seed.js";
import { A, B, n } from "./helpers/sampled.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.71.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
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

let owner: { addr: string; jwt: string };
const VERIFIED = "flt_bestfit000000001";
const UNVERIFIED = "flt_bestfit000000002";
const RECOMMENDED = "1.20.0";

type Box = { node: PrivateKeyAccount; agentVersion: string };

/** An active node bound to `fleet` with `cpuThreads` and `ramGB`, on `agentVersion`; online now. */
async function box(cpuThreads: number, ramGB: number, agentVersion = RECOMMENDED, fleet = VERIFIED, extraCaps: string[] = []): Promise<Box> {
  const node = privateKeyToAccount(generatePrivateKey());
  const res = await signed(node, "/v1/nodes/announce", {
    manifest: { cpuThreads, ramGB, gpus: [], os: "linux", diskGB: 500 },
    benchmarkMmacPerSec: 100,
    workTypes: ["matmul", "hosting", "container", "any-image", ...extraCaps],
    pubkey: node.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion,
  });
  expect(res.status).toBe(200);
  await getD1()
    .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ? WHERE address = ?")
    .bind(owner.addr, fleet, Date.now(), node.address.toLowerCase())
    .run();
  return { node, agentVersion };
}

async function beat(b: Box) {
  const res = await signed(b.node, "/v1/nodes/heartbeat", { relay: false, agentVersion: b.agentVersion });
  expect(res.status).toBe(200);
  return (await res.json()) as { assignment: { jobId: string } | null };
}

/** The CPU AI endpoint replica of the production test: 2 vCPU, 4 GB. */
async function deploy(extra: Record<string, unknown> = {}) {
  const res = await call("/v1/deployments", {
    method: "POST",
    headers: { Authorization: `Bearer ${owner.jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "fit", kind: "container", spec: { image: "nginx:1", ports: [{ container: 80 }], cpu: 2000, memMb: 4096, storageMb: 1024, ...extra } }),
  });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.id as string;
}
const placed = async (id: string) =>
  (await getD1().prepare("SELECT status, node FROM deployments WHERE id = ?").bind(id).first<{ status: string; node: string | null }>())!;
const on = (b: Box) => ({ status: "assigned", node: b.node.address.toLowerCase() });
const queued = { status: "queued", node: null };
const age = (id: string, ms: number) => getD1().prepare("UPDATE deployments SET created_at = created_at - ? WHERE id = ?").bind(ms, id).run();

/** Ends everything still waiting or placed and takes earlier nodes offline, so each test starts from nothing. */
async function clear() {
  await getD1().prepare("UPDATE deployments SET status = 'stopped', stopped_at = 1, stop_acked_at = 1 WHERE status IN ('queued','assigned','running')").run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
}

describe("best fit wins, nothing starves", () => {
  beforeAll(async () => {
    await setupV1Db({ DEV_MODE: "true" });
    process.env.RECOMMENDED_AGENT_VERSION = RECOMMENDED;
    app = buildApp({ runtime: "node" });
    owner = { addr: "0x" + "bf".repeat(20), jwt: await generateToken("0x" + "bf".repeat(20)) };
    await creditUcld(owner.addr, 100_000_000);
    for (const [id, verified] of [[VERIFIED, 1], [UNVERIFIED, null]] as const) {
      await getD1()
        .prepare("INSERT INTO fleets (id, owner, name, token_hash, created_at, verified_at) VALUES (?, ?, ?, ?, 1, ?)")
        .bind(id, owner.addr, id, `${id}-h`, verified)
        .run();
    }
  });
  afterAll(() => {
    delete process.env.RECOMMENDED_AGENT_VERSION;
  });

  it("a small node heartbeating first skips what a bigger live node can take; the bigger node then claims it", async () => {
    await clear();
    const small = await box(6, 8);
    const big = await box(32, 32);
    const id = await deploy();
    await beat(small);
    expect(await placed(id)).toEqual(queued);
    await beat(big);
    expect(await placed(id)).toEqual(on(big));
  });

  it("after the grace period the small node takes it (the better node never came for it)", async () => {
    await clear();
    const small = await box(6, 8);
    await box(32, 32); // online, but it does not heartbeat
    const id = await deploy();
    await beat(small);
    expect(await placed(id)).toEqual(queued);
    await age(id, BEST_FIT_GRACE_MS);
    await beat(small);
    expect(await placed(id)).toEqual(on(small));
  });

  it("a node that is the only fit takes it at once: the bigger node is offline, or fails a rule (trust tier verified)", async () => {
    await clear();
    const small = await box(6, 8);
    const offline = await box(32, 32);
    await getD1().prepare("UPDATE nodes SET last_seen = 0 WHERE address = ?").bind(offline.node.address.toLowerCase()).run();
    const first = await deploy();
    await beat(small);
    expect(await placed(first)).toEqual(on(small));

    await clear();
    const verified = await box(6, 8);
    await box(32, 32, RECOMMENDED, UNVERIFIED); // more room, but not in a verified fleet
    const second = await deploy(); // trust defaults to "verified"
    await beat(verified);
    expect(await placed(second)).toEqual(on(verified));
  });

  it("a node on an older agent loses to one on the recommended version, even with more room", async () => {
    await clear();
    const old = await box(32, 32, "1.13.0");
    const current = await box(6, 8);
    const id = await deploy();
    await beat(old);
    expect(await placed(id)).toEqual(queued);
    await beat(current);
    expect(await placed(id)).toEqual(on(current));
  });

  it("with one node online nothing changes: it takes everything that fits, oldest first, on its first heartbeat", async () => {
    await clear();
    const only = await box(6, 8);
    const ids = [await deploy(), await deploy()]; // 8 GB less the 1 GB host reserve: one 4 GB container fits
    await beat(only);
    expect(await placed(ids[0])).toEqual(on(only));
    expect(await placed(ids[1])).toEqual(queued);
  });

  it("static sites are first come: the first node that heartbeats takes a fresh site, even with a better node online", async () => {
    await clear();
    const old = await box(32, 32, "1.13.0");
    await box(64, 64); // more room and on the recommended agent, online
    const files = [{ path: "index.html", contentBase64: Buffer.from("<h1>fit</h1>").toString("base64") }];
    const res = await call("/v1/deployments", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "site", kind: "static", spec: { files } }),
    });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    await beat(old);
    expect(await placed(id)).toEqual(on(old));
  });

  it("capacity is self-reported: a node outside a verified fleet announcing more room does not draw fresh work away", async () => {
    await clear();
    const sandboxed = ["sandbox", "egress-v2"]; // both may take trust "community"
    const verified = await box(6, 8, RECOMMENDED, VERIFIED, sandboxed);
    await box(256, 1024, RECOMMENDED, UNVERIFIED, sandboxed); // claims far more than the verified node, online
    process.env.COMMUNITY_HOSTING = "on"; // closed in production today; open, an unverified node could be a rival
    resetEnv();
    try {
      const id = await deploy({ trust: "community", image: CPU_SERVING_TEMPLATES[0].image }); // community hosts run curated images
      await beat(verified);
      expect(await placed(id)).toEqual(on(verified));
    } finally {
      delete process.env.COMMUNITY_HOSTING;
      resetEnv();
    }
  });

  it("the node skipping a row counts it on the better node, so the next row goes where there is room", async () => {
    await clear();
    const small = await box(6, 8);
    await box(8, 9); // more memory left than the small one after one row, none after two
    const ids = [await deploy(), await deploy()];
    await beat(small);
    // The first is left to the other node (4 GB would be left there vs 3 GB here). With it counted there, the other
    // node would have nothing left for the second, so the small node takes that one.
    expect(await placed(ids[0])).toEqual(queued);
    expect(await placed(ids[1])).toEqual(on(small));
  });
});

describe("a compute job waiting for a busy node", () => {
  it("is drawn on the node's next idle heartbeat, not at the next cron tick", async () => {
    await clear();
    await getD1().prepare("DELETE FROM work_jobs").run();
    const only = await box(6, 8);
    const first = await enqueueWorkJob({ owner: owner.addr, workType: "matmul", n, matrixA: A, matrixB: B });
    const second = await enqueueWorkJob({ owner: owner.addr, workType: "matmul", n, matrixA: A, matrixB: B });
    if (!first.ok || !second.ok) throw new Error("enqueue failed");
    expect((await beat(only)).assignment?.jobId).toBe(first.jobId); // drawn at enqueue: it was the only idle node
    // The node finishes the first; the second waited (the node was busy when it was enqueued).
    await getD1().prepare("UPDATE work_jobs SET status = 'done', completed_at = ? WHERE id = ?").bind(Date.now(), first.jobId).run();
    expect((await beat(only)).assignment?.jobId).toBe(second.jobId);
  });
});
