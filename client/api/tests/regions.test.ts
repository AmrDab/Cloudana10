/**
 * Regions (docs/REGIONS.md). A node's region comes from Cloudflare's view of its announce and heartbeats (request.cf →
 * regionFromCf); an admin-set fleet region (POST/DELETE /v1/admin/fleets/{id}/region) wins. spec.placement.region puts
 * a container, workstation, machine or endpoint only on nodes whose effective region matches — at claim and at resume.
 * Static sites take no placement. GET /v1/network lists the regions with bound nodes and their free capacity.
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
import { REGIONS, regionFromCf, type CfGeo } from "../src/services/regions.js";
import { MACHINE_IMAGE } from "../src/services/template-workstations.js";

const INTERNAL_KEY = "k".repeat(32);
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
let app: ReturnType<typeof buildApp>;
let seq = 0;

/** A request as the Worker sees it; `cf` is what Cloudflare attaches (absent off Cloudflare). */
function call(path: string, init: RequestInit = {}, cf?: CfGeo) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.69.${Math.floor(seq / 250) % 250}.${seq++ % 250}`);
  const req = new Request(`http://localhost${path}`, { ...init, headers });
  if (cf) Object.defineProperty(req, "cf", { value: cf });
  return app.request(req);
}
function authed(jwt: string, method: string, path: string, body?: unknown) {
  return call(path, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
function admin(method: string, path: string, body?: unknown, key = INTERNAL_KEY) {
  return call(path, {
    method,
    headers: { "X-Internal-Key": key, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
async function signed(node: PrivateKeyAccount, path: string, payload: unknown = {}, cf?: CfGeo) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return call(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature },
      body,
    },
    cf,
  );
}

async function user(credits = 100_000) {
  const addr = "0x" + (++seq).toString(16).padStart(40, "c");
  if (credits > 0) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}

const CONTAINER_NODE = ["matmul", "container", "any-image"]; // CONTAINER's image is not curated
const MACHINE_NODE = ["matmul", "container", "egress-v2", "sandbox", "encrypted-volumes", "relay", "relay-streams"];
const AGENT = "1.12.0";
const addr = (n: PrivateKeyAccount) => n.address.toLowerCase();
const announceBody = (n: PrivateKeyAccount, workTypes: string[]) => ({
  manifest: { cpuThreads: 16, ramGB: 64, gpus: [], os: "linux" },
  benchmarkMmacPerSec: 100,
  workTypes,
  pubkey: n.publicKey.slice(2),
  publicHost: "127.0.0.1",
  agentVersion: AGENT,
});

/** A node of `fleet`, online and active, in `region` (as if derived from its requests). */
async function node(workTypes: string[], fleet: { id: string; owner: string }, region: string | null) {
  const n = privateKeyToAccount(generatePrivateKey());
  expect((await signed(n, "/v1/nodes/announce", announceBody(n, workTypes))).status).toBe(200);
  await getD1()
    .prepare("UPDATE nodes SET payout = ?, fleet_id = ?, state = 'active', last_seen = ?, region = ? WHERE address = ?")
    .bind(fleet.owner, fleet.id, Date.now(), region, addr(n))
    .run();
  return n;
}
async function fleet(owner: { addr: string; jwt: string }) {
  const res = await authed(owner.jwt, "POST", "/v1/fleets", { name: `f${seq}` });
  expect(res.status).toBe(201);
  const id = (await res.json()).id as string;
  expect((await admin("POST", `/v1/admin/fleets/${id}/verified`)).status).toBe(200);
  return { id, owner: owner.addr };
}
async function beat(n: PrivateKeyAccount, extra: Record<string, unknown> = {}, cf?: CfGeo) {
  const res = await signed(n, "/v1/nodes/heartbeat", { relay: true, agentVersion: AGENT, ...extra }, cf);
  expect(res.status).toBe(200);
  return (await res.json()).deployments as { id: string; action: string }[];
}

const CONTAINER = (o: Record<string, unknown> = {}) => ({ image: "nginx:1", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024, ...o });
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
const create = (jwt: string, kind: string, spec: unknown) => authed(jwt, "POST", "/v1/deployments", { name: "where", kind, spec });
async function createId(jwt: string, kind: string, spec: unknown) {
  const res = await create(jwt, kind, spec);
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}
const row = (id: string) => getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<Record<string, any>>();
const nodeRow = (n: PrivateKeyAccount) => getD1().prepare("SELECT region FROM nodes WHERE address = ?").bind(addr(n)).first<{ region: string | null }>();
const events = async (jwt: string, id: string) =>
  ((await (await authed(jwt, "GET", `/v1/deployments/${id}`)).json()).events as { message: string }[]).map((e) => e.message);

let op: { addr: string; jwt: string };

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", INTERNAL_API_KEY: INTERNAL_KEY, RELAY_TICKET_SECRET: "r".repeat(40) });
  app = buildApp({ runtime: "node" });
  op = await user(0);
});

// Placement is global: each test starts with nothing queued or live and every node offline.
beforeEach(async () => {
  await getD1()
    .prepare("UPDATE deployments SET status = 'stopped', stop_acked_at = 1 WHERE status IN ('queued','assigned','running','unreachable')")
    .run();
  await getD1().prepare("UPDATE nodes SET last_seen = 0").run();
  await getD1().prepare("UPDATE fleets SET revoked_at = 1 WHERE revoked_at IS NULL").run();
});

describe("regionFromCf", () => {
  it("maps Cloudflare's country / state / continent to a region; anything unknown is other", () => {
    const cases: [CfGeo | undefined, string][] = [
      [{ country: "US", regionCode: "VA", continent: "NA" }, "us-east"],
      [{ country: "US", regionCode: "NY", continent: "NA" }, "us-east"],
      [{ country: "US", regionCode: "DC", continent: "NA" }, "us-east"],
      [{ country: "US", regionCode: "TX", continent: "NA" }, "us-central"],
      [{ country: "US", regionCode: "IL", continent: "NA" }, "us-central"],
      [{ country: "US", regionCode: "CA", continent: "NA" }, "us-west"],
      [{ country: "US", regionCode: "WA", continent: "NA" }, "us-west"],
      [{ country: "us", regionCode: "us-or", continent: "na" }, "us-west"],
      [{ country: "US", continent: "NA" }, "other"], // a US request without a state
      [{ country: "CA", regionCode: "ON", continent: "NA" }, "ca"],
      [{ country: "GB", regionCode: "ENG", continent: "EU" }, "uk"],
      [{ country: "IE", continent: "EU" }, "eu-west"],
      [{ country: "FR", continent: "EU" }, "eu-west"],
      [{ country: "NL", continent: "EU" }, "eu-west"],
      [{ country: "DE", continent: "EU" }, "eu-central"],
      [{ country: "PL", continent: "EU" }, "eu-central"],
      [{ country: "SE", continent: "EU" }, "eu-central"],
      [{ country: "JP", continent: "AS" }, "asia-east"],
      [{ country: "SG", continent: "AS" }, "asia-east"],
      [{ country: "IN", continent: "AS" }, "asia-south"],
      [{ country: "AE", continent: "AS" }, "asia-south"],
      [{ country: "AU", continent: "OC" }, "oceania"],
      [{ country: "NZ", continent: "OC" }, "oceania"],
      [{ country: "BR", continent: "SA" }, "sa"],
      [{ country: "ZA", continent: "AF" }, "africa"],
      [{ country: "MX", continent: "NA" }, "other"],
      [{ country: "AQ", continent: "AN" }, "other"],
      [{ country: "T1" }, "other"], // Tor
      [{ country: "XX" }, "other"],
      [{}, "other"],
      [undefined, "other"],
    ];
    for (const [cf, want] of cases) expect([cf, regionFromCf(cf)]).toEqual([cf, want]);
    // Every answer is on the list.
    const ids = REGIONS.map((r) => r.id as string);
    for (const [cf] of cases) expect(ids).toContain(regionFromCf(cf));
  });
});

describe("a node's region", () => {
  it("is derived from request.cf at announce and kept current by heartbeats; without request.cf it is kept", async () => {
    const n = privateKeyToAccount(generatePrivateKey());
    expect((await signed(n, "/v1/nodes/announce", announceBody(n, CONTAINER_NODE), { country: "US", regionCode: "TX", continent: "NA" })).status).toBe(200);
    expect(await nodeRow(n)).toEqual({ region: "us-central" });
    await beat(n, {}, { country: "GB", continent: "EU" }); // the node moved (or its VPN did)
    expect(await nodeRow(n)).toEqual({ region: "uk" });
    await beat(n); // off Cloudflare: nothing to go by
    expect(await nodeRow(n)).toEqual({ region: "uk" });
    expect((await signed(n, "/v1/nodes/announce", announceBody(n, CONTAINER_NODE))).status).toBe(200);
    expect(await nodeRow(n)).toEqual({ region: "uk" });
  });

  it("an admin's fleet region wins over the node's own; DELETE goes back to it; only the internal key may set it", async () => {
    const f = await fleet(op);
    const bob = await user();
    const n = await node(CONTAINER_NODE, f, "eu-west"); // e.g. a home node behind a VPN exiting in France
    const id = await createId(bob.jwt, "container", CONTAINER({ placement: { region: "us-east" } }));
    await beat(n);
    expect(await row(id)).toMatchObject({ status: "queued", node: null });

    expect((await admin("POST", `/v1/admin/fleets/${f.id}/region`, { region: "us-east" }, "x".repeat(32))).status).toBe(401);
    expect((await authed(bob.jwt, "POST", `/v1/admin/fleets/${f.id}/region`, { region: "us-east" })).status).toBe(401);
    expect((await admin("POST", `/v1/admin/fleets/${f.id}/region`, { region: "mars" })).status).toBe(400);
    expect((await admin("POST", `/v1/admin/fleets/flt_${"0".repeat(16)}/region`, { region: "us-east" })).status).toBe(404);
    const set = await admin("POST", `/v1/admin/fleets/${f.id}/region`, { region: "us-east" });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ status: "success", id: f.id, region: "us-east" });

    expect((await beat(n)).map((d) => [d.id, d.action])).toContainEqual([id, "start"]);
    expect(await row(id)).toMatchObject({ status: "assigned", node: addr(n) });

    // Back to the node's own region: new work for us-east no longer lands here; eu-west does.
    const cleared = await admin("DELETE", `/v1/admin/fleets/${f.id}/region`);
    expect(await cleared.json()).toEqual({ status: "success", id: f.id, region: null });
    const east = await createId(bob.jwt, "container", CONTAINER({ placement: { region: "us-east" } }));
    const west = await createId(bob.jwt, "container", CONTAINER({ placement: { region: "eu-west" } }));
    await beat(n);
    expect(await row(east)).toMatchObject({ status: "queued", node: null });
    expect(await row(west)).toMatchObject({ status: "assigned", node: addr(n) });
  });

  it("a revoked fleet cannot be given a region", async () => {
    const f = await fleet(op);
    await getD1().prepare("UPDATE fleets SET revoked_at = 1 WHERE id = ?").bind(f.id).run();
    expect((await admin("POST", `/v1/admin/fleets/${f.id}/region`, { region: "us-east" })).status).toBe(409);
  });
});

describe("placement.region", () => {
  it("a claim refuses a node in another region and takes one in the region asked for; the wait says why", async () => {
    const f = await fleet(op);
    const bob = await user();
    const id = await createId(bob.jwt, "container", CONTAINER({ placement: { region: "us-west" } }));
    expect(await events(bob.jwt, id)).toContain("waiting for a capable node");
    const elsewhere = await node(CONTAINER_NODE, f, "us-east");
    const unknown = await node(CONTAINER_NODE, f, null); // never placed by Cloudflare (no region yet)
    const id2 = await createId(bob.jwt, "container", CONTAINER({ placement: { region: "us-west" } }));
    expect(await events(bob.jwt, id2)).toContain("waiting for a node in region US West · California");
    await beat(elsewhere);
    await beat(unknown);
    expect(await row(id)).toMatchObject({ status: "queued", node: null });

    const there = await node(CONTAINER_NODE, f, "us-west");
    expect((await beat(there)).map((d) => d.id)).toEqual(expect.arrayContaining([id, id2]));
    expect(await row(id)).toMatchObject({ status: "assigned", node: addr(there) });
    // Shown back to the owner as it was asked for.
    expect((await (await authed(bob.jwt, "GET", `/v1/deployments/${id}`)).json()).deployment.placement).toEqual({ region: "us-west" });
  });

  it("combines with a fleet pin: that fleet, and only its nodes in the region", async () => {
    const pinned = await fleet(op);
    const other = await fleet(op);
    const bob = await user();
    await beat(await node(CONTAINER_NODE, other, "ca")); // right region, wrong fleet
    const wrongRegion = await node(CONTAINER_NODE, pinned, "us-east");
    const id = await createId(bob.jwt, "container", CONTAINER({ placement: { fleetId: pinned.id, region: "ca" } }));
    await beat(wrongRegion);
    expect(await row(id)).toMatchObject({ status: "queued" });
    const right = await node(CONTAINER_NODE, pinned, "ca");
    await beat(right);
    expect(await row(id)).toMatchObject({ status: "assigned", node: addr(right) });
  });

  it("an endpoint's replicas carry the region", async () => {
    const f = await fleet(op);
    const bob = await user();
    const res = await create(bob.jwt, "endpoint", { image: "vllm/vllm-openai:v0.6.3", port: 8000, cpu: 1000, memMb: 1024, storageMb: 1024, replicas: 1, placement: { region: "eu-central" } });
    expect(res.status).toBe(201);
    const parent = (await res.json()).id as string;
    const replica = await getD1().prepare("SELECT id, spec_json FROM deployments WHERE parent_id = ?").bind(parent).first<{ id: string; spec_json: string }>();
    expect(JSON.parse(replica!.spec_json).placement).toEqual({ region: "eu-central" });
    const anyImage = [...MACHINE_NODE, "any-image"];
    await beat(await node(anyImage, f, "eu-west"));
    expect(await row(replica!.id)).toMatchObject({ status: "queued" });
    const there = await node(anyImage, f, "eu-central");
    await beat(there);
    expect(await row(replica!.id)).toMatchObject({ status: "assigned", node: addr(there) });
  });

  it("is refused on a static site, and an unknown region is refused, before anything is held", async () => {
    const bob = await user(10_000);
    const site = await create(bob.jwt, "static", { files: [{ path: "index.html", contentBase64: btoa("<h1>hi</h1>") }], placement: { region: "us-east" } });
    expect(site.status).toBe(400);
    expect((await site.json()).error.message).toMatch(/^spec\.placement: static sites cannot be pinned to a fleet or a region/);
    const bad = await create(bob.jwt, "container", CONTAINER({ placement: { region: "mars" } }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toMatch(/^spec\.placement\.region: /);
    expect(await getBalanceUcld(bob.addr)).toEqual({ balanceUcld: 10_000, heldUcld: 0 });
  });
});

describe("resume", () => {
  const report = (n: PrivateKeyAccount, id: string, body: Record<string, unknown>) => signed(n, `/v1/nodes/deployments/${id}/status`, body);

  it("starts a stopped machine again only while its node is still in the machine's region", async () => {
    const f = await fleet(op);
    const bob = await user();
    const n = await node(MACHINE_NODE, f, "us-east");
    const id = await createId(bob.jwt, "workstation", MACHINE({ placement: { region: "us-east" } }));
    expect((await beat(n)).map((d) => [d.id, d.action])).toContainEqual([id, "start"]);
    expect((await report(n, id, { status: "running" })).status).toBe(200);
    expect((await authed(bob.jwt, "DELETE", `/v1/deployments/${id}`)).status).toBe(200);
    await beat(n);
    expect((await report(n, id, { status: "stopped" })).status).toBe(200);

    // The fleet is now placed elsewhere by an admin: the volume's node is no longer one placement would choose.
    expect((await admin("POST", `/v1/admin/fleets/${f.id}/region`, { region: "us-west" })).status).toBe(200);
    const before = await getBalanceUcld(bob.addr);
    const refused = await authed(bob.jwt, "POST", `/v1/deployments/${id}/start`);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.message).toBe("its node is no longer in region US East · Virginia");
    expect(await getBalanceUcld(bob.addr)).toEqual(before);

    expect((await admin("DELETE", `/v1/admin/fleets/${f.id}/region`)).status).toBe(200);
    expect((await authed(bob.jwt, "POST", `/v1/deployments/${id}/start`)).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "assigned", node: addr(n), volume_node: addr(n) });
  });
});

describe("GET /v1/network regions", () => {
  it("lists regions with bound nodes in list order, online counts, and free capacity from fresh usage reports", async () => {
    const f = await fleet(op);
    const overridden = await fleet(op);
    expect((await admin("POST", `/v1/admin/fleets/${overridden.id}/region`, { region: "sa" })).status).toBe(200);
    const a = await node(CONTAINER_NODE, f, "oceania");
    const b = await node(CONTAINER_NODE, f, "oceania");
    await node(CONTAINER_NODE, f, "oceania"); // online, no usage report
    await node(CONTAINER_NODE, f, "africa");
    await node(CONTAINER_NODE, overridden, "oceania"); // counted in its fleet's region
    const offline = await node(CONTAINER_NODE, f, "oceania");
    await beat(a, { usage: { load1: 1.5, threads: 16, memUsedMb: 1000, memTotalMb: 8000 } });
    await beat(b, { usage: { load1: 20, threads: 8, memUsedMb: 9000, memTotalMb: 8192 } }); // overloaded: counts as 0 free
    await beat(offline, { usage: { load1: 0, threads: 64, memUsedMb: 0, memTotalMb: 65536 } });
    await getD1().prepare("UPDATE nodes SET last_seen = 0 WHERE address = ?").bind(addr(offline)).run();
    // An unbound node is not listed anywhere.
    const stray = privateKeyToAccount(generatePrivateKey());
    expect((await signed(stray, "/v1/nodes/announce", announceBody(stray, CONTAINER_NODE), { country: "IN", continent: "AS" })).status).toBe(200);

    const net = await (await call("/v1/network")).json();
    const regions = net.regions as { id: string }[];
    const ids = regions.map((r) => r.id);
    expect(ids).toEqual(REGIONS.map((r) => r.id).filter((id) => ids.includes(id))); // list order
    expect(ids).not.toContain("asia-south");
    expect(regions.find((r) => r.id === "oceania")).toEqual({ id: "oceania", label: "Oceania · Sydney", nodesOnline: 3, threadsFree: 14, memFreeMb: 7000 });
    expect(regions.find((r) => r.id === "africa")).toEqual({ id: "africa", label: "Africa · Johannesburg", nodesOnline: 1 });
    expect(regions.find((r) => r.id === "sa")).toEqual({ id: "sa", label: "South America · São Paulo", nodesOnline: 1 });
  });

  it("keeps an online node's free capacity between its once-a-minute usage reports, and drops a stale one", async () => {
    const f = await fleet(op);
    const n = await node(CONTAINER_NODE, f, "oceania");
    await beat(n, { usage: { load1: 2, threads: 8, memUsedMb: 1000, memTotalMb: 4000 } });
    const oceania = async () => ((await (await call("/v1/network")).json()).regions as { id: string }[]).find((r) => r.id === "oceania");
    const ageReport = (s: number) => getD1().prepare("UPDATE nodes SET usage_at = ? WHERE address = ?").bind(Date.now() - s * 1000, addr(n)).run();
    // Older than the online window, but the node is online and reports only once a minute.
    await ageReport(80);
    expect(await oceania()).toMatchObject({ nodesOnline: 1, threadsFree: 6, memFreeMb: 3000 });
    await ageReport(200);
    expect(await oceania()).toEqual({ id: "oceania", label: "Oceania · Sydney", nodesOnline: 1 });
  });
});
