/**
 * Named ports (hosting foundations A4, 2026-12-15): a container port may carry a name; it is then served at
 * https://<id>--<name>.<sites domain> through the relay. Names are unique; placement needs a relayed agent that
 * announces named-ports; the deployment shows each address in portUrls.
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
  headers.set("cf-connecting-ip", `10.69.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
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
const FLEET = "flt_00000000000d0a01";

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
const OLD_AGENT = ["matmul", "container", "any-image", "relay"];
const NAMED_AGENT = [...OLD_AGENT, "named-ports"];

const beat = async (n: PrivateKeyAccount) => {
  const res = await signed(n, "/v1/nodes/heartbeat", { relay: true, agentVersion: "1.20.0" });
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

const SPEC = { image: "nginx:1", ports: [{ container: 8080 }, { container: 8081, name: "phone" }], cpu: 500, memMb: 512, storageMb: 1024 };

describe("named ports", () => {
  beforeAll(async () => {
    await setupV1Db({ DEV_MODE: "true", RELAY_TICKET_SECRET: "r".repeat(40), INTERNAL_API_KEY: "k".repeat(32) });
    app = buildApp({ runtime: "node" });
    owner = { addr: "0x" + "cd".repeat(20), jwt: await generateToken("0x" + "cd".repeat(20)) };
    await creditUcld(owner.addr, 100_000_000);
    await getD1().prepare("INSERT INTO fleets (id, owner, name, token_hash, created_at, verified_at) VALUES (?, ?, 'Ports', 'np-h', 1, 1)").bind(FLEET, owner.addr).run();
  });

  it("validates names, places only on agents that map them, and shows each address", async () => {
    for (const ports of [[{ container: 1, name: "Phone" }], [{ container: 1, name: "a-b" }], [{ container: 1, name: "x" }, { container: 2, name: "x" }]]) {
      expect((await authed("POST", "/v1/deployments", { name: "bad", kind: "container", spec: { ...SPEC, ports } })).status).toBe(400);
    }
    const res = await authed("POST", "/v1/deployments", { name: "np", kind: "container", spec: SPEC });
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    const old = await node(OLD_AGENT);
    expect((await beat(old)).map((i) => i.id)).not.toContain(id);
    await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
    const fresh = await node(NAMED_AGENT);
    expect((await beat(fresh)).find((i) => i.id === id)).toMatchObject({ action: "start", spec: { ports: [{ container: 8080 }, { container: 8081, name: "phone" }] } });
    const view = (await (await authed("GET", `/v1/deployments/${id}`)).json()).deployment;
    expect((await (await app.request(`/v1/deployments/${id}/route`, { headers: { "x-internal-key": "k".repeat(32) } })).json()).ports).toEqual(["phone"]);
    expect(view.portUrls).toEqual({ phone: expect.stringMatching(new RegExp(`^https://${id}--phone\\.`)) });
  });
});
