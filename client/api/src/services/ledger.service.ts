/**
 * Reward ledger (docs/IMPL_SPEC_2026-10.md "Fee split", "Epochs"; docs/BUILD_SPEC_V1.md §2–§3).
 * All amounts are integer µCLD. The treasury share rounds UP and lane A is trimmed so A + treasury
 * never exceeds floor(0.98F): the settlement contract enforces treasury ≥ 3% and A + treasury ≤ 98%
 * of fees exactly, so per-job rounding must hold both bounds (summed over an epoch they still hold).
 *
 * Per completed job with fee F:
 *   lane A    provider payout min(floor(0.860F), floor(0.980F) − treasury)   claimable after finalize
 *   treasury  ceil(0.120F)                         posted per epoch as an amount (not a Merkle leaf)
 *   lane B    floor(ρF) if the per-operator cluster gate passed; vests on-chain. If an epoch's lane-B entries
 *             exceed its budget, closeEpochs scales them all by the same factor (pro rata by fee), so every
 *             job in the epoch gets the same share of its ρF; never first come, first served.
 *   the user's F is burned (epoch fees_burned); the remaining 20‰ is the net burn
 * Browser verifiers earn lane "verify" credits (points) — never minted.
 */
import { getD1 } from "../lib/storage.js";
import { getEnv, isMainnet } from "../config/env.js";
import { normalizeAddress } from "../lib/eth.js";
import { log } from "../lib/logger.js";
import { epochRoot, epochRootMainnet } from "./epoch-merkle.js";
import { laneBBudget } from "./chain-allowance.service.js";
import { epochRefunds, moveLateRefundsStatement, postRefundsStatement, refundEpochs, refundStatusStatement, unchangedSince, type EpochRefunds } from "./refunds.service.js";

/** 86 / 12 / 2 (owner, 2026-12-01; was 95 / 3 / 2). The contract only bounds it: treasury ≥ 3 %, A + treasury ≤ 98 %. */
export const LANE_A_PER_MILLE = 860;
export const TREASURY_PER_MILLE = 120;
/** reward_entries.address of treasury-lane entries; the on-chain treasury address is immutable in the contract. */
export const TREASURY_ACCOUNT = "treasury";
/** Owner of protocol work (D1): jobs the orchestrator issues to idle nodes, with no fee. */
export const PROTOCOL_ACCOUNT = "protocol";

export type Lane = "A" | "B" | "treasury" | "verify";

export function epochOf(ms: number, epochSeconds = getEnv().EPOCH_SECONDS): number {
  return Math.floor(ms / (epochSeconds * 1000));
}

/**
 * When a held entry of `epoch` leaves its check window (ms): the start of its epoch. The claw on a failed sampled check
 * reaches only epochs after the open one, so from then on the entry is no longer clawable; it closes at the epoch's end.
 */
export function releasesAt(epoch: number, epochSeconds = getEnv().EPOCH_SECONDS): number {
  return epoch * epochSeconds * 1000;
}

/**
 * Where a verified job's entries go (ENGINEERING_BACKLOG B-6). With a hold they are booked into the epoch after the one
 * PAY_HOLD_SECONDS ahead — fee and rewards together, so the fee still burns in the rewards' epoch. They stay clawable by
 * a failed sampled check until that epoch opens (heldUntil, always more than PAY_HOLD_SECONDS away) and close at its
 * end; lane B vests VEST_B_SECONDS after that. PAY_HOLD_SECONDS = 0: the open epoch, vesting from now, nothing held.
 */
function jobBooking(now: number): { epoch: number; heldUntil: number; vestsAt: number } {
  const env = getEnv();
  if (env.PAY_HOLD_SECONDS === 0) return { epoch: epochOf(now), heldUntil: now, vestsAt: now + env.VEST_B_SECONDS * 1000 };
  const epoch = epochOf(now + env.PAY_HOLD_SECONDS * 1000) + 1;
  return { epoch, heldUntil: releasesAt(epoch), vestsAt: releasesAt(epoch + 1) + env.VEST_B_SECONDS * 1000 };
}

export interface LaneSplit {
  laneA: number;
  treasury: number;
  subsidy: number;
}

/**
 * Highest subsidy rate allowed. A provider who pays for its own job gets lane A (86 %) + ρ back, so it must stay
 * below 1 even when one operator owns every node (cheap wallets defeat the cluster gate): 0.86 + 0.04 < 1, and
 * self-dealing always loses money (docs/V4_VERIFIED_SERVICES.md rule 4). Enforced here, whatever SUBSIDY_RHO says.
 */
export const RHO_MAX = 0.04;

/** Split fee F into lanes. ρ is applied in parts-per-million so the math stays integer. */
export function splitFee(fee: number, opts: { rho: number; clusterOk: boolean; budgetRemaining: number }): LaneSplit {
  const F = BigInt(fee);
  const rhoPpm = BigInt(Math.round(Math.min(opts.rho, RHO_MAX) * 1_000_000));
  const treasuryB = (F * BigInt(TREASURY_PER_MILLE) + 999n) / 1000n;
  const capB = (F * BigInt(LANE_A_PER_MILLE + TREASURY_PER_MILLE)) / 1000n - treasuryB;
  const floorA = (F * BigInt(LANE_A_PER_MILLE)) / 1000n;
  const laneA = Number(floorA < capB ? floorA : capB > 0n ? capB : 0n);
  const treasury = Number(treasuryB);
  const wanted = opts.clusterOk ? Number((F * rhoPpm) / 1_000_000n) : 0;
  const subsidy = Math.max(0, Math.min(wanted, opts.budgetRemaining));
  return { laneA, treasury, subsidy };
}

/**
 * Fit an epoch's lane B to its budget, pro rata: when the pending entries add up to more than `budget`, every entry
 * is scaled by budget / total (rounded down), so each job keeps the same fraction of its ρF and the total never
 * exceeds the budget (an over-budget post would make the contract reject the whole epoch, lane A included). One
 * UPDATE, run by the single epoch closer; idempotent once the total fits. Returns the factor applied (1 = none).
 * `upTo`: only entries up to this rowid (closeEpochs' frozen set, #212).
 */
export async function fitLaneB(epoch: number, budget: number, upTo = Number.MAX_SAFE_INTEGER): Promise<number> {
  const db = getD1();
  const pending = "epoch = ? AND lane = 'B' AND status = 'pending' AND rowid <= ?";
  const row = await db.prepare(`SELECT COALESCE(SUM(amount_ucld), 0) AS total FROM reward_entries WHERE ${pending}`).bind(epoch, upTo).first<{ total: number }>();
  const total = row?.total ?? 0;
  if (total <= budget) return 1;
  await db.prepare(`UPDATE reward_entries SET amount_ucld = amount_ucld * ? / ? WHERE ${pending}`).bind(Math.max(0, budget), total, epoch, upTo).run();
  log.api.info(`[ledger] epoch ${epoch}: lane B ${total} µCLD over the ${budget} µCLD budget — scaled pro rata`);
  return budget / total;
}

/**
 * Protocol work (D1): what is left of the epoch's lane-B budget after the paid jobs' subsidies (run after fitLaneB), at
 * most `maxShare` of the budget, is
 * split among the epoch's pending protocol entries pro rata by verified units, under the cluster rule the paid subsidy
 * follows: nothing unless at least `nMin` distinct payout wallets took part, and no wallet above `sCap` of it (the rest
 * lapses, never minted). Pending protocol entries carry amount 0 until here. Returns the µCLD given out.
 * `upTo`: only entries up to this rowid (closeEpochs' frozen set, #212).
 */
export async function fitProtocolB(epoch: number, budget: number, nMin: number, sCap: number, maxShare = 1, upTo = Number.MAX_SAFE_INTEGER): Promise<number> {
  const db = getD1();
  const paid = await db
    .prepare("SELECT COALESCE(SUM(amount_ucld), 0) AS total FROM reward_entries WHERE epoch = ? AND lane = 'B' AND status = 'pending' AND units IS NULL AND rowid <= ?")
    .bind(epoch, upTo)
    .first<{ total: number }>();
  // Protocol work gets what paid subsidies leave, but never more than maxShare of the budget (PROTOCOL_B_MAX_SHARE).
  const left = Math.min(Math.max(0, budget - (paid?.total ?? 0)), Math.floor(budget * maxShare));
  const rows = (await db
    .prepare("SELECT id, address, units FROM reward_entries WHERE epoch = ? AND lane = 'B' AND status = 'pending' AND units IS NOT NULL AND rowid <= ?")
    .bind(epoch, upTo)
    .all<{ id: string; address: string; units: number }>()).results ?? [];
  const total = rows.reduce((s, r) => s + r.units, 0);
  if (!rows.length || total <= 0 || left <= 0) return 0;
  const byWallet = new Map<string, number>();
  for (const r of rows) byWallet.set(r.address, (byWallet.get(r.address) ?? 0) + r.units);
  if (byWallet.size < nMin) {
    log.api.info(`[ledger] epoch ${epoch}: ${rows.length} protocol jobs from ${byWallet.size} wallet(s), fewer than CLUSTER_N_MIN ${nMin} — nothing minted`);
    return 0;
  }
  let given = 0;
  const updates = rows.map((r) => {
    const walletUnits = byWallet.get(r.address)!;
    const walletUcld = Math.min(Math.floor((left * walletUnits) / total), Math.floor(left * sCap));
    const amount = Math.floor((walletUcld * r.units) / walletUnits);
    given += amount;
    return db.prepare("UPDATE reward_entries SET amount_ucld = ? WHERE id = ? AND status = 'pending'").bind(amount, r.id);
  });
  for (let i = 0; i < updates.length; i += 100) await db.batch(updates.slice(i, i + 100));
  log.api.info(`[ledger] epoch ${epoch}: ${given} of ${left} µCLD left in the lane-B budget minted for ${rows.length} protocol jobs (${byWallet.size} wallets)`);
  return given;
}

export interface JobRewards {
  laneAUcld: number;
  /** The most this job's subsidy can be (ρF): final when the epoch closes, lower if the epoch's budget binds. */
  laneBUcld: number;
  treasuryUcld: number;
  vestsAt: number;
  epoch: number;
  /** When the job's pay leaves its check window (= the start of `epoch`, when the claw can no longer reach it; the submit time without a hold). */
  heldUntil: number;
}

/** Write the reward entries for one verified job. Zero-amount entries are skipped. */
export async function recordJobRewards(input: {
  jobId: string;
  workType: string;
  provider: string;
  feeUcld: number;
  clusterOk: boolean;
  now?: number;
}): Promise<JobRewards> {
  const env = getEnv();
  const now = input.now ?? Date.now();
  const { epoch, heldUntil, vestsAt } = jobBooking(now);
  // The epoch budget is applied pro rata when the epoch closes (fitLaneB), not here.
  const split = splitFee(input.feeUcld, {
    rho: env.SUBSIDY_RHO,
    clusterOk: input.clusterOk,
    budgetRemaining: Number.MAX_SAFE_INTEGER,
  });
  await insertLanes(input.jobId, epoch, input.workType, [
    ["A", normalizeAddress(input.provider), split.laneA],
    ["treasury", TREASURY_ACCOUNT, split.treasury],
  ], now);
  if (split.subsidy > 0) {
    await getD1()
      .prepare(
        "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) " +
          "VALUES (?, ?, ?, ?, 'B', ?, ?, ?, 'pending', ?)",
      )
      .bind(crypto.randomUUID(), input.jobId, epoch, normalizeAddress(input.provider), input.workType, split.subsidy, vestsAt, now)
      .run();
  }
  return { laneAUcld: split.laneA, laneBUcld: split.subsidy, treasuryUcld: split.treasury, vestsAt, epoch, heldUntil };
}

/**
 * The reward entries of one verified job as prepared statements, each conditioned on the job row carrying
 * `fee_captured_at = capturedAt`: submitWork writes them in the same transaction as the capture, so they exist exactly
 * when the fee was taken and never for a fee that was not. `clawed`: the job failed its sampled transcript check — its
 * A/B entries are written already clawed (submitWork's claw records them under the job, so a reverse can restore them);
 * the treasury entry stays pending, so the fee is still burned.
 */
export function jobRewardStatements(
  input: { jobId: string; workType: string; provider: string; feeUcld: number; clusterOk: boolean; now?: number; protocolUnits?: number },
  cond: { capturedAt: number; node: string; clawed?: boolean },
): { statements: D1PreparedStatement[]; rewards: JobRewards } {
  const env = getEnv();
  const now = input.now ?? Date.now();
  const { epoch, heldUntil, vestsAt } = jobBooking(now);
  const split = splitFee(input.feeUcld, { rho: env.SUBSIDY_RHO, clusterOk: input.clusterOk, budgetRemaining: Number.MAX_SAFE_INTEGER });
  const provider = normalizeAddress(input.provider);
  const providerStatus = cond.clawed ? "clawed" : "pending";
  const db = getD1();
  // Protocol work (D1): no fee, so no lane A and no treasury; one lane-B entry carrying the verified units, whose
  // amount fitProtocolB sets at close from what is left of the epoch's budget.
  const rows: [Lane, string, number, number, string, number | null][] = input.protocolUnits
    ? [["B", provider, 0, vestsAt, providerStatus, input.protocolUnits]]
    : [
        ["A", provider, split.laneA, now, providerStatus, null],
        ["treasury", TREASURY_ACCOUNT, split.treasury, now, "pending", null],
        ["B", provider, split.subsidy, vestsAt, providerStatus, null],
      ];
  const statements = rows
    .filter(([, , amount, , , units]) => amount > 0 || units)
    .map(([lane, address, amount, vests, status, units]) =>
      db
        .prepare(
          "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at, units) " +
            "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM work_jobs WHERE id = ? AND fee_captured_at = ? AND status = 'assigned' AND node = ?)",
        )
        .bind(crypto.randomUUID(), input.jobId, epoch, address, lane, input.workType, amount, vests, status, now, units, input.jobId, cond.capturedAt, cond.node),
    );
  return { statements, rewards: { laneAUcld: split.laneA, laneBUcld: split.subsidy, treasuryUcld: split.treasury, vestsAt, epoch, heldUntil } };
}

/** Insert the non-zero A/treasury entries of one job or bill (vests_at = now: lane A has no vest). */
async function insertLanes(jobId: string, epoch: number, workType: string, rows: [Lane, string, number][], now: number): Promise<void> {
  const db = getD1();
  const stmts = rows
    .filter(([, , amount]) => amount > 0)
    .map(([lane, address, amount]) =>
      db
        .prepare(
          "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
        )
        .bind(crypto.randomUUID(), jobId, epoch, address, lane, workType, amount, now, now),
    );
  if (stmts.length) await db.batch(stmts);
}

/**
 * Reward entries for one hosting charge (V3 §4): lane A 0.86F + treasury 0.12F, no lane B —
 * hosting is probed, not proven, so it earns no subsidy. `billId` is a deployment_bills id;
 * epoch close burns that bill's fee.
 */
export async function recordHostingRewards(input: HostingCharge): Promise<{ laneAUcld: number; treasuryUcld: number; epoch: number }> {
  const { statements, ...rewards } = hostingRewardStatements(input);
  if (statements.length) await getD1().batch(statements);
  return rewards;
}

type HostingCharge = { billId: string; workType: "hosting" | "container"; provider: string; feeUcld: number; now?: number };

/**
 * recordHostingRewards' entries as unexecuted statements, each written only while `when` (an SQL condition over its
 * binds) holds: chargeStatements writes them in the same batch as the bill and its capture, only with them.
 */
export function hostingRewardStatements(
  input: HostingCharge,
  when: { sql: string; binds: unknown[] } = { sql: "1", binds: [] },
): { statements: D1PreparedStatement[]; laneAUcld: number; treasuryUcld: number; epoch: number } {
  const now = input.now ?? Date.now();
  const epoch = epochOf(now);
  const split = splitFee(input.feeUcld, { rho: 0, clusterOk: false, budgetRemaining: 0 });
  const db = getD1();
  const rows: [Lane, string, number][] = [
    ["A", normalizeAddress(input.provider), split.laneA],
    ["treasury", TREASURY_ACCOUNT, split.treasury],
  ];
  const statements = rows
    .filter(([, , amount]) => amount > 0)
    .map(([lane, address, amount]) =>
      db
        .prepare(
          "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) " +
            `SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE ${when.sql}`,
        )
        .bind(crypto.randomUUID(), input.billId, epoch, address, lane, input.workType, amount, now, now, ...when.binds),
    );
  return { statements, laneAUcld: split.laneA, treasuryUcld: split.treasury, epoch };
}

/** Browser-verifier credit (points, lane "verify"). `address` may be a "session:<id>" key. */
export async function recordVerifyCredit(address: string, taskId: string, points = 1): Promise<void> {
  const now = Date.now();
  await getD1()
    .prepare(
      "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) " +
        "VALUES (?, ?, ?, ?, 'verify', 'verify', ?, ?, 'pending', ?)",
    )
    .bind(crypto.randomUUID(), taskId, epochOf(now), address.toLowerCase(), points, now, now)
    .run();
}

export async function verifyCredits(address: string): Promise<number> {
  const row = await getD1()
    .prepare("SELECT COALESCE(SUM(amount_ucld), 0) AS c FROM reward_entries WHERE address = ? AND lane = 'verify'")
    .bind(address.toLowerCase())
    .first<{ c: number }>();
  return row?.c ?? 0;
}

export interface LedgerSummary {
  pending: { A: number; B: number; treasury: number };
  /** The part of pending A/B still in its check window (B-6): clawed if a sampled check of a node paying it fails. */
  held: { A: number; B: number };
  vesting: { B: number };
  settled: { A: number; B: number };
  /** Taken back: by a failed sampled check, or by an operator. */
  clawed: { A: number; B: number };
  credits: number;
  /** Protocol jobs (D1) verified but not yet closed: their lane B is a share of the epoch's budget, set at close (amount 0 until then). */
  protocolPending: number;
  entries: {
    id: string;
    jobId: string;
    epoch: number;
    lane: Lane;
    workType: string;
    /** A protocol job's entry: its amount is a share set at close, 0 while pending. */
    protocol: boolean;
    amountUcld: number;
    vestsAt: number;
    /** When a held entry leaves its check window (the start of its epoch); null when it is not held. */
    releasesAt: number | null;
    status: string;
    createdAt: number;
  }[];
}

/**
 * pending = earned, not yet settled on-chain (status pending or posted), per lane.
 * held = the part of pending A/B in an epoch after the open one: exactly what a failed sampled check can still claw
 * (without a hold nothing is booked there, so nothing is held).
 * vesting.B = the part of pending B, not held, whose vests_at is still in the future.
 */
export async function ledgerSummary(address: string, now = Date.now()): Promise<LedgerSummary> {
  const key = address.toLowerCase();
  const db = getD1();
  const open = epochOf(now);
  const held = "status = 'pending' AND epoch > ?3";
  const sums = await db
    .prepare(
      `SELECT lane, status, SUM(amount_ucld) AS total, SUM(CASE WHEN ${held} THEN amount_ucld ELSE 0 END) AS held, ` +
        `SUM(CASE WHEN vests_at > ?1 AND NOT (${held}) THEN amount_ucld ELSE 0 END) AS unvested ` +
        "FROM reward_entries WHERE address = ?2 GROUP BY lane, status",
    )
    .bind(now, key, open)
    .all<{ lane: Lane; status: string; total: number; held: number; unvested: number }>();

  const out: LedgerSummary = {
    pending: { A: 0, B: 0, treasury: 0 },
    held: { A: 0, B: 0 },
    vesting: { B: 0 },
    settled: { A: 0, B: 0 },
    clawed: { A: 0, B: 0 },
    credits: 0,
    protocolPending: 0,
    entries: [],
  };
  out.protocolPending =
    (await db.prepare("SELECT COUNT(*) AS c FROM reward_entries WHERE address = ? AND status = 'pending' AND units IS NOT NULL").bind(key).first<{ c: number }>())?.c ?? 0;
  for (const r of sums.results ?? []) {
    if (r.lane === "verify") {
      out.credits += r.total;
    } else if (r.status === "pending" || r.status === "posted") {
      out.pending[r.lane] += r.total;
      if (r.lane === "A" || r.lane === "B") out.held[r.lane] += r.held;
      if (r.lane === "B") out.vesting.B += r.unvested;
    } else if (r.status === "settled" && (r.lane === "A" || r.lane === "B")) {
      out.settled[r.lane] += r.total;
    } else if (r.status === "clawed" && (r.lane === "A" || r.lane === "B")) {
      out.clawed[r.lane] += r.total;
    }
  }

  const rows = await db
    .prepare("SELECT * FROM reward_entries WHERE address = ? ORDER BY created_at DESC LIMIT 50")
    .bind(key)
    .all<{
      id: string;
      job_id: string;
      epoch: number;
      lane: Lane;
      work_type: string;
      amount_ucld: number;
      vests_at: number;
      status: string;
      created_at: number;
      units: number | null;
    }>();
  out.entries = (rows.results ?? []).map((r) => ({
    id: r.id,
    jobId: r.job_id,
    epoch: r.epoch,
    lane: r.lane,
    workType: r.work_type,
    protocol: r.units !== null,
    amountUcld: r.amount_ucld,
    vestsAt: r.vests_at,
    releasesAt: r.status === "pending" && (r.lane === "A" || r.lane === "B") && r.epoch > open ? releasesAt(r.epoch) : null,
    status: r.status,
    createdAt: r.created_at,
  }));
  return out;
}

// ─── Epoch settlement ─────────────────────────────────────────────────────────

export interface EpochLeaf {
  account: string;
  laneAUcld: number;
  laneBUcld: number;
  /** Mainnet only (5-field leaf): unspent escrow refunded to this account, µCLD as a decimal string ("0" if none). */
  refundUcld?: string;
}

/**
 * What the keeper posts (docs/IMPL_SPEC_2026-10.md "Admin epochs API"). Amounts µCLD; the keeper converts ×1e12.
 * Mainnet adds totalRefundUcld and each leaf's refundUcld (decimal strings) and roots the 5-field leaf
 * (epochRootMainnet); on testnet both are absent and the leaf has 4 fields.
 */
export interface EpochPayload {
  epoch: number;
  root: string;
  feesBurnedUcld: number;
  totalLaneAUcld: number;
  totalLaneBUcld: number;
  treasuryUcld: number;
  totalRefundUcld?: string;
  leaves: EpochLeaf[];
  status: string;
}

/** The epoch's root: the 5-field mainnet leaf (refund included) or the 4-field testnet leaf. */
function rootOf(epoch: number, leaves: EpochLeaf[], mainnet: boolean): string {
  return mainnet
    ? epochRootMainnet(epoch, leaves.map((l) => ({ ...l, refundUcld: Number(l.refundUcld ?? 0) })))
    : epochRoot(epoch, leaves);
}

interface EpochRow {
  id: number;
  fees_burned_ucld: number | null;
  mint_a_ucld: number | null;
  mint_b_ucld: number | null;
  treasury_ucld: number | null;
  leaves_json: string | null;
  root: string | null;
  status: string;
}

function toPayload(r: EpochRow): EpochPayload {
  // Rows closed before settlement v2 stored { address, amountUcld } leaves (all lanes summed).
  const raw = JSON.parse(r.leaves_json ?? "[]") as (EpochLeaf | { address: string; amountUcld: number })[];
  const mainnet = isMainnet();
  const leaves: EpochLeaf[] = raw
    .map((l) => ("account" in l ? l : { account: l.address, laneAUcld: l.amountUcld, laneBUcld: 0 }))
    .map((l) => (mainnet ? { ...l, refundUcld: l.refundUcld ?? "0" } : l));
  return {
    epoch: r.id,
    root: r.root ?? rootOf(r.id, leaves, mainnet),
    feesBurnedUcld: r.fees_burned_ucld ?? 0,
    totalLaneAUcld: r.mint_a_ucld ?? 0,
    totalLaneBUcld: r.mint_b_ucld ?? 0,
    treasuryUcld: r.treasury_ucld ?? 0,
    ...(mainnet && { totalRefundUcld: String(leaves.reduce((s, l) => s + Number(l.refundUcld), 0)) }),
    leaves,
    status: r.status,
  };
}

/**
 * Close every ended epoch that has pending A/B/treasury entries — as soon as it has ended; lane B
 * vests on-chain, so nothing waits for vests_at. Leaves are { account, laneA, laneB } per address,
 * the treasury lane is an epoch amount, and the root is computed here (the keeper re-verifies it).
 * The entries move to "posted". A vetoed epoch (markEpochVetoed) is closed again under the same id
 * from its remaining pending entries, so the keeper can re-post it; any other closed epoch is skipped.
 * Mainnet: the epoch's requested refunds (refunds.service.ts) join their accounts' leaves as `refund` (a refund-only
 * leaf is fine), an epoch with only refunds closes too, and the refunds move to "posted" with the entries.
 */
export async function closeEpochs(now = Date.now()): Promise<EpochPayload[]> {
  const db = getD1();
  const mainnet = isMainnet();
  const current = epochOf(now);
  const candidates = await db
    .prepare(
      "SELECT DISTINCT epoch FROM reward_entries WHERE status = 'pending' AND lane IN ('A','B','treasury') AND epoch < ? ORDER BY epoch",
    )
    .bind(current)
    .all<{ epoch: number }>();
  const epochIds = (candidates.results ?? []).map((r) => r.epoch);
  if (mainnet) {
    for (const e of await refundEpochs(current)) if (!epochIds.includes(e)) epochIds.push(e);
    epochIds.sort((a, b) => a - b);
  }

  const closed: EpochPayload[] = [];
  for (const epoch of epochIds) {
    const exists = await db.prepare("SELECT status, vetoed_root FROM epochs WHERE id = ?").bind(epoch).first<{ status: string; vetoed_root: string | null }>();
    if (exists && exists.status !== "vetoed") {
      // An epoch is posted once, unless vetoed. Entries that committed after it closed (boundary
      // race) move to the open epoch instead of staying pending forever.
      await db
        .prepare("UPDATE reward_entries SET epoch = ? WHERE epoch = ? AND status = 'pending' AND lane IN ('A','B','treasury')")
        .bind(current, epoch)
        .run();
      if (mainnet) await moveLateRefundsStatement(epoch, current).run();
      continue;
    }

    // Freeze the entry set before reading it (#212): a heartbeat that started before the boundary can still insert into
    // this epoch mid-close. The leaves, totals, fee burn and posting all read entries up to this rowid; later ones stay
    // pending and move to the open epoch on the next pass (above).
    const upTo = (await db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM reward_entries").first<{ m: number }>())?.m ?? 0;

    // Lane B over the epoch's budget (never above the chain allowance) is scaled pro rata before anything is summed;
    // protocol work gets what is left.
    // Mainnet: an epoch without lane-B entries (paid or protocol) needs no budget, so a refund-only or hosting-only epoch
    // still closes while the chain's allowance cannot be read.
    const needsBudget =
      !mainnet ||
      !!(await db.prepare("SELECT 1 AS x FROM reward_entries WHERE epoch = ? AND lane = 'B' AND status = 'pending' LIMIT 1").bind(epoch).first());
    if (needsBudget) {
      const budget = await laneBBudget(epoch);
      await fitLaneB(epoch, budget, upTo);
      await fitProtocolB(epoch, budget, getEnv().CLUSTER_N_MIN, getEnv().CLUSTER_S_CAP, getEnv().PROTOCOL_B_MAX_SHARE, upTo);
    }
    const pending = "epoch = ?1 AND status = 'pending' AND rowid <= ?2";
    const leafRows = await db
      .prepare(
        "SELECT address, SUM(CASE WHEN lane = 'A' THEN amount_ucld ELSE 0 END) AS a, SUM(CASE WHEN lane = 'B' THEN amount_ucld ELSE 0 END) AS b " +
          `FROM reward_entries WHERE ${pending} AND lane IN ('A','B') GROUP BY address ORDER BY address`,
      )
      .bind(epoch, upTo)
      .all<{ address: string; a: number; b: number }>();
    // Fees burned = verified jobs' prices + hosting charges (deployment_bills) in this epoch.
    const inEpoch = `(SELECT DISTINCT job_id FROM reward_entries WHERE ${pending} AND lane IN ('A','B','treasury'))`;
    const totals = await db
      .prepare(
        `SELECT COALESCE((SELECT SUM(price_ucld) FROM work_jobs WHERE id IN ${inEpoch}), 0) + ` +
          `COALESCE((SELECT SUM(fee_ucld) FROM deployment_bills WHERE id IN ${inEpoch}), 0) AS fees, ` +
          `COALESCE((SELECT SUM(amount_ucld) FROM reward_entries WHERE ${pending} AND lane = 'treasury'), 0) AS treasury`,
      )
      .bind(epoch, upTo)
      .first<{ fees: number; treasury: number }>();

    const leaves: EpochLeaf[] = (leafRows.results ?? []).map((r) => ({ account: r.address, laneAUcld: r.a, laneBUcld: r.b }));
    let totalRefund = 0;
    let read: EpochRefunds | null = null;
    if (mainnet) {
      // Each account's refunds of the epoch go into its leaf; an account with no reward entries gets a refund-only leaf.
      read = await epochRefunds(epoch);
      const refunds = new Map(read.byAccount);
      for (const leaf of leaves) {
        const refund = refunds.get(leaf.account.toLowerCase()) ?? 0;
        refunds.delete(leaf.account.toLowerCase());
        leaf.refundUcld = String(refund);
        totalRefund += refund;
      }
      for (const [account, refund] of refunds) {
        leaves.push({ account, laneAUcld: 0, laneBUcld: 0, refundUcld: String(refund) });
        totalRefund += refund;
      }
      leaves.sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
    }
    const out: EpochPayload = {
      epoch,
      root: rootOf(epoch, leaves, mainnet),
      feesBurnedUcld: totals?.fees ?? 0,
      totalLaneAUcld: leaves.reduce((s, l) => s + l.laneAUcld, 0),
      totalLaneBUcld: leaves.reduce((s, l) => s + l.laneBUcld, 0),
      treasuryUcld: totals?.treasury ?? 0,
      ...(mainnet && { totalRefundUcld: String(totalRefund) }),
      leaves,
      status: "closed",
    };
    // A vetoed epoch stays parked until an operator's claw or reverse changes its root (D3): re-closing it unchanged
    // would only have the keeper refuse to re-post the root the guardian rejected, every pass.
    if (exists?.vetoed_root && exists.vetoed_root.toLowerCase() === out.root.toLowerCase()) {
      log.api.warn(`[ledger] epoch ${epoch}: vetoed and unchanged (root ${out.root}) — parked until an entry is clawed or reversed`);
      continue;
    }
    const cols = [now, out.feesBurnedUcld, out.totalLaneAUcld, out.totalLaneBUcld, out.treasuryUcld, JSON.stringify(leaves), out.root];
    // The frozen entries are posted only if this batch wrote the epoch row (a concurrent re-close of a vetoed epoch can't).
    const ours = "EXISTS (SELECT 1 FROM epochs WHERE id = ? AND status = 'closed' AND root = ? AND closed_at = ?)";
    if (read) {
      // Mainnet: the epoch row is written only while its refunds are exactly the ones in these leaves (a cancel or a
      // request that committed since the read makes the whole close a no-op, retried next pass); the entries and the
      // refunds are posted only if that row was written by this batch.
      const guard = unchangedSince(epoch, read);
      await db.batch([
        exists
          ? db
              .prepare(
                "UPDATE epochs SET closed_at = ?, fees_burned_ucld = ?, mint_a_ucld = ?, mint_b_ucld = ?, treasury_ucld = ?, leaves_json = ?, " +
                  `root = ?, tx_hash = NULL, status = 'closed' WHERE id = ? AND status = 'vetoed' AND ${guard.sql}`,
              )
              .bind(...cols, epoch, ...guard.params)
          : db
              .prepare(
                "INSERT INTO epochs (closed_at, fees_burned_ucld, mint_a_ucld, mint_b_ucld, treasury_ucld, leaves_json, root, id, status) " +
                  `SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'closed' WHERE ${guard.sql}`,
              )
              .bind(...cols, epoch, ...guard.params),
        db
          .prepare(`UPDATE reward_entries SET status = 'posted' WHERE epoch = ? AND status = 'pending' AND lane IN ('A','B','treasury') AND rowid <= ? AND ${ours}`)
          .bind(epoch, upTo, epoch, out.root, now),
        postRefundsStatement(epoch, out.root, now),
      ]);
      const written = await db.prepare("SELECT root, closed_at FROM epochs WHERE id = ? AND status = 'closed'").bind(epoch).first<{ root: string; closed_at: number }>();
      if (written?.root !== out.root || written.closed_at !== now) {
        log.api.warn(`[ledger] epoch ${epoch}: its refunds changed during the close (a cancel or a late request); closing it again next pass`);
        continue;
      }
      closed.push(out);
      continue;
    }
    await db.batch([
      exists
        ? db
            .prepare(
              "UPDATE epochs SET closed_at = ?, fees_burned_ucld = ?, mint_a_ucld = ?, mint_b_ucld = ?, treasury_ucld = ?, leaves_json = ?, " +
                "root = ?, tx_hash = NULL, status = 'closed' WHERE id = ? AND status = 'vetoed'",
            )
            .bind(...cols, epoch)
        : db
            .prepare(
              "INSERT INTO epochs (closed_at, fees_burned_ucld, mint_a_ucld, mint_b_ucld, treasury_ucld, leaves_json, root, id, status) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'closed')",
            )
            .bind(...cols, epoch),
      db
        .prepare(`UPDATE reward_entries SET status = 'posted' WHERE epoch = ? AND status = 'pending' AND lane IN ('A','B','treasury') AND rowid <= ? AND ${ours}`)
        .bind(epoch, upTo, epoch, out.root, now),
    ]);
    const written = await db.prepare("SELECT root, closed_at FROM epochs WHERE id = ? AND status = 'closed'").bind(epoch).first<{ root: string; closed_at: number }>();
    if (written?.root !== out.root || written.closed_at !== now) {
      log.api.warn(`[ledger] epoch ${epoch}: closed concurrently by another pass; skipped here`);
      continue;
    }
    closed.push(out);
  }
  return closed;
}

/** One job (or hosting bill) in an epoch: what was paid and what was minted for it, by lane. */
export interface EpochJob {
  jobId: string;
  workType: string;
  provider: string | null;
  feeUcld: number | null;
  laneAUcld: number;
  laneBUcld: number;
  treasuryUcld: number;
}

/**
 * Every job and hosting bill in epoch `id` (public: the epoch's Merkle leaves are on-chain anyway), counted exactly as
 * closeEpochs counted them: once closed, the entries it posted (late ones wait for the open epoch); while open or
 * vetoed, the pending ones (epoch null). So anyone can recompute the leaves and the fees burned. Page by `after`
 * (a jobId), `limit` ≤ 500. Verifier points are not epoch entries and are not listed.
 */
export async function epochJobs(
  id: number,
  opts: { after?: string; limit?: number } = {},
): Promise<{ epoch: EpochPayload | null; jobs: EpochJob[]; next: string | null }> {
  const db = getD1();
  const row = await db.prepare("SELECT * FROM epochs WHERE id = ?").bind(id).first<EpochRow>();
  const closed = !!row && row.status !== "vetoed";
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  const res = await db
    .prepare(
      "SELECT e.job_id AS jobId, MIN(e.work_type) AS workType, " +
        "MAX(CASE WHEN e.lane IN ('A','B') THEN e.address END) AS provider, " +
        "SUM(CASE WHEN e.lane = 'A' THEN e.amount_ucld ELSE 0 END) AS a, SUM(CASE WHEN e.lane = 'B' THEN e.amount_ucld ELSE 0 END) AS b, " +
        "SUM(CASE WHEN e.lane = 'treasury' THEN e.amount_ucld ELSE 0 END) AS t, " +
        "COALESCE((SELECT price_ucld FROM work_jobs WHERE id = e.job_id), (SELECT fee_ucld FROM deployment_bills WHERE id = e.job_id)) AS fee " +
        `FROM reward_entries e WHERE e.epoch = ? AND e.lane IN ('A','B','treasury') AND e.status IN ${closed ? "('posted','settled')" : "('pending')"} ` +
        "AND e.job_id > ? " +
        "GROUP BY e.job_id ORDER BY e.job_id LIMIT ?",
    )
    .bind(id, opts.after ?? "", limit + 1)
    .all<{ jobId: string; workType: string; provider: string | null; a: number; b: number; t: number; fee: number | null }>();
  const rows = res.results ?? [];
  const page = rows.slice(0, limit);
  return {
    epoch: closed ? toPayload(row!) : null,
    jobs: page.map((r) => ({
      jobId: r.jobId, workType: r.workType, provider: r.provider, feeUcld: r.fee,
      laneAUcld: r.a, laneBUcld: r.b, treasuryUcld: r.t,
    })),
    next: rows.length > limit ? page[page.length - 1].jobId : null,
  };
}

/** One closed/posted/settled epoch with its leaves (public: GET /v1/epochs/{id}); null while open, vetoed or unknown. */
export async function getEpochPayload(id: number): Promise<EpochPayload | null> {
  // Vetoed: its root and fees were cleared and it will close again — nothing to publish (epochJobs treats it as open).
  // Open epochs are not published either: only closed/posted/settled rows carry a final root.
  const row = await getD1()
    .prepare("SELECT * FROM epochs WHERE id = ? AND status IN ('closed','posted','settled')")
    .bind(id)
    .first<EpochRow>();
  return row ? toPayload(row) : null;
}

/** Epochs by status, oldest first — lets a stateless keeper re-read what it has to post or finalize. */
export async function listEpochs(status: "closed" | "posted" | "settled" | "vetoed"): Promise<EpochPayload[]> {
  const rows = await getD1().prepare("SELECT * FROM epochs WHERE status = ? ORDER BY id").bind(status).all<EpochRow>();
  return (rows.results ?? []).map(toPayload);
}

/** When the most recent epoch was finalized on-chain (ms), or null. */
export async function lastSettledEpochAt(): Promise<number | null> {
  const row = await getD1().prepare("SELECT MAX(settled_at) AS at FROM epochs WHERE status = 'settled'").first<{ at: number | null }>();
  return row?.at ?? null;
}

export type EpochUpdate = { ok: true } | { ok: false; code: "not_found" | "conflict"; message: string };

/** The keeper posted `root` on-chain; it must be the root this API computed at close. */
export async function markEpochPosted(id: number, root: string, txHash: string): Promise<EpochUpdate> {
  const db = getD1();
  const row = await db.prepare("SELECT status, root FROM epochs WHERE id = ?").bind(id).first<{ status: string; root: string | null }>();
  if (!row) return { ok: false, code: "not_found", message: `epoch ${id} is not closed` };
  if (row.status !== "closed") return { ok: false, code: "conflict", message: `epoch ${id} is already ${row.status}` };
  if (row.root && row.root.toLowerCase() !== root.toLowerCase()) {
    return { ok: false, code: "conflict", message: `root ${root} differs from the root computed at close (${row.root})` };
  }
  await db.prepare("UPDATE epochs SET root = ?, tx_hash = ?, status = 'posted' WHERE id = ?").bind(root, txHash, id).run();
  return { ok: true };
}

export async function markEpochSettled(id: number, txHash: string, now = Date.now()): Promise<EpochUpdate> {
  const db = getD1();
  const row = await db.prepare("SELECT status FROM epochs WHERE id = ?").bind(id).first<{ status: string }>();
  if (!row) return { ok: false, code: "not_found", message: `epoch ${id} is not closed` };
  if (row.status === "settled") return { ok: true };
  if (row.status !== "posted") return { ok: false, code: "conflict", message: `epoch ${id} must be posted first` };
  await db.batch([
    db.prepare("UPDATE epochs SET tx_hash = ?, settled_at = ?, status = 'settled' WHERE id = ?").bind(txHash, now, id),
    db
      .prepare("UPDATE reward_entries SET status = 'settled' WHERE epoch = ? AND status = 'posted' AND lane IN ('A','B','treasury')")
      .bind(id),
    ...(isMainnet() ? [refundStatusStatement(id, "posted", "settled")] : []),
  ]);
  return { ok: true };
}

/**
 * The epoch's root was vetoed on-chain: reopen it. Its posted A/B/treasury entries go back to
 * pending and its fees_burned/root are cleared; the next closeEpochs closes it again under the
 * same id (after an operator claws whatever caused the veto). A settled epoch cannot be vetoed.
 */
export async function markEpochVetoed(
  id: number,
  opts: { txHash?: string; reason?: string } = {},
): Promise<{ ok: true; entriesReopened: number } | { ok: false; code: "not_found" | "conflict"; message: string }> {
  const db = getD1();
  const row = await db.prepare("SELECT status FROM epochs WHERE id = ?").bind(id).first<{ status: string }>();
  if (!row) return { ok: false, code: "not_found", message: `epoch ${id} is not closed` };
  if (row.status === "vetoed") return { ok: true, entriesReopened: 0 };
  if (row.status === "settled") return { ok: false, code: "conflict", message: `epoch ${id} is already settled` };
  const [, reopened] = await db.batch([
    db
      // vetoed_root: the next close is parked while it would rebuild this same root (closeEpochs).
      .prepare("UPDATE epochs SET status = 'vetoed', vetoed_root = root, root = NULL, fees_burned_ucld = NULL, tx_hash = COALESCE(?, tx_hash) WHERE id = ? AND status IN ('closed','posted')")
      .bind(opts.txHash ?? null, id),
    db
      .prepare("UPDATE reward_entries SET status = 'pending' WHERE epoch = ? AND status = 'posted' AND lane IN ('A','B','treasury')")
      .bind(id),
    // Mainnet: its refunds are requested again and rejoin the re-close (the credits stay debited meanwhile).
    ...(isMainnet() ? [refundStatusStatement(id, "posted", "requested")] : []),
  ]);
  const entriesReopened = reopened?.meta?.changes ?? 0;
  log.api.warn(
    `[ledger] epoch ${id} vetoed${opts.txHash ? ` (tx ${opts.txHash})` : ""}${opts.reason ? `: ${opts.reason}` : ""} — ` +
      `${entriesReopened} entries back to pending`,
  );
  return { ok: true, entriesReopened };
}

/**
 * Claw one reward entry of an epoch (status 'clawed'): it is left out of the epoch's next close,
 * of /network mintedUcld and of /nodes/mine earnedUcld. Only a pending entry can be clawed — a
 * posted or settled one is already on-chain (veto its epoch first).
 */
export async function clawEntry(epoch: number, entryId: string): Promise<EpochUpdate> {
  const db = getD1();
  const row = await db
    .prepare("SELECT status, lane, address, amount_ucld FROM reward_entries WHERE id = ? AND epoch = ?")
    .bind(entryId, epoch)
    .first<{ status: string; lane: Lane; address: string; amount_ucld: number }>();
  if (!row) return { ok: false, code: "not_found", message: `entry ${entryId} not found in epoch ${epoch}` };
  if (row.status === "clawed") return { ok: true };
  if (row.lane === "treasury") {
    // The fee stays burned, so clawing the treasury share would break the contract's treasury ≥ 3% bound.
    return { ok: false, code: "conflict", message: "treasury entries cannot be clawed; claw the provider's entries instead" };
  }
  if (row.status !== "pending") {
    return { ok: false, code: "conflict", message: `entry is ${row.status}; only pending entries can be clawed (veto the epoch first)` };
  }
  const r = await db.prepare("UPDATE reward_entries SET status = 'clawed' WHERE id = ? AND status = 'pending'").bind(entryId).run();
  if ((r.meta?.changes ?? 0) === 0) return { ok: false, code: "conflict", message: "entry changed — retry" };
  log.api.warn(`[ledger] epoch ${epoch}: clawed entry ${entryId} (lane ${row.lane}, ${row.amount_ucld} µCLD to ${row.address})`);
  return { ok: true };
}

/**
 * Undo the claw of failed sampled check `jobId` (a false positive, e.g. an honest node on a buggy agent, or a leaked
 * fleet token), in one batch: every entry it covers (reward_claws) that no other claw covers and that is still in an
 * epoch after the open one goes back to pending; its claw rows are dropped; the job reads sample_check = 'reversed'.
 * Entries another failed check still covers stay clawed; so do entries of the open epoch or earlier (the open one may
 * close at any moment, closed or posted ones are on their way on-chain) and entries clawed another way (an operator's
 * claw after a veto has no claw row). Lifting the node's suspension is a separate step
 * (DELETE /v1/admin/nodes/{address}/suspend). Returns the entries restored; a second call restores none.
 */
export async function reverseSampleClaw(jobId: string, now = Date.now()): Promise<number | null> {
  const db = getD1();
  // Only a job whose sampled check failed (or was already reversed: a repeat call restores nothing) has a claw.
  const job = await db
    .prepare("SELECT 1 AS x FROM work_jobs WHERE id = ? AND sample_check IN ('failed','reversed')")
    .bind(jobId)
    .first<{ x: number }>();
  if (!job) return null;
  const [restored] = await db.batch([
    db
      .prepare(
        "UPDATE reward_entries SET status = 'pending' WHERE status = 'clawed' AND epoch > ? " +
          "AND id IN (SELECT entry_id FROM reward_claws WHERE job_id = ?) " +
          "AND NOT EXISTS (SELECT 1 FROM reward_claws c WHERE c.entry_id = reward_entries.id AND c.job_id <> ?)",
      )
      .bind(epochOf(now), jobId, jobId),
    db.prepare("DELETE FROM reward_claws WHERE job_id = ?").bind(jobId),
    db.prepare("UPDATE work_jobs SET sample_check = 'reversed' WHERE id = ? AND sample_check = 'failed'").bind(jobId),
  ]);
  const count = restored?.meta?.changes ?? 0;
  log.api.warn(`[ledger] sampled-check claw of job ${jobId} reversed: ${count} entries back to pending`);
  return count;
}
