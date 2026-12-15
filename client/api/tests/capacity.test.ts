/**
 * Placement by resources (hosting foundations A1, 2026-12-14): a node takes containers while their cpu, memory and
 * disk fit, not up to a fixed 5. Disk = each deployment's storageMb + volume, plus volumes the node keeps for ended
 * workstations, against the agent's reported diskGB less a reserve (10 %, at least 20 GB). An agent that reports no
 * disk (before 1.18.0) gets no disk check.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld } from "../src/services/balance.service.js";
import { CPU_SERVING_TEMPLATES } from "../src/services/template-seed.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.67.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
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
let fleetId: string;

/** An active node in the verified fleet (or `fleet`): 64 threads, 256 GB, and `diskGB` when given. */
async function node(diskGB?: number, fleet = fleetId) {
  const n = privateKeyToAccount(generatePrivateKey());
  const res = await signed(n, "/v1/nodes/announce", {
    manifest: { cpuThreads: 64, ramGB: 256, gpus: [], os: "linux", ...(diskGB !== undefined && { diskGB }) },
    benchmarkMmacPerSec: 100,
    workTypes: ["matmul", "container", "any-image"],
    pubkey: n.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: "1.18.0",
  });
  expect(res.status).toBe(200);
  await getD1()
    .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ? WHERE address = ?")
    .bind(owner.addr, fleet, Date.now(), n.address.toLowerCase())
    .run();
  return n;
}

const beat = async (n: PrivateKeyAccount) => {
  const res = await signed(n, "/v1/nodes/heartbeat", { relay: false, agentVersion: "1.18.0" });
  expect(res.status).toBe(200);
};

/** Community hosts run curated images only. */
const CURATED_IMAGE = CPU_SERVING_TEMPLATES[0].image!;
const spec = (storageMb: number, trust?: string) => ({ image: trust ? CURATED_IMAGE : "nginx:1", ports: [{ container: 80 }], cpu: 250, memMb: 256, storageMb, ...(trust && { trust }) });
async function deploy(storageMb: number, trust?: string) {
  const res = await call("/v1/deployments", {
    method: "POST",
    headers: { Authorization: `Bearer ${owner.jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "cap", kind: "container", spec: spec(storageMb, trust) }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}
const onNode = async (n: PrivateKeyAccount) =>
  (await getD1().prepare("SELECT COUNT(*) AS c FROM deployments WHERE node = ? AND status IN ('assigned','running')").bind(n.address.toLowerCase()).first<{ c: number }>())!.c;
/** Ends everything still waiting or placed and takes earlier nodes offline, so each test starts from nothing. */
async function clear() {
  await getD1().prepare("UPDATE deployments SET status = 'stopped', stopped_at = 1, stop_acked_at = 1 WHERE status IN ('queued','assigned','running')").run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
}

describe("placement by cpu, memory and disk", () => {
  beforeAll(async () => {
    await setupV1Db({ DEV_MODE: "true", COMMUNITY_HOSTING: "on" });
    app = buildApp({ runtime: "node" });
    owner = { addr: "0x" + "ca".repeat(20), jwt: await generateToken("0x" + "ca".repeat(20)) };
    await creditUcld(owner.addr, 100_000_000);
    fleetId = "flt_capacity000000001";
    await getD1()
      .prepare("INSERT INTO fleets (id, owner, name, token_hash, created_at, verified_at) VALUES (?, ?, 'Racks', 'cap-h', 1, 1)")
      .bind(fleetId, owner.addr)
      .run();
  });

  it("a big node takes more than 5 containers (the old fixed cap)", async () => {
    await clear();
    const n = await node(2000);
    for (let i = 0; i < 8; i++) await deploy(1024);
    await beat(n);
    expect(await onNode(n)).toBe(8);
  });

  it("a node outside a verified fleet keeps the old cap of 5 (its resources are self-reported)", async () => {
    await clear();
    await getD1().prepare("INSERT OR IGNORE INTO fleets (id, owner, name, token_hash, created_at) VALUES ('flt_capacity000000002', ?, 'Loose', 'cap-u', 1)").bind(owner.addr).run();
    const n = await node(2000, "flt_capacity000000002");
    await getD1().prepare("UPDATE nodes SET work_types = ? WHERE address = ?").bind(JSON.stringify(["matmul", "container", "any-image", "sandbox", "egress-v2"]), n.address.toLowerCase()).run();
    for (let i = 0; i < 8; i++) await deploy(1024, "community");
    await beat(n);
    expect(await onNode(n)).toBe(5);
  });

  it("stops at the disk: 40 GB less the 20 GB reserve holds two 8 GB containers, the third waits", async () => {
    await clear();
    const n = await node(40);
    const ids = [await deploy(8192), await deploy(8192), await deploy(8192)];
    await beat(n);
    expect(await onNode(n)).toBe(2);
    const third = await getD1().prepare("SELECT status FROM deployments WHERE id = ?").bind(ids[2]).first<{ status: string }>();
    expect(third!.status).toBe("queued");
    await clear();
  });

  it("an agent that reports no disk gets no disk check", async () => {
    await clear();
    const n = await node();
    for (let i = 0; i < 3; i++) await deploy(100_000);
    await beat(n);
    expect(await onNode(n)).toBe(3);
  });

  it("a volume the node keeps for an ended workstation still holds its disk", async () => {
    await clear();
    const n = await node(40); // 20 GB for tenants
    const kept = await deploy(1024);
    const now = Date.now();
    await getD1()
      .prepare("UPDATE deployments SET workstation = 1, status = 'stopped', node = ?, stopped_at = ?, stop_acked_at = ?, purge_pending = 0, spec_json = ? WHERE id = ?")
      .bind(n.address.toLowerCase(), now, now, JSON.stringify({ ...spec(1024), volume: { sizeGb: 15, keepDays: 7, encrypted: true } }), kept)
      .run();
    const a = await deploy(4096);
    const b = await deploy(4096);
    await beat(n);
    expect(await onNode(n)).toBe(1); // 15 GB kept + 4 GB fits in 20 GB; a second 4 GB does not
    expect([a, b]).toContain(
      (await getD1().prepare("SELECT id FROM deployments WHERE node = ? AND status = 'assigned'").bind(n.address.toLowerCase()).first<{ id: string }>())!.id,
    );
  });
});
