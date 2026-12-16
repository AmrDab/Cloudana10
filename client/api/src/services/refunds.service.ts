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
 *
 * Bounded work per epoch: a refund is at least MIN_REFUND_UCLD, and a user's requests in one epoch add up in one row
 * (at most one `requested` row per address and epoch), so an epoch has at most one refund row per depositor. A request
 * is booked into the epoch open REFUND_BOOKING_MARGIN_MS from now, so it commits well before that epoch ends and the
 * close (which runs after the end) can take every `requested` row of the epoch without racing a request. The close
 * reads the epoch's requested rows without changing them, and its batch writes the epoch and posts the rows only while
 * they are still exactly what it read (ids and amounts, unchangedSince); otherwise nothing is written and the next
 * close reads again.
 * An operator can cancel a `requested` refund (cancelRefund): the credits come back, and an epoch the guardian vetoed
 * because of that refund closes with a different root.
 */
import { getD1 } from "../lib/storage.js";
import { epochOf } from "./ledger.service.js";

export type RefundStatus = "requested" | "posted" | "settled" | "cancelled";

/** The smallest refund: 0.01 CLD. Each refund is a leaf and a claim; dust would only cost gas and close time. */
export const MIN_REFUND_UCLD = 10_000;
/** A request is booked into the epoch open this far ahead, never into one about to close. */
export const REFUND_BOOKING_MARGIN_MS = 60_000;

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
const REFUNDED_SQL = "SELECT COALESCE(SUM(amount_ucld), 0) FROM escrow_refunds WHERE address = ?2 AND status <> 'cancelled'";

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
 * Request a refund of `amountUcld`, in one transaction: if the amount fits both bounds above, it is added to the user's
 * open row of the epoch (or a new row is written), the credits are debited and a debit line lands in their history.
 * The debit and the history line run only when one of the first two statements took this request (last_request_id).
 */
export async function requestRefund(address: string, amountUcld: number, now = Date.now()): Promise<RefundResult> {
  if (!Number.isSafeInteger(amountUcld) || amountUcld < MIN_REFUND_UCLD) {
    return { ok: false, code: "unprocessable", message: `A refund is at least ${MIN_REFUND_UCLD} µCLD (0.01 CLD)` };
  }
  const key = address.toLowerCase();
  const db = getD1();
  const request = crypto.randomUUID();
  const epoch = epochOf(now + REFUND_BOOKING_MARGIN_MS);
  const iso = new Date(now).toISOString();
  // Never into an epoch that already has a row in epochs (closed, posted, settled or vetoed).
  const fits =
    `COALESCE((SELECT balance_ucld FROM balances WHERE address = ?2), 0) >= ?3 AND (${DEPOSITED_SQL}) - (${REFUNDED_SQL}) >= ?3 ` +
    "AND NOT EXISTS (SELECT 1 FROM epochs WHERE id = ?4)";
  const open = "SELECT id FROM escrow_refunds WHERE address = ?2 AND epoch = ?4 AND status = 'requested'";
  const taken = "EXISTS (SELECT 1 FROM escrow_refunds WHERE last_request_id = ?)";
  await db.batch([
    db
      .prepare(`UPDATE escrow_refunds SET amount_ucld = amount_ucld + ?3, last_request_id = ?1 WHERE id = (${open} ORDER BY created_at LIMIT 1) AND ${fits}`)
      .bind(request, key, amountUcld, epoch),
    db
      .prepare(
        "INSERT INTO escrow_refunds (id, address, amount_ucld, epoch, status, created_at, last_request_id) " +
          `SELECT ?1, ?2, ?3, ?4, 'requested', ?5, ?1 WHERE NOT EXISTS (${open}) AND ${fits}`,
      )
      .bind(request, key, amountUcld, epoch, now),
    db.prepare(`UPDATE balances SET balance_ucld = balance_ucld - ?, updated_at = ? WHERE address = ? AND ${taken}`).bind(amountUcld, iso, key, request),
    db
      .prepare(
        "INSERT INTO transactions (id, address, type, amount, source, description, timestamp, metadata) " +
          `SELECT ?, ?, 'debit', ?, NULL, ?, ?, ? WHERE ${taken}`,
      )
      .bind(
        `tx_refund_${request}`, key, amountUcld / 1_000_000, `Refund of unspent escrow: -${amountUcld / 1_000_000} CLD`, iso,
        JSON.stringify({ request }), request,
      ),
  ]);
  const refund = await db.prepare("SELECT * FROM escrow_refunds WHERE last_request_id = ?").bind(request).first<RefundRow>();
  if (!refund) {
    const w = await withdrawable(key);
    return { ok: false, code: "unprocessable", message: `Refund of ${amountUcld} µCLD is more than your withdrawable credit (${w.withdrawableUcld} µCLD)` };
  }
  return { ok: true, refund: toRefund(refund), balanceUcld: (await withdrawable(key)).balanceUcld };
}

export type CancelResult = { ok: true; refund: Refund } | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * Operator: cancel a `requested` refund (POST /v1/admin/refunds/{id}/cancel), in one transaction: it becomes
 * `cancelled`, its amount goes back to the user's spendable credits, and a credit line lands in their history. A
 * posted or settled refund is on its way on-chain (veto its epoch first: that makes it requested again). Repeating
 * the call changes nothing.
 */
export async function cancelRefund(id: string, now = Date.now()): Promise<CancelResult> {
  const db = getD1();
  const row = await db.prepare("SELECT * FROM escrow_refunds WHERE id = ?").bind(id).first<RefundRow>();
  if (!row) return { ok: false, code: "not_found", message: `no refund ${id}` };
  if (row.status === "cancelled") return { ok: true, refund: toRefund(row) };
  if (row.status !== "requested") {
    return { ok: false, code: "conflict", message: `refund ${id} is ${row.status}; only a requested refund can be cancelled (veto its epoch first)` };
  }
  const token = `cancel:${crypto.randomUUID()}`;
  const iso = new Date(now).toISOString();
  const taken = "EXISTS (SELECT 1 FROM escrow_refunds WHERE last_request_id = ?)";
  await db.batch([
    // The amount read above must still be the row's (a request adding to it in between makes this a no-op: retry), and
    // its epoch must not be closed (a closed, posted or settled epoch gets its late rows moved to the open epoch by the
    // next close, where they can be cancelled). A vetoed epoch's refunds, parked or not, can be cancelled. A close that
    // read this row before the cancel writes nothing (unchangedSince).
    db
      .prepare(
        "UPDATE escrow_refunds SET status = 'cancelled', last_request_id = ? WHERE id = ? AND status = 'requested' AND amount_ucld = ? " +
          "AND NOT EXISTS (SELECT 1 FROM epochs WHERE epochs.id = escrow_refunds.epoch AND epochs.status <> 'vetoed')",
      )
      .bind(token, id, row.amount_ucld),
    db.prepare(`UPDATE balances SET balance_ucld = balance_ucld + ?, updated_at = ? WHERE address = ? AND ${taken}`).bind(row.amount_ucld, iso, row.address, token),
    db
      .prepare(
        "INSERT INTO transactions (id, address, type, amount, source, description, timestamp, metadata) " +
          `SELECT ?, ?, 'credit', ?, NULL, ?, ?, ? WHERE ${taken}`,
      )
      .bind(
        `tx_refund_cancel_${id}`, row.address, row.amount_ucld / 1_000_000,
        `Refund cancelled: +${row.amount_ucld / 1_000_000} CLD back to your credits`, iso, JSON.stringify({ refundId: id }), token,
      ),
  ]);
  const after = await db.prepare("SELECT * FROM escrow_refunds WHERE id = ?").bind(id).first<RefundRow>();
  if (after?.last_request_id !== token) {
    return { ok: false, code: "conflict", message: `refund ${id} changed, or its epoch is closed; retry after the next close` };
  }
  return { ok: true, refund: toRefund(after) };
}

interface RefundRow {
  id: string;
  address: string;
  amount_ucld: number;
  epoch: number;
  status: RefundStatus;
  created_at: number;
  last_request_id: string | null;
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

export interface EpochRefunds {
  /** Per address (lowercase), for the leaves. */
  byAccount: Map<string, number>;
  /** Exactly the rows read: [id, amount_ucld]. */
  rows: Array<[string, number]>;
}

/** The requested refunds of `epoch`, read without changing them (a parked close leaves them cancellable). */
export async function epochRefunds(epoch: number): Promise<EpochRefunds> {
  const res = await getD1()
    .prepare("SELECT id, address, amount_ucld FROM escrow_refunds WHERE epoch = ? AND status = 'requested'")
    .bind(epoch)
    .all<{ id: string; address: string; amount_ucld: number }>();
  const byAccount = new Map<string, number>();
  const rows: Array<[string, number]> = [];
  for (const r of res.results ?? []) {
    byAccount.set(r.address, (byAccount.get(r.address) ?? 0) + r.amount_ucld);
    rows.push([r.id, r.amount_ucld]);
  }
  return { byAccount, rows };
}

/**
 * A SQL condition, with its parameters in order, that holds only while the epoch's requested refunds are exactly
 * `read` (the same ids with the same amounts, none added, none cancelled): the close writes its epoch only under it.
 */
export function unchangedSince(epoch: number, read: EpochRefunds): { sql: string; params: unknown[] } {
  const n = read.rows.length;
  return {
    sql:
      "(SELECT COUNT(*) FROM escrow_refunds WHERE epoch = ? AND status = 'requested') = ? AND " +
      "(SELECT COUNT(*) FROM escrow_refunds r, json_each(?) j WHERE r.epoch = ? AND r.status = 'requested' " +
      "AND r.id = json_extract(j.value, '$[0]') AND r.amount_ucld = json_extract(j.value, '$[1]')) = ?",
    params: [epoch, n, JSON.stringify(read.rows), epoch, n],
  };
}

/**
 * Close: the epoch's requested refunds become posted, only if this close's epoch row was written in the same batch
 * (status closed with this root and closed_at): under unchangedSince those are exactly the rows in its leaves.
 */
export function postRefundsStatement(epoch: number, root: string, closedAt: number): D1PreparedStatement {
  return getD1()
    .prepare(
      "UPDATE escrow_refunds SET status = 'posted' WHERE epoch = ? AND status = 'requested' " +
        "AND EXISTS (SELECT 1 FROM epochs WHERE id = ? AND status = 'closed' AND root = ? AND closed_at = ?)",
    )
    .bind(epoch, epoch, root, closedAt);
}

/** Refunds move with their epoch on settle (posted → settled) and veto (posted → requested); close: postRefundsStatement. */
export function refundStatusStatement(epoch: number, from: RefundStatus, to: RefundStatus): D1PreparedStatement {
  return getD1().prepare("UPDATE escrow_refunds SET status = ? WHERE epoch = ? AND status = ?").bind(to, epoch, from);
}

/** Requested refunds of an epoch that is already closed (and not vetoed) are in no leaf: they move to the open epoch. */
export function moveLateRefundsStatement(epoch: number, current: number): D1PreparedStatement {
  return getD1().prepare("UPDATE escrow_refunds SET epoch = ? WHERE epoch = ? AND status = 'requested'").bind(current, epoch);
}
