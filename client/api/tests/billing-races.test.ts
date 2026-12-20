/**
 * Hosting bills under concurrency (SECURITY_AUDIT F10): every path that captures from an owner's hold claims the
 * exact amount and billing clock it read, so two writers that read the same row never charge the same hour twice,
 * a stop that lands mid-bill never leaves an hour stranded on a stopped row, and an hour that could not be charged
 * is said so instead of "billed".
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";

// `payoutOf` with a trap: the test arms a function that runs right before the next payout read — inside bill(), after
// it read the row and just before the one batch that claims, charges and re-holds the hour, where a stop can land.
const trap = vi.hoisted(() => ({ fn: null as null | (() => Promise<void>) }));
vi.mock("../src/services/deployments.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/deployments.service.js")>();
  return {
    ...actual,
    payoutOf: async (node: string | null) => {
      const t = trap.fn;
      trap.fn = null;
      if (t) await t();
      return actual.payoutOf(node);
    },
  };
});

import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { creditUcld, getBalanceUcld, heldMismatches } from "../src/services/balance.service.js";
import { endDeployment, getDeploymentRow } from "../src/services/deployments.service.js";

let app: ReturnType<typeof buildApp>;
let ipSeq = 0;
let userSeq = 0;
const MIN = 60_000;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.11.${Math.floor(ipSeq / 250)}.${ipSeq++ % 250}`);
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
async function boundNode() {
  const node = privateKeyToAccount(generatePrivateKey());
  const res = await signed(node, "/v1/nodes/announce", {
    manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" },
    benchmarkMmacPerSec: 100,
    workTypes: ["matmul", "hosting"],
    pubkey: node.publicKey.slice(2),
    publicHost: "127.0.0.1",
    agentVersion: "1.5.0",
  });
  expect(res.status).toBe(200);
  const payout = "0x" + (++userSeq).toString(16).padStart(40, "e");
  await getD1().prepare("UPDATE nodes SET payout = ?, fleet_id = 'flt_test' WHERE address = ?").bind(payout, node.address.toLowerCase()).run();
  return node;
}
async function user(credits = 10_000) {
  const addr = "0x" + (++userSeq).toString(16).padStart(40, "b");
  await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}
const b64 = (s: string) => Buffer.from(s).toString("base64");
const SITE = { files: [{ path: "index.html", contentBase64: b64("<h1>hi</h1>") }] };
const row = (id: string) => getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<Record<string, any>>();
const shift = (id: string, col: string, ms: number) => getD1().prepare(`UPDATE deployments SET ${col} = ${col} - ? WHERE id = ?`).bind(ms, id).run();
const bills = async (id: string) => (await getD1().prepare("SELECT COUNT(*) AS n FROM deployment_bills WHERE deployment_id = ?").bind(id).first<{ n: number }>())!.n;
const events = async (jwt: string, id: string) => ((await (await authed(jwt, "GET", `/v1/deployments/${id}`)).json()).events as { level: string; message: string }[]).map((e) => `${e.level}: ${e.message}`);

/** A static site running on a fresh node with its hour due; the owner started with 10 000 µCLD (50 held). */
async function siteWithHourDue() {
  const u = await user();
  const node = await boundNode();
  const id = (await (await authed(u.jwt, "POST", "/v1/deployments", { name: "site", kind: "static", spec: SITE })).json()).id as string;
  expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
  expect((await signed(node, `/v1/nodes/deployments/${id}/status`, { status: "running", endpoint: `http://127.0.0.1:${42100 + userSeq}` })).status).toBe(200);
  const fee = (await row(id))!.price_ucld_per_hour as number;
  expect(fee).toBe(50);
  expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - fee, heldUcld: fee });
  await shift(id, "last_billed_at", 61 * MIN);
  return { u, node, id, fee };
}

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  app = buildApp({ runtime: "node" });
});
beforeEach(() => {
  // Probes pass (the site serves its bytes); they are not what these tests are about.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<h1>hi</h1>", { status: 200 })));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  trap.fn = null;
  await getD1().exec("DROP TRIGGER IF EXISTS fail_step");
});

describe("hosting bills under concurrency", () => {
  it("a stop that read the row before a bill ran settles against the bill's clock, not its own: one hour paid, nothing stranded", async () => {
    const { u, node, id, fee } = await siteWithHourDue();
    const stale = (await getDeploymentRow(id))!; // held 50, the old clock
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200); // bill: charges the hour, re-holds 50, moves the clock
    expect(await bills(id)).toBe(1);
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2 * fee, heldUcld: fee });
    // The owner's stop, carrying the snapshot from before the bill.
    expect(await endDeployment(stale, "stopped", "stopped by owner", { acked: true })).toBe(true);
    expect(await bills(id)).toBe(1); // the seconds since the bill are not "a full hour"
    expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0 });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - fee, heldUcld: 0 });
  });

  it("a stop that lands after a bill read the row, before its batch: the batch claims nothing, the stop settles the hour once", async () => {
    const { u, node, id, fee } = await siteWithHourDue();
    let stopped = false;
    trap.fn = async () => {
      const fresh = (await getDeploymentRow(id))!;
      expect(fresh).toMatchObject({ status: "running", held_ucld: fee }); // claim, charge and re-hold are one batch: no half-billed state
      stopped = await endDeployment(fresh, "stopped", "stopped by owner", { acked: true }); // its settle pays the hour served
    };
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(stopped).toBe(true);
    expect(await bills(id)).toBe(1);
    expect(await row(id)).toMatchObject({ status: "stopped", held_ucld: 0 });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - fee, heldUcld: 0 }); // one hour paid, nothing held for ever
  });

  it("out of credits for the next hour: the hour served is billed and the row ends, nothing runs on with nothing held", async () => {
    const { u, node, id } = await siteWithHourDue();
    await getD1().prepare("UPDATE balances SET balance_ucld = 0 WHERE address = ?").bind(u.addr).run(); // cannot cover the next hour
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(1); // the hour served was captured
    expect(await row(id)).toMatchObject({ status: "stopped", status_reason: "out of credits", held_ucld: 0 });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 0, heldUcld: 0 });
  });

  it("a running row found with nothing held for a due hour is held again, then billed — never skipped for ever", async () => {
    const { u, node, id, fee } = await siteWithHourDue();
    // A race left the row running with no hold at all (what the claims above now prevent; here forced).
    await getD1().prepare("UPDATE deployments SET held_ucld = 0 WHERE id = ?").bind(id).run();
    await getD1().prepare("UPDATE balances SET held_ucld = 0 WHERE address = ?").bind(u.addr).run();
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(0);
    expect(await row(id)).toMatchObject({ status: "running", held_ucld: fee });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2 * fee, heldUcld: fee });
    expect(await events(u.jwt, id)).toContain(`warn: the hour's hold was missing — ${fee} µCLD held again`);
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200); // the due hour is billed now
    expect(await bills(id)).toBe(1);
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 3 * fee, heldUcld: fee });
  });

  it("an hour whose hold is missing is reported as not charged — never as billed — and nothing is paid out for it", async () => {
    const { u, node, id, fee } = await siteWithHourDue();
    // The pool no longer holds the hour (a state the claims above make unreachable; here forced).
    await getD1().prepare("UPDATE balances SET held_ucld = 0 WHERE address = ?").bind(u.addr).run();
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(0);
    const log = await events(u.jwt, id);
    expect(log).toContain(`warn: hour of ${fee} µCLD not charged: the owner's hold for it was missing (nothing captured, nothing paid out) — needs reconciliation`);
    expect(log.some((e) => e.includes("billed"))).toBe(false);
    // The next hour is held again and the site keeps running.
    expect(await row(id)).toMatchObject({ status: "running", held_ucld: fee });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2 * fee, heldUcld: fee });
  });
});

describe("an hourly bill is one batch (#212)", () => {
  // Each failure is a statement of the batch erroring out, as a D1 error or a Worker killed mid-way would leave it.
  const steps: [string, string][] = [
    ["the claim", "BEFORE UPDATE ON deployments WHEN NEW.last_billed_at <> OLD.last_billed_at"],
    ["the bill", "BEFORE INSERT ON deployment_bills"],
    ["the reward entries", "BEFORE INSERT ON reward_entries"],
    ["the capture", "BEFORE UPDATE ON balances WHEN NEW.held_ucld < OLD.held_ucld AND NEW.balance_ucld = OLD.balance_ucld"],
    ["the next hour's hold", "BEFORE UPDATE ON balances WHEN NEW.balance_ucld < OLD.balance_ucld"],
    ["that hold onto the row", "BEFORE UPDATE ON deployments WHEN OLD.held_ucld < 0"],
  ];
  const entries = async (billId: string) => (await getD1().prepare("SELECT COUNT(*) AS n FROM reward_entries WHERE job_id = ?").bind(billId).first<{ n: number }>())!.n;
  const failAt = (when: string) => getD1().exec(`CREATE TRIGGER fail_step ${when} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);

  it.each(steps)("a failure at %s leaves nothing partial; the next beat bills the hour exactly once", async (_step, when) => {
    const { u, node, id, fee } = await siteWithHourDue();
    const before = (await row(id))!;
    const billId = `${id}:${before.last_billed_at}`;
    await failAt(when);
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200); // the duty fails, the heartbeat does not
    expect(await row(id)).toMatchObject({ status: "running", last_billed_at: before.last_billed_at, held_ucld: fee });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - fee, heldUcld: fee });
    expect(await bills(id)).toBe(0);
    expect(await entries(billId)).toBe(0);
    expect((await heldMismatches()).filter((m) => m.address === u.addr)).toEqual([]);

    await getD1().exec("DROP TRIGGER fail_step");
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(1);
    expect(await entries(billId)).toBe(2); // lane A + treasury
    expect(await row(id)).toMatchObject({ status: "running", last_billed_at: before.last_billed_at + 60 * MIN, held_ucld: fee });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2 * fee, heldUcld: fee });
    expect((await heldMismatches()).filter((m) => m.address === u.addr)).toEqual([]);
  });

  it("the same hour billed again (its clock wound back) is refused whole by the bill's id: no second bill, nothing captured", async () => {
    const { u, node, id, fee } = await siteWithHourDue();
    const prev = (await row(id))!.last_billed_at as number;
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(1);
    await getD1().prepare("UPDATE deployments SET last_billed_at = ? WHERE id = ?").bind(prev, id).run();
    expect((await signed(node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(id)).toBe(1);
    expect(await entries(`${id}:${prev}`)).toBe(2);
    expect(await row(id)).toMatchObject({ last_billed_at: prev, held_ucld: fee });
    expect(await getBalanceUcld(u.addr)).toEqual({ balanceUcld: 10_000 - 2 * fee, heldUcld: fee });
  });

  it("one row whose batch fails does not stop the node's other rows from being billed", async () => {
    const a = await siteWithHourDue();
    const prev = (await row(a.id))!.last_billed_at as number;
    expect((await signed(a.node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(a.id)).toBe(1);
    await getD1().prepare("UPDATE deployments SET last_billed_at = ? WHERE id = ?").bind(prev, a.id).run(); // its next batch fails on the bill id
    const b = await siteWithHourDue();
    await getD1().prepare("UPDATE deployments SET node = ? WHERE id = ?").bind(a.node.address.toLowerCase(), b.id).run(); // billed after a, on a's node
    expect((await signed(a.node, "/v1/nodes/heartbeat")).status).toBe(200);
    expect(await bills(a.id)).toBe(1);
    expect(await bills(b.id)).toBe(1);
    expect(await getBalanceUcld(b.u.addr)).toEqual({ balanceUcld: 10_000 - 2 * b.fee, heldUcld: b.fee });
  });
});
