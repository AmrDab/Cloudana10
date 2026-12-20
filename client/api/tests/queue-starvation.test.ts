/**
 * Issue #212: queued work that no node can take must neither hide the work behind it nor hold its owner's credits for
 * ever. A backlog of incompatible jobs or deployments past the first page still lets compatible ones be placed;
 * protocol work yields only to user jobs an idle node can run; an expired assignment counts as an attempt; anything
 * queued past QUEUE_DEADLINE_SECONDS fails with its hold released once; owners can cancel a job no node has started.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { solveAssignedJob } from "../../../pouw/src/index.js";
import { enqueueWorkJob, expireQueuedJobs, getActiveAssignment, getWorkJob, issueProtocolWork, MAX_JOB_ATTEMPTS, runAssignment, submitWork } from "../src/services/jobs.service.js";
import { failQueuedPastDeadline } from "../src/services/deployment-duties.service.js";
import { A, B, freshNode, n } from "./helpers/sampled.js";

const DAY = 86_400_000;
const FLEET = "flt_queue000000000001";
let app: ReturnType<typeof buildApp>;
let seq = 0;

const wallet = () => "0x" + randomBytes(20).toString("hex");
const status = async (id: string) => (await getWorkJob(id))!.status;
async function funded(ucld = 1_000_000) {
  const addr = wallet();
  await creditUcld(addr, ucld);
  return addr;
}
async function matmulJob(owner: string) {
  const q = await enqueueWorkJob({ owner, workType: "matmul", n, matrixA: A, matrixB: B });
  if (!q.ok) throw new Error(q.message);
  return q;
}
/** `count` queued int8-mlp jobs older than anything else: a matmul-only node can run none of them. */
async function int8Backlog(count: number) {
  const db = getD1();
  await db.batch(
    Array.from({ length: count }, (_, i) =>
      db
        .prepare("INSERT INTO work_jobs (id, owner, work_type, n, price_ucld, public, status, created_at) VALUES (?, ?, 'int8-mlp', 16, 0, 1, 'queued', ?)")
        .bind(crypto.randomUUID(), wallet(), 1_000 + i),
    ),
  );
}
const offline = () => getD1().prepare("UPDATE nodes SET last_seen = 0").run();

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.212.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
  return app.request(path, { ...init, headers });
}

describe("issue #212: work jobs", () => {
  beforeAll(async () => {
    await setupV1Db({ PROTOCOL_WORK: "on", CLUSTER_N_MIN: "1", VERIFY_WARMUP_JOBS: "0", DEV_MODE: "true" });
    app = buildApp({ runtime: "node" });
    await getD1().prepare("INSERT INTO fleets (id, owner, name, token_hash, created_at, verified_at) VALUES (?, ?, 'Q', 'q-h', 1, 1)").bind(FLEET, wallet()).run();
  });
  beforeEach(async () => {
    await getD1().prepare("DELETE FROM work_jobs").run();
    await offline();
  });

  it("a backlog of more than 50 jobs no node can run does not hide a job behind it", async () => {
    await int8Backlog(60);
    const { node } = await freshNode(); // matmul only
    const q = await matmulJob(await funded()); // enqueue draws at once
    expect(await status(q.jobId)).toBe("assigned");
    expect((await getWorkJob(q.jobId))!.node).toBe(node);
  });

  it("protocol work still goes to idle nodes while only jobs they cannot run are queued", async () => {
    await int8Backlog(3);
    await freshNode(undefined, FLEET);
    expect(await issueProtocolWork()).toBe(1);
    // A user job the idle node can run: it yields to it.
    await getD1().prepare("DELETE FROM work_jobs WHERE protocol = 1").run();
    await offline();
    const owner = await funded();
    await matmulJob(owner); // no node live: stays queued
    await freshNode(undefined, FLEET);
    expect(await issueProtocolWork()).toBe(0);
  });

  it("an expired assignment counts as an attempt: the job fails after MAX_JOB_ATTEMPTS, its hold released once", async () => {
    const owner = await funded();
    await freshNode();
    const q = await matmulJob(owner);
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000 - q.priceUcld, heldUcld: q.priceUcld });
    for (let i = 1; i <= MAX_JOB_ATTEMPTS; i++) {
      expect(await status(q.jobId)).toBe("assigned");
      await getD1().prepare("UPDATE work_jobs SET expires_at = 0 WHERE id = ?").bind(q.jobId).run();
      await runAssignment(); // expires it, and the same node draws it again while attempts are left
    }
    expect(await status(q.jobId)).toBe("failed");
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });
    await runAssignment();
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });
  });

  it("a job still queued past QUEUE_DEADLINE_SECONDS fails and its hold is released once", async () => {
    const owner = await funded();
    const q = await matmulJob(owner); // no node live
    expect(await expireQueuedJobs(Date.now() + DAY - 60_000)).toBe(0);
    expect(await expireQueuedJobs(Date.now() + DAY + 1_000)).toBe(1);
    expect(await status(q.jobId)).toBe("failed");
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });
    expect(await expireQueuedJobs(Date.now() + DAY + 1_000)).toBe(0);
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });
  });

  it("POST /v1/jobs/{id}/cancel releases the hold once, is idempotent, owner-only, and refuses a done job", async () => {
    const owner = await funded();
    const q = await matmulJob(owner); // no node live: queued
    const cancel = async (id: string, who = owner) =>
      call(`/v1/jobs/${id}/cancel`, { method: "POST", headers: { Authorization: `Bearer ${await generateToken(who)}` } });

    expect((await cancel(q.jobId, wallet())).status).toBe(404);
    for (let i = 0; i < 2; i++) {
      const res = await cancel(q.jobId);
      expect(res.status).toBe(200);
      expect((await res.json()).job).toMatchObject({ id: q.jobId, status: "failed" });
      expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });
    }

    // Assigned but not yet handed to its node: still cancellable.
    const assigned = await matmulJob(owner);
    await freshNode();
    await runAssignment();
    expect(await status(assigned.jobId)).toBe("assigned");
    expect((await cancel(assigned.jobId)).status).toBe(200);
    expect(await getBalanceUcld(owner)).toEqual({ balanceUcld: 1_000_000, heldUcld: 0 });

    const done = await matmulJob(owner); // the idle node draws it at once
    const heldDone = await getBalanceUcld(owner);
    await getD1().prepare("UPDATE work_jobs SET status = 'done' WHERE id = ?").bind(done.jobId).run();
    expect((await cancel(done.jobId)).status).toBe(409);
    expect(await getBalanceUcld(owner)).toEqual(heldDone);
  });

  it("a job its node already has (delivered, or committed with a challenge open) cannot be cancelled; its hold stays", async () => {
    const owner = await funded();
    const { node } = await freshNode();
    const cancel = async (id: string) =>
      call(`/v1/jobs/${id}/cancel`, { method: "POST", headers: { Authorization: `Bearer ${await generateToken(owner)}` } });

    const delivered = await matmulJob(owner);
    expect((await getActiveAssignment(node))?.jobId).toBe(delivered.jobId); // the heartbeat hands it over: delivered_at set
    const held = await getBalanceUcld(owner);
    expect(held.heldUcld).toBe(delivered.priceUcld);
    const res = await cancel(delivered.jobId);
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/running on a node/);
    expect(await status(delivered.jobId)).toBe("assigned");
    expect(await getBalanceUcld(owner)).toEqual(held);

    // A commitment stored (int8 challenge open), even without a recorded delivery.
    await getD1().prepare("UPDATE work_jobs SET delivered_at = NULL, commitment_json = '{}', challenge_expires_at = ? WHERE id = ?").bind(Date.now() + 60_000, delivered.jobId).run();
    expect((await cancel(delivered.jobId)).status).toBe(409);
    expect(await status(delivered.jobId)).toBe("assigned");
    expect(await getBalanceUcld(owner)).toEqual(held);
  });

  it("a protocol job that fails verification for good is failed without a release (it holds nothing)", async () => {
    const { node } = await freshNode(undefined, FLEET);
    expect(await issueProtocolWork()).toBe(1);
    expect(await runAssignment()).toBe(1);
    const a = (await getActiveAssignment(node))!;
    expect((await getWorkJob(a.jobId))!.protocol).toBe(1);
    await getD1().prepare("UPDATE work_jobs SET attempts = ? WHERE id = ?").bind(MAX_JOB_ATTEMPTS - 1, a.jobId).run();
    const { certificate, result } = solveAssignedJob(a.sigma, a.matrixA, a.matrixB, a.n, node, "dev");
    result[0] += 1; // a wrong answer: refused, and this is its last attempt
    expect(await submitWork(node, { jobId: a.jobId, certificate, result })).toMatchObject({ ok: false, code: "unprocessable" });
    expect(await status(a.jobId)).toBe("failed");
  });
});

describe("issue #212: deployments", () => {
  let owner: { addr: string; jwt: string };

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
  async function containerNode() {
    const node = privateKeyToAccount(generatePrivateKey());
    const res = await signed(node, "/v1/nodes/announce", {
      manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux", diskGB: 500 },
      benchmarkMmacPerSec: 100,
      workTypes: ["matmul", "container", "any-image"],
      pubkey: node.publicKey.slice(2),
      publicHost: "127.0.0.1",
      agentVersion: "1.18.0",
    });
    expect(res.status).toBe(200);
    await getD1()
      .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ? WHERE address = ?")
      .bind(owner.addr, FLEET, Date.now(), node.address.toLowerCase())
      .run();
    return node;
  }
  async function deploy(who = owner) {
    const res = await call("/v1/deployments", {
      method: "POST",
      headers: { Authorization: `Bearer ${who.jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "q", kind: "container", spec: { image: "nginx:1", ports: [{ container: 80 }], cpu: 250, memMb: 256, storageMb: 512 } }),
    });
    expect(res.status).toBe(201);
    return (await res.json()).id as string;
  }
  const row = (id: string) => getD1().prepare("SELECT status, node, status_reason FROM deployments WHERE id = ?").bind(id).first<{ status: string; node: string | null; status_reason: string | null }>();

  beforeAll(async () => {
    owner = { addr: "0x" + "d2".repeat(20), jwt: await generateToken("0x" + "d2".repeat(20)) };
    await creditUcld(owner.addr, 100_000_000);
  });
  beforeEach(async () => {
    await getD1().prepare("UPDATE deployments SET status = 'stopped', stopped_at = 1, stop_acked_at = 1 WHERE status IN ('queued','assigned','running')").run();
    await offline();
  });

  it("a backlog of more than 50 containers larger than the node does not hide one that fits", async () => {
    const small = await deploy();
    // 64 vCPU / 256 GB rows (prod templates of that size exist), all queued before it.
    const big = JSON.stringify({ image: "nginx:1", ports: [{ container: 80 }], cpu: 64_000, memMb: 262_144, storageMb: 512 });
    const db = getD1();
    await db.batch(
      Array.from({ length: 55 }, (_, i) =>
        db
          .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, created_at) VALUES (?, ?, 'big', 'container', ?, 1, 'queued', ?)")
          .bind(`dep_big_${i}_${randomBytes(4).toString("hex")}`, owner.addr, big, 1_000 + i),
      ),
    );
    const node = await containerNode();
    expect((await signed(node, "/v1/nodes/heartbeat", { relay: false, agentVersion: "1.18.0" })).status).toBe(200);
    expect(await row(small)).toMatchObject({ status: "assigned", node: node.address.toLowerCase() });
  });

  it("a deployment queued past QUEUE_DEADLINE_SECONDS fails and its hold is released once", async () => {
    const who = { addr: wallet(), jwt: "" };
    who.jwt = await generateToken(who.addr);
    await creditUcld(who.addr, 1_000_000);
    const id = await deploy(who);
    const held = (await getBalanceUcld(who.addr)).heldUcld;
    expect(held).toBeGreaterThan(0);
    // One taken back from a node it was serving on waits anew: its clock runs from queued_at, not created_at.
    const requeued = await deploy(who);
    await getD1().prepare("UPDATE deployments SET created_at = 1, queued_at = ? WHERE id = ?").bind(Date.now() + DAY, requeued).run();

    expect(await failQueuedPastDeadline(Date.now() + DAY - 60_000)).toBe(0);
    expect(await failQueuedPastDeadline(Date.now() + DAY + 1_000)).toBe(1);
    expect(await row(id)).toMatchObject({ status: "failed" });
    expect((await row(id))!.status_reason).toMatch(/no node could take it/);
    expect(await row(requeued)).toMatchObject({ status: "queued" });
    expect((await getBalanceUcld(who.addr)).heldUcld).toBe(held); // the first one's hold back; the second still holds its own
    expect(await failQueuedPastDeadline(Date.now() + DAY + 1_000)).toBe(0);
    expect((await getBalanceUcld(who.addr)).balanceUcld).toBe(1_000_000 - held);
  });
});
