/**
 * Machines (docs/WORKSTATIONS.md §11): the `machine-ubuntu` template, its spec rules (CPU only, SSH only, an encrypted
 * /root volume of 10–100 GB, login root by key), the curated allowlist, the `encrypted-volumes` capability at announce, and
 * placement — a machine goes only to a node with both `encrypted-volumes` and `sandbox`, and its start carries a volume
 * key sealed to that node (one per deployment per node, stable across heartbeats). The API's sealing is the agent's
 * format byte for byte (a golden payload; node-agent/src/volumes.selftest.ts opens the same one).
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { runDutiesCron } from "../src/services/deployment-duties.service.js";
import { checkSpec, imageAllowed, requiredCapabilities } from "../src/services/deployment-spec.js";
import { MACHINE_IMAGE, WORKSTATION_TEMPLATES } from "../src/services/template-workstations.js";
import { sealV2, volumeKeyAad } from "../src/lib/sealed.js";

const INTERNAL_KEY = "k".repeat(32);
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
let app: ReturnType<typeof buildApp>;
let seq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.68.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
  return app.request(path, { ...init, headers });
}
function authed(jwt: string, method: string, path: string, body?: unknown) {
  return call(path, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
const admin = (method: string, path: string) => call(path, { method, headers: { "X-Internal-Key": INTERNAL_KEY } });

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

async function user(credits = 100_000) {
  const addr = "0x" + (++seq).toString(16).padStart(40, "b");
  if (credits > 0) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}

/** A node of a verified fleet, online and active: 16 threads, 64 GB, no GPU. Returns the account and its private key. */
async function node(workTypes: string[], fleet: { id: string; owner: string }) {
  const priv = generatePrivateKey();
  const n = privateKeyToAccount(priv);
  const res = await signed(n, "/v1/nodes/announce", {
    manifest: { cpuThreads: 16, ramGB: 64, gpus: [], os: "linux" },
    benchmarkMmacPerSec: 100,
    workTypes,
    pubkey: n.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: "1.12.0",
  });
  expect(res.status).toBe(200);
  await getD1()
    .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ? WHERE address = ?")
    .bind(fleet.owner, fleet.id, Date.now(), n.address.toLowerCase())
    .run();
  return { n, priv };
}
const MACHINE_NODE = ["matmul", "container", "egress-v2", "sandbox", "encrypted-volumes", "relay", "relay-streams"];

async function verifiedFleet(owner: { addr: string; jwt: string }) {
  const res = await authed(owner.jwt, "POST", "/v1/fleets", { name: `f${seq}` });
  expect(res.status).toBe(201);
  const id = (await res.json()).id as string;
  expect((await admin("POST", `/v1/admin/fleets/${id}/verified`)).status).toBe(200);
  return { id, owner: owner.addr };
}

type Instruction = { id: string; action: string; spec: Record<string, any> | null; volumeKey?: string; relayed?: boolean; secretKeys?: string[] };
async function beat(n: PrivateKeyAccount) {
  const res = await signed(n, "/v1/nodes/heartbeat", { relay: true, agentVersion: "1.12.0" });
  expect(res.status).toBe(200);
  return (await res.json()).deployments as Instruction[];
}

const MACHINE = (o: Record<string, unknown> = {}) => ({
  image: MACHINE_IMAGE,
  ports: [{ container: 22 }],
  cpu: 1000,
  memMb: 2048,
  storageMb: 10240,
  gpu: { count: 0 },
  tier: "on-demand",
  maxHours: 2,
  access: { ssh: { publicKey: KEY } },
  volume: { sizeGb: 10, keepDays: 1 },
  workdir: "/root",
  sshPort: 22,
  ...o,
});
const create = (jwt: string, spec: unknown) => authed(jwt, "POST", "/v1/deployments", { name: "box", kind: "workstation", spec });
async function createId(jwt: string, spec: unknown) {
  const res = await create(jwt, spec);
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}
const row = (id: string) => getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<Record<string, any>>();

/** shared/sealed.ts open() for a v2 payload, for the test only (the API itself never opens one). */
function openV2(privHex: string, sealedB64: string, aad: string): string {
  const buf = new Uint8Array(Buffer.from(sealedB64, "base64"));
  expect(buf[0]).toBe(0x02);
  const ephPub = buf.subarray(1, 66);
  const nonce = buf.subarray(66, 90);
  const ad = new TextEncoder().encode(aad);
  const shared = secp256k1.getSharedSecret(Buffer.from(privHex.slice(2), "hex"), ephPub, true);
  const info = new Uint8Array([...new TextEncoder().encode("cloudana-sealed-env-v2"), 0, ...ad]);
  const key = hkdf(sha256, shared.slice(1), ephPub, info, 32);
  return new TextDecoder().decode(xchacha20poly1305(key, nonce, ad).decrypt(buf.subarray(90)));
}

let op: { addr: string; jwt: string };

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", INTERNAL_API_KEY: INTERNAL_KEY, RELAY_TICKET_SECRET: "r".repeat(40) });
  app = buildApp({ runtime: "node" });
  op = await user(0);
});

beforeEach(async () => {
  await getD1()
    .prepare("UPDATE deployments SET status = 'stopped', stop_acked_at = 1 WHERE status IN ('queued','assigned','running','unreachable')")
    .run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
  await getD1().prepare("UPDATE fleets SET revoked_at = 1 WHERE revoked_at IS NULL").run();
});

describe("the machine template", () => {
  it("is a curated CPU, SSH-only workstation template on the Cloudana machine image, and the image is on the allowlist", async () => {
    const t = WORKSTATION_TEMPLATES.find((x) => x.id === "machine-ubuntu")!;
    expect(t).toMatchObject({ kind: "workstation", image: MACHINE_IMAGE, gpu: { count: 0 }, access: { ssh: true }, workdir: "/root", sshPort: 22, ports: [22] });
    expect(MACHINE_IMAGE).toMatch(/^ghcr\.io\/amrdab\/cloudana-machine:\d+\.\d+\.\d+$/);
    expect(imageAllowed(MACHINE_IMAGE)).toBe(true);
    expect(imageAllowed("ghcr.io/amrdab/cloudana-machine:latest")).toBe(false);
    const served = (await (await call("/v1/templates/machine-ubuntu")).json()).data;
    expect(served).toMatchObject({ id: "machine-ubuntu", image: MACHINE_IMAGE });
  });

  it("needs encrypted-volumes, sandbox and the relay with streams; an encrypted volume alone needs encrypted-volumes", () => {
    expect(requiredCapabilities({ image: MACHINE_IMAGE, volume: { encrypted: true } })).toEqual(["encrypted-volumes", "sandbox", "relay", "relay-streams"]);
    expect(requiredCapabilities({ image: "codercom/code-server:latest", volume: { encrypted: true } })).toEqual(["encrypted-volumes"]);
    expect(requiredCapabilities({ image: "codercom/code-server:latest" })).toEqual([]);
  });
});

describe("machine specs", () => {
  it("are CPU-only and SSH-only with an encrypted 10–100 GB volume; the stored spec is encrypted, login root, trust verified", async () => {
    const bob = await user();
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ gpu: { count: 1 } }, /machines are CPU-only/],
      [{ access: { web: { port: 22 } } }, /reached over SSH/],
      [{ access: { ssh: { publicKey: KEY }, web: { port: 22 } } }, /no web access/],
      [{ volume: undefined }, /needs a volume of 10–100 GB/],
      [{ volume: { sizeGb: 9, keepDays: 1 } }, /10–100 GB/],
      [{ volume: { sizeGb: 101, keepDays: 1 } }, /10–100 GB/],
      [{ volume: { sizeGb: 10, keepDays: 1, encrypted: false } }, /always encrypted/],
      [{ user: "1000" }, /spec\.user/],
      [{ access: { ssh: { publicKey: KEY, user: "admin" } } }, /logins are root and cloudana/],
    ];
    for (const [o, re] of refused) {
      const res = await create(bob.jwt, MACHINE(o));
      expect(res.status, JSON.stringify(o)).toBe(400);
      expect((await res.json()).error.message).toMatch(re);
    }
    const id = await createId(bob.jwt, MACHINE());
    const spec = JSON.parse((await row(id))!.spec_json);
    expect(spec.volume).toEqual({ sizeGb: 10, keepDays: 1, encrypted: true });
    expect(spec.access.ssh).toEqual({ publicKey: KEY, user: "root" });
    const asUser = JSON.parse((await row(await createId(bob.jwt, MACHINE({ access: { ssh: { publicKey: KEY, user: "cloudana" } } }))))!.spec_json);
    expect(asUser.access.ssh.user).toBe("cloudana");
    expect(spec.trust).toBe("verified");
  });

  it("other workstations may ask for an encrypted volume; without the flag nothing changes", async () => {
    const bob = await user();
    const ws = { ...MACHINE(), image: "codercom/code-server:latest", ports: [{ container: 8080 }], access: { web: { port: 8080 } } };
    const enc = JSON.parse((await row(await createId(bob.jwt, { ...ws, volume: { sizeGb: 5, keepDays: 0, encrypted: true } })))!.spec_json);
    expect(enc.volume).toEqual({ sizeGb: 5, keepDays: 0, encrypted: true });
    const plain = JSON.parse((await row(await createId(bob.jwt, { ...ws, volume: { sizeGb: 5, keepDays: 0 } })))!.spec_json);
    expect(plain.volume).toEqual({ sizeGb: 5, keepDays: 0 });
  });
});

describe("announce", () => {
  it("keeps encrypted-volumes in the node's capabilities", async () => {
    const { n } = await node(MACHINE_NODE, await verifiedFleet(op));
    const r = await getD1().prepare("SELECT work_types FROM nodes WHERE address = ?").bind(n.address.toLowerCase()).first<{ work_types: string }>();
    expect(JSON.parse(r!.work_types)).toEqual(expect.arrayContaining(["sandbox", "encrypted-volumes"]));
  });
});

describe("placement", () => {
  it("a machine waits for a relay-streams node with encrypted-volumes and sandbox; it is relayed and its start carries a volume key sealed to that node", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const id = await createId(bob.jwt, MACHINE());
    const evs = ((await (await authed(bob.jwt, "GET", `/v1/deployments/${id}`)).json()).events as { message: string }[]).map((e) => e.message);
    expect(evs).toContain("waiting for a capable node");

    const without = (c: string) => MACHINE_NODE.filter((x) => x !== c);
    // Each of these has a verified public host, so a plain workstation could be placed on it with SSH on that IP.
    for (const missing of ["encrypted-volumes", "sandbox", "relay-streams", "relay"]) {
      const n = await node(without(missing), fleet);
      expect((await beat(n.n)).map((d) => d.id), `without ${missing}`).not.toContain(id);
    }
    expect(await row(id)).toMatchObject({ status: "queued", node: null });

    const good = await node(MACHINE_NODE, fleet);
    const start = (await beat(good.n)).find((d) => d.id === id)!;
    expect(start).toMatchObject({ action: "start", relayed: true, spec: { volume: { encrypted: true } } });
    expect(await row(id)).toMatchObject({ status: "assigned", node: good.n.address.toLowerCase(), relayed: 1 });
    // The key opens with the node's private key under this deployment's volume aad, and is 32 random bytes in hex.
    const key = openV2(good.priv, start.volumeKey!, volumeKeyAad(id));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(() => openV2(good.priv, start.volumeKey!, volumeKeyAad("someone-else"))).toThrow();
    // The same key on the next heartbeat (the same volume); only the sealed copy is stored.
    expect((await beat(good.n)).find((d) => d.id === id)!.volumeKey).toBe(start.volumeKey);
    const stored = await getD1().prepare("SELECT sealed FROM deployment_volume_keys WHERE deployment_id = ?").bind(id).all<{ sealed: string }>();
    expect(stored.results).toEqual([{ sealed: start.volumeKey }]);
    expect(JSON.stringify(await row(id))).not.toContain(key);
  });

  it("an unencrypted workstation's start carries no volume key", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const id = await createId(bob.jwt, { ...MACHINE(), image: "codercom/code-server:latest", ports: [{ container: 8080 }], access: { web: { port: 8080 } }, volume: { sizeGb: 5, keepDays: 0 } });
    const start = (await beat((await node(["matmul", "container"], fleet)).n)).find((d) => d.id === id)!;
    expect(start.action).toBe("start");
    expect(start.volumeKey).toBeUndefined();
  });
});

// ── Resume and node reboot recovery (docs/WORKSTATIONS.md §11.4) ─────────────────────────────────────────────────
const report = (n: PrivateKeyAccount, id: string, body: Record<string, unknown>) => signed(n, `/v1/nodes/deployments/${id}/status`, body);
const startAgain = (jwt: string, id: string) => authed(jwt, "POST", `/v1/deployments/${id}/start`);
const detail = async (jwt: string, id: string) => (await (await authed(jwt, "GET", `/v1/deployments/${id}`)).json()) as Record<string, any>;
const messages = async (jwt: string, id: string) => ((await detail(jwt, id)).events as { message: string }[]).map((e) => e.message);
const sql = (q: string, ...args: unknown[]) => getD1().prepare(q).bind(...args).run();

/** A machine that ran on a fresh node and was stopped by its owner; the node confirmed the stop. */
async function stoppedMachine(spec = MACHINE()) {
  const fleet = await verifiedFleet(op);
  const bob = await user();
  const { n } = await node(MACHINE_NODE, fleet);
  const id = await createId(bob.jwt, spec);
  const start = (await beat(n)).find((d) => d.id === id)!;
  expect((await report(n, id, { status: "running" })).status).toBe(200);
  expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
  expect((await beat(n)).map((d) => [d.id, d.action])).toEqual([[id, "stop"]]);
  expect((await report(n, id, { status: "stopped" })).status).toBe(200);
  return { id, n, bob, fleet, key: start.volumeKey!, price: (await row(id))!.price_ucld_per_hour as number };
}

describe("start again (resume)", () => {
  it("starts a stopped machine on the same node with the same sealed key; holds the first hour; resets the run", async () => {
    const { id, n, bob, key, price } = await stoppedMachine();
    // SSH only, through the relay: never "web ready" (there is no web access to open).
    expect(await messages(bob.jwt, id)).toContain("running (ssh ready)");
    const stopped = await row(id);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toBe(stopped!.stopped_at + 86_400_000);
    const before = await getBalanceUcld(bob.addr);

    const res = await startAgain(bob.jwt, id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "success", deploymentStatus: "assigned" });
    expect(await getBalanceUcld(bob.addr)).toEqual({ balanceUcld: before.balanceUcld - price, heldUcld: before.heldUcld + price });
    expect(await row(id)).toMatchObject({
      status: "assigned", node: n.address.toLowerCase(), volume_node: n.address.toLowerCase(), held_ucld: price,
      started_at: null, stopped_at: null, stop_acked_at: null, last_billed_at: null, start_attempts: 0, status_reason: null,
    });
    expect((await messages(bob.jwt, id))[0]).toBe(`started again by the owner on node ${n.address.toLowerCase()}; first hour held`);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toBeNull();

    // The heartbeat sends the start with the key stored for (id, node): the agent reopens the same volume.
    const again = (await beat(n)).find((d) => d.id === id)!;
    expect(again).toMatchObject({ action: "start", relayed: true, volumeKey: key });
    expect((await report(n, id, { status: "running" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "running", start_attempts: 0 });
    expect((await row(id))!.started_at).toEqual(expect.any(Number));

    // A deployments-scoped API key may start it too; a read-only one may not.
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    await beat(n);
    await report(n, id, { status: "stopped" });
    const keyOf = async (scopes: string[]) => (await (await authed(bob.jwt, "POST", "/v1/keys", { name: scopes.join("-"), scopes })).json()).key.token as string;
    expect((await startAgain(await keyOf(["read"]), id)).status).toBe(403);
    expect((await startAgain(await keyOf(["deployments"]), id)).status).toBe(200);
    expect((await row(id))!.status).toBe("assigned");
  });

  it("starts a failed machine whose volume is kept", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const { n } = await node(MACHINE_NODE, fleet);
    const id = await createId(bob.jwt, MACHINE());
    await beat(n);
    expect((await report(n, id, { status: "failed", message: "container exited" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "failed", stop_acked_at: expect.any(Number) });
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "assigned", node: n.address.toLowerCase() });
  });

  it("refuses what cannot be started again, with a reason, and holds nothing", async () => {
    const refused = async (jwt: string, id: string, status: number, re: RegExp) => {
      const res = await startAgain(jwt, id);
      expect(res.status, String(re)).toBe(status);
      expect((await res.json()).error.message).toMatch(re);
    };
    const { id, n, bob } = await stoppedMachine();
    const balance = await getBalanceUcld(bob.addr);
    await refused((await user(0)).jwt, id, 404, /not found/);

    // The node has not confirmed the stop yet (a late "stopped" report would end the new run).
    await sql("UPDATE deployments SET stop_acked_at = NULL WHERE id = ?", id);
    await refused(bob.jwt, id, 409, /has not confirmed the stop/);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toBeNull(); // nothing offered until it can be started
    await sql("UPDATE deployments SET stop_acked_at = 1 WHERE id = ?", id);
    // The keep period is over.
    await sql("UPDATE deployments SET stopped_at = stopped_at - ? WHERE id = ?", 86_400_000 + 1, id);
    await refused(bob.jwt, id, 409, /volume no longer kept/);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toBeNull();
    await sql("UPDATE deployments SET stopped_at = ? WHERE id = ?", Date.now(), id);
    // The node left the network, or is suspended.
    await sql("UPDATE nodes SET payout = NULL WHERE address = ?", n.address.toLowerCase());
    await refused(bob.jwt, id, 409, /its node left the network/);
    await sql("UPDATE nodes SET payout = ?, state = 'suspended' WHERE address = ?", op.addr, n.address.toLowerCase());
    await refused(bob.jwt, id, 409, /its node is suspended/);
    await sql("UPDATE nodes SET state = 'active' WHERE address = ?", n.address.toLowerCase());
    // The owner's account is suspended.
    await sql("INSERT INTO account_suspensions (address, suspended_at, reason) VALUES (?, ?, 'test')", bob.addr, Date.now());
    await refused(bob.jwt, id, 403, /suspended/);
    await sql("DELETE FROM account_suspensions WHERE address = ?", bob.addr);
    // Not enough credits for the first hour: 422 as at create.
    await sql("UPDATE balances SET balance_ucld = 0 WHERE address = ?", bob.addr);
    await refused(bob.jwt, id, 422, /Insufficient credits: the first hour costs/);
    await sql("UPDATE balances SET balance_ucld = ? WHERE address = ?", balance.balanceUcld, bob.addr);
    expect(await getBalanceUcld(bob.addr)).toEqual(balance);
    expect((await row(id))!.status).toBe("stopped");

    // Purged: the flag stays once the node confirms the wipe, and it cannot be started again.
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}?purge=1`)).status).toBe(200);
    expect((await beat(n)).map((d) => [d.id, d.action])).toEqual([[id, "purge"]]);
    await report(n, id, { status: "stopped" });
    expect(await row(id)).toMatchObject({ purge_pending: 1, stop_acked_at: expect.any(Number) });
    expect(await beat(n)).toEqual([]);
    await refused(bob.jwt, id, 409, /purged/);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toBeNull();

    // Running; keepDays 0; never reached a node; not a workstation.
    const live = await createId(bob.jwt, MACHINE());
    await beat(n);
    await refused(bob.jwt, live, 409, /it is assigned/);
    const zero = await stoppedMachine(MACHINE({ volume: { sizeGb: 10, keepDays: 0 } }));
    await refused(zero.bob.jwt, zero.id, 409, /keepDays 0/);
    expect((await detail(zero.bob.jwt, zero.id)).deployment.resumableUntil).toBeNull();
    const queued = await createId(bob.jwt, MACHINE());
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${queued}`)).status).toBe(200);
    await refused(bob.jwt, queued, 409, /never reached a node/);
    const site = await authed(bob.jwt, "POST", "/v1/deployments", { name: "c", kind: "container", spec: { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 } });
    await refused(bob.jwt, (await site.json()).id, 409, /it is queued: only a stopped one/); // no volume: starts again through the queue once stopped (A3)
  });

  it("refuses a node placement would no longer choose: fleet un-verified or revoked, a capability gone, draining", async () => {
    const { id, n, bob, fleet } = await stoppedMachine();
    const balance = await getBalanceUcld(bob.addr);
    const addr = n.address.toLowerCase();
    const refused = async (re: RegExp) => {
      const res = await startAgain(bob.jwt, id);
      expect(res.status, String(re)).toBe(409);
      expect((await res.json()).error.message).toMatch(re);
      expect(await getBalanceUcld(bob.addr)).toEqual(balance);
      expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0 });
    };
    await sql("UPDATE fleets SET verified_at = NULL WHERE id = ?", fleet.id);
    await refused(/its node's fleet is no longer verified/);
    await sql("UPDATE fleets SET verified_at = 1, revoked_at = 1 WHERE id = ?", fleet.id);
    await refused(/its node's fleet is no longer verified/);
    await sql("UPDATE fleets SET revoked_at = NULL WHERE id = ?", fleet.id);
    for (const cap of ["encrypted-volumes", "sandbox", "relay-streams"]) {
      await sql("UPDATE nodes SET work_types = ? WHERE address = ?", JSON.stringify(MACHINE_NODE.filter((c) => c !== cap)), addr);
      await refused(new RegExp(`its node no longer announces ${cap}`));
    }
    await sql("UPDATE nodes SET work_types = ?, state = 'draining' WHERE address = ?", JSON.stringify(MACHINE_NODE), addr);
    await refused(/its node is draining/);
    await sql("UPDATE nodes SET state = 'active' WHERE address = ?", addr);
    await sql("UPDATE nodes SET fleet_id = 'flt_elsewhere' WHERE address = ?", addr);
    await refused(/its node's fleet is no longer verified/);
    await sql("UPDATE nodes SET fleet_id = ? WHERE address = ?", fleet.id, addr);
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
  });

  it("the statement that re-assigns it checks again: an un-verify or a suspension that lands after the checks is not raced in", async () => {
    const { id, n, bob, fleet } = await stoppedMachine();
    const balance = await getBalanceUcld(bob.addr);
    // A trigger on the owner's hold (which runs between the checks and the write) lands the change at exactly that point.
    const race = async (body: string, status: number, re: RegExp) => {
      await sql(`CREATE TRIGGER race AFTER UPDATE OF held_ucld ON balances WHEN NEW.address = '${bob.addr}' AND NEW.held_ucld > OLD.held_ucld BEGIN ${body}; END`);
      try {
        const res = await startAgain(bob.jwt, id);
        expect(res.status, String(re)).toBe(status);
        expect((await res.json()).error.message).toMatch(re);
      } finally {
        await sql("DROP TRIGGER race");
      }
      expect(await getBalanceUcld(bob.addr)).toEqual(balance); // the hold went back
      expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0, node: n.address.toLowerCase() });
    };
    await race(`INSERT INTO account_suspensions (address, suspended_at, reason) VALUES ('${bob.addr}', 1, 'raced')`, 403, /suspended: raced/);
    await sql("DELETE FROM account_suspensions WHERE address = ?", bob.addr);
    await race(`UPDATE fleets SET verified_at = NULL WHERE id = '${fleet.id}'`, 409, /no longer verified/);
    await sql("UPDATE fleets SET verified_at = 1 WHERE id = ?", fleet.id);
    await race(`UPDATE nodes SET work_types = '${JSON.stringify(MACHINE_NODE.filter((c) => c !== "encrypted-volumes"))}' WHERE address = '${n.address.toLowerCase()}'`, 409, /no longer announces encrypted-volumes/);
  });

  it("is never moved to another node: a dead node, a start timeout or a refusal stop it, volume kept, hold released", async () => {
    const { id, n, bob, fleet } = await stoppedMachine();
    const other = await node(MACHINE_NODE, fleet); // online, would fit
    const idle = await getBalanceUcld(bob.addr);
    const stoppedAgain = async (re: RegExp) => {
      expect(await row(id)).toMatchObject({ status: "stopped", node: n.address.toLowerCase(), held_ucld: 0 });
      expect((await row(id))!.status_reason).toMatch(re);
      expect(await getBalanceUcld(bob.addr)).toEqual(idle);
      expect((await beat(other.n)).map((d) => d.id)).not.toContain(id);
    };

    // Its node went offline.
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    await sql("UPDATE nodes SET last_seen = 0 WHERE address = ?", n.address.toLowerCase());
    expect((await runDutiesCron()).requeued).toBeGreaterThanOrEqual(1);
    await stoppedAgain(/^node went offline; its volume stays on that node — start it again later$/);
    expect((await row(id))!.stop_acked_at).toBeNull(); // the node is owed a stop should it come back
    expect((await beat(n)).map((d) => [d.id, d.action])).toEqual([[id, "stop"]]);
    await report(n, id, { status: "stopped" });

    // Its node did not start it within the start timeout.
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    await beat(n);
    await sql("UPDATE deployments SET assigned_at = assigned_at - ? WHERE id = ?", 2 * 3_600_000, id);
    expect((await runDutiesCron()).stuck).toBe(1);
    await stoppedAgain(/^its node did not start it within 60 min; its volume stays on that node/);
    await beat(n);
    await report(n, id, { status: "stopped" });

    // Its node reports it cannot serve it.
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    await beat(n);
    const res = await report(n, id, { status: "failed", message: "node cannot serve: hardening check failed: egress rules missing" });
    expect(await res.json()).toEqual({ status: "success", deploymentStatus: "stopped" });
    await stoppedAgain(/^its node could not start it \(hardening check failed: egress rules missing\); its volume stays there/);
    expect((await row(id))!.stop_acked_at).toEqual(expect.any(Number));
  });
});

describe("node reboot", () => {
  it("'volume locked:' sends a running machine back to assigned on its node, which re-sends the start with the key", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const { n } = await node(MACHINE_NODE, fleet);
    const id = await createId(bob.jwt, MACHINE());
    const key = (await beat(n)).find((d) => d.id === id)!.volumeKey;
    await report(n, id, { status: "running" });
    const held = (await row(id))!.held_ucld;

    const res = await report(n, id, { status: "failed", message: "volume locked: node restarted" });
    expect(await res.json()).toEqual({ status: "success", deploymentStatus: "assigned" });
    expect(await row(id)).toMatchObject({
      status: "assigned", node: n.address.toLowerCase(), volume_node: n.address.toLowerCase(), start_attempts: 1,
      last_billed_at: null, held_ucld: held, status_reason: "node restarted; reopening the encrypted volume",
    });
    expect((await messages(bob.jwt, id))[0]).toBe("node restarted; reopening the encrypted volume");
    expect((await beat(n)).find((d) => d.id === id)).toMatchObject({ action: "start", volumeKey: key });
    await report(n, id, { status: "running" });
    expect(await row(id)).toMatchObject({ status: "running", start_attempts: 0 });

    // Restarts that never get as far as running are bounded by DEPLOY_START_ATTEMPTS (3): then it stops, volume kept.
    await report(n, id, { status: "failed", message: "volume locked: node restarted" });
    await report(n, id, { status: "failed", message: "volume locked: node restarted" });
    expect(await row(id)).toMatchObject({ status: "assigned", start_attempts: 2 });
    const last = await report(n, id, { status: "failed", message: "volume locked: node restarted" });
    expect(await last.json()).toEqual({ status: "success", deploymentStatus: "stopped" });
    expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0, stop_acked_at: expect.any(Number) });
    expect((await row(id))!.status_reason).toMatch(/restarted 3 times before the encrypted volume was reopened/);
    expect((await detail(bob.jwt, id)).deployment.resumableUntil).toEqual(expect.any(Number));
  });

  it("a workstation without an encrypted volume that reports 'volume locked:' just fails", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const { n } = await node(["matmul", "container"], fleet);
    const id = await createId(bob.jwt, { ...MACHINE(), image: "codercom/code-server:latest", ports: [{ container: 8080 }], access: { web: { port: 8080 } }, volume: { sizeGb: 5, keepDays: 1 } });
    await beat(n);
    await report(n, id, { status: "failed", message: "volume locked: node restarted" });
    expect(await row(id)).toMatchObject({ status: "failed", volume_node: null });
  });
});

describe("sealing", () => {
  it("lib/sealed.ts sealV2 makes the agent's v2 format (golden payload, opened by node-agent/src/volumes.selftest.ts)", () => {
    const pub = Buffer.from(secp256k1.getPublicKey(Buffer.from("11".repeat(32), "hex"), false)).toString("hex");
    const golden = sealV2(pub, "ab".repeat(32), volumeKeyAad("golden"), new Uint8Array(32).fill(0x22), new Uint8Array(24).fill(0x33));
    expect(golden).toBe(
      "AgRGbX/K5WPlywmg0YcLtYA0SARheHmhSUnPIihfG64/J2coF2w8ZDH47tpFONw3yGXieE86nnfQRPM+QHeX4SeKMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMznwGn6DISiLMaVRE1uA14dwv8bpJsZDxmVK0/keSlIu2V6TGt4/q9ElUEfolH9HN3H4fjStNtCQ/tyEv9LTqrhdz2g3NUusVRg4wAWr4Isck=",
    );
    expect(openV2("0x" + "11".repeat(32), golden, volumeKeyAad("golden"))).toBe("ab".repeat(32));
    expect(() => volumeKeyAad("../x")).toThrow();
  });
});

// ── Coder workspaces (docs/CODER.md): the coder-workspace template, sealed secrets on a workstation, sealedEnv on start ──
describe("coder-workspace", () => {
  const URL = "https://coder.example.com";
  const CODER = (o: Record<string, unknown> = {}) => MACHINE({ env: { CODER_AGENT_URL: URL }, ...o });
  const createCoder = (jwt: string, spec: unknown) =>
    authed(jwt, "POST", "/v1/deployments", { templateId: "coder-workspace", name: "ws", kind: "workstation", spec });
  /** What the client seals: JSON env, bound to the deployment (shared/sealed.ts sealedEnvAad). */
  const aad = (id: string) => `cloudana-deployment:${id}`;
  const sealToken = (nodePubkey: string, id: string, token: string) => sealV2(nodePubkey, JSON.stringify({ CODER_AGENT_TOKEN: token }), aad(id));
  const pubOf = (n: PrivateKeyAccount) => n.publicKey.slice(2);

  it("is a machine template: the agent token sealed, its URL required, the machine image and sizes", () => {
    const t = WORKSTATION_TEMPLATES.find((x) => x.id === "coder-workspace")!;
    expect(t).toMatchObject({
      kind: "workstation", image: MACHINE_IMAGE, cpu: 1000, memMb: 2048, gpu: { count: 0 }, access: { ssh: true }, workdir: "/root", sshPort: 22,
      secretEnv: ["CODER_AGENT_TOKEN"], requiredEnv: ["CODER_AGENT_URL"],
    });
    expect(MACHINE_IMAGE).toBe("ghcr.io/amrdab/cloudana-machine:1.1.0");
    expect(t.readme).toMatch(/Required env: `CODER_AGENT_URL`/);
    expect(t.readme).toMatch(/Required secrets: `CODER_AGENT_TOKEN`/);
    // checkSpec: expectsSecrets only with a template that declares secrets; the machine rules still apply.
    const ok = checkSpec("workstation", CODER({ expectsSecrets: true }), { templateSecrets: true });
    expect(ok.ok && ok.spec).toMatchObject({ expectsSecrets: true, volume: { encrypted: true }, access: { ssh: { user: "root" } } });
    expect(checkSpec("workstation", CODER({ expectsSecrets: true })).ok).toBe(false);
    for (const bad of [{ gpu: { count: 1 } }, { access: { ssh: { publicKey: KEY }, web: { port: 22 } } }, { volume: { sizeGb: 10, keepDays: 1, encrypted: false } }]) {
      expect(checkSpec("workstation", CODER({ expectsSecrets: true, ...bad }), { templateSecrets: true }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("create needs CODER_AGENT_URL, holds the start for the sealed token, and the start carries it bound to the deployment", async () => {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const { n, priv } = await node(MACHINE_NODE, fleet);
    for (const env of [undefined, {}, { CODER_AGENT_URL: " " }]) {
      const res = await createCoder(bob.jwt, MACHINE(env ? { env } : {}));
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toBe("spec.env.CODER_AGENT_URL: the coder-workspace template needs it");
    }
    const res = await createCoder(bob.jwt, CODER());
    expect(res.status).toBe(201);
    const id = (await res.json()).id as string;
    expect(JSON.parse((await row(id))!.spec_json)).toMatchObject({ expectsSecrets: true, env: { CODER_AGENT_URL: URL } });
    expect((await beat(n)).map((d) => d.id)).not.toContain(id); // assigned, waiting for the token
    const got = await detail(bob.jwt, id);
    expect(got.deployment.awaitingSecrets).toBe(true);
    expect(got.nodePubkey).toBe(pubOf(n));

    // A deployments-scoped key (what a Coder provisioner holds) seals it.
    const key = (await (await authed(bob.jwt, "POST", "/v1/keys", { name: "coder", scopes: ["read", "deployments"] })).json()).key.token as string;
    const sealed = sealToken(got.nodePubkey, id, "tok-1");
    expect((await authed(key, "PATCH", `/v1/deployments/${id}/secrets`, { sealedEnv: sealed, node: n.address })).status).toBe(200);
    const start = (await beat(n)).find((d) => d.id === id) as Instruction & { sealedEnv?: string };
    expect(start).toMatchObject({ action: "start", sealedEnv: sealed, volumeKey: expect.any(String), spec: { env: { CODER_AGENT_URL: URL } } });
    // Signed with the start: agents ≥ 1.16.0 take only the template's secret keys, so a sealed CODER_AGENT_URL is ignored.
    expect(start.secretKeys).toEqual(["CODER_AGENT_TOKEN"]);
    expect(JSON.parse(openV2(priv, start.sealedEnv!, aad(id)))).toEqual({ CODER_AGENT_TOKEN: "tok-1" });
    // Bound to this deployment: under another deployment's aad it does not open (the agent opens with the id it starts).
    expect(() => openV2(priv, start.sealedEnv!, aad(crypto.randomUUID()))).toThrow();

    // An explicit expectsSecrets:false is honoured: the start goes out at once, without a token (Coder mode stays off).
    const plain = await createCoder(bob.jwt, CODER({ expectsSecrets: false }));
    const pid = (await plain.json()).id as string;
    const pstart = (await beat(n)).find((d) => d.id === pid) as Instruction & { sealedEnv?: string };
    expect(pstart.action).toBe("start");
    expect(pstart.sealedEnv).toBeUndefined();
    expect(pstart.secretKeys).toBeUndefined(); // nothing sealed, nothing to limit
  });

  /** A Coder workspace that ran with token tok-1 and was stopped; its node confirmed the stop. */
  async function stoppedCoder() {
    const fleet = await verifiedFleet(op);
    const bob = await user();
    const { n, priv } = await node(MACHINE_NODE, fleet);
    const id = (await (await createCoder(bob.jwt, CODER())).json()).id as string;
    await beat(n);
    const first = sealToken(pubOf(n), id, "tok-1");
    expect((await authed(bob.jwt, "PATCH", `/v1/deployments/${id}/secrets`, { sealedEnv: first, node: n.address })).status).toBe(200);
    await beat(n);
    await report(n, id, { status: "running" });
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    await beat(n);
    await report(n, id, { status: "stopped" });
    return { id, n, priv, bob, first };
  }
  const startWith = (jwt: string, id: string, body: unknown) => authed(jwt, "POST", `/v1/deployments/${id}/start`, body);

  it("start again with sealedEnv replaces the token for that run; without it the stored one goes out again", async () => {
    const { id, n, priv, bob } = await stoppedCoder();
    const key = (await (await authed(bob.jwt, "POST", "/v1/keys", { name: "coder", scopes: ["read", "deployments"] })).json()).key.token as string;
    const second = sealToken(pubOf(n), id, "tok-2");
    const res = await startWith(key, id, { sealedEnv: second, node: n.address });
    expect(res.status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "assigned", sealed_env: second, volume_node: n.address.toLowerCase() });
    expect((await messages(bob.jwt, id))[0]).toBe(`started again by the owner on node ${n.address.toLowerCase()}; first hour held; sealed secrets replaced for this run`);
    const start = (await beat(n)).find((d) => d.id === id) as Instruction & { sealedEnv?: string };
    expect(start).toMatchObject({ action: "start", sealedEnv: second, secretKeys: ["CODER_AGENT_TOKEN"] });
    expect(JSON.parse(openV2(priv, start.sealedEnv!, aad(id)))).toEqual({ CODER_AGENT_TOKEN: "tok-2" });

    // Stopped again and started without a payload: the stored one (tok-2, sealed to this node) goes out.
    await report(n, id, { status: "running" });
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    await beat(n);
    await report(n, id, { status: "stopped" });
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    expect((await beat(n)).find((d) => d.id === id)).toMatchObject({ action: "start", sealedEnv: second });
  });

  it("refuses a payload for another node, an unbound or malformed one, a node alone, and one for a machine without secrets", async () => {
    const { id, n, bob, first } = await stoppedCoder();
    const balance = await getBalanceUcld(bob.addr);
    const refused = async (jwt: string, did: string, body: unknown, status: number, re: RegExp) => {
      const res = await startWith(jwt, did, body);
      expect(res.status, String(re)).toBe(status);
      expect((await res.json()).error.message).toMatch(re);
    };
    const other = privateKeyToAccount(generatePrivateKey());
    await refused(bob.jwt, id, { sealedEnv: sealToken(pubOf(other), id, "tok-x"), node: other.address }, 409, /its volume is kept on node 0x[0-9a-f]{40}, not 0x/);
    const v1 = Buffer.concat([Buffer.from([4]), Buffer.alloc(64 + 24 + 16, 1)]).toString("base64");
    await refused(bob.jwt, id, { sealedEnv: v1, node: n.address }, 400, /v2 payload bound to this deployment/);
    await refused(bob.jwt, id, { sealedEnv: "not base64!", node: n.address }, 400, /base64/);
    await refused(bob.jwt, id, { sealedEnv: sealToken(pubOf(n), id, "tok-y") }, 400, /node: name the node/);
    await refused(bob.jwt, id, { node: n.address }, 400, /send it with sealedEnv/);
    expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0, sealed_env: first });
    expect(await getBalanceUcld(bob.addr)).toEqual(balance);

    // A plain machine declares no secrets: no payload on start (and none by PATCH).
    const m = await stoppedMachine();
    await refused(m.bob.jwt, m.id, { sealedEnv: sealToken(pubOf(m.n), m.id, "tok"), node: m.n.address }, 400, /takes no sealed secrets/);
    expect(await row(m.id)).toMatchObject({ status: "stopped", sealed_env: null });
  });

  it("a machine made on an older image version is still allowed and starts again after the template moves on", async () => {
    const old = "ghcr.io/amrdab/cloudana-machine:1.0.1";
    expect(imageAllowed(old)).toBe(true);
    const { id, n, bob } = await stoppedMachine(MACHINE({ image: old }));
    expect((await startAgain(bob.jwt, id)).status).toBe(200);
    expect((await beat(n)).find((d) => d.id === id)).toMatchObject({ action: "start", spec: { image: old }, imageAllowed: true });
  });
});
