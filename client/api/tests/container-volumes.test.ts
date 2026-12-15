/**
 * Volumes on any container (hosting foundations A2, 2026-12-14): spec.volume + workdir, as workstations have had. Priced
 * per GB-hour, placed only on agents that announce container-volumes (older ones would ignore it), kept keepDays after a
 * stop so the container starts again on the same node, purged on request. Endpoints take no volume.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { usdToUcld } from "../src/services/deployment-spec.js";
import { getEnv } from "../src/config/env.js";
import { runDutiesCron } from "../src/services/deployment-duties.service.js";
import { CPU_SERVING_TEMPLATES } from "../src/services/template-seed.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.68.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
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
const FLEET = "flt_00000000000c0a01";

async function node(workTypes: string[]) {
  const n = privateKeyToAccount(generatePrivateKey());
  const res = await signed(n, "/v1/nodes/announce", {
    manifest: { cpuThreads: 16, ramGB: 64, gpus: [], os: "linux", diskGB: 1000 },
    benchmarkMmacPerSec: 100,
    workTypes,
    pubkey: n.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: "1.19.0",
  });
  expect(res.status).toBe(200);
  await getD1()
    .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ? WHERE address = ?")
    .bind(owner.addr, FLEET, Date.now(), n.address.toLowerCase())
    .run();
  return n;
}
const OLD_AGENT = ["matmul", "container", "any-image"];
const VOLUME_AGENT = [...OLD_AGENT, "container-volumes"];

const beat = async (n: PrivateKeyAccount) => {
  const res = await signed(n, "/v1/nodes/heartbeat", { relay: false, agentVersion: "1.19.0" });
  expect(res.status).toBe(200);
  return (await res.json()).deployments as { id: string; action: string; kind: string; spec: Record<string, any> | null }[];
};
const report = (n: PrivateKeyAccount, id: string, body: Record<string, unknown>) => signed(n, `/v1/nodes/deployments/${id}/status`, body);
const authed = (method: string, path: string, body?: unknown) =>
  call(path, {
    method,
    headers: { Authorization: `Bearer ${owner.jwt}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const row = (id: string) => getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<Record<string, any>>();

const SPEC = { image: "nginx:1", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024, volume: { sizeGb: 10, keepDays: 7 }, workdir: "/data" };

async function clear() {
  await getD1().prepare("UPDATE deployments SET status = 'stopped', stopped_at = 1, stop_acked_at = 1 WHERE status IN ('queued','assigned','running')").run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
}

describe("volumes on plain containers", () => {
  beforeAll(async () => {
    await setupV1Db({ DEV_MODE: "true" });
    app = buildApp({ runtime: "node" });
    owner = { addr: "0x" + "cb".repeat(20), jwt: await generateToken("0x" + "cb".repeat(20)) };
    await creditUcld(owner.addr, 100_000_000);
    await getD1()
      .prepare("INSERT INTO fleets (id, owner, name, token_hash, created_at, verified_at) VALUES (?, ?, 'Vols', 'vol-h', 1, 1)")
      .bind(FLEET, owner.addr)
      .run();
  });

  it("keeps the volume in the spec, prices it, and places it only on an agent that mounts container volumes", async () => {
    await clear();
    const plain = await authed("POST", "/v1/deployments", { name: "p", kind: "container", spec: { ...SPEC, volume: undefined, workdir: undefined } });
    const res = await authed("POST", "/v1/deployments", { name: "v", kind: "container", spec: SPEC });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    const pid = (await plain.json()).id as string;
    const r = await row(id);
    expect(JSON.parse(r!.spec_json)).toMatchObject({ volume: { sizeGb: 10, keepDays: 7 }, workdir: "/data" });
    expect(r!.price_ucld_per_hour).toBeGreaterThan((await row(pid))!.price_ucld_per_hour);

    const old = await node(OLD_AGENT);
    expect((await beat(old)).map((i) => i.id)).not.toContain(id); // would run it on no volume
    const fresh = await node(VOLUME_AGENT);
    const got = (await beat(fresh)).find((i) => i.id === id);
    expect(got).toMatchObject({ action: "start", kind: "container", spec: { volume: { sizeGb: 10, keepDays: 7 }, workdir: "/data" } });
  });

  it("starts again on the same node after a stop, and a purge erases the volume", async () => {
    await clear();
    const n = await node(VOLUME_AGENT);
    const id = (await (await authed("POST", "/v1/deployments", { name: "v", kind: "container", spec: SPEC })).json()).id as string;
    await beat(n);
    expect((await report(n, id, { status: "running", endpoint: "http://127.0.0.1:42001" })).status).toBe(200);
    expect((await authed("DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    expect((await beat(n)).find((i) => i.id === id)?.action).toBe("stop");
    await report(n, id, { status: "stopped" });
    expect((await (await authed("GET", `/v1/deployments/${id}`)).json()).deployment.resumableUntil).toEqual(expect.any(Number));

    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "assigned", node: n.address.toLowerCase(), volume_node: n.address.toLowerCase() });
    expect((await beat(n)).find((i) => i.id === id)?.action).toBe("start");
    await report(n, id, { status: "running", endpoint: "http://127.0.0.1:42001" });

    expect((await authed("DELETE", `/v1/deployments/${id}?purge=1`)).status).toBe(200);
    expect((await beat(n)).find((i) => i.id === id)?.action).toBe("purge");
  });

  it("a container without a volume cannot be purged, nor started again while queued; an endpoint takes no volume", async () => {
    await clear();
    const id = (await (await authed("POST", "/v1/deployments", { name: "p", kind: "container", spec: { ...SPEC, volume: undefined } })).json()).id as string;
    expect((await authed("DELETE", `/v1/deployments/${id}?purge=1`)).status).toBe(400);
    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(409);
    const ep = await authed("POST", "/v1/deployments", {
      name: "e",
      kind: "endpoint",
      spec: { image: "nginx:1", port: 80, cpu: 500, memMb: 512, storageMb: 1024, volume: { sizeGb: 1, keepDays: 0 } },
    });
    if (ep.status === 201) expect(JSON.parse((await row((await ep.json()).id))!.spec_json).volume).toBeUndefined();
    else expect(ep.status).toBe(400);
  });

  it("bills a kept volume per hour while stopped, pays the node, never past the keep period, and never deletes it for want of credits", async () => {
    await clear();
    const n = await node(VOLUME_AGENT);
    const id = (await (await authed("POST", "/v1/deployments", { name: "v", kind: "container", spec: SPEC })).json()).id as string;
    await beat(n);
    await report(n, id, { status: "running", endpoint: "http://127.0.0.1:42001" });
    await authed("DELETE", `/v1/deployments/${id}`);
    await beat(n);
    await report(n, id, { status: "stopped" });
    const fee = usdToUcld(10 * getEnv().PRICE_VOLUME_USD_PER_GB_HOUR);
    const bills = async () => (await getD1().prepare("SELECT COUNT(*) c, COALESCE(SUM(fee_ucld),0) s FROM deployment_bills WHERE deployment_id = ?").bind(id).first<{ c: number; s: number }>())!;
    const before = await bills();

    // Stopped 3 h 10 min ago: three hours of storage.
    const stoppedAt = Date.now() - 3 * 3_600_000 - 600_000;
    await getD1().prepare("UPDATE deployments SET stopped_at = ?, stop_acked_at = ? WHERE id = ?").bind(stoppedAt, stoppedAt, id).run();
    const bal = (await getBalanceUcld(owner.addr)).balanceUcld;
    await beat(n);
    expect((await bills()).c - before.c).toBe(3);
    expect((await bills()).s - before.s).toBe(3 * fee);
    expect(bal - (await getBalanceUcld(owner.addr)).balanceUcld).toBe(3 * fee);
    await beat(n); // nothing more is due within the hour
    expect((await bills()).c - before.c).toBe(3);

    // Past the keep period (7 days): billed up to its end only.
    const old = Date.now() - 10 * 86_400_000;
    await getD1().prepare("UPDATE deployments SET stopped_at = ?, stop_acked_at = ?, volume_billed_at = ? WHERE id = ?").bind(old, old, old + 7 * 86_400_000 - 2 * 3_600_000, id).run();
    await beat(n);
    expect((await bills()).c - before.c).toBe(5);
    await beat(n);
    expect((await bills()).c - before.c).toBe(5);

    // Out of credits: not charged, a warning, and the volume stays (no purge).
    const poor = Date.now() - 2 * 3_600_000 - 60_000;
    await getD1().prepare("UPDATE deployments SET stopped_at = ?, stop_acked_at = ?, volume_billed_at = NULL WHERE id = ?").bind(poor, poor, id).run();
    await getD1().prepare("UPDATE balances SET balance_ucld = 0 WHERE address = ?").bind(owner.addr).run();
    expect((await getBalanceUcld(owner.addr)).balanceUcld).toBe(0);
    await beat(n);
    expect((await bills()).c - before.c).toBe(5);
    expect(await row(id)).toMatchObject({ purge_pending: 0, status: "stopped" });
    const events = (await getD1().prepare("SELECT message FROM deployment_events WHERE deployment_id = ?").bind(id).all<{ message: string }>()).results!;
    expect(events.some((e) => /not charged \(out of credits\)/.test(e.message))).toBe(true);

    // Credits back, but the monthly spend cap is reached: storage is not charged either (docs/SPEND_CAPS.md).
    await creditUcld(owner.addr, 10_000_000);
    await getD1().prepare("INSERT OR REPLACE INTO spend_caps (owner, monthly_cap_ucld, updated_at) VALUES (?, 1, ?)").bind(owner.addr, Date.now()).run();
    const capped = Date.now() - 2 * 3_600_000 - 60_000;
    await getD1().prepare("UPDATE deployments SET stopped_at = ?, stop_acked_at = ?, volume_billed_at = NULL WHERE id = ?").bind(capped, capped, id).run();
    await beat(n);
    expect((await bills()).c - before.c).toBe(5);
    const later = (await getD1().prepare("SELECT message FROM deployment_events WHERE deployment_id = ?").bind(id).all<{ message: string }>()).results!;
    expect(later.some((e) => /not charged \(monthly spend cap reached\)/.test(e.message))).toBe(true);
    await getD1().prepare("DELETE FROM spend_caps WHERE owner = ?").bind(owner.addr).run();
  });

  it("a deployment without a volume starts again through the queue, on any node (A3)", async () => {
    await clear();
    const a = await node(VOLUME_AGENT);
    const id = (await (await authed("POST", "/v1/deployments", { name: "p", kind: "container", spec: { ...SPEC, volume: undefined, workdir: undefined } })).json()).id as string;
    await beat(a);
    await report(a, id, { status: "running", endpoint: "http://127.0.0.1:42001" });
    expect((await authed("DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    // Not before its node confirmed the stop.
    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(409);
    await beat(a);
    await report(a, id, { status: "stopped" });
    const held = (await getBalanceUcld(owner.addr)).heldUcld;
    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(200);
    const r = await row(id);
    expect(r).toMatchObject({ status: "queued", node: null, volume_node: null, stopped_at: null });
    expect((await getBalanceUcld(owner.addr)).heldUcld - held).toBe(r!.price_ucld_per_hour);
    // Placement picks any node: here a fresh one, the first one being offline.
    await getD1().prepare("UPDATE nodes SET last_seen = 0 WHERE address = ?").bind(a.address.toLowerCase()).run();
    const b = await node(VOLUME_AGENT);
    expect((await beat(b)).find((i) => i.id === id)?.action).toBe("start");
    // Running: not started again.
    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(409);
  });

  it("review fixes: bad workdirs refused; a stop before it ran bills no storage; a node lost under a container that ran stops it, volume kept; a revoked pin is not re-queued", async () => {
    await clear();
    for (const workdir of ["/", "//", "/a/../b"]) {
      expect((await authed("POST", "/v1/deployments", { name: "w", kind: "container", spec: { ...SPEC, workdir } })).status).toBe(400);
    }
    const n = await node(VOLUME_AGENT);
    const bills = async (id: string) => (await getD1().prepare("SELECT COUNT(*) c FROM deployment_bills WHERE deployment_id = ?").bind(id).first<{ c: number }>())!.c;

    // Stopped before it ever ran: its node may have made no volume, so no storage is billed.
    const never = (await (await authed("POST", "/v1/deployments", { name: "n", kind: "container", spec: SPEC })).json()).id as string;
    await beat(n);
    await authed("DELETE", `/v1/deployments/${never}`);
    await beat(n);
    await report(n, never, { status: "stopped" });
    const ago = Date.now() - 3 * 3_600_000;
    await getD1().prepare("UPDATE deployments SET stopped_at = ?, stop_acked_at = ? WHERE id = ?").bind(ago, ago, never).run();
    await beat(n);
    expect(await bills(never)).toBe(0);

    // Ran, then its node went silent: stopped with its volume kept there, never re-queued onto an empty one.
    const ran = (await (await authed("POST", "/v1/deployments", { name: "r", kind: "container", spec: SPEC })).json()).id as string;
    await beat(n);
    await report(n, ran, { status: "running", endpoint: "http://127.0.0.1:42001" });
    await getD1().prepare("UPDATE nodes SET last_seen = ? WHERE address = ?").bind(Date.now() - 3_600_000, n.address.toLowerCase()).run();
    await runDutiesCron(undefined, Date.now());
    const r = await row(ran);
    expect(r).toMatchObject({ status: "stopped", node: n.address.toLowerCase() });
    expect(r!.status_reason).toMatch(/its volume stays on that node/);

    // Pinned to a fleet revoked since: start again is refused, nothing held.
    const made = await authed("POST", "/v1/deployments", { name: "p", kind: "container", spec: { ...SPEC, volume: undefined, placement: { fleetId: FLEET } } });
    expect(made.status).toBe(201);
    const pinned = (await made.json()).id as string;
    await authed("DELETE", `/v1/deployments/${pinned}`);
    await getD1().prepare("UPDATE fleets SET revoked_at = ? WHERE id = ?").bind(Date.now(), FLEET).run();
    const held = (await getBalanceUcld(owner.addr)).heldUcld;
    const res = await authed("POST", `/v1/deployments/${pinned}/start`);
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/revoked or removed/);
    expect((await getBalanceUcld(owner.addr)).heldUcld).toBe(held);
    await getD1().prepare("UPDATE fleets SET revoked_at = NULL WHERE id = ?").bind(FLEET).run();

    // keepDays 0: its volume went with the stop, so start again re-queues it on a fresh one.
    const n2 = await node(VOLUME_AGENT);
    const zero = (await (await authed("POST", "/v1/deployments", { name: "z", kind: "container", spec: { ...SPEC, volume: { sizeGb: 1, keepDays: 0 } } })).json()).id as string;
    await beat(n2);
    await report(n2, zero, { status: "running", endpoint: "http://127.0.0.1:42001" });
    await authed("DELETE", `/v1/deployments/${zero}`);
    await beat(n2);
    await report(n2, zero, { status: "stopped" });
    expect((await authed("POST", `/v1/deployments/${zero}/start`)).status).toBe(200);
    expect(await row(zero)).toMatchObject({ status: "queued", node: null });
  });
});
