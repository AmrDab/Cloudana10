/**
 * Monthly hosting spend caps (docs/SPEND_CAPS.md).
 *
 * An owner may set one cap in µCLD per UTC calendar month. Month-to-date spend is what hosting has already charged
 * this month (deployment_bills by owner since the first of the month, 00:00 UTC) plus what is held right now for the
 * owner's live deployments. A new hold that would take that past the cap is refused:
 *
 *   - creating a deployment (deployments.service createDeployment) and starting a stopped one again
 *     (deployment-duties.service startAgain) answer 422 with the cap in the message;
 *   - the hourly re-hold (deployment-duties.service bill, N4) ends the deployment as "monthly spend cap reached",
 *     exactly as an owner who runs out of credits: the hour just served is billed, nothing more is held.
 *
 * The cap is a soft ceiling: two creates racing each other can both pass the check, and a re-queue top-up does not
 * check it. Either overshoot is at most one hour per deployment, and the next hourly re-hold ends it.
 * Compute jobs are not counted: each job already carries its own price ceiling (maxPriceUcld).
 */
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";

export interface SpendCap {
  monthlyCapUcld: number;
  updatedAt: number;
}

export interface SpendStatus {
  cap: SpendCap | null;
  /** Charged this UTC month plus held right now. */
  monthToDateUcld: number;
  monthStartedAt: number;
}

/** 00:00 UTC on the first day of the month that `now` falls in. */
export function monthStart(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export async function getSpendCap(owner: string): Promise<SpendCap | null> {
  const row = await getD1()
    .prepare("SELECT monthly_cap_ucld, updated_at FROM spend_caps WHERE owner = ?")
    .bind(normalizeAddress(owner))
    .first<{ monthly_cap_ucld: number; updated_at: number }>();
  return row ? { monthlyCapUcld: row.monthly_cap_ucld, updatedAt: row.updated_at } : null;
}

export async function setSpendCap(owner: string, monthlyCapUcld: number, now = Date.now()): Promise<SpendCap> {
  await getD1()
    .prepare(
      "INSERT INTO spend_caps (owner, monthly_cap_ucld, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(owner) DO UPDATE SET monthly_cap_ucld = excluded.monthly_cap_ucld, updated_at = excluded.updated_at",
    )
    .bind(normalizeAddress(owner), monthlyCapUcld, now)
    .run();
  return { monthlyCapUcld, updatedAt: now };
}

/** True when a cap was removed. */
export async function clearSpendCap(owner: string): Promise<boolean> {
  const r = await getD1().prepare("DELETE FROM spend_caps WHERE owner = ?").bind(normalizeAddress(owner)).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Hosting charged since the start of this UTC month plus what is held now for the owner's deployments. */
export async function monthToDateUcld(owner: string, now = Date.now()): Promise<number> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const [billed, held] = await Promise.all([
    db
      .prepare("SELECT COALESCE(SUM(fee_ucld), 0) AS s FROM deployment_bills WHERE owner = ? AND billed_at >= ?")
      .bind(who, monthStart(now))
      .first<{ s: number }>(),
    db
      .prepare("SELECT COALESCE(SUM(held_ucld), 0) AS s FROM deployments WHERE owner = ? AND held_ucld > 0")
      .bind(who)
      .first<{ s: number }>(),
  ]);
  return Number(billed?.s ?? 0) + Number(held?.s ?? 0);
}

export async function spendStatus(owner: string, now = Date.now()): Promise<SpendStatus> {
  const [cap, mtd] = await Promise.all([getSpendCap(owner), monthToDateUcld(owner, now)]);
  return { cap, monthToDateUcld: mtd, monthStartedAt: monthStart(now) };
}

/**
 * Null when holding `addingUcld` more keeps the owner within their monthly cap (or they have none); otherwise the
 * reason, for the owner.
 */
export async function spendCapRefusal(owner: string, addingUcld: number, now = Date.now()): Promise<string | null> {
  const cap = await getSpendCap(owner);
  if (!cap) return null;
  const mtd = await monthToDateUcld(owner, now);
  if (mtd + addingUcld <= cap.monthlyCapUcld) return null;
  return (
    `Monthly spend cap reached: ${mtd} µCLD spent or held this month, ${addingUcld} µCLD more would pass your cap of ` +
    `${cap.monthlyCapUcld} µCLD (raise or remove it with PUT or DELETE /v1/account/spend-cap)`
  );
}
