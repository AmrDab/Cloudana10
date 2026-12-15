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
import { creditUcld } from "../src/services/balance.service.js";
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
const FLEET = "flt_volumes000000001";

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

  it("a container without a volume cannot be purged or started again; an endpoint takes no volume", async () => {
    await clear();
    const id = (await (await authed("POST", "/v1/deployments", { name: "p", kind: "container", spec: { ...SPEC, volume: undefined } })).json()).id as string;
    expect((await authed("DELETE", `/v1/deployments/${id}?purge=1`)).status).toBe(400);
    expect((await authed("POST", `/v1/deployments/${id}/start`)).status).toBe(400);
    const ep = await authed("POST", "/v1/deployments", {
      name: "e",
      kind: "endpoint",
      spec: { image: "nginx:1", port: 80, cpu: 500, memMb: 512, storageMb: 1024, volume: { sizeGb: 1, keepDays: 0 } },
    });
    if (ep.status === 201) expect(JSON.parse((await row((await ep.json()).id))!.spec_json).volume).toBeUndefined();
    else expect(ep.status).toBe(400);
  });
});
