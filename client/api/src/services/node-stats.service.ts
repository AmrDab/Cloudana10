/**
 * Provider dashboard data: heartbeats per node-hour (uptime), the node's own events, what runs on it and what it
 * earned by epoch status. Only the node's payout wallet reads it, and tenant identity (owner, names, env, logs)
 * never leaves this file: deployments are a short id, a kind, their size, price share and the node's usage report.
 */
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { isMachine } from "./deployment-spec.js";
import { splitFee } from "./ledger.service.js";

export const HOUR_MS = 3_600_000;
/** The agent heartbeats every 15 s (node-agent HEARTBEAT_MS), so a node online for a whole hour sends 3600 / 15 beats. */
export const BEATS_PER_HOUR = 240;
export const hourOf = (ms: number) => Math.floor(ms / HOUR_MS);
const UPTIME_KEEP_DAYS = 35;
const EVENTS_KEEP_DAYS = 30;
const EVENTS_SHOWN = 50;
const MACHINE_TEMPLATE = "machine-ubuntu";

export type NodeEventLevel = "info" | "warn";

/** One node event, for a caller's batch (heartbeat, announce). Messages are short and never carry secrets or IPs. */
export function nodeEventStatement(address: string, message: string, level: NodeEventLevel = "info", now = Date.now()): D1PreparedStatement {
  return getD1()
    .prepare("INSERT INTO node_events (id, address, at, level, message) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), normalizeAddress(address), now, level, message.slice(0, 200));
}

/**
 * Cron: a bound node whose heartbeats stopped more than `activeSeconds` ago gets offline_at and one warn event
 * ("went offline · last heartbeat <ISO>"); the next beat clears offline_at (touchNode) and logs "back online after …".
 * Nodes silent for longer than the event retention get offline_at without an event. Returns the events written.
 */
export async function markOfflineNodes(now: number, activeSeconds: number): Promise<number> {
  const db = getD1();
  const rows = await db
    .prepare("UPDATE nodes SET offline_at = ? WHERE payout IS NOT NULL AND offline_at IS NULL AND last_seen IS NOT NULL AND last_seen < ? RETURNING address, last_seen")
    .bind(now, now - activeSeconds * 1000)
    .all<{ address: string; last_seen: number }>();
  const recent = (rows.results ?? []).filter((r) => r.last_seen >= now - EVENTS_KEEP_DAYS * 24 * HOUR_MS);
  if (recent.length) await db.batch(recent.map((r) => nodeEventStatement(r.address, `went offline · last heartbeat ${new Date(r.last_seen).toISOString().slice(0, 16)}Z`, "warn", now)));
  return recent.length;
}

/** "4 min", "3 h 5 min", "2 d 7 h". */
export function formatDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** "back online after …" when the node's previous last_seen is older than the online window; null otherwise. */
export function backOnlineMessage(previousSeen: number | null | undefined, now: number, activeSeconds: number): string | null {
  if (!previousSeen || previousSeen >= now - activeSeconds * 1000) return null;
  return `back online after ${formatDuration(now - previousSeen)}`;
}

/**
 * What an announce says happened: the agent version changed ("agent a → b"), the capabilities changed ("capabilities
 * +x −y"); otherwise one "agent started · <version> · <n> capabilities".
 */
export function announceMessages(
  previous: { agent_version?: string | null; work_types?: string | null } | null,
  next: { agentVersion?: string; workTypes: string[] },
): string[] {
  const out: string[] = [];
  const before = previous?.agent_version ?? null;
  if (before && next.agentVersion && before !== next.agentVersion) out.push(`agent ${before} → ${next.agentVersion}`);
  if (previous?.work_types) {
    const old = JSON.parse(previous.work_types) as string[];
    const diff = [...next.workTypes.filter((w) => !old.includes(w)).map((w) => `+${w}`), ...old.filter((w) => !next.workTypes.includes(w)).map((w) => `−${w}`)];
    if (diff.length) out.push(`capabilities ${diff.join(" ")}`);
  }
  if (out.length === 0) out.push(`agent started · ${next.agentVersion ?? "unknown"} · ${next.workTypes.length} capabilities`);
  return out;
}

/**
 * Share of the expected beats a node sent in the last `hours` hours (whole hours, the current one pro rata), counted
 * only from `since` (bound, or its first bucket) so a new node is not penalised. Capped at 1; null when nothing is
 * expected yet.
 */
export function uptimeShare(beats: number, now: number, hours: number, since: number): number | null {
  const start = Math.max(since, (hourOf(now) - hours + 1) * HOUR_MS);
  const expected = ((now - start) / HOUR_MS) * BEATS_PER_HOUR;
  if (!(expected > 0)) return null;
  return Math.min(1, beats / expected);
}

export interface Uptime {
  h24: number | null;
  d7: number | null;
  d30: number | null;
}

const WINDOWS = { h24: 24, d7: 24 * 7, d30: 24 * 30 } as const;

/**
 * Uptime per node of a payout wallet (null: every bound node), one row per node (beats before the node was bound are
 * not counted). Each hour counts at most BEATS_PER_HOUR: extra beats in one hour cannot cover an outage in another.
 */
export async function uptimeByNode(payout: string | null, now = Date.now()): Promise<Map<string, Uptime>> {
  const cur = hourOf(now);
  const from = (h: number) => `MAX(${cur - h + 1}, COALESCE(n.bound_at, 0) / ${HOUR_MS})`;
  const rows = await getD1()
    .prepare(
      "SELECT u.address, n.bound_at, MIN(u.hour) AS first_hour, " +
        `SUM(CASE WHEN u.hour >= ${from(WINDOWS.h24)} THEN MIN(u.beats, ${BEATS_PER_HOUR}) ELSE 0 END) AS h24, ` +
        `SUM(CASE WHEN u.hour >= ${from(WINDOWS.d7)} THEN MIN(u.beats, ${BEATS_PER_HOUR}) ELSE 0 END) AS d7, ` +
        `SUM(CASE WHEN u.hour >= ${from(WINDOWS.d30)} THEN MIN(u.beats, ${BEATS_PER_HOUR}) ELSE 0 END) AS d30 ` +
        "FROM node_uptime u JOIN nodes n ON n.address = u.address WHERE n.payout = COALESCE(?, n.payout) AND u.hour >= ? GROUP BY u.address",
    )
    .bind(payout === null ? null : normalizeAddress(payout), cur - WINDOWS.d30 + 1)
    .all<{ address: string; bound_at: number | null; first_hour: number; h24: number; d7: number; d30: number }>();
  const out = new Map<string, Uptime>();
  for (const r of rows.results ?? []) {
    const since = Math.max(r.bound_at ?? 0, r.first_hour * HOUR_MS);
    out.set(r.address, {
      h24: uptimeShare(r.h24, now, WINDOWS.h24, since),
      d7: uptimeShare(r.d7, now, WINDOWS.d7, since),
      d30: uptimeShare(r.d30, now, WINDOWS.d30, since),
    });
  }
  return out;
}

export interface NodeUsage {
  load1?: number;
  threads?: number;
  memUsedMb?: number;
  memTotalMb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  deployments?: { id: string; cpuPct: number; memMb: number }[];
}

export type StatsDeploymentKind = "machine" | "workstation" | "endpoint" | "container" | "static";

export interface NodeStats {
  hours: { hour: number; beats: number }[];
  events: { at: number; level: string; message: string }[];
  deployments: {
    id: string;
    kind: StatsDeploymentKind;
    cpu: number;
    memMb: number;
    startedAt: number | null;
    usage: { cpuPct: number; memMb: number } | null;
    earningUcldPerHour: number;
  }[];
  earnings: { pendingUcld: number; closedUcld: number; postedUcld: number; settledUcld: number };
}

/**
 * The stats of one node bound to `payout`; null when it is not (unknown or another wallet's: the caller answers 404).
 * Earnings are listNodesForPayout's earned_ucld (lane A + B for this node's jobs, hosting lane A for its bills, paid
 * to this wallet, not clawed), split by the status of the entry's epoch: no epoch row yet = pending; closed (or
 * vetoed, waiting to be closed again), posted, settled.
 */
export async function nodeStats(payout: string, address: string, now = Date.now()): Promise<NodeStats | null> {
  const db = getD1();
  const node = normalizeAddress(address);
  const owner = normalizeAddress(payout);
  const row = await db.prepare("SELECT usage_json FROM nodes WHERE address = ? AND payout = ?").bind(node, owner).first<{ usage_json: string | null }>();
  if (!row) return null;
  const [hours, events, deployments, earnings] = await Promise.all([
    db.prepare("SELECT hour, beats FROM node_uptime WHERE address = ? AND hour >= ? ORDER BY hour").bind(node, hourOf(now) - WINDOWS.d30 + 1).all<{ hour: number; beats: number }>(),
    db.prepare("SELECT at, level, message FROM node_events WHERE address = ? ORDER BY at DESC LIMIT ?").bind(node, EVENTS_SHOWN).all<{ at: number; level: string; message: string }>(),
    db
      .prepare(
        "SELECT id, kind, workstation, parent_id, template_id, spec_json, price_ucld_per_hour, started_at FROM deployments " +
          "WHERE node = ? AND status = 'running' ORDER BY started_at, id",
      )
      .bind(node)
      .all<{ id: string; kind: string; workstation: number; parent_id: string | null; template_id: string | null; spec_json: string; price_ucld_per_hour: number; started_at: number | null }>(),
    db
      .prepare(
        "SELECT COALESCE(SUM(CASE WHEN e.status IS NULL THEN x.amount END), 0) AS pendingUcld, " +
          "COALESCE(SUM(CASE WHEN e.status IS NOT NULL AND e.status NOT IN ('posted','settled') THEN x.amount END), 0) AS closedUcld, " +
          "COALESCE(SUM(CASE WHEN e.status = 'posted' THEN x.amount END), 0) AS postedUcld, " +
          "COALESCE(SUM(CASE WHEN e.status = 'settled' THEN x.amount END), 0) AS settledUcld FROM (" +
          "SELECT r.amount_ucld AS amount, r.epoch FROM reward_entries r JOIN work_jobs w ON w.id = r.job_id " +
          "WHERE w.node = ?1 AND r.address = ?2 AND r.lane IN ('A','B') AND r.status != 'clawed' UNION ALL " +
          "SELECT r.amount_ucld, r.epoch FROM reward_entries r JOIN deployment_bills b ON b.id = r.job_id " +
          "WHERE b.node = ?1 AND r.address = ?2 AND r.lane = 'A' AND r.status != 'clawed') x LEFT JOIN epochs e ON e.id = x.epoch",
      )
      .bind(node, owner)
      .first<NodeStats["earnings"]>(),
  ]);
  const usage = new Map((parseUsage(row.usage_json)?.deployments ?? []).map((d) => [d.id, { cpuPct: d.cpuPct, memMb: d.memMb }]));
  return {
    hours: hours.results ?? [],
    events: events.results ?? [],
    deployments: (deployments.results ?? []).map((d) => {
      const spec = JSON.parse(d.spec_json) as { cpu?: unknown; memMb?: unknown; image?: unknown };
      const kind: StatsDeploymentKind =
        d.template_id === MACHINE_TEMPLATE || (d.workstation && isMachine(spec)) // the template, or its image used directly
          ? "machine"
          : d.workstation
            ? "workstation"
            : d.parent_id
              ? "endpoint"
              : d.kind === "static"
                ? "static"
                : "container";
      return {
        id: d.id.slice(0, 8),
        kind,
        cpu: typeof spec.cpu === "number" ? spec.cpu : 0,
        memMb: typeof spec.memMb === "number" ? spec.memMb : 0,
        startedAt: d.started_at,
        usage: usage.get(d.id) ?? null,
        // The provider's lane A share of one hour's charge, split exactly as the ledger splits a hosting bill.
        earningUcldPerHour: splitFee(d.price_ucld_per_hour, { rho: 0, clusterOk: false, budgetRemaining: 0 }).laneA,
      };
    }),
    earnings: earnings ?? { pendingUcld: 0, closedUcld: 0, postedUcld: 0, settledUcld: 0 },
  };
}

export function parseUsage(json: string | null | undefined): NodeUsage | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as NodeUsage;
  } catch {
    return null;
  }
}

/** Duties cron, at most hourly: uptime buckets older than 35 days, events older than 30 days. */
export async function pruneNodeStats(now = Date.now()): Promise<number> {
  const db = getD1();
  const [u, e] = await db.batch([
    db.prepare("DELETE FROM node_uptime WHERE hour < ?").bind(hourOf(now) - UPTIME_KEEP_DAYS * 24),
    db.prepare("DELETE FROM node_events WHERE at < ?").bind(now - EVENTS_KEEP_DAYS * 24 * HOUR_MS),
  ]);
  return (u.meta?.changes ?? 0) + (e.meta?.changes ?? 0);
}
