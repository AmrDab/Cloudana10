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
 *
 * An API key may carry a cap of its own (api_keys.monthly_cap_ucld). Its month-to-date spend is the same sum over the
 * deployments it created (deployments.created_by_key): their bills this month plus what they hold now. It is checked
 * at the same points, after the account cap, and the hourly re-hold ends the deployment as "API key spend cap reached".
 * The keys one OAuth grant mints (api_keys.grant_id: a refresh replaces the key) are one spend identity: each counts
 * the deployments any of them created, and they share one cap and one set of alerts.
 *
 * Each check that reaches 80 % or 100 % of a cap queues the owner's webhook alert (webhooks.service), at most once per
 * cap and month. A refused hold counts as 100 %.
 */
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { log } from "../lib/logger.js";
import { queueEvent } from "./webhooks.service.js";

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

/**
 * The one definition of month-to-date spend: the bills since 00:00 UTC on the 1st plus what is held now, over the
 * deployments `bills` and `holds` select (by owner, or by the API key that created them).
 */
async function spentThisMonth(bills: string, holds: string, value: string, now: number): Promise<number> {
  const db = getD1();
  const [billed, held] = await Promise.all([
    db.prepare(`SELECT COALESCE(SUM(fee_ucld), 0) AS s FROM deployment_bills WHERE ${bills} AND billed_at >= ?`).bind(value, monthStart(now)).first<{ s: number }>(),
    db.prepare(`SELECT COALESCE(SUM(held_ucld), 0) AS s FROM deployments WHERE ${holds} AND held_ucld > 0`).bind(value).first<{ s: number }>(),
  ]);
  return Number(billed?.s ?? 0) + Number(held?.s ?? 0);
}

/** Hosting charged since the start of this UTC month plus what is held now for the owner's deployments. */
export async function monthToDateUcld(owner: string, now = Date.now()): Promise<number> {
  return spentThisMonth("owner = ?", "owner = ?", normalizeAddress(owner), now);
}

/** The keys that share one spend identity with key `?`: itself, and the other keys of its OAuth grant if it has one. */
const SAME_SPENDER = "SELECT m.id FROM api_keys k JOIN api_keys m ON m.id = k.id OR (k.grant_id IS NOT NULL AND m.grant_id = k.grant_id) WHERE k.id = ?";

/** The same sum over the deployments one API key created (with an OAuth key: any key of its grant). */
export async function keyMonthToDateUcld(keyId: string, now = Date.now()): Promise<number> {
  const mine = `created_by_key IN (${SAME_SPENDER})`;
  return spentThisMonth(`deployment_id IN (SELECT id FROM deployments WHERE ${mine})`, mine, keyId, now);
}

/** keyMonthToDateUcld for each of the owner's keys at once (the key list), keyed by key id; a key with no spend is absent. */
export async function keysMonthToDate(owner: string, now = Date.now()): Promise<Map<string, number>> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const [billed, held] = await Promise.all([
    db
      .prepare(
        "SELECT d.created_by_key AS k, SUM(b.fee_ucld) AS s FROM deployment_bills b JOIN deployments d ON d.id = b.deployment_id " +
          "WHERE b.owner = ? AND b.billed_at >= ? AND d.created_by_key IS NOT NULL GROUP BY d.created_by_key",
      )
      .bind(who, monthStart(now))
      .all<{ k: string; s: number }>(),
    db
      .prepare("SELECT created_by_key AS k, SUM(held_ucld) AS s FROM deployments WHERE owner = ? AND held_ucld > 0 AND created_by_key IS NOT NULL GROUP BY created_by_key")
      .bind(who)
      .all<{ k: string; s: number }>(),
  ]);
  const byKey = new Map<string, number>();
  for (const r of [...(billed.results ?? []), ...(held.results ?? [])]) byKey.set(r.k, (byKey.get(r.k) ?? 0) + Number(r.s));
  // The keys of one OAuth grant are one spender: each shows the grant's total.
  const grants = await db.prepare("SELECT id, grant_id FROM api_keys WHERE owner = ? AND grant_id IS NOT NULL").bind(who).all<{ id: string; grant_id: string }>();
  const byGrant = new Map<string, number>();
  for (const k of grants.results ?? []) byGrant.set(k.grant_id, (byGrant.get(k.grant_id) ?? 0) + (byKey.get(k.id) ?? 0));
  const out = new Map(byKey);
  for (const k of grants.results ?? []) {
    const total = byGrant.get(k.grant_id) ?? 0;
    if (total) out.set(k.id, total);
    else out.delete(k.id);
  }
  return out;
}

export interface Charge {
  kind: "hosting" | "job";
  id: string;
  deploymentId?: string;
  jobId?: string;
  /** The deployment's name, or the job's work type. */
  name: string;
  amountUcld: number;
  at: string;
  /** The API key that created the deployment; null for a wallet session (jobs do not record a key). */
  apiKeyId: string | null;
}

/**
 * The owner's charges, newest first: each hosting bill (the deployment_bills rows month-to-date spend sums) and each
 * compute job whose fee was captured (work_jobs.fee_captured_at, set in the same batch as the capture). Holds are not
 * charges and are not listed.
 */
export async function listCharges(owner: string, limit: number, offset: number): Promise<{ charges: Charge[]; total: number }> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const [rows, count] = await Promise.all([
    db
      .prepare(
        "SELECT 'hosting' AS kind, b.id AS id, b.deployment_id AS ref, d.name AS name, b.fee_ucld AS amount, b.billed_at AS at, d.created_by_key AS key_id " +
          "FROM deployment_bills b LEFT JOIN deployments d ON d.id = b.deployment_id WHERE b.owner = ?1 " +
          "UNION ALL SELECT 'job', id, id, work_type, price_ucld, fee_captured_at, NULL FROM work_jobs WHERE owner = ?1 AND fee_captured_at IS NOT NULL " +
          "ORDER BY at DESC, id DESC LIMIT ?2 OFFSET ?3",
      )
      .bind(who, limit, offset)
      .all<{ kind: "hosting" | "job"; id: string; ref: string; name: string | null; amount: number; at: number; key_id: string | null }>(),
    db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM deployment_bills WHERE owner = ?1) + " +
          "(SELECT COUNT(*) FROM work_jobs WHERE owner = ?1 AND fee_captured_at IS NOT NULL) AS n",
      )
      .bind(who)
      .first<{ n: number }>(),
  ]);
  const charges = (rows.results ?? []).map((r) => ({
    kind: r.kind,
    id: r.id,
    ...(r.kind === "hosting" ? { deploymentId: r.ref } : { jobId: r.ref }),
    name: r.name ?? "",
    amountUcld: Number(r.amount),
    at: new Date(Number(r.at)).toISOString(),
    apiKeyId: r.key_id ?? null,
  }));
  return { charges, total: Number(count?.n ?? 0) };
}

export async function spendStatus(owner: string, now = Date.now()): Promise<SpendStatus> {
  const [cap, mtd] = await Promise.all([getSpendCap(owner), monthToDateUcld(owner, now)]);
  return { cap, monthToDateUcld: mtd, monthStartedAt: monthStart(now) };
}

/**
 * Null when holding `addingUcld` more keeps the owner within their monthly cap (or they have none); otherwise the
 * reason, for the owner. Queues the 80 % / 100 % alert when this check reaches it (not for a quote: `alert` false).
 */
export async function spendCapRefusal(owner: string, addingUcld: number, now = Date.now(), alert = true): Promise<string | null> {
  const cap = await getSpendCap(owner);
  if (!cap) return null;
  const mtd = await monthToDateUcld(owner, now);
  const refused = mtd + addingUcld > cap.monthlyCapUcld;
  if (alert) await alertCap(normalizeAddress(owner), "spend_cap", null, cap.monthlyCapUcld, mtd, addingUcld, refused, now);
  if (!refused) return null;
  return (
    `Monthly spend cap reached: ${mtd} µCLD spent or held this month, ${addingUcld} µCLD more would pass your cap of ` +
    `${cap.monthlyCapUcld} µCLD (raise or remove it with PUT or DELETE /v1/account/spend-cap)`
  );
}

/**
 * The same check for the cap of the API key that created a deployment (`keyId` null: a wallet created it, nothing to
 * check). A revoked key's cap still holds for the deployments it created.
 */
export async function keyCapRefusal(keyId: string | null | undefined, addingUcld: number, now = Date.now(), alert = true): Promise<string | null> {
  if (!keyId) return null;
  const key = await getKeyCap(keyId);
  if (!key) return null;
  const cap = key.monthlyCapUcld;
  const mtd = await keyMonthToDateUcld(keyId, now);
  const refused = mtd + addingUcld > cap;
  if (alert) await alertCap(key.owner, "key_cap", keyId, cap, mtd, addingUcld, refused, now, key.spender);
  if (!refused) return null;
  return (
    `API key spend cap reached: the deployments key ${keyId} created spent or hold ${mtd} µCLD this month, ${addingUcld} µCLD ` +
    `more would pass its cap of ${cap} µCLD (the owner's wallet raises or removes it with PUT or DELETE /v1/keys/${keyId}/cap)`
  );
}

/** A key's monthly cap, its owner and its spend identity (its OAuth grant, else itself); null when the key has no cap. */
export async function getKeyCap(keyId: string): Promise<{ owner: string; monthlyCapUcld: number; spender: string } | null> {
  const key = await getD1()
    .prepare("SELECT owner, monthly_cap_ucld, COALESCE(grant_id, id) AS spender FROM api_keys WHERE id = ?")
    .bind(keyId)
    .first<{ owner: string; monthly_cap_ucld: number | null; spender: string }>();
  return key && key.monthly_cap_ucld !== null && key.monthly_cap_ucld !== undefined ? { owner: key.owner, monthlyCapUcld: key.monthly_cap_ucld, spender: key.spender } : null;
}

/**
 * A capped key may start again only deployments it created: the spend of a start counts to the creator, so starting
 * someone else's would spend outside the calling key's cap. Null when allowed (a wallet, an uncapped key, its own
 * deployment, or no such deployment: the start answers 404 itself).
 */
export async function keyStartRefusal(keyId: string | undefined, owner: string, deploymentId: string): Promise<string | null> {
  if (!keyId || !(await getKeyCap(keyId))) return null;
  // Scoped to the caller's own deployments: another owner's id answers like a missing one (startAgain's 404).
  const row = await getD1()
    .prepare(`SELECT created_by_key, created_by_key IN (${SAME_SPENDER}) AS mine FROM deployments WHERE id = ? AND owner = ?`)
    .bind(keyId, deploymentId, normalizeAddress(owner))
    .first<{ created_by_key: string | null; mine: number | null }>();
  if (!row || row.created_by_key === keyId || row.mine) return null;
  return "This API key has a monthly spend cap: it can start again only deployments it created (their spend counts to its cap)";
}

/**
 * Queue `<kind>.80` once spend reaches 80 % of the cap and `<kind>.100` once it reaches the cap or the cap refuses a
 * hold, each at most once per cap and month (webhooks.service once_key). An allowed hold counts as spent already (it is
 * about to be held); a refused one does not. Never throws: an alert must not fail billing.
 */
async function alertCap(
  owner: string,
  kind: "spend_cap" | "key_cap",
  keyId: string | null,
  cap: number,
  mtd: number,
  adding: number,
  refused: boolean,
  now: number,
  spender: string | null = keyId,
): Promise<void> {
  const spent = refused ? mtd : mtd + adding;
  const levels = [...(spent * 100 >= cap * 80 ? [80 as const] : []), ...(refused || spent >= cap ? [100 as const] : [])];
  const month = monthStart(now);
  for (const level of levels) {
    try {
      await queueEvent(
        owner,
        `${kind}.${level}`,
        { ...(keyId && { keyId }), monthlyCapUcld: cap, monthToDateUcld: spent, monthStartedAt: month, ...(refused && level === 100 && { refusedUcld: adding }) },
        `${kind}.${level}:${spender ?? owner}:${month}`,
        now,
      );
    } catch (err) {
      log.api.warn(`[spend-caps] ${kind}.${level} alert not queued:`, err);
    }
  }
}
