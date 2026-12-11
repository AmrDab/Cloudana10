import { setupV1Db, verifiedFleet } from "./helpers/v1-db.js";
import { randomBytes } from "node:crypto";
import { runDutiesCron } from "../src/services/deployment-duties.service.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { checkSpec, priceUcldPerHour, type WorkstationSpec } from "../src/services/deployment-spec.js";
import { gpuTier, gpusFit } from "../src/services/workstation.js";
import { probeTarget } from "../src/services/deployment-duties.service.js";
import { addEvent } from "../src/services/deployments.service.js";

let app: ReturnType<typeof buildApp>;
let ipSeq = 0;
let userSeq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.7.${Math.floor(ipSeq / 250) % 250}.${ipSeq++ % 250}`);
  return app.request(path, { ...init, headers });
}

function authed(jwt: string, method: string, path: string, body?: unknown) {
  return call(path, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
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

type G = { name: string; vramGB: number };
const A100: G = { name: "NVIDIA A100-SXM4-80GB", vramGB: 80 };
const RTX4090: G = { name: "NVIDIA GeForce RTX 4090", vramGB: 24 };
const GPU_CAPS = ["matmul", "container", "gpu"];

/** A bound node with the given capabilities and GPUs. */
async function boundNode(workTypes: string[], gpus: G[] = [], hw: { cpuThreads: number; ramGB: number } = { cpuThreads: 16, ramGB: 64 }) {
  const node = privateKeyToAccount(generatePrivateKey());
  const manifest = { ...hw, gpus, os: "linux" };
  const res = await signed(node, "/v1/nodes/announce", {
    manifest,
    benchmarkMmacPerSec: 100,
    workTypes,
    pubkey: node.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: "1.3.0",
  });
  expect(res.status).toBe(200);
  const payout = "0x" + (++userSeq).toString(16).padStart(40, "e");
  // Containers/workstations are placed only on fleet nodes.
  await getD1().prepare("UPDATE nodes SET payout = ?, fleet_id = 'flt_test' WHERE address = ?").bind(payout, node.address.toLowerCase()).run();
  return node;
}

async function user(credits = 100_000) {
  const addr = "0x" + (++userSeq).toString(16).padStart(40, "c");
  if (credits > 0) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
/** 1 standard-tier GPU on-demand Jupyter-like workstation: 320 + 2000 = 2320 µCLD/h (test price scale). */
const WS = (o: Partial<WorkstationSpec> = {}) => ({
  image: "quay.io/jupyter/pytorch-notebook:cuda12-latest",
  ports: [{ container: 8888 }],
  cpu: 1000,
  memMb: 1024,
  storageMb: 1024,
  gpu: { count: 1 },
  tier: "on-demand",
  maxHours: 4,
  access: { web: { port: 8888 } },
  ...o,
});

const create = (jwt: string, spec: unknown, extra: Record<string, unknown> = {}) =>
  authed(jwt, "POST", "/v1/deployments", { name: "ws", kind: "workstation", spec, ...extra });
const createId = async (jwt: string, spec: unknown, extra: Record<string, unknown> = {}) => {
  const res = await create(jwt, spec, extra);
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};

async function heartbeat(node: PrivateKeyAccount) {
  const res = await signed(node, "/v1/nodes/heartbeat");
  expect(res.status).toBe(200);
  return (await res.json()).deployments as { id: string; action: string; kind: string; spec: Record<string, any> | null }[];
}

const report = (node: PrivateKeyAccount, id: string, body: Record<string, unknown>) => signed(node, `/v1/nodes/deployments/${id}/status`, body);
const row = (id: string) => getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<Record<string, any>>();
const shift = (id: string, col: string, ms: number) => getD1().prepare(`UPDATE deployments SET ${col} = ${col} - ? WHERE id = ?`).bind(ms, id).run();
const detail = async (jwt: string, id: string) => (await (await authed(jwt, "GET", `/v1/deployments/${id}`)).json()) as Record<string, any>;

/** Create, assign to `node` on its heartbeat, report running. */
async function running(node: PrivateKeyAccount, jwt: string, spec: unknown, status: Record<string, unknown> = { endpoint: "http://127.0.0.1:42010" }) {
  const id = await createId(jwt, spec);
  expect((await heartbeat(node)).map((d) => d.id)).toContain(id);
  expect((await report(node, id, { status: "running", ...status })).status).toBe(200);
  return id;
}

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  await verifiedFleet("flt_test"); // trust "verified" (the default) runs only on verified fleets
  app = buildApp({ runtime: "node" });
});

// Each test starts with no queued/live deployments and every node offline (assignment and preemption are global).
beforeEach(async () => {
  await getD1()
    .prepare("UPDATE deployments SET status = 'stopped', stop_acked_at = 1, purge_pending = 0 WHERE status IN ('queued','assigned','running','unreachable')")
    .run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
});
afterEach(() => vi.unstubAllGlobals());

describe("validation", () => {
  it("accepts real ssh keys and refuses anything else (key data checked in ssh-key.test.ts)", () => {
    expect(checkSpec("workstation", WS({ access: { ssh: { publicKey: "ssh-dss AAAA" } } })).ok).toBe(false);
    expect(checkSpec("workstation", WS({ access: { ssh: { publicKey: KEY } }, ports: [{ container: 22 }] })).ok).toBe(true);
    const junk = checkSpec("workstation", WS({ access: { ssh: { publicKey: "ssh-rsa notakey" } }, ports: [{ container: 22 }] }));
    expect(junk.ok).toBe(false);
    expect(!junk.ok && junk.message).toMatch(/^spec\.access\.ssh\.publicKey: The SSH key data is not a ssh-rsa key/);
  });

  it("needs web or ssh access, a web port among ports, and bounded hours/volume/GPUs", async () => {
    const u = await user();
    const bad: [unknown, string][] = [
      [WS({ access: {} }), "access.web or access.ssh is required"],
      [WS({ access: { web: { port: 9999 } } }), "access.web.port must be one of ports"],
      [WS({ maxHours: 0 }), "spec.maxHours"],
      [WS({ maxHours: 721 }), "spec.maxHours"],
      [WS({ volume: { sizeGb: 501, keepDays: 1 } }), "spec.volume.sizeGb"],
      [WS({ volume: { sizeGb: 10, keepDays: 31 } }), "spec.volume.keepDays"],
      [WS({ gpu: { count: 9 } }), "spec.gpu.count"],
      [{ ...WS(), tier: "spot" }, "spec.tier"],
      [WS({ access: { ssh: { publicKey: "ssh-rsa notakey" } }, ports: [{ container: 22 }] }), "not a ssh-rsa key"],
    ];
    for (const [spec, msg] of bad) {
      const res = await create(u.jwt, spec);
      expect(res.status, msg).toBe(400);
      expect((await res.json()).error.message, msg).toContain(msg);
    }
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 100_000, heldUcld: 0 });
    expect((await create(u.jwt, WS({ volume: { sizeGb: 500, keepDays: 30 }, maxHours: 720, gpu: { count: 8 } }))).status).toBe(201);
  });
});

describe("pricing", () => {
  const base = { cpu: 1000, memMb: 1024, storageMb: 1024 }; // container formula: 200 + 100 + 20 = 320
  const price = (o: Partial<WorkstationSpec>) => priceUcldPerHour("workstation", WS({ ...base, ...o }) as WorkstationSpec);

  it("adds GPUs by tier, the volume, and the interruptible discount", () => {
    expect(price({ gpu: { count: 0 } })).toBe(320);
    expect(price({ gpu: { count: 1 } })).toBe(2320); // tier unset = standard
    expect(price({ gpu: { count: 1, class: "standard" } })).toBe(2320);
    expect(price({ gpu: { count: 1, class: "consumer" } })).toBe(2320); // legacy name, mapped
    expect(price({ gpu: { count: 2, class: "large" } })).toBe(12_320);
    expect(price({ gpu: { count: 2, class: "datacenter" } })).toBe(12_320); // legacy name, mapped to large
    expect(price({ gpu: { count: 1 }, volume: { sizeGb: 10, keepDays: 7 } })).toBe(2340);
    expect(price({ gpu: { count: 1 }, volume: { sizeGb: 10, keepDays: 7 }, tier: "interruptible" })).toBe(1170);
    expect(price({ gpu: { count: 2, class: "large" }, tier: "interruptible" })).toBe(6160);
    expect(priceUcldPerHour("workstation", WS({ cpu: 100, memMb: 64, storageMb: 64, gpu: { count: 0 }, tier: "interruptible" }) as WorkstationSpec)).toBe(50);
  });

  it("holds the first hour at that price", async () => {
    const u = await user(10_000);
    const res = await create(u.jwt, WS({ tier: "interruptible" }));
    expect((await res.json()).priceUcldPerHour).toBe(1160);
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 8840, heldUcld: 1160 });
  });
});

describe("GPU tiers", () => {
  it("classifies nvidia-smi names and memory into standard, large and h100", () => {
    const tiers: [string, number, string][] = [
      ["NVIDIA H100 80GB HBM3", 80, "h100"], ["NVIDIA H200", 141, "h100"], ["NVIDIA GH200 480GB", 96, "h100"], ["NVIDIA B200", 180, "h100"],
      ["NVIDIA A100-SXM4-80GB", 80, "large"], ["NVIDIA A100-PCIE-40GB", 40, "large"], ["NVIDIA L40S", 45, "large"],
      ["NVIDIA RTX 6000 Ada Generation", 48, "large"], ["NVIDIA RTX A6000", 48, "large"],
      ["NVIDIA GeForce RTX 4090", 24, "standard"], ["NVIDIA GeForce RTX 5090", 32, "standard"], ["Tesla T4", 15, "standard"],
      ["NVIDIA L4", 23, "standard"], ["NVIDIA A10G", 23, "standard"], ["Tesla V100-SXM2-16GB", 16, "standard"],
    ];
    for (const [name, vramGB, tier] of tiers) expect(gpuTier({ name, vramGB }), name).toBe(tier);
  });

  it("fits only GPUs of the requested tier, with enough memory, that are free", () => {
    expect(gpusFit([A100, A100], 1, { count: 1, class: "large" })).toBe(true);
    expect(gpusFit([A100, A100], 1, { count: 2, class: "large" })).toBe(false);
    expect(gpusFit([A100], 0, { count: 1 })).toBe(false); // standard asked: never an A100 at the standard price
    expect(gpusFit([RTX4090], 0, { count: 1, minVramGb: 48 })).toBe(false);
    expect(gpusFit([RTX4090], 0, { count: 1, class: "large" })).toBe(false);
    expect(gpusFit([RTX4090], 0, { count: 1, class: "standard", minVramGb: 24 })).toBe(true);
    expect(gpusFit([RTX4090], 0, { count: 1, class: "consumer" })).toBe(true); // legacy name
    expect(gpusFit([], 0, { count: 0 })).toBe(true);
  });
});

describe("assignment", () => {
  it("skips nodes without gpu, without a matching class/vRAM, and without free GPUs", async () => {
    const u = await user();
    const spec = WS({ gpu: { count: 1, minVramGb: 40, class: "large" } });
    const id = await createId(u.jwt, spec);
    expect((await heartbeat(await boundNode(["matmul", "container"], [A100]))).map((d) => d.id)).not.toContain(id); // no "gpu"
    expect((await heartbeat(await boundNode(GPU_CAPS, [RTX4090]))).map((d) => d.id)).not.toContain(id); // standard, 24 GB
    expect((await row(id))!.status).toBe("queued");
    const dc = await boundNode(GPU_CAPS, [A100]);
    const hb = await heartbeat(dc);
    expect(hb).toEqual([expect.objectContaining({ id, action: "start", kind: "workstation", spec: expect.objectContaining({ gpu: spec.gpu }) })]);
    // its only GPU is taken: the next one waits
    const next = await createId(u.jwt, spec);
    expect((await heartbeat(dc)).map((d) => d.id)).toEqual([id]);
    expect((await row(next))!.status).toBe("queued");
  });

  it("places a 2-GPU workstation only where 2 are free, and CPU workstations on container nodes", async () => {
    const u = await user();
    const one = await boundNode(GPU_CAPS, [RTX4090]);
    const two = await boundNode(GPU_CAPS, [RTX4090, RTX4090]);
    const big = await createId(u.jwt, WS({ gpu: { count: 2 } }));
    expect((await heartbeat(one)).map((d) => d.id)).not.toContain(big);
    expect((await heartbeat(two)).map((d) => d.id)).toContain(big);
    const cpu = await createId(u.jwt, WS({ gpu: { count: 0 } }));
    expect((await heartbeat(await boundNode(["matmul", "container"]))).map((d) => d.id)).toContain(cpu);
  });

  it("keeps the 5-container cap shared with containers on a small node", async () => {
    const u = await user(1_000_000);
    // 8 GB: 7 GB for tenants, one per 2 GB would be 3, so the floor of 5 holds (docs/NODE_SLICING.md)
    const node = await boundNode(GPU_CAPS, [RTX4090, RTX4090, RTX4090, RTX4090, RTX4090, RTX4090, RTX4090, RTX4090], { cpuThreads: 16, ramGB: 8 });
    for (let i = 0; i < 5; i++) await createId(u.jwt, WS({ gpu: { count: 1 } }));
    const sixth = await createId(u.jwt, WS({ gpu: { count: 1 } }));
    const hb = await heartbeat(node);
    expect(hb).toHaveLength(5);
    expect(hb.map((d) => d.id)).not.toContain(sixth);
  });
});

describe("node slicing", () => {
  it("lets a 32-thread, 32 GB server run 14 CPU workstations, not 5, and keeps 2 threads and 4 GB for itself", async () => {
    const u = await user(1_000_000);
    const r440 = await boundNode(["matmul", "container"], [], { cpuThreads: 32, ramGB: 32 });
    const ids: string[] = [];
    for (let i = 0; i < 15; i++) ids.push(await createId(u.jwt, WS({ gpu: { count: 0 }, memMb: 2048, cpu: 2000 })));
    const hb = (await heartbeat(r440)).map((d) => d.id);
    // 28 GB for tenants = 14 slices of 2 GB; the 15th waits (RAM and the cap agree)
    expect(hb).toHaveLength(14);
    expect(hb).not.toContain(ids[14]);
    expect((await row(ids[14]))!.status).toBe("queued");
  });

  it("never offers the host's reserved threads", async () => {
    const u = await user(1_000_000);
    const node = await boundNode(["matmul", "container"], [], { cpuThreads: 32, ramGB: 64 });
    // 30 threads for tenants: three 10-thread workstations fit, a fourth does not even though RAM is free
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await createId(u.jwt, WS({ gpu: { count: 0 }, memMb: 1024, cpu: 10_000 })));
    const hb = (await heartbeat(node)).map((d) => d.id);
    expect(hb).toHaveLength(3);
    expect(hb).not.toContain(ids[3]);
  });
});

describe("preemption", () => {
  it("stops the youngest interruptible workstation for queued on-demand work and bills it pro rata", async () => {
    const u = await user(100_000);
    const node = await boundNode(GPU_CAPS, [RTX4090, RTX4090]);
    const older = await running(node, u.jwt, WS({ tier: "interruptible" }), { endpoint: "http://127.0.0.1:42011" });
    const younger = await running(node, u.jwt, WS({ tier: "interruptible" }), { endpoint: "http://127.0.0.1:42012" });
    await shift(older, "started_at", 2 * 3_600_000);
    await shift(younger, "started_at", 1_800_000);
    await shift(younger, "last_billed_at", 1_800_000); // half an hour into its current hour
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 97_680, heldUcld: 2320 });

    const onDemand = await createId(u.jwt, WS());
    expect(await runDutiesCron()).toMatchObject({ preempted: 1 });
    const hb = await heartbeat(node);
    expect(hb.map((d) => [d.id, d.action])).toEqual([[younger, "stop"], [onDemand, "start"]]);
    expect(await row(younger)).toMatchObject({ status: "stopped", status_reason: "preempted by on-demand work" });
    expect(await row(older)).toMatchObject({ status: "running" });
    const got = await detail(u.jwt, younger);
    expect(got.events[0].message).toBe("stopped: preempted by on-demand work");
    // younger: 580 of its 1160 hold charged (30 min), 580 released; on-demand holds 2320
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 100_000 - 1160 - 580 - 2320, heldUcld: 1160 + 2320 });
  });

  it("never preempts on-demand, and interruptible work does not preempt", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const first = await running(node, u.jwt, WS());
    const waiting = await createId(u.jwt, WS());
    await runDutiesCron();
    await heartbeat(node);
    expect((await row(first))!.status).toBe("running");
    expect((await row(waiting))!.status).toBe("queued");

    await getD1().prepare("UPDATE deployments SET status = 'stopped', stop_acked_at = 1 WHERE id = ?").bind(waiting).run();
    const other = await boundNode(GPU_CAPS, [RTX4090]);
    const spot = await running(other, u.jwt, WS({ tier: "interruptible" }));
    const spot2 = await createId(u.jwt, WS({ tier: "interruptible" }));
    await runDutiesCron();
    await heartbeat(other);
    expect((await row(spot))!.status).toBe("running");
    expect((await row(spot2))!.status).toBe("queued");
  });

  it("does not preempt when another online node can take the work", async () => {
    const u = await user();
    const busy = await boundNode(GPU_CAPS, [RTX4090]);
    const spot = await running(busy, u.jwt, WS({ tier: "interruptible" }));
    await boundNode(GPU_CAPS, [RTX4090]); // free, online (announce counts as seen)
    await createId(u.jwt, WS());
    await runDutiesCron();
    await heartbeat(busy);
    expect((await row(spot))!.status).toBe("running");
  });
});

describe("max hours", () => {
  it("auto-stops a workstation once startedAt + maxHours has passed", async () => {
    const u = await user(10_000);
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await running(node, u.jwt, WS({ maxHours: 1 }));
    await shift(id, "started_at", 3_600_000 + 1000);
    await shift(id, "last_billed_at", 3_600_000 + 1000);
    const hb = await heartbeat(node);
    expect(await row(id)).toMatchObject({ status: "stopped", status_reason: "max hours reached" });
    expect(hb).toEqual([{ id, action: "stop", kind: "workstation", spec: null }]);
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2320, heldUcld: 0 });
  });

  it("PATCH extends maxHours while assigned/running (owner only, upward only)", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await running(node, u.jwt, WS({ maxHours: 2 }));
    expect((await authed(u.jwt, "PATCH", `/v1/deployments/${id}`, { maxHours: 5 })).status).toBe(200);
    const got = await detail(u.jwt, id);
    expect(got.deployment).toMatchObject({ maxHours: 5, tier: "on-demand" });
    expect(got.events[0].message).toBe("extended to 5 h");
    expect((await authed(u.jwt, "PATCH", `/v1/deployments/${id}`, { maxHours: 3 })).status).toBe(400);
    expect((await authed(u.jwt, "PATCH", `/v1/deployments/${id}`, { maxHours: 721 })).status).toBe(400);
    const stranger = await user(0);
    expect((await authed(stranger.jwt, "PATCH", `/v1/deployments/${id}`, { maxHours: 6 })).status).toBe(404);

    await shift(id, "started_at", 2.5 * 3_600_000);
    await heartbeat(node);
    expect((await row(id))!.status).toBe("running"); // 2.5 h < 5 h

    const container = (await (await authed(u.jwt, "POST", "/v1/deployments", {
      name: "c", kind: "container", spec: { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 },
    })).json()).id;
    expect((await authed(u.jwt, "PATCH", `/v1/deployments/${container}`, { maxHours: 6 })).status).toBe(400);
    expect((await authed(u.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    expect((await authed(u.jwt, "PATCH", `/v1/deployments/${id}`, { maxHours: 6 })).status).toBe(409);
  });
});

describe("connect and hours", () => {
  it("GET shows connect, hours used/left and the GPU names; probes only the endpoint's origin", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const spec = WS({ access: { web: { port: 8888, path: "/lab" }, ssh: { publicKey: KEY, user: "jovyan" } } });
    const id = await createId(u.jwt, spec);
    const queued = await detail(u.jwt, id);
    expect(queued.deployment).toMatchObject({ kind: "workstation", hoursUsed: 0, hoursLeft: 4, connect: {}, gpu: null });

    await heartbeat(node);
    const endpoint = "http://127.0.0.1:42010/lab?token=abc123";
    expect((await report(node, id, { status: "running", endpoint, sshEndpoint: "127.0.0.1:42022" })).status).toBe(200);
    await shift(id, "started_at", 1.5 * 3_600_000);
    const got = await detail(u.jwt, id);
    expect(got.deployment).toMatchObject({
      status: "running",
      endpoint,
      hoursUsed: 1.5,
      hoursLeft: 2.5,
      connect: { web: endpoint, ssh: "ssh -p 42022 jovyan@127.0.0.1" },
      gpu: { count: 1, names: [RTX4090.name] },
    });

    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await heartbeat(node);
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:42010/", expect.objectContaining({ method: "GET" }));
    expect(probeTarget("http://127.0.0.1:1")).toBe("http://127.0.0.1:1");

    expect((await authed(u.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    expect((await detail(u.jwt, id)).deployment).toMatchObject({ connect: {}, hoursLeft: 0 });
  });

  it("webToken is shown on GET /deployments/{id} only; SSH-only workstations run without a web endpoint", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const web = await running(node, u.jwt, WS({ gpu: { count: 0 } }), { endpoint: "http://127.0.0.1:42030", webToken: "s3cret-pass" });
    expect((await detail(u.jwt, web)).deployment.connect).toEqual({ web: "http://127.0.0.1:42030", webToken: "s3cret-pass" });
    const list = await (await authed(u.jwt, "GET", "/v1/deployments")).json();
    expect(JSON.stringify(list)).not.toContain("s3cret-pass");

    const ssh = await createId(u.jwt, WS({ gpu: { count: 0 }, ports: [{ container: 22 }], access: { ssh: { publicKey: KEY } } }));
    await heartbeat(node);
    expect((await report(node, ssh, { status: "running" })).status).toBe(400);
    expect((await report(node, ssh, { status: "running", sshEndpoint: "bad endpoint" })).status).toBe(400);
    expect((await report(node, ssh, { status: "running", sshEndpoint: "127.0.0.1:42023" })).status).toBe(200);
    expect((await detail(u.jwt, ssh)).deployment.connect).toEqual({ ssh: "ssh -p 42023 root@127.0.0.1" });
  });

  it("a developer API key (even scoped read) never sees workstation access: no web URL, token or ssh", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const web = await running(node, u.jwt, WS({ gpu: { count: 0 } }), { endpoint: "http://127.0.0.1:42031", webToken: "k3y-cannot-see" });
    const made = await authed(u.jwt, "POST", "/v1/keys", { name: "monitor", scopes: ["read"] });
    expect(made.status).toBe(201);
    const key = (await made.json()).key.token as string;
    const viaKey = await (await authed(key, "GET", `/v1/deployments/${web}`)).json();
    expect(viaKey.deployment.connect).toEqual({});
    const listViaKey = await (await authed(key, "GET", "/v1/deployments")).json();
    expect(JSON.stringify(listViaKey)).not.toContain("42031");
    // The wallet session still gets it.
    expect((await detail(u.jwt, web)).deployment.connect).toEqual({ web: "http://127.0.0.1:42031", webToken: "k3y-cannot-see" });
  });

  it("a workstation's event log names no address, token URL or ssh host — what `connect` hides from a key, events do not leak", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const spec = WS({ gpu: { count: 0 }, access: { web: { port: 8888, path: "/lab" }, ssh: { publicKey: KEY, user: "jovyan" } } });
    const web = await running(node, u.jwt, spec, { endpoint: "http://127.0.0.1:42035/lab?token=t0k-in-url", sshEndpoint: "127.0.0.1:42036", message: "see ?token=t0k-in-url" });
    expect((await report(node, web, { status: "running", endpoint: "http://127.0.0.1:42037/lab?token=t0k-2", sshEndpoint: "127.0.0.1:42038" })).status).toBe(200);
    const mine = await detail(u.jwt, web);
    expect(mine.deployment.connect).toEqual({ web: "http://127.0.0.1:42037/lab?token=t0k-2", ssh: "ssh -p 42038 jovyan@127.0.0.1" });
    const messages = (mine.events as { message: string }[]).map((e) => e.message);
    expect(messages).toEqual(expect.arrayContaining(["running (web ready · ssh ready) — see ?token=…", "web endpoint changed", "ssh endpoint changed"]));
    expect(JSON.stringify(mine.events)).not.toMatch(/t0k|4203[5-8]/);
    // Events written before this (or any node text that slipped through) still never reach an API key: by shape, not
    // by the row's current values — an old ssh host, a custom token query name, a URL of any kind.
    expect((await report(node, web, { status: "running", endpoint: "http://127.0.0.1:42037/lab?token=t0k-2", sshEndpoint: "127.0.0.1:42039" })).status).toBe(200);
    await addEvent(web, "info", "running at http://127.0.0.1:42037/lab?token=t0k-2 · ssh 127.0.0.1:42038");
    await addEvent(web, "info", "ssh 127.0.0.1:42038 is up");
    await addEvent(web, "info", "open with access_token=zzz or api_key=yyy");
    // What production wrote for workstations before this fix: the address after "changed to".
    await addEvent(web, "info", "ssh endpoint changed to 127.0.0.1:42091");
    await addEvent(web, "info", "endpoint changed to /lab?auth=0ldt0k");
    const key = (await (await authed(u.jwt, "POST", "/v1/keys", { name: "monitor", scopes: ["read"] })).json()).key.token as string;
    const viaKey = await (await authed(key, "GET", `/v1/deployments/${web}`)).json();
    expect(JSON.stringify(viaKey)).not.toMatch(/t0k|4203[5-9]|42091|zzz|yyy/);
    expect(viaKey.events.length).toBe(messages.length + 1); // the five planted events are dropped; "ssh endpoint changed" stays
    expect(JSON.stringify((await detail(u.jwt, web)).events)).toContain("t0k-2"); // the owner's session still sees it
  });

  it("a workstation spec refuses expectsSecrets unless its template declares secrets (a start held for a seal nothing asks for); false is dropped", async () => {
    const u = await user();
    const res = await create(u.jwt, WS({ gpu: { count: 0 }, expectsSecrets: true } as Partial<WorkstationSpec>));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/only when its template declares them/);
    // A template without secretEnv does not lift it.
    const viaTemplate = await create(u.jwt, WS({ gpu: { count: 0 }, expectsSecrets: true } as Partial<WorkstationSpec>), { templateId: "ws-code-server" });
    expect(viaTemplate.status).toBe(400);
    const id = await createId(u.jwt, WS({ gpu: { count: 0 }, expectsSecrets: false } as Partial<WorkstationSpec>));
    expect(JSON.parse((await row(id))!.spec_json)).not.toHaveProperty("expectsSecrets");
  });

  it("a key gets neither a workstation's failure log tail nor its logs route (an image may print its token)", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const web = await running(node, u.jwt, WS({ gpu: { count: 0 } }), { endpoint: "http://127.0.0.1:42041", webToken: "k3y-cannot-see" });
    await getD1().prepare("UPDATE deployments SET last_logs = ? WHERE id = ?").bind("[I] Jupyter at http://127.0.0.1:42041/lab?token=k3y-cannot-see", web).run();
    expect((await detail(u.jwt, web)).deployment.logs).toContain("k3y-cannot-see");
    const key = (await (await authed(u.jwt, "POST", "/v1/keys", { name: "monitor", scopes: ["read"] })).json()).key.token as string;
    const viaKey = await (await authed(key, "GET", `/v1/deployments/${web}`)).json();
    expect(viaKey.deployment.logs).toBeUndefined();
    expect(JSON.stringify(viaKey)).not.toContain("k3y-cannot-see");
    const logs = await authed(key, "GET", `/v1/deployments/${web}/logs`);
    expect(logs.status).toBe(403);
    expect((await logs.json()).error.message).toMatch(/wallet session/);
    expect((await authed(u.jwt, "GET", `/v1/deployments/${web}/logs`)).status).not.toBe(403);
  });

  it("PATCH /secrets refuses a workstation whose template declares no secrets, for the owner and for a deployments-scoped key: nothing is injected into one", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await createId(u.jwt, WS({ gpu: { count: 0 } }));
    expect((await heartbeat(node)).map((d) => d.id)).toContain(id); // assigned, start sent
    const sealed = Buffer.concat([Buffer.from([2, 4]), Buffer.alloc(64 + 24 + 16, 1), Buffer.from("ws")]).toString("base64");
    const own = await authed(u.jwt, "PATCH", `/v1/deployments/${id}/secrets`, { sealedEnv: sealed, node: node.address });
    expect(own.status).toBe(400);
    expect((await own.json()).error.message).toMatch(/takes no sealed secrets \(its template declares none\)/);
    const key = (await (await authed(u.jwt, "POST", "/v1/keys", { name: "deployer", scopes: ["deployments"] })).json()).key.token as string;
    expect((await authed(key, "PATCH", `/v1/deployments/${id}/secrets`, { sealedEnv: sealed, node: node.address })).status).toBe(400);
    expect((await row(id))!.sealed_env).toBeNull();
    const start = (await heartbeat(node)).find((d) => d.id === id) as Record<string, unknown> | undefined;
    expect(start?.action).toBe("start");
    expect(start?.sealedEnv).toBeUndefined();
  });

  it("sshEndpoint and webToken are refused for plain containers", async () => {
    const u = await user();
    const node = await boundNode(["matmul", "container", "any-image"]);
    const id = (await (await authed(u.jwt, "POST", "/v1/deployments", {
      name: "c", kind: "container", spec: { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 },
    })).json()).id;
    expect((await heartbeat(node))[0]).toMatchObject({ id, kind: "container" });
    expect((await report(node, id, { status: "running", endpoint: "http://127.0.0.1:42040", sshEndpoint: "127.0.0.1:22" })).status).toBe(400);
    expect((await report(node, id, { status: "running", endpoint: "http://127.0.0.1:42040", webToken: "x" })).status).toBe(400);
  });
});

describe("volume purge and GPU refusals", () => {
  it("DELETE ?purge=1 sends 'purge' until the node confirms, also after a plain stop", async () => {
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await running(node, u.jwt, WS({ volume: { sizeGb: 20, keepDays: 7 } }));
    expect((await authed(u.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    expect(await heartbeat(node)).toEqual([{ id, action: "stop", kind: "workstation", spec: null }]);
    await report(node, id, { status: "stopped" });
    expect(await heartbeat(node)).toEqual([]);
    expect((await authed(u.jwt, "DELETE", `/v1/deployments/${id}?purge=1`)).status).toBe(200);
    expect(await heartbeat(node)).toEqual([{ id, action: "purge", kind: "workstation", spec: null }]);
    await report(node, id, { status: "stopped" });
    expect(await heartbeat(node)).toEqual([]);
    expect(await row(id)).toMatchObject({ purge_pending: 1, stop_acked_at: expect.any(Number) }); // stays: never started again
    expect((await detail(u.jwt, id)).events[0].message).toBe("node confirmed stopped and wiped the volume");
  });

  it("'not enough free GPUs' re-queues on another node instead of failing", async () => {
    const u = await user();
    const first = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await createId(u.jwt, WS());
    await heartbeat(first);
    const res = await report(first, id, { status: "failed", message: "docker: not enough free GPUs (0 of 1)" });
    expect(await res.json()).toEqual({ status: "success", deploymentStatus: "queued" });
    expect(await row(id)).toMatchObject({ status: "queued", node: null, held_ucld: 2320 });
    expect(await heartbeat(first)).toEqual([]); // not straight back to the node that refused it
    const second = await boundNode(GPU_CAPS, [RTX4090]);
    expect((await heartbeat(second)).map((d) => d.id)).toEqual([id]);
  });
});

describe("network and templates", () => {
  it("GET /network counts GPUs on online gpu nodes and running workstations", async () => {
    const before = await (await call("/v1/network")).json();
    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090, RTX4090]);
    await boundNode(["matmul", "container"], [RTX4090]); // GPUs but no gpu capability: not counted
    await running(node, u.jwt, WS());
    const after = await (await call("/v1/network")).json();
    expect(after.gpusOnline - before.gpusOnline).toBe(2);
    expect(after.workstationsRunning - before.workstationsRunning).toBe(1);
  });

  it("serves the 8 workstation templates and the machines right after Static sites; create fills run fields from the template", async () => {
    const body = await (await call("/v1/templates")).json();
    expect(body.data.map((c: { title: string }) => c.title).slice(0, 2)).toEqual(["Static sites", "Workstations"]);
    const ws = body.data[1].templates as Record<string, any>[];
    expect(ws.map((t) => t.id)).toEqual([
      "ws-jupyter-cuda", "ws-code-server", "ws-linux-desktop", "ws-pytorch-ssh", "ws-comfyui", "ws-sd-webui", "ws-ollama-webui", "ws-blender",
      "machine-ubuntu", "coder-workspace",
    ]);
    for (const t of ws) {
      expect(t, t.id).toMatchObject({ kind: "workstation", curated: true, image: expect.any(String), gpu: expect.any(Object), workdir: expect.any(String) });
      expect(t.access.web || t.access.ssh, t.id).toBeTruthy();
      if (t.access.web) expect(t.ports, t.id).toContain(t.access.web.port);
    }
    expect(ws.find((t) => t.id === "ws-pytorch-ssh")).toMatchObject({ access: { ssh: true }, sshPort: 22 });

    const u = await user();
    const node = await boundNode(GPU_CAPS, [RTX4090]);
    const id = await createId(u.jwt, WS(), { templateId: "ws-jupyter-cuda" });
    const [start] = await heartbeat(node);
    expect(start).toMatchObject({ id, kind: "workstation" });
    expect(start.spec).toMatchObject({ workdir: "/home/jovyan/work", tokenEnv: "JUPYTER_TOKEN", tokenQuery: "token" });
    expect(start.spec).not.toHaveProperty("sshPort");
  });
});
