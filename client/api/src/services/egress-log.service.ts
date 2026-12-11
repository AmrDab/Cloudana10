/**
 * Egress queries (docs/ABUSE.md §1): trace an abuse report about a node's IP address to one tenant deployment.
 *
 * Nodes on agent ≥ 1.15.0 with a usable conntrack record the metadata of every new outbound connection their tenant
 * containers open ({ t, dep, proto, dst, dport }; 30 days, on the node) and announce `egress-log`. The log never leaves
 * the node unasked and the node stays outbound-only: an admin stores a query here, the node's next heartbeats carry it
 * as the signed `egress` key until it answers (POST /v1/nodes/egress-result, node-signed) or EGRESS_QUERY_TTL_MS
 * passes, and the admin reads the matches (`state`; the envelope's `status` is "success"). Rows are deleted after 30 days.
 *
 * The node's attributions are its claim: each match is stored with `verified` = Cloudana's own records agree (the
 * deployment's current run is on that node and covers the time, ± CLOCK_SKEW_MS). Unverified matches are kept for the
 * operator but are not actionable alone. Limit: only the current run is known (started_at / node are reset when a
 * deployment is re-queued to another node or a machine is resumed), so a connection from an earlier run shows as
 * unverified; check the deployment's events before acting on it.
 */
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { getNode } from "./nodes.service.js";

export const EGRESS_CAPABILITY = "egress-log";
export const EGRESS_QUERY_TTL_MS = 10 * 60_000;
export const EGRESS_MAX_MATCHES = 500;
/** Longest window one query may search (the abuse lookup asks for ±5 minutes). */
export const EGRESS_MAX_WINDOW_MS = 24 * 3_600_000;
const KEEP_MS = 30 * 86_400_000;
/** Pending queries per heartbeat. */
const PER_BEAT = 4;
/** The node's clock against the API's, when a match's time is checked against the deployment's run. */
export const CLOCK_SKEW_MS = 60_000;
/** Bound parameters per D1 statement stay under its limit (100). */
const IDS_PER_SELECT = 90;

/** What the node is asked (signed heartbeat key `egress`). dst / dport only when the query has them. */
export interface EgressQueryOp {
  id: string;
  from: number;
  to: number;
  dst?: string;
  dport?: number;
}

export interface EgressMatch {
  t: number;
  dep: string | null;
  proto: string;
  dst: string;
  dport: number;
}

/** A stored match: `verified` when the deployment ran on the answering node at that time by Cloudana's records. */
export type CheckedEgressMatch = EgressMatch & { verified: boolean };

/** Check each match's deployment against `deployments`: on `node`, its run covering t (± CLOCK_SKEW_MS). */
export async function verifyMatches(node: string, matches: EgressMatch[]): Promise<CheckedEgressMatch[]> {
  const ids = [...new Set(matches.map((m) => m.dep).filter((d): d is string => d !== null))];
  const runs = new Map<string, { node: string | null; started_at: number | null; stopped_at: number | null }>();
  for (let i = 0; i < ids.length; i += IDS_PER_SELECT) {
    const chunk = ids.slice(i, i + IDS_PER_SELECT);
    const rows =
      (
        await getD1()
          .prepare(`SELECT id, node, started_at, stopped_at FROM deployments WHERE id IN (${chunk.map(() => "?").join(",")})`)
          .bind(...chunk)
          .all<{ id: string; node: string | null; started_at: number | null; stopped_at: number | null }>()
      ).results ?? [];
    for (const r of rows) runs.set(r.id, r);
  }
  return matches.map((m) => {
    const r = m.dep !== null ? runs.get(m.dep) : undefined;
    const verified =
      !!r && r.node === node && r.started_at !== null && r.started_at - CLOCK_SKEW_MS <= m.t && (r.stopped_at === null || r.stopped_at + CLOCK_SKEW_MS >= m.t);
    return { ...m, verified };
  });
}

interface Row {
  id: string;
  node: string;
  from_ms: number;
  to_ms: number;
  dst: string | null;
  dport: number | null;
  created_at: number;
  expires_at: number;
  answered_at: number | null;
  matches_json: string | null;
  truncated: number;
}

type Failure = { ok: false; code: "not_found" | "conflict" | "validation_failed"; message: string };

const op = (r: Pick<Row, "id" | "from_ms" | "to_ms" | "dst" | "dport">): EgressQueryOp => ({
  id: r.id,
  from: r.from_ms,
  to: r.to_ms,
  ...(r.dst !== null && { dst: r.dst }),
  ...(r.dport !== null && { dport: r.dport }),
});

export async function createEgressQuery(
  address: string,
  q: { from: number; to: number; dst?: string; dport?: number },
  now = Date.now(),
): Promise<{ ok: true; id: string; expiresAt: number } | Failure> {
  if (!(q.to > q.from) || q.to - q.from > EGRESS_MAX_WINDOW_MS) return { ok: false, code: "validation_failed", message: "to must be after from, at most 24 h later" };
  const node = await getNode(address);
  if (!node) return { ok: false, code: "not_found", message: "no such node" };
  if (!(JSON.parse(node.work_types ?? "[]") as string[]).includes(EGRESS_CAPABILITY)) {
    return { ok: false, code: "conflict", message: "this node keeps no egress log (it needs agent ≥ 1.15.0 with containers and conntrack)" };
  }
  const id = crypto.randomUUID();
  const expiresAt = now + EGRESS_QUERY_TTL_MS;
  const db = getD1();
  await db.batch([
    db.prepare("DELETE FROM egress_queries WHERE created_at < ?").bind(now - KEEP_MS),
    db
      .prepare("INSERT INTO egress_queries (id, node, from_ms, to_ms, dst, dport, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, node.address, q.from, q.to, q.dst?.toLowerCase() ?? null, q.dport ?? null, now, expiresAt),
  ]);
  return { ok: true, id, expiresAt };
}

/** The pending queries for this node's heartbeat; null (no `egress` key) when there are none or it keeps no log. */
export async function egressInstructions(node: string, workTypes: string | null, now = Date.now()): Promise<EgressQueryOp[] | null> {
  if (!(JSON.parse(workTypes ?? "[]") as string[]).includes(EGRESS_CAPABILITY)) return null;
  const rows =
    (
      await getD1()
        .prepare("SELECT id, from_ms, to_ms, dst, dport FROM egress_queries WHERE node = ? AND answered_at IS NULL AND expires_at > ? ORDER BY created_at LIMIT ?")
        .bind(normalizeAddress(node), now, PER_BEAT)
        .all<Row>()
    ).results ?? [];
  return rows.length ? rows.map(op) : null;
}

/** The node's answer: accepted once, only from the node asked, only before the query expires. */
export async function acceptEgressResult(
  node: string,
  id: string,
  matches: EgressMatch[],
  truncated: boolean,
  now = Date.now(),
): Promise<{ ok: true } | Failure> {
  const address = normalizeAddress(node);
  const sorted = (await verifyMatches(address, matches)).sort((a, b) => a.t - b.t);
  const r = await getD1()
    .prepare("UPDATE egress_queries SET answered_at = ?, matches_json = ?, truncated = ? WHERE id = ? AND node = ? AND answered_at IS NULL AND expires_at > ?")
    .bind(now, JSON.stringify(sorted), truncated ? 1 : 0, id, address, now)
    .run();
  if ((r.meta?.changes ?? 0) === 1) return { ok: true };
  const row = await getD1().prepare("SELECT node, answered_at FROM egress_queries WHERE id = ?").bind(id).first<Pick<Row, "node" | "answered_at">>();
  // Another node's query is answered as unknown: a node learns nothing about queries to others.
  if (!row || row.node !== address) return { ok: false, code: "not_found", message: "no such egress query for this node" };
  return { ok: false, code: "conflict", message: row.answered_at !== null ? "this query was already answered" : "this query expired" };
}

export type EgressQueryState = "pending" | "answered" | "expired";

export async function getEgressQuery(id: string, now = Date.now()) {
  const r = await getD1().prepare("SELECT * FROM egress_queries WHERE id = ?").bind(id).first<Row>();
  if (!r) return null;
  const state: EgressQueryState = r.answered_at !== null ? "answered" : r.expires_at <= now ? "expired" : "pending";
  return {
    id: r.id,
    node: r.node,
    from: r.from_ms,
    to: r.to_ms,
    dst: r.dst,
    dport: r.dport,
    state,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    answeredAt: r.answered_at,
    truncated: r.truncated === 1,
    matches: r.matches_json ? (JSON.parse(r.matches_json) as CheckedEgressMatch[]) : [],
  };
}
