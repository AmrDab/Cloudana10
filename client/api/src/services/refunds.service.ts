/**
 * Refunds of unspent escrow on mainnet (owner decision M0.4, docs/MAINNET_CONTRACTS.md "Escrow and refunds").
 *
 * A user asks for part of their credits back (POST /v1/payments/refunds). The amount leaves their spendable credits at
 * once (so it cannot also be spent) and is booked into the open epoch; when that epoch closes, closeEpochs puts the
 * user's refunds of the epoch into their leaf as `refund` and the epoch's `totalRefund`, and the keeper posts it. The
 * user claims it through the same claim path as provider pay.
 *
 * Withdrawable credit (`withdrawable`): the smaller of
 *   - the spendable balance (credits minus what was spent, minus what is held for queued or running work, minus refunds
 *     already requested), and
 *   - on-chain deposits credited to the user minus every refund already requested, posted or settled.
 * On mainnet a deposit is the only way credits are made (test credits, DEV_MODE and card top-ups are forced off), so
 * the two agree; the second bound keeps the contract's per-account rule refundedTo <= escrowOf even if they did not.
 * The API does not read escrowOf from the chain: it counts the Deposited logs its watcher credited (processed_tx), each
 * DEPOSIT_CONFIRMATIONS deep, which never exceeds escrowOf (escrow only grows), and every refund it put in a leaf, which
 * is at least refundedTo. A leaf's refund always names the credited user (the `user` of depositFor), never the payer.
 */
import { getD1 } from "../lib/storage.js";
import { epochOf } from "./ledger.service.js";

export type RefundStatus = "requested" | "posted" | "settled";

export interface Refund {
  id: string;
  amountUcld: number;
  epoch: number;
  status: RefundStatus;
  createdAt: number;
}

export interface Withdrawable {
  /** What a refund request may ask for now. */
  withdrawableUcld: number;
  balanceUcld: number;
  heldUcld: number;
  /** On-chain deposits credited to this user (the deposit watcher's records). */
  depositedUcld: number;
  /** Refunds requested, posted or settled so far. */
  refundedUcld: number;
}

// Deposit-watcher rows only (keys `${txHash}:${logIndex}`); amount is CLD, so back to µCLD per row.
const DEPOSITED_SQL =
  "SELECT COALESCE(SUM(CAST(ROUND(amount * 1000000) AS INTEGER)), 0) FROM processed_tx WHERE sender = ?2 AND instr(tx_hash, ':') > 0";
const REFUNDED_SQL = "SELECT COALESCE(SUM(amount_ucld), 0) FROM escrow_refunds WHERE address = ?2";

export async function withdrawable(address: string): Promise<Withdrawable> {
  const key = address.toLowerCase();
  const row = await getD1()
    .prepare(
      `SELECT COALESCE((SELECT balance_ucld FROM balances WHERE address = ?1), 0) AS balance, ` +
        `COALESCE((SELECT held_ucld FROM balances WHERE address = ?1), 0) AS held, (${DEPOSITED_SQL}) AS deposited, (${REFUNDED_SQL}) AS refunded`,
    )
    .bind(key, key)
    .first<{ balance: number; held: number; deposited: number; refunded: number }>();
  const balanceUcld = row?.balance ?? 0;
  const depositedUcld = row?.deposited ?? 0;
  const refundedUcld = row?.refunded ?? 0;
  return {
    withdrawableUcld: Math.max(0, Math.min(balanceUcld, depositedUcld - refundedUcld)),
    balanceUcld,
    heldUcld: row?.held ?? 0,
    depositedUcld,
    refundedUcld,
  };
}

export type RefundResult = { ok: true; refund: Refund; balanceUcld: number } | { ok: false; code: "unprocessable"; message: string };

/**
 * Request a refund of `amountUcld`: in one transaction the refund row is written only if the amount fits both bounds
 * above, and the credits are debited only if the row was written (with a debit line in the user's history).
 */
export async function requestRefund(address: string, amountUcld: number, now = Date.now()): Promise<RefundResult> {
  const key = address.toLowerCase();
  const db = getD1();
  const id = crypto.randomUUID();
  const iso = new Date(now).toISOString();
  const written = "EXISTS (SELECT 1 FROM escrow_refunds WHERE id = ?)";
  await db.batch([
    db
      .prepare(
        "INSERT INTO escrow_refunds (id, address, amount_ucld, epoch, status, created_at) SELECT ?1, ?2, ?3, ?4, 'requested', ?5 " +
          `WHERE COALESCE((SELECT balance_ucld FROM balances WHERE address = ?2), 0) >= ?3 AND (${DEPOSITED_SQL}) - (${REFUNDED_SQL}) >= ?3`,
      )
      .bind(id, key, amountUcld, epochOf(now), now),
    db.prepare(`UPDATE balances SET balance_ucld = balance_ucld - ?, updated_at = ? WHERE address = ? AND ${written}`).bind(amountUcld, iso, key, id),
    db
      .prepare(
        "INSERT INTO transactions (id, address, type, amount, source, description, timestamp, metadata) " +
          `SELECT ?, ?, 'debit', ?, NULL, ?, ?, ? WHERE ${written}`,
      )
      .bind(
        `tx_refund_${id}`, key, amountUcld / 1_000_000, `Refund of unspent escrow: -${amountUcld / 1_000_000} CLD`, iso,
        JSON.stringify({ refundId: id }), id,
      ),
  ]);
  const refund = await db.prepare("SELECT * FROM escrow_refunds WHERE id = ?").bind(id).first<RefundRow>();
  if (!refund) {
    const w = await withdrawable(key);
    return { ok: false, code: "unprocessable", message: `Refund of ${amountUcld} µCLD is more than your withdrawable credit (${w.withdrawableUcld} µCLD)` };
  }
  return { ok: true, refund: toRefund(refund), balanceUcld: (await withdrawable(key)).balanceUcld };
}

interface RefundRow {
  id: string;
  address: string;
  amount_ucld: number;
  epoch: number;
  status: RefundStatus;
  created_at: number;
}

const toRefund = (r: RefundRow): Refund => ({ id: r.id, amountUcld: r.amount_ucld, epoch: r.epoch, status: r.status, createdAt: r.created_at });

/** The user's refunds, newest first (at most 50). */
export async function listRefunds(address: string): Promise<Refund[]> {
  const rows = await getD1()
    .prepare("SELECT * FROM escrow_refunds WHERE address = ? ORDER BY created_at DESC LIMIT 50")
    .bind(address.toLowerCase())
    .all<RefundRow>();
  return (rows.results ?? []).map(toRefund);
}

// ─── Epoch close (ledger.service closeEpochs, mainnet only) ─────────────────────────────────────────────────────────

/** Epochs before `current` with requested refunds: closeEpochs closes them even when they have no reward entries. */
export async function refundEpochs(current: number): Promise<number[]> {
  const rows = await getD1()
    .prepare("SELECT DISTINCT epoch FROM escrow_refunds WHERE status = 'requested' AND epoch < ? ORDER BY epoch")
    .bind(current)
    .all<{ epoch: number }>();
  return (rows.results ?? []).map((r) => r.epoch);
}

/**
 * Requested refunds of `epoch`, summed per address (lowercase) for the epoch's leaves, and their ids: only those move
 * to "posted" with the close (postRefundsStatement), so a request that commits between this read and the close's batch
 * is never marked posted without being in a leaf (the next close moves it to the open epoch).
 */
export async function epochRefunds(epoch: number): Promise<{ byAccount: Map<string, number>; ids: string[] }> {
  const rows = await getD1()
    .prepare("SELECT id, address, amount_ucld FROM escrow_refunds WHERE epoch = ? AND status = 'requested'")
    .bind(epoch)
    .all<{ id: string; address: string; amount_ucld: number }>();
  const byAccount = new Map<string, number>();
  for (const r of rows.results ?? []) byAccount.set(r.address, (byAccount.get(r.address) ?? 0) + r.amount_ucld);
  return { byAccount, ids: (rows.results ?? []).map((r) => r.id) };
}

/** The close's batch: exactly the refunds put in the epoch's leaves become "posted". */
export function postRefundsStatement(ids: string[]): D1PreparedStatement {
  return getD1()
    .prepare("UPDATE escrow_refunds SET status = 'posted' WHERE status = 'requested' AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids));
}

/** Refunds move with their epoch on settle (posted → settled) and veto (posted → requested). */
export function refundStatusStatement(epoch: number, from: RefundStatus, to: RefundStatus): D1PreparedStatement {
  return getD1().prepare("UPDATE escrow_refunds SET status = ? WHERE epoch = ? AND status = ?").bind(to, epoch, from);
}

/** A refund booked into an epoch that closed before it committed (boundary race) moves to the open epoch. */
export function moveLateRefundsStatement(epoch: number, current: number): D1PreparedStatement {
  return getD1().prepare("UPDATE escrow_refunds SET epoch = ? WHERE epoch = ? AND status = 'requested'").bind(current, epoch);
}
