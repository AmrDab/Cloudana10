/**
 * Datacenter fleets: one token onboards many nodes to an owner's payout wallet.
 *
 * The token ("cft_" + 32 hex) is returned once at creation; only its sha256 is
 * stored. A node announcing with a live token is bound to the fleet owner at
 * once (no bind code). Revoking a fleet stops new announces with its token and
 * unbinds its nodes; the owner can also evict a single node.
 *
 * floor_ucld_per_mmac is stored for the owner only — placement does not read it yet.
 */
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { getEnv } from "../config/env.js";
import { sha256 } from "./jobs.service.js";
import { unbindFleetNodes } from "./nodes.service.js";
import { failPinnedTo, requeueNodeDeployments, requeueUnverified } from "./deployment-duties.service.js";

export const MAX_ACTIVE_FLEETS = 10;

export interface FleetRow {
  id: string;
  owner: string;
  name: string | null;
  token_hash: string;
  floor_ucld_per_mmac: number | null;
  created_at: number;
  revoked_at: number | null;
  verified_at: number | null;
}

export interface FleetSummary {
  id: string;
  name: string | null;
  floorUcldPerMmac: number | null;
  createdAt: number;
  revokedAt: number | null;
  /** Verified by Cloudana (docs/TRUST_TIERS.md §3 rule 3): its nodes take trust "verified" deployments. */
  verified: boolean;
  nodes: number;
  nodesOnline: number;
  jobsDone: number;
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type CreateFleetResult =
  | { ok: true; id: string; token: string }
  | { ok: false; code: "conflict"; message: string };

export async function createFleet(owner: string, name: string | null, floorUcldPerMmac: number | null): Promise<CreateFleetResult> {
  const key = normalizeAddress(owner);
  const db = getD1();
  const active = await db
    .prepare("SELECT COUNT(*) AS n FROM fleets WHERE owner = ? AND revoked_at IS NULL")
    .bind(key)
    .first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_ACTIVE_FLEETS) {
    return { ok: false, code: "conflict", message: `at most ${MAX_ACTIVE_FLEETS} active fleets — revoke one first` };
  }
  const id = `flt_${randomHex(8)}`;
  const token = `cft_${randomHex(16)}`;
  await db
    .prepare("INSERT INTO fleets (id, owner, name, token_hash, floor_ucld_per_mmac, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, key, name, sha256(token), floorUcldPerMmac, Date.now())
    .run();
  return { ok: true, id, token };
}

export async function listFleets(owner: string): Promise<FleetSummary[]> {
  const rows = await getD1()
    .prepare(
      "SELECT f.id, f.name, f.floor_ucld_per_mmac, f.created_at, f.revoked_at, f.verified_at, " +
        "COUNT(n.address) AS nodes, " +
        "COALESCE(SUM(CASE WHEN n.last_seen >= ? THEN 1 ELSE 0 END), 0) AS online, " +
        "COALESCE(SUM(n.jobs_done), 0) AS jobs_done " +
        "FROM fleets f LEFT JOIN nodes n ON n.fleet_id = f.id " +
        "WHERE f.owner = ? GROUP BY f.id ORDER BY f.created_at",
    )
    .bind(Date.now() - getEnv().NODE_ACTIVE_SECONDS * 1000, normalizeAddress(owner))
    .all<FleetRow & { nodes: number; online: number; jobs_done: number }>();
  return (rows.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    floorUcldPerMmac: r.floor_ucld_per_mmac,
    createdAt: r.created_at,
    revokedAt: r.revoked_at,
    verified: r.verified_at !== null && r.revoked_at === null,
    nodes: r.nodes,
    nodesOnline: r.online,
    jobsDone: r.jobs_done,
  }));
}

async function ownedFleet(owner: string, id: string): Promise<FleetRow | null> {
  return getD1().prepare("SELECT * FROM fleets WHERE id = ? AND owner = ?").bind(id, normalizeAddress(owner)).first<FleetRow>();
}

/** Update name / floor. Another owner's fleet is reported as not found. */
export async function updateFleet(
  owner: string,
  id: string,
  patch: { name?: string | null; floorUcldPerMmac?: number | null },
): Promise<boolean> {
  const row = await ownedFleet(owner, id);
  if (!row) return false;
  const name = patch.name !== undefined ? patch.name : row.name;
  const floor = patch.floorUcldPerMmac !== undefined ? patch.floorUcldPerMmac : row.floor_ucld_per_mmac;
  await getD1().prepare("UPDATE fleets SET name = ?, floor_ucld_per_mmac = ? WHERE id = ?").bind(name, floor, id).run();
  return true;
}

/**
 * Revoke (idempotent): new announces with the token fail, and every node of the fleet is unbound (its live
 * deployments are re-queued for other nodes). Deployments pinned to it (B-9) fail: no node can serve them any more.
 * Returns the revocation time, or null if the caller owns no such fleet.
 */
export async function revokeFleet(owner: string, id: string): Promise<number | null> {
  const row = await ownedFleet(owner, id);
  if (!row) return null;
  // Already revoked: finish what a half-failed revoke may have left (failing pinned work is idempotent).
  if (row.revoked_at) {
    await failPinnedTo(id);
    return row.revoked_at;
  }
  const now = Date.now();
  await getD1().prepare("UPDATE fleets SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, id).run();
  const nodes = await unbindFleetNodes(id);
  await requeueNodeDeployments(nodes, "fleet revoked — node unbound", now);
  await failPinnedTo(id, now);
  return now;
}

/**
 * Evict one node from the caller's fleet: unbound (no payout, no fleet), its live deployments re-queued.
 * null = no such fleet for this owner, or the node is not in it.
 */
export async function evictFleetNode(owner: string, id: string, node: string): Promise<{ evicted: string; requeued: number } | null> {
  const row = await ownedFleet(owner, id);
  if (!row) return null;
  const [evicted] = await unbindFleetNodes(id, node);
  if (!evicted) return null;
  const requeued = await requeueNodeDeployments([evicted], "node evicted from its fleet");
  return { evicted, requeued };
}

/** The live fleet a token belongs to, or null (unknown or revoked). */
export async function fleetForToken(token: string): Promise<{ id: string; owner: string } | null> {
  return getD1()
    .prepare("SELECT id, owner FROM fleets WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(sha256(token))
    .first<{ id: string; owner: string }>();
}

/**
 * Admin (docs/TRUST_TIERS.md §3 rule 3): mark a fleet verified (identity checked, provider agreement signed, an abuse
 * contact) or take it back. Un-verifying re-queues the trust "verified" work live on its nodes; it is idempotent, so a
 * retry finishes a half-failed one. A revoked fleet cannot be verified (conflict).
 */
export async function setFleetVerified(
  id: string,
  verified: boolean,
  now = Date.now(),
): Promise<{ ok: true; verifiedAt: number | null; requeued: number } | { ok: false; code: "not_found" | "conflict"; message: string }> {
  const db = getD1();
  const row = await db.prepare("SELECT * FROM fleets WHERE id = ?").bind(id).first<FleetRow>();
  if (!row) return { ok: false, code: "not_found", message: "Fleet not found" };
  if (verified) {
    if (row.revoked_at) return { ok: false, code: "conflict", message: "Fleet is revoked" };
    await db.prepare("UPDATE fleets SET verified_at = COALESCE(verified_at, ?) WHERE id = ?").bind(now, id).run();
    return { ok: true, verifiedAt: row.verified_at ?? now, requeued: 0 };
  }
  await db.prepare("UPDATE fleets SET verified_at = NULL WHERE id = ?").bind(id).run();
  return { ok: true, verifiedAt: null, requeued: await requeueUnverified(id, now) };
}

/**
 * Admin (docs/REGIONS.md): the region of every node of this fleet, whatever their requests say (a node behind a VPN
 * otherwise gets the VPN's country), or null to go back to each node's own. Work already running stays where it is;
 * new placements and resumes follow it. A revoked fleet cannot be given one (conflict).
 */
export async function setFleetRegion(
  id: string,
  region: string | null,
): Promise<{ ok: true } | { ok: false; code: "not_found" | "conflict"; message: string }> {
  const row = await getD1().prepare("SELECT revoked_at FROM fleets WHERE id = ?").bind(id).first<{ revoked_at: number | null }>();
  if (!row) return { ok: false, code: "not_found", message: "Fleet not found" };
  if (region !== null && row.revoked_at) return { ok: false, code: "conflict", message: "Fleet is revoked" };
  await getD1().prepare("UPDATE fleets SET region_override = ? WHERE id = ?").bind(region, id).run();
  return { ok: true };
}
