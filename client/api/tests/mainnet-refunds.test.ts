/**
 * Refunds of unspent escrow on mainnet (owner decision M0.4, services/refunds.service.ts): a user asks part of their
 * deposit-backed credits back; the epoch it is booked into carries it in the user's leaf as `refund`, with
 * totalRefundUcld, rooted with the 5-field leaf. A paused settlement refuses requests and keeps closing epochs.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { createApiKey } from "../src/services/api-keys.service.js";
import { creditUcld } from "../src/services/balance.service.js";
import { creditDeposit } from "../src/services/deposit-watcher.service.js";
import { setAllowanceSource } from "../src/services/chain-allowance.service.js";
import { setPausedSource } from "../src/services/settlement-state.service.js";
import { epochRefunds, MIN_REFUND_UCLD, moveLateRefundsStatement, requestRefund, unchangedSince, withdrawable } from "../src/services/refunds.service.js";
import { clawEntry, recordHostingRewards, reverseSampleClaw, type EpochPayload } from "../src/services/ledger.service.js";
import { epochRootMainnet } from "../src/services/epoch-merkle.js";

const KEY = "k".repeat(32);
const DAY = 86_400_000;
const U = "0x00000000000000000000000000000000000000c1"; // deposits 100 CLD
const V = "0x00000000000000000000000000000000000000c2"; // credits from no deposit
const P = "0x00000000000000000000000000000000000000a1"; // a provider
const E1 = 20_000;
const E2 = 20_005;
const T1 = E1 * DAY + 1000;
const T2 = E2 * DAY + 1000;
const HEX = (c: string) => "0x" + c.repeat(64);
let app: ReturnType<typeof buildApp>;
let ip = 0;

const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.6.0.${ip++ % 250}`);
  return app.request(path, { ...init, headers });
};
const admin = (path: string, body: unknown = {}) =>
  call(`/v1/admin/epochs${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Internal-Key": KEY }, body: JSON.stringify(body) });
const closeAll = async () => ((await (await admin("/close")).json()).epochs as EpochPayload[]);
const refundStatus = async () =>
  (await getD1().prepare("SELECT epoch, status, amount_ucld FROM escrow_refunds ORDER BY created_at").all<{ epoch: number; status: string; amount_ucld: number }>()).results;

async function asUser(address: string) {
  const auth = { Authorization: `Bearer ${await generateToken(address)}`, "Content-Type": "application/json" };
  return {
    get: async () => call("/v1/payments/refunds", { headers: auth }),
    post: async (amountUcld: number) => call("/v1/payments/refunds", { method: "POST", headers: auth, body: JSON.stringify({ amountUcld }) }),
  };
}

beforeAll(async () => {
  await setupV1Db({ CHAIN_ID: "8453", INTERNAL_API_KEY: KEY });
  app = buildApp({ runtime: "node" });
  setAllowanceSource(async () => 10n ** 24n);
  setPausedSource(async () => false);
  await creditDeposit({ txHash: HEX("1"), logIndex: 0, from: "0x" + "99".repeat(20), user: U, amountWei: 100n * 10n ** 18n, blockNumber: 1n });
  await creditUcld(V, 50_000_000);
});
afterAll(() => {
  setAllowanceSource(null);
  setPausedSource(null);
});

describe("withdrawable credit and refund requests", () => {
  it("withdrawable = min(spendable credits, on-chain deposits − refunds); credits from no deposit are not withdrawable", async () => {
    expect(await withdrawable(U)).toEqual({ withdrawableUcld: 100_000_000, balanceUcld: 100_000_000, heldUcld: 0, depositedUcld: 100_000_000, refundedUcld: 0 });
    expect((await withdrawable(V)).withdrawableUcld).toBe(0);
    const res = await (await asUser(V)).post(MIN_REFUND_UCLD);
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/withdrawable credit \(0 µCLD\)/);
    expect((await withdrawable(V)).balanceUcld).toBe(50_000_000); // nothing debited
  });

  it("debits the credits at once and never lets the refunds pass the deposits", async () => {
    const u = await asUser(U);
    expect((await u.post(MIN_REFUND_UCLD - 1)).status).toBe(400); // below 0.01 CLD
    expect(await requestRefund(U, MIN_REFUND_UCLD - 1)).toMatchObject({ ok: false, code: "unprocessable" });
    expect((await u.post(100_000_001)).status).toBe(422);
    const ok = await u.post(30_000_000);
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body).toMatchObject({ balanceUcld: 70_000_000, refund: { amountUcld: 30_000_000, status: "requested" } });
    const state = await (await u.get()).json();
    expect(state).toMatchObject({ withdrawableUcld: 70_000_000, balanceUcld: 70_000_000, depositedUcld: 100_000_000, refundedUcld: 30_000_000, paused: false });
    expect(state.refunds).toHaveLength(1);
    // Spending lowers what can go back; the deposits bound holds even if credits came from elsewhere.
    await creditUcld(U, 500_000_000);
    expect((await withdrawable(U)).withdrawableUcld).toBe(70_000_000);
    await getD1().prepare("UPDATE balances SET balance_ucld = balance_ucld - 500000000 WHERE address = ?").bind(U).run();
    // The user's history shows the debit.
    const history = await getD1().prepare("SELECT type, amount FROM transactions WHERE address = ? AND id LIKE 'tx_refund_%'").bind(U).all();
    expect(history.results).toEqual([{ type: "debit", amount: 30 }]);
    // Clean up: this request was booked into today's epoch; the epoch tests below use their own.
    await getD1().prepare("DELETE FROM escrow_refunds").run();
    await getD1().prepare("DELETE FROM transactions WHERE id LIKE 'tx_refund_%'").run();
    await creditUcld(U, 30_000_000);
  });

  it("a paused (or unreadable) settlement refuses requests with 503 contract_paused, leaving the credits alone", async () => {
    const u = await asUser(U);
    setPausedSource(async () => true);
    const paused = await u.post(1_000_000);
    expect(paused.status).toBe(503);
    expect((await paused.json()).error).toMatchObject({ code: "contract_paused", message: expect.stringMatching(/paused/) });
    expect((await (await u.get()).json()).paused).toBe(true);
    setPausedSource(async () => {
      throw new Error("rpc down");
    });
    const unknown = await u.post(1_000_000);
    expect(unknown.status).toBe(503);
    expect((await unknown.json()).error.message).toMatch(/cannot be confirmed/);
    setPausedSource(async () => false);
    expect((await withdrawable(U)).balanceUcld).toBe(100_000_000);
  });

  it("an API key cannot request a refund (wallet session only)", async () => {
    const key = await createApiKey(U, "agent", ["read", "jobs", "deployments"]);
    if (!key.ok) throw new Error(key.message);
    const res = await call("/v1/payments/refunds", {
      method: "POST",
      headers: { Authorization: `Bearer ${key.key.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ amountUcld: 1 }),
    });
    expect(res.status).toBe(403);
  });
});

describe("refunds at epoch close", () => {
  it("puts each refund in its user's leaf, adds totalRefundUcld and roots the 5-field leaf; closes while paused", async () => {
    await getD1()
      .prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES ('bill-1', 'd', ?, 'n', ?, 1000, ?)")
      .bind(V, P, T1)
      .run();
    await recordHostingRewards({ billId: "bill-1", workType: "hosting", provider: P, feeUcld: 1000, now: T1 });
    expect(await requestRefund(U, 20_000_000, T1)).toMatchObject({ ok: true, refund: { epoch: E1 } });
    expect(await requestRefund(U, 5_000_000, T1 + 1)).toMatchObject({ ok: true });

    setPausedSource(async () => true); // the API keeps closing epochs; the keeper posts them once unpaused
    const [closed] = await closeAll();
    setPausedSource(async () => false);
    const leaves = [
      { account: P, laneAUcld: 860, laneBUcld: 0, refundUcld: "0" },
      { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: "25000000" },
    ];
    expect(closed).toEqual({
      chainId: 8453,
      epoch: E1,
      root: epochRootMainnet(E1, leaves.map((l) => ({ ...l, refundUcld: Number(l.refundUcld) }))),
      feesBurnedUcld: 1000,
      totalLaneAUcld: 860,
      totalLaneBUcld: 0,
      treasuryUcld: 120,
      totalRefundUcld: "25000000",
      leaves,
      status: "closed",
    });
    // The user's two requests of the epoch are one row.
    expect(await refundStatus()).toEqual([{ epoch: E1, status: "posted", amount_ucld: 25_000_000 }]);
    // The keeper's stateless re-read and the public epoch carry the same fields.
    const listed = await (await call("/v1/admin/epochs?status=closed", { headers: { "X-Internal-Key": KEY } })).json();
    expect(listed.epochs).toEqual([closed]);
    const pub = await (await call(`/v1/epochs/${E1}`)).json();
    expect(pub).toMatchObject({ totalRefundUcld: "25000000", root: closed.root, leaves });

    // Once posted, nothing changes the leaves or totals the keeper's watcher rebuilds the root from during the veto
    // window: a claw of a posted entry is refused, a later close, a late entry, a late refund and a claw reversal
    // leave the posted payload exactly as it was posted.
    expect((await admin(`/${E1}/posted`, { root: closed.root, txHash: HEX("a") })).status).toBe(200);
    const posted = async () => (await (await call("/v1/admin/epochs?status=posted", { headers: { "X-Internal-Key": KEY } })).json()).epochs;
    const before = await posted();
    expect(before).toEqual([{ ...closed, status: "posted" }]);
    const entry = await getD1().prepare("SELECT id FROM reward_entries WHERE job_id = 'bill-1' AND lane = 'A'").first<{ id: string }>();
    expect(await clawEntry(E1, entry!.id)).toMatchObject({ ok: false, code: "conflict" });
    expect((await admin(`/${E1}/entries/${entry!.id}/claw`)).status).toBe(409);
    await getD1()
      .prepare("INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) VALUES ('late-a', 'late', ?, ?, 'A', 'hosting', 7, ?, 'pending', ?)")
      .bind(E1, P, T1, T1)
      .run();
    await getD1()
      .prepare("INSERT INTO escrow_refunds (id, address, amount_ucld, epoch, status, created_at) VALUES ('late-r', ?, 3, ?, 'requested', ?)")
      .bind(U, E1, T1)
      .run();
    await closeAll();
    expect(await reverseSampleClaw("no-such-job")).toBeNull();
    expect(await posted()).toEqual(before);
    // The late rows moved to the open epoch; take them out of the way of the next tests.
    await getD1().prepare("DELETE FROM reward_entries WHERE id = 'late-a'").run();
    await getD1().prepare("DELETE FROM escrow_refunds WHERE id = 'late-r'").run();
  });

  it("veto → refunds requested again → rejoin the re-close; settle → settled", async () => {
    expect((await admin(`/${E1}/vetoed`, { txHash: HEX("c") })).status).toBe(200); // posted in the test above
    expect((await refundStatus()).map((r) => r.status)).toEqual(["requested"]);
    expect((await withdrawable(U)).balanceUcld).toBe(75_000_000); // still debited while the epoch is re-closed

    // The operator claws the provider entry behind the veto; the re-close keeps the refund.
    const entry = await getD1().prepare("SELECT id FROM reward_entries WHERE job_id = 'bill-1' AND lane = 'A'").first<{ id: string }>();
    expect((await clawEntry(E1, entry!.id)).ok).toBe(true);
    const [reclosed] = await closeAll();
    const leaves = [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: "25000000" }];
    expect(reclosed).toMatchObject({ epoch: E1, totalRefundUcld: "25000000", totalLaneAUcld: 0, leaves });
    expect(reclosed.root).toBe(epochRootMainnet(E1, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 25_000_000 }]));

    expect((await admin(`/${E1}/posted`, { root: reclosed.root, txHash: HEX("d") })).status).toBe(200);
    expect((await admin(`/${E1}/settled`, { txHash: HEX("e") })).status).toBe(200);
    expect((await refundStatus()).map((r) => r.status)).toEqual(["settled"]);
  });

  it("an epoch with only refunds closes too; a refund booked into an already-closed epoch moves to the open one", async () => {
    expect(await requestRefund(U, 1_000_000, T2)).toMatchObject({ ok: true, refund: { epoch: E2 } });
    // A late refund (committed after its epoch closed) for the settled E1.
    await getD1()
      .prepare("INSERT INTO escrow_refunds (id, address, amount_ucld, epoch, status, created_at) VALUES ('late', ?, 2000000, ?, 'requested', ?)")
      .bind(U, E1, T1)
      .run();
    await getD1().prepare("UPDATE balances SET balance_ucld = balance_ucld - 2000000 WHERE address = ?").bind(U).run();
    const closed = await closeAll();
    expect(closed.map((e) => e.epoch)).toEqual([E2]);
    expect(closed[0]).toMatchObject({ totalRefundUcld: "1000000", feesBurnedUcld: 0, leaves: [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: "1000000" }] });
    const late = await getD1().prepare("SELECT epoch, status FROM escrow_refunds WHERE id = 'late'").first<{ epoch: number; status: string }>();
    expect(late!.status).toBe("requested");
    expect(late!.epoch).toBeGreaterThan(E2); // the open epoch
    // Cumulative refunds never pass the deposits: 25 + 1 + 2 of 100 CLD so far.
    expect(await withdrawable(U)).toMatchObject({ depositedUcld: 100_000_000, refundedUcld: 28_000_000, withdrawableUcld: 72_000_000 });
  });

  it("many requests stay one row per depositor and epoch; a refund-only epoch closes while the allowance cannot be read", async () => {
    const E3 = 20_010;
    const T3 = E3 * DAY + 1000;
    const users = Array.from({ length: 30 }, (_, i) => `0x${(0xd000 + i).toString(16).padStart(40, "0")}`);
    for (const [i, user] of users.entries()) {
      await creditDeposit({ txHash: "0x" + (0xe000 + i).toString(16).padStart(64, "0"), logIndex: i, from: user, user, amountWei: 10n ** 18n, blockNumber: 2n });
    }
    for (let i = 0; i < 200; i++) expect((await requestRefund(U, MIN_REFUND_UCLD, T3 + i)).ok).toBe(true);
    for (const user of users) for (let i = 0; i < 3; i++) expect((await requestRefund(user, MIN_REFUND_UCLD, T3 + i)).ok).toBe(true);
    const rows = await getD1().prepare("SELECT address, amount_ucld FROM escrow_refunds WHERE epoch = ? ORDER BY address").bind(E3).all<{ address: string; amount_ucld: number }>();
    expect(rows.results).toHaveLength(31);
    expect(rows.results!.find((r) => r.address === U)!.amount_ucld).toBe(200 * MIN_REFUND_UCLD);
    expect(rows.results!.filter((r) => r.address !== U).every((r) => r.amount_ucld === 3 * MIN_REFUND_UCLD)).toBe(true);

    setAllowanceSource(async () => {
      throw new Error("rpc down");
    });
    try {
      const closed = (await closeAll()).find((e) => e.epoch === E3)!;
      expect(closed.leaves).toHaveLength(31);
      expect(closed.totalRefundUcld).toBe(String(200 * MIN_REFUND_UCLD + 30 * 3 * MIN_REFUND_UCLD));
    } finally {
      setAllowanceSource(async () => 10n ** 24n);
    }
    const statuses = await getD1().prepare("SELECT DISTINCT status FROM escrow_refunds WHERE epoch = ?").bind(E3).all<{ status: string }>();
    expect(statuses.results).toEqual([{ status: "posted" }]);
  });

  it("an operator cancels a refund of a vetoed, parked epoch: credits back once, the epoch re-closes with another root", async () => {
    const E4 = 20_020;
    const T4 = E4 * DAY + 1000;
    await getD1()
      .prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES ('bill-4', 'd', ?, 'n', ?, 1000, ?)")
      .bind(V, P, T4)
      .run();
    await recordHostingRewards({ billId: "bill-4", workType: "hosting", provider: P, feeUcld: 1000, now: T4 });
    const r = await requestRefund(U, 4_000_000, T4);
    if (!r.ok) throw new Error(r.message);
    const cancelUrl = (id: string) => call(`/v1/admin/refunds/${id}/cancel`, { method: "POST", headers: { "X-Internal-Key": KEY } });
    const [first] = (await closeAll()).filter((e) => e.epoch === E4);
    expect(first.totalRefundUcld).toBe("4000000");
    expect((await cancelUrl(r.refund.id)).status).toBe(409); // posted with its epoch: veto first
    expect((await admin(`/${E4}/posted`, { root: first.root, txHash: HEX("f") })).status).toBe(200);
    expect((await admin(`/${E4}/vetoed`, { txHash: HEX("9") })).status).toBe(200);
    // Nothing changed: the next close parks the epoch (same root as the vetoed one) and leaves the refund requested.
    expect((await closeAll()).map((e) => e.epoch)).not.toContain(E4);
    expect(await getD1().prepare("SELECT status FROM escrow_refunds WHERE id = ?").bind(r.refund.id).first()).toEqual({ status: "requested" });

    const before = await withdrawable(U);
    const res = await cancelUrl(r.refund.id);
    expect(res.status).toBe(200);
    expect((await res.json()).refund).toMatchObject({ id: r.refund.id, status: "cancelled", amountUcld: 4_000_000 });
    expect((await cancelUrl(r.refund.id)).status).toBe(200); // repeat: no second credit
    const after = await withdrawable(U);
    expect(after.balanceUcld).toBe(before.balanceUcld + 4_000_000);
    expect(after.refundedUcld).toBe(before.refundedUcld - 4_000_000);
    const credit = await getD1().prepare("SELECT type, amount FROM transactions WHERE id = ?").bind(`tx_refund_cancel_${r.refund.id}`).all();
    expect(credit.results).toEqual([{ type: "credit", amount: 4 }]);
    expect((await cancelUrl("no-such-refund")).status).toBe(404);

    const [reclosed] = (await closeAll()).filter((e) => e.epoch === E4);
    expect(reclosed.totalRefundUcld).toBe("0");
    expect(reclosed.root).not.toBe(first.root);
    expect(reclosed.leaves).toEqual([{ account: P, laneAUcld: 860, laneBUcld: 0, refundUcld: "0" }]);
  });

  it("a close writes nothing when its refunds changed after the read; a closed epoch takes no new refund", async () => {
    const E5 = 20_030;
    const T5 = E5 * DAY + 1000;
    const V2 = `0x${(0xd000).toString(16).padStart(40, "0")}`; // deposited 1 CLD in the many-requests test
    const db = getD1();
    const cancel = (id: string) => call(`/v1/admin/refunds/${id}/cancel`, { method: "POST", headers: { "X-Internal-Key": KEY } });
    const holds = async (read: Awaited<ReturnType<typeof epochRefunds>>) => {
      const g = unchangedSince(E5, read);
      return (await db.prepare(`SELECT (${g.sql}) AS ok`).bind(...g.params).first<{ ok: number }>())!.ok;
    };
    const a = await requestRefund(U, 1_000_000, T5);
    const b = await requestRefund(V2, 500_000, T5);
    if (!a.ok || !b.ok) throw new Error("setup");

    // The close's read leaves the rows requested; its guard holds until one of them changes.
    let read = await epochRefunds(E5);
    expect(read.byAccount).toEqual(new Map([[U, 1_000_000], [V2, 500_000]]));
    expect(await holds(read)).toBe(1);
    expect((await requestRefund(U, 1_000_000, T5)).ok).toBe(true); // adds to U's row (clock skew)
    expect(await holds(read)).toBe(0);
    read = await epochRefunds(E5);
    expect((await cancel(b.refund.id)).status).toBe(200); // a cancel between read and batch
    expect(await holds(read)).toBe(0);
    read = await epochRefunds(E5);
    expect(await holds(read)).toBe(1);
    expect(await requestRefund(V2, MIN_REFUND_UCLD, T5)).toMatchObject({ ok: true }); // a new row (V2's old one is cancelled)
    expect(await holds(read)).toBe(0);

    // The real close reads again and posts exactly its leaves.
    const [closed] = (await closeAll()).filter((e) => e.epoch === E5);
    expect(closed.leaves.map((l) => [l.account, l.refundUcld])).toEqual([[U, "2000000"], [V2, String(MIN_REFUND_UCLD)]].sort());
    const statuses = await db.prepare("SELECT status, COUNT(*) AS n FROM escrow_refunds WHERE epoch = ? GROUP BY status ORDER BY status").bind(E5).all();
    expect(statuses.results).toEqual([{ status: "cancelled", n: 1 }, { status: "posted", n: 2 }]);

    // A written epoch takes no new refund; a straggler already in it moves to the open epoch and can then be cancelled.
    expect(await requestRefund(U, MIN_REFUND_UCLD, T5)).toMatchObject({ ok: false, code: "unprocessable" });
    await db
      .prepare("INSERT INTO escrow_refunds (id, address, amount_ucld, epoch, status, created_at) VALUES ('straggler', ?, 10000, ?, 'requested', ?)")
      .bind(U, E5, T5)
      .run();
    expect((await cancel("straggler")).status).toBe(409);
    await moveLateRefundsStatement(E5, E5 + 1).run();
    expect((await cancel("straggler")).status).toBe(200);
  });
});
