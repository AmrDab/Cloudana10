/**
 * Egress queries (docs/ABUSE.md §1): an admin asks a node that keeps an egress log (`egress-log`, agent ≥ 1.15.0)
 * which deployment connected where; only that node's heartbeat carries the query, signed (the agent's own verifier
 * accepts it); the answer is accepted once, only from that node with a valid signature, before the query expires;
 * the admin reads the matches. Each match is marked verified only when Cloudana's records put that deployment's run on
 * the answering node at that time (± 60 s). Non-admins are refused; the answer is capped at 500 records.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { generateToken } from "../src/middleware/auth.js";
import { CLOCK_SKEW_MS, EGRESS_QUERY_TTL_MS, acceptEgressResult } from "../src/services/egress-log.service.js";
import { NonceLru, verifyInstruction } from "../../../node-agent/src/instructions.ts";

const INTERNAL_KEY = "k".repeat(32);
const SIGNING_KEY = generatePrivateKey();
const SIGNER = privateKeyToAccount(SIGNING_KEY).address;
const DEP = "0b6f3c1e-8d2a-4c55-9f10-6a7b8c9d0e1f";
let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.71.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
  return app.request(path, { ...init, headers });
}

function admin(method: string, path: string, body?: unknown, key = INTERNAL_KEY) {
  return call(path, {
    method,
    headers: { "X-Internal-Key": key, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function signed(node: PrivateKeyAccount, path: string, payload: unknown = {}, tamper = false) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, tamper ? "{}" : body, nonce) });
  return call(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature },
    body,
  });
}

async function node(workTypes: string[]) {
  const n = privateKeyToAccount(generatePrivateKey());
  const res = await signed(n, "/v1/nodes/announce", {
    manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" },
    benchmarkMmacPerSec: 100,
    workTypes,
    publicHost: "127.0.0.1",
    agentVersion: "1.15.0",
  });
  expect(res.status).toBe(200);
  await getD1().prepare("UPDATE nodes SET payout = ?, last_seen = ? WHERE address = ?").bind("0x" + "f".repeat(40), Date.now(), n.address.toLowerCase()).run();
  return n;
}

async function beat(n: PrivateKeyAccount) {
  const res = await signed(n, "/v1/nodes/heartbeat", { agentVersion: "1.15.0" });
  expect(res.status).toBe(200);
  return res.json();
}

/** The body the agent verifies (node-agent/src/index.ts): optional keys only when present. */
const agentBody = (hb: any) => ({
  assignment: hb.assignment ?? null,
  deployments: hb.deployments,
  ...(Array.isArray(hb.storage) ? { storage: hb.storage } : {}),
  ...(Array.isArray(hb.egress) ? { egress: hb.egress } : {}),
});

/** A deployment row as placement leaves it: on `node`, run [started, stopped]. */
async function deployment(node: PrivateKeyAccount, started: number | null, stopped: number | null = null) {
  const id = crypto.randomUUID();
  await getD1()
    .prepare(
      "INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, node, started_at, stopped_at, created_at) " +
        "VALUES (?, ?, 'egress', 'container', '{}', 1, ?, ?, ?, ?, ?)",
    )
    .bind(id, "0x" + "b".repeat(40), stopped ? "stopped" : "running", node.address.toLowerCase(), started, stopped, Date.now())
    .run();
  return id;
}

const match = (o: Record<string, unknown> = {}) => ({ t: Date.now() - 60_000, dep: DEP, proto: "tcp", dst: "198.51.100.7", dport: 25, ...o });

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", INTERNAL_API_KEY: INTERNAL_KEY, INSTRUCTION_SIGNING_KEY: SIGNING_KEY });
  app = buildApp({ runtime: "node" });
});

describe("egress queries", () => {
  it("create → carried signed only to that node → answered once by it → read by the admin", async () => {
    const logger = await node(["matmul", "hosting", "container", "egress-log"]);
    const other = await node(["matmul", "hosting", "container", "egress-log"]);
    const now = Date.now();

    // Nothing pending: the body keeps exactly the keys older agents verify.
    const idle = await beat(logger);
    expect("egress" in idle).toBe(false);

    const res = await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { from: now - 300_000, to: now + 300_000, dst: "198.51.100.7", dport: 25 });
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created).toMatchObject({ status: "success", state: "pending" });
    expect(created.expiresAt).toBeGreaterThanOrEqual(now + EGRESS_QUERY_TTL_MS);
    const id = created.id as string;
    expect((await (await admin("GET", `/v1/admin/egress-queries/${id}`)).json()).state).toBe("pending");

    // The other node's heartbeat does not carry it.
    expect("egress" in (await beat(other))).toBe(false);

    // The asked node's heartbeat carries it under the signature, and the agent's verifier accepts that body.
    const hb = await beat(logger);
    expect(hb.egress).toEqual([{ id, from: now - 300_000, to: now + 300_000, dst: "198.51.100.7", dport: 25 }]);
    expect(await verifyInstruction(hb, logger.address, agentBody(hb), SIGNER, new NonceLru())).toEqual({ ok: true });
    // Stripped of the key (what an agent before 1.15.0 would verify), the signature no longer holds: it covers the query.
    const { egress: _dropped, ...without } = agentBody(hb);
    expect((await verifyInstruction(hb, logger.address, without, SIGNER, new NonceLru())).ok).toBe(false);
    // Re-sent until answered.
    expect((await beat(logger)).egress).toHaveLength(1);

    // Another node cannot answer it (unknown to it), nor can a bad signature.
    expect((await signed(other, "/v1/nodes/egress-result", { id, matches: [match()] })).status).toBe(404);
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: [match()] }, true)).status).toBe(401);
    // Malformed records are refused.
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: [match({ dst: "not-an-ip" })] })).status).toBe(400);
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: [match({ dep: "x" })] })).status).toBe(400);

    const later = match({ t: now + 1000, dport: 25 });
    const earlier = match({ t: now - 1000, dep: null, proto: "udp", dport: 53 });
    const answer = await signed(logger, "/v1/nodes/egress-result", { id, matches: [later, earlier], truncated: false });
    expect(answer.status).toBe(200);
    // Once only.
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: [] })).status).toBe(409);
    // No longer carried.
    expect("egress" in (await beat(logger))).toBe(false);

    const read = await (await admin("GET", `/v1/admin/egress-queries/${id}`)).json();
    expect(read).toMatchObject({ status: "success", id, node: logger.address.toLowerCase(), state: "answered", dst: "198.51.100.7", dport: 25, truncated: false });
    // Oldest first; DEP is no deployment Cloudana knows and null is no deployment at all: neither is verified.
    expect(read.matches).toEqual([{ ...earlier, verified: false }, { ...later, verified: false }]);
  });

  it("marks a match verified only when the deployment ran on the answering node at that time", async () => {
    const logger = await node(["matmul", "hosting", "container", "egress-log"]);
    const other = await node(["matmul", "hosting", "container", "egress-log"]);
    const now = Date.now();
    const t = now - 120_000;
    const here = await deployment(logger, now - 600_000); // running on the node since 10 min ago
    const stoppedHere = await deployment(logger, now - 3_600_000, now - 1_800_000); // ran here, stopped 30 min ago
    const elsewhere = await deployment(other, now - 600_000); // running, but on another node
    const notStarted = await deployment(logger, null); // assigned here, never started
    const edge = await deployment(logger, t + CLOCK_SKEW_MS - 1000); // started just after t, within the clock skew
    const id = (await (await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { from: now - 600_000, to: now })).json()).id;
    const sent = [here, stoppedHere, elsewhere, notStarted, edge, crypto.randomUUID()].map((dep, i) => match({ t: t + i, dep }));
    // A node cannot mark its own claims verified: the field is not part of what it sends.
    const res = await signed(logger, "/v1/nodes/egress-result", { id, matches: sent.map((m) => ({ ...m, verified: true })) });
    expect(res.status).toBe(200);
    const read = await (await admin("GET", `/v1/admin/egress-queries/${id}`)).json();
    expect(read.matches.map((m: { dep: string; verified: boolean }) => [m.dep, m.verified])).toEqual([
      [here, true],
      [stoppedHere, false],
      [elsewhere, false],
      [notStarted, false],
      [edge, true],
      [sent[5].dep, false],
    ]);
  });

  it("an unanswered query expires after 10 minutes and is no longer carried or accepted", async () => {
    const logger = await node(["matmul", "hosting", "container", "egress-log"]);
    const now = Date.now();
    const id = (await (await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { from: now - 60_000, to: now })).json()).id;
    const hb = await beat(logger);
    expect(hb.egress).toEqual([{ id, from: now - 60_000, to: now }]); // no dst / dport keys when not asked
    await getD1().prepare("UPDATE egress_queries SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, id).run();
    expect("egress" in (await beat(logger))).toBe(false);
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: [] })).status).toBe(409);
    expect((await (await admin("GET", `/v1/admin/egress-queries/${id}`)).json()).state).toBe("expired");
    // The service refuses it at the boundary too.
    expect(await acceptEgressResult(logger.address, id, [], false, now + EGRESS_QUERY_TTL_MS)).toMatchObject({ ok: false, code: "conflict" });
  });

  it("refuses non-admins, nodes without the log, bad windows and oversized answers", async () => {
    const logger = await node(["matmul", "hosting", "container", "egress-log"]);
    const plain = await node(["matmul", "hosting", "container"]);
    const now = Date.now();
    const q = { from: now - 60_000, to: now };

    expect((await call(`/v1/admin/nodes/${logger.address}/egress-query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(q) })).status).toBe(401);
    expect((await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, q, "x".repeat(32))).status).toBe(401);
    const user = await generateToken("0x" + "a".repeat(40));
    const asUser = await call(`/v1/admin/nodes/${logger.address}/egress-query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${user}`, "Content-Type": "application/json" },
      body: JSON.stringify(q),
    });
    expect(asUser.status).toBe(401);

    expect((await admin("POST", `/v1/admin/nodes/${plain.address}/egress-query`, q)).status).toBe(409);
    expect((await admin("POST", `/v1/admin/nodes/0x${"1".repeat(40)}/egress-query`, q)).status).toBe(404);
    expect((await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { from: now, to: now - 1 })).status).toBe(400);
    expect((await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { from: now - 25 * 3_600_000, to: now })).status).toBe(400);
    expect((await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { ...q, dst: "example.com" })).status).toBe(400);
    expect((await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, { ...q, dport: 70_000 })).status).toBe(400);

    const id = (await (await admin("POST", `/v1/admin/nodes/${logger.address}/egress-query`, q)).json()).id;
    expect((await call(`/v1/admin/egress-queries/${id}`)).status).toBe(401);
    expect((await admin("GET", `/v1/admin/egress-queries/${crypto.randomUUID()}`)).status).toBe(404);

    const many = Array.from({ length: 501 }, (_, i) => match({ t: now - i }));
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: many })).status).toBe(400);
    expect((await signed(logger, "/v1/nodes/egress-result", { id, matches: many.slice(0, 500), truncated: true })).status).toBe(200);
    const read = await (await admin("GET", `/v1/admin/egress-queries/${id}`)).json();
    expect(read.matches).toHaveLength(500);
    expect(read.matches.every((m: { verified: boolean }) => m.verified === false)).toBe(true);
    expect(read.truncated).toBe(true);
  });
});
