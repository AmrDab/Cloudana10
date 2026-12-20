/**
 * #212: a heartbeat that started just before an epoch boundary books its hosting reward into the epoch being closed
 * after closeEpochs has read the leaves. That entry must stay pending (not posted unpaid) and be paid exactly once, in
 * the next epoch; what is published must be recomputable from exactly the entries marked posted.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getD1 } from "../src/lib/storage.js";
import { clawEntry, closeEpochs, getEpochPayload, markEpochVetoed, recordHostingRewards, recordJobRewards, type EpochPayload } from "../src/services/ledger.service.js";
import { epochRoot, epochRootMainnet } from "../src/services/epoch-merkle.js";
import { setAllowanceSource } from "../src/services/chain-allowance.service.js";

const P1 = "0x00000000000000000000000000000000000000a1";
const P2 = "0x00000000000000000000000000000000000000a2";
const P3 = "0x00000000000000000000000000000000000000a3";
const EPOCH_MS = 120_000;

async function bill(id: string, provider: string, now: number) {
  await getD1()
    .prepare("INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) VALUES (?, 'd', 'o', 'n', ?, 1000, ?)")
    .bind(id, provider, now)
    .run();
  await recordHostingRewards({ billId: id, workType: "hosting", provider, feeUcld: 1000, now });
}

const LEAF_READ = "SELECT address, SUM(CASE WHEN lane = 'A'";
const SNAPSHOT = "SELECT COALESCE(MAX(rowid)";

/** Runs `late` once, right after the first query starting with `prefix` has run; returns the undo. */
function afterRead(prefix: string, late: () => Promise<unknown>): () => void {
  const db = getD1();
  const prepare = db.prepare;
  type Stmt = ReturnType<typeof prepare>;
  let fired = false;
  const then = (run: () => Promise<unknown>) => async () => {
    const res = await run();
    if (!fired) {
      fired = true;
      await late();
    }
    return res;
  };
  const hook = (stmt: Stmt): Stmt =>
    ({ ...stmt, bind: (...args: unknown[]) => hook(stmt.bind(...args)), first: then(() => stmt.first()), all: then(() => stmt.all()) }) as unknown as Stmt;
  db.prepare = ((sql: string) => {
    const stmt = prepare.call(db, sql);
    return fired || !sql.startsWith(prefix) ? stmt : hook(stmt);
  }) as typeof db.prepare;
  return () => {
    db.prepare = prepare;
  };
}

const entries = (jobId: string) =>
  getD1()
    .prepare("SELECT epoch, lane, status FROM reward_entries WHERE job_id = ? ORDER BY lane")
    .bind(jobId)
    .all<{ epoch: number; lane: string; status: string }>()
    .then((r) => r.results);

/** The epoch as recomputed from exactly the entries marked posted in it. */
async function fromPosted(epoch: number, mainnet = false) {
  const db = getD1();
  const posted = "epoch = ?1 AND status IN ('posted','settled') AND lane IN ('A','B','treasury')";
  const rows = await db
    .prepare(
      "SELECT address, SUM(CASE WHEN lane = 'A' THEN amount_ucld ELSE 0 END) AS a, SUM(CASE WHEN lane = 'B' THEN amount_ucld ELSE 0 END) AS b " +
        `FROM reward_entries WHERE ${posted} AND lane IN ('A','B') GROUP BY address ORDER BY address`,
    )
    .bind(epoch)
    .all<{ address: string; a: number; b: number }>();
  const leaves = (rows.results ?? []).map((r) => ({ account: r.address, laneAUcld: r.a, laneBUcld: r.b, ...(mainnet && { refundUcld: "0" }) }));
  const totals = await db
    .prepare(
      `SELECT COALESCE((SELECT SUM(fee_ucld) FROM deployment_bills WHERE id IN (SELECT DISTINCT job_id FROM reward_entries WHERE ${posted})), 0) AS fees, ` +
        `COALESCE((SELECT SUM(amount_ucld) FROM reward_entries WHERE ${posted} AND lane = 'treasury'), 0) AS treasury`,
    )
    .bind(epoch)
    .first<{ fees: number; treasury: number }>();
  return {
    root: mainnet
      ? epochRootMainnet(epoch, leaves.map((l) => ({ ...l, refundUcld: 0 })))
      : epochRoot(epoch, leaves),
    feesBurnedUcld: totals?.fees ?? 0,
    totalLaneAUcld: leaves.reduce((s, l) => s + l.laneAUcld, 0),
    totalLaneBUcld: leaves.reduce((s, l) => s + l.laneBUcld, 0),
    treasuryUcld: totals?.treasury ?? 0,
    leaves,
  };
}

const published = (p: EpochPayload | null | undefined) =>
  p && { root: p.root, feesBurnedUcld: p.feesBurnedUcld, totalLaneAUcld: p.totalLaneAUcld, totalLaneBUcld: p.totalLaneBUcld, treasuryUcld: p.treasuryUcld, leaves: p.leaves };

describe("epoch close freezes its entry set (testnet)", () => {
  beforeAll(() => setupV1Db({ EPOCH_SECONDS: "120" }));

  it("a hosting reward booked into the epoch mid-close stays pending and is paid once, in the next epoch", async () => {
    const E = 3000;
    const T0 = E * EPOCH_MS;
    await bill("b1", P1, T0 + 10);
    // The heartbeat started a millisecond before the boundary; its reward commits after the close read the leaves.
    const undo = afterRead(LEAF_READ, () => bill("b2", P2, T0 + EPOCH_MS - 1));
    let closed: EpochPayload[];
    try {
      closed = await closeEpochs(T0 + EPOCH_MS);
    } finally {
      undo();
    }
    const first = closed.find((e) => e.epoch === E);
    expect(first).toMatchObject({ feesBurnedUcld: 1000, totalLaneAUcld: 860, treasuryUcld: 120, leaves: [{ account: P1, laneAUcld: 860, laneBUcld: 0 }] });
    // Not posted (it is in no leaf and no total), still in epoch E…
    expect(await entries("b2")).toEqual([
      { epoch: E, lane: "A", status: "pending" },
      { epoch: E, lane: "treasury", status: "pending" },
    ]);
    // …and the published epoch is exactly its posted entries: root, lane totals, treasury and fee burn.
    expect(published(first)).toEqual(await fromPosted(E));
    expect(published(await getEpochPayload(E))).toEqual(await fromPosted(E));

    // Next pass (epoch E + 1 open): carried forward once; it closes with E + 1.
    expect(await closeEpochs(T0 + EPOCH_MS + 5_000)).toEqual([]);
    expect((await entries("b2")).map((e) => e.epoch)).toEqual([E + 1, E + 1]);
    const next = (await closeEpochs(T0 + 2 * EPOCH_MS)).find((e) => e.epoch === E + 1);
    expect(next).toMatchObject({ feesBurnedUcld: 1000, totalLaneAUcld: 860, treasuryUcld: 120, leaves: [{ account: P2, laneAUcld: 860, laneBUcld: 0 }] });
    expect(published(next)).toEqual(await fromPosted(E + 1));
    expect(await entries("b2")).toEqual([
      { epoch: E + 1, lane: "A", status: "posted" },
      { epoch: E + 1, lane: "treasury", status: "posted" },
    ]);
    expect(published(await getEpochPayload(E))).toEqual(await fromPosted(E)); // E untouched
    expect(await closeEpochs(T0 + 3 * EPOCH_MS)).toEqual([]);
  });

  it("veto + re-close racing a second closer: only one writes and posts, every entry is paid once", async () => {
    const E = 3100;
    const T0 = E * EPOCH_MS;
    await bill("c1", P1, T0 + 10);
    await bill("c2", P2, T0 + 20);
    expect((await closeEpochs(T0 + EPOCH_MS)).map((e) => e.epoch)).toEqual([E]);
    expect(await markEpochVetoed(E)).toEqual({ ok: true, entriesReopened: 4 });
    const c2a = await getD1().prepare("SELECT id FROM reward_entries WHERE job_id = 'c2' AND lane = 'A'").first<{ id: string }>();
    expect(await clawEntry(E, c2a!.id)).toEqual({ ok: true });

    // Mid re-close: a late reward lands in E and a second closer re-closes E first.
    let inner: EpochPayload[] = [];
    const undo = afterRead(LEAF_READ, async () => {
      await bill("c3", P3, T0 + EPOCH_MS - 1);
      inner = await closeEpochs(T0 + EPOCH_MS + 2_001);
    });
    let outer: EpochPayload[];
    try {
      outer = await closeEpochs(T0 + EPOCH_MS + 2_000);
    } finally {
      undo();
    }
    expect(outer.find((e) => e.epoch === E)).toBeUndefined(); // lost the race: wrote nothing, posted nothing
    const reclosed = inner.find((e) => e.epoch === E);
    // c3 committed before the inner close took its snapshot, so the inner close includes it. c2's lane A is clawed; its
    // treasury share and fee stay (the fee was burned).
    expect(published(reclosed)).toEqual(await fromPosted(E));
    expect(published(await getEpochPayload(E))).toEqual(await fromPosted(E));
    expect(await entries("c2")).toEqual([
      { epoch: E, lane: "A", status: "clawed" },
      { epoch: E, lane: "treasury", status: "posted" },
    ]);

    // Every entry of c1..c3 is posted exactly once, in one epoch, or clawed; nothing is left pending after the next close.
    await closeEpochs(T0 + 3 * EPOCH_MS);
    for (const job of ["c1", "c2", "c3"]) {
      for (const e of await entries(job)) expect(["posted", "clawed"]).toContain(e.status);
    }
    const all = await getD1()
      .prepare("SELECT epoch, SUM(amount_ucld) AS a FROM reward_entries WHERE job_id IN ('c1','c2','c3') AND lane = 'A' AND status = 'posted' GROUP BY epoch")
      .all<{ epoch: number; a: number }>();
    const paid = (all.results ?? []).reduce((s, r) => s + r.a, 0);
    const publishedA = (await Promise.all((all.results ?? []).map((r) => getEpochPayload(r.epoch)))).reduce((s, p) => s + (p?.totalLaneAUcld ?? 0), 0);
    expect(paid).toBe(2 * 860); // c1 and c3; c2's lane A was clawed
    expect(publishedA).toBe(paid);
  });

  it("re-close with a late entry: it stays pending and moves to the open epoch once", async () => {
    const E = 3200;
    const T0 = E * EPOCH_MS;
    await bill("d1", P1, T0 + 10);
    await bill("d2", P2, T0 + 20);
    await closeEpochs(T0 + EPOCH_MS);
    await markEpochVetoed(E);
    const d2a = await getD1().prepare("SELECT id FROM reward_entries WHERE job_id = 'd2' AND lane = 'A'").first<{ id: string }>();
    await clawEntry(E, d2a!.id);
    const undo = afterRead(LEAF_READ, () => bill("d3", P3, T0 + EPOCH_MS - 1));
    let reclosed: EpochPayload | undefined;
    try {
      reclosed = (await closeEpochs(T0 + EPOCH_MS + 2_000)).find((e) => e.epoch === E);
    } finally {
      undo();
    }
    expect(reclosed?.leaves).toEqual([{ account: P1, laneAUcld: 860, laneBUcld: 0 }]);
    expect(published(reclosed)).toEqual(await fromPosted(E));
    expect((await entries("d3")).map((e) => e.status)).toEqual(["pending", "pending"]);
    await closeEpochs(T0 + EPOCH_MS + 3_000); // carried forward to E + 1
    const next = (await closeEpochs(T0 + 2 * EPOCH_MS)).find((e) => e.epoch === E + 1);
    expect(next?.leaves).toEqual([{ account: P3, laneAUcld: 860, laneBUcld: 0 }]);
    expect(published(next)).toEqual(await fromPosted(E + 1));
    expect(await entries("d3")).toEqual([
      { epoch: E + 1, lane: "A", status: "posted" },
      { epoch: E + 1, lane: "treasury", status: "posted" },
    ]);
  });
});

describe("epoch close freezes its entry set (lane B budget)", () => {
  beforeAll(() => setupV1Db({ EPOCH_SECONDS: "120", SUBSIDY_RHO: "0.04", EPOCH_SUBSIDY_BUDGET_UCLD: "50", PAY_HOLD_SECONDS: "0" }));

  it("a lane-B entry booked mid-close does not dilute the frozen entries' share of the budget", async () => {
    const E = 3300;
    const T0 = E * EPOCH_MS;
    await recordJobRewards({ jobId: "j1", workType: "matmul", provider: P1, feeUcld: 1000, clusterOk: true, now: T0 + 10 });
    // Right after the snapshot, before the budget fit: 40 + 40 would be over the 50 budget and scale j1 to 25.
    const undo = afterRead(SNAPSHOT, () =>
      recordJobRewards({ jobId: "j2", workType: "matmul", provider: P2, feeUcld: 1000, clusterOk: true, now: T0 + EPOCH_MS - 1 }),
    );
    let first: EpochPayload | undefined;
    try {
      first = (await closeEpochs(T0 + EPOCH_MS)).find((e) => e.epoch === E);
    } finally {
      undo();
    }
    expect(first?.leaves).toEqual([{ account: P1, laneAUcld: 860, laneBUcld: 40 }]);
    expect(published(first)).toEqual(await fromPosted(E));
    await closeEpochs(T0 + EPOCH_MS + 5_000); // j2 carried forward, unscaled
    const next = (await closeEpochs(T0 + 2 * EPOCH_MS)).find((e) => e.epoch === E + 1);
    expect(next?.leaves).toEqual([{ account: P2, laneAUcld: 860, laneBUcld: 40 }]);
    expect(published(next)).toEqual(await fromPosted(E + 1));
  });
});

describe("epoch close freezes its entry set (mainnet)", () => {
  beforeAll(async () => {
    await setupV1Db({ CHAIN_ID: "8453" }); // mainnet epochs are a day
    setAllowanceSource(async () => 10n ** 24n);
  });
  afterAll(() => setAllowanceSource(null));

  it("a hosting reward booked into the epoch mid-close stays pending and is paid once, in the next epoch", async () => {
    const DAY = 86_400_000;
    const E = 20_100;
    const T0 = E * DAY;
    await bill("m1", P1, T0 + 10);
    const undo = afterRead(LEAF_READ, () => bill("m2", P2, T0 + DAY - 1));
    let first: EpochPayload | undefined;
    try {
      first = (await closeEpochs(T0 + DAY)).find((e) => e.epoch === E);
    } finally {
      undo();
    }
    expect(first?.leaves).toEqual([{ account: P1, laneAUcld: 860, laneBUcld: 0, refundUcld: "0" }]);
    expect(published(first)).toEqual(await fromPosted(E, true));
    expect((await entries("m2")).map((e) => e.status)).toEqual(["pending", "pending"]);
    await closeEpochs(T0 + DAY + 5_000);
    const next = (await closeEpochs(T0 + 2 * DAY)).find((e) => e.epoch === E + 1);
    expect(next?.leaves).toEqual([{ account: P2, laneAUcld: 860, laneBUcld: 0, refundUcld: "0" }]);
    expect(published(next)).toEqual(await fromPosted(E + 1, true));
    expect(await entries("m2")).toEqual([
      { epoch: E + 1, lane: "A", status: "posted" },
      { epoch: E + 1, lane: "treasury", status: "posted" },
    ]);
  });
});
