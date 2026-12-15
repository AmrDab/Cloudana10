/**
 * Provider nodes: identity (own key), payout binding, liveness, administrative state.
 * A node earns only once a payout wallet is bound; assignment skips unbound nodes and nodes that are not `active`
 * (ENGINEERING_BACKLOG B-8): `draining` is the owner's "no new work, finish what runs"; `suspended` is Cloudana's
 * "no work at all, live deployments re-queued, no relay ticket", and only an admin lifts it.
 */
import { verifyMessage } from "viem";
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { getEnv } from "../config/env.js";
import { getRelay } from "../lib/relay.js";
import { hourOf, nodeEventStatement, parseUsage, uptimeByNode, type NodeEventLevel, type NodeUsage, type Uptime } from "./node-stats.service.js";

export interface NodeRow {
  address: string;
  payout: string | null;
  manifest_json: string | null;
  work_types: string | null;
  throughput_mmac_s: number;
  jobs_done: number;
  jobs_failed: number;
  announced_at: number | null;
  bind_code?: string | null;
  fleet_id?: string | null;
  pubkey?: string | null;
  /** Host the node announced for hosting endpoints (reported endpoints must use it). */
  public_host?: string | null;
  /** Agent version from announce; null for agents that predate it. */
  agent_version?: string | null;
  /** /24 or /48 and ASN last seen (storage copy placement; docs/V4_STORAGE_PHASE1_CONTRACT.md). */
  net_prefix?: string | null;
  asn?: number | null;
  /** Region derived from Cloudflare's view of its requests (docs/REGIONS.md); its fleet's region_override wins. */
  region?: string | null;
  /** Last heartbeat that reported an open relay socket (docs/V4_RELAY_CONTRACT.md). */
  relay_at?: number | null;
  /** Administrative state (B-8); null on rows older than the column = active. */
  state?: NodeState | null;
  state_reason?: string | null;
  state_at?: number | null;
  bound_at: number | null;
  last_seen: number | null;
}

export const NODE_STATES = ["active", "draining", "suspended"] as const;
export type NodeState = (typeof NODE_STATES)[number];

/** Extra announce fields (agents ≥ 1.1.0). */
export interface AnnounceExtras {
  publicHost?: string;
  agentVersion?: string;
}

export interface NodeManifest {
  cpuThreads: number;
  ramGB: number;
  gpus: { name: string; vramGB: number }[];
  os: string;
  /** Size of the disk holding the node's container data and volumes (agent ≥ 1.18.0); tenants get it less a reserve. */
  diskGB?: number;
}

export const BIND_MAX_AGE_MS = 10 * 60_000;
const BIND_MAX_SKEW_MS = 60_000;

export function bindingMessage(node: string, payout: string, issuedIso: string): string {
  return `Cloudana node binding\nNode: ${node.toLowerCase()}\nPayout: ${payout.toLowerCase()}\nIssued: ${issuedIso}`;
}

export async function getNode(address: string): Promise<NodeRow | null> {
  return getD1().prepare("SELECT * FROM nodes WHERE address = ?").bind(normalizeAddress(address)).first<NodeRow>();
}

/**
 * Register or refresh a node. The benchmark is kept in the manifest for display
 * only: the assignment weight (throughput_mmac_s) moves only from verified work.
 */
export async function announceNode(
  address: string,
  manifest: NodeManifest,
  benchmarkMmacPerSec: number,
  workTypes: string[],
  pubkey?: string,
  extras: AnnounceExtras = {},
): Promise<NodeRow> {
  const now = Date.now();
  const key = normalizeAddress(address);
  await getD1()
    .prepare(
      "INSERT INTO nodes (address, manifest_json, work_types, announced_at, last_seen, pubkey, public_host, agent_version) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(address) DO UPDATE SET manifest_json = excluded.manifest_json, work_types = excluded.work_types, " +
        "announced_at = excluded.announced_at, last_seen = excluded.last_seen, pubkey = COALESCE(excluded.pubkey, nodes.pubkey), " +
        "public_host = excluded.public_host, agent_version = excluded.agent_version",
    )
    .bind(
      key,
      JSON.stringify({ ...manifest, benchmarkMmacPerSec }),
      JSON.stringify(workTypes),
      now,
      now,
      pubkey ?? null,
      // Lowercase, IPv6 without brackets — the form endpoint hosts are compared in (deployment-duties hostOf).
      extras.publicHost?.toLowerCase().replace(/^\[|\]$/g, "") ?? null,
      extras.agentVersion ?? null,
    )
    .run();
  let row = (await getNode(key))!;
  if (!row.payout && !row.bind_code) {
    // Issued to the node only (announce is node-signed), so only its operator can bind it. COALESCE: two first announces
    // of a fresh node in flight together (the agent's start-up announce and its first heartbeat) must print one code.
    const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    await getD1().prepare("UPDATE nodes SET bind_code = COALESCE(bind_code, ?) WHERE address = ? AND payout IS NULL").bind(code, key).run();
    row = (await getNode(key))!;
  }
  return row;
}

/**
 * Bind an announced node to a fleet owner's payout (a live fleet token was
 * presented, so no wallet signature or bind code is needed). First binding
 * still wins: a node bound to another wallet is refused; one bound to the same
 * wallet just moves into this fleet.
 */
export async function bindNodeToFleet(node: string, fleet: { id: string; owner: string }): Promise<BindResult> {
  const key = normalizeAddress(node);
  await getD1()
    .prepare(
      "UPDATE nodes SET payout = ?, fleet_id = ?, bound_at = COALESCE(bound_at, ?), bind_code = NULL " +
        "WHERE address = ? AND (payout IS NULL OR payout = ?)",
    )
    .bind(fleet.owner, fleet.id, Date.now(), key, fleet.owner)
    .run();
  const after = await getNode(key);
  if (!after) return { ok: false, code: "not_found", message: "unknown node" };
  return after.payout === fleet.owner && after.fleet_id === fleet.id
    ? { ok: true }
    : { ok: false, code: "conflict", message: "node is already bound to another payout wallet" };
}

export type BindResult = { ok: true } | { ok: false; code: "bad_request" | "unauthorized" | "not_found" | "conflict"; message: string };

/**
 * Unbind nodes from a fleet (fleet revoked, or the owner evicted one): payout and fleet are cleared,
 * so the node stops earning for that wallet and gets a fresh bind code on its next announce.
 * `address` limits it to one node. Returns the addresses that were unbound.
 */
export async function unbindFleetNodes(fleetId: string, address?: string): Promise<string[]> {
  const db = getD1();
  const where = `fleet_id = ?${address ? " AND address = ?" : ""}`;
  const binds = address ? [fleetId, normalizeAddress(address)] : [fleetId];
  const rows = await db.prepare(`SELECT address FROM nodes WHERE ${where}`).bind(...binds).all<{ address: string }>();
  const addresses = (rows.results ?? []).map((r) => r.address);
  if (addresses.length === 0) return [];
  await db.prepare(`UPDATE nodes SET payout = NULL, fleet_id = NULL, bound_at = NULL, bind_code = NULL WHERE ${where}`).bind(...binds).run();
  return addresses;
}

/**
 * Bind a payout wallet to a node, proven by the payout wallet's signature over
 * the exact binding message (Issued within 10 minutes). First binding wins;
 * re-binding to the same wallet is a no-op, to a different one is refused.
 */
export async function bindNode(node: string, payout: string, message: string, signature: string, code: string): Promise<BindResult> {
  const nodeKey = normalizeAddress(node);
  const payoutKey = normalizeAddress(payout);
  const issued = /\nIssued: (.+)$/.exec(message)?.[1] ?? "";
  if (message !== bindingMessage(nodeKey, payoutKey, issued)) {
    return { ok: false, code: "bad_request", message: "message is not the node binding message for this node and payout" };
  }
  const issuedMs = Date.parse(issued);
  const age = Date.now() - issuedMs;
  if (!Number.isFinite(issuedMs) || age > BIND_MAX_AGE_MS || age < -BIND_MAX_SKEW_MS) {
    return { ok: false, code: "bad_request", message: "binding message expired (Issued must be within 10 minutes)" };
  }
  let valid = false;
  try {
    valid = await verifyMessage({ address: payoutKey, message, signature: signature as `0x${string}` });
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, code: "unauthorized", message: "signature is not from the payout wallet" };

  const existing = await getNode(nodeKey);
  if (!existing) return { ok: false, code: "not_found", message: "unknown node — start the node agent first" };
  if (existing.payout === payoutKey) return { ok: true };
  if (existing.payout) return { ok: false, code: "conflict", message: "node is already bound to another payout wallet" };
  if (!existing.bind_code || existing.bind_code !== code) {
    return { ok: false, code: "unauthorized", message: "bind code does not match — use the link your node agent printed" };
  }

  await getD1()
    .prepare("UPDATE nodes SET payout = ?, bound_at = ?, bind_code = NULL WHERE address = ? AND payout IS NULL AND bind_code = ?")
    .bind(payoutKey, Date.now(), nodeKey, code)
    .run();
  const after = await getNode(nodeKey);
  return after?.payout === payoutKey
    ? { ok: true }
    : { ok: false, code: "conflict", message: "node is already bound to another payout wallet" };
}

export interface MyNode {
  address: string;
  lastSeen: number | null;
  online: boolean;
  state: NodeState;
  stateReason: string | null;
  boundAt: number | null;
  manifest: (NodeManifest & { benchmarkMmacPerSec?: number }) | null;
  throughputMmacPerSec: number;
  workTypes: string[];
  fleetId: string | null;
  jobsDone: number;
  jobsFailed: number;
  earnedUcld: number;
  deploymentsRunning: number;
  uptime: Uptime;
  /** The last heartbeat usage report (its deployments cut to this node's), or null. */
  usage: NodeUsage | null;
  usageAt: number | null;
  agentVersion: string | null;
}

/** Deployment ids cut to 8 characters, as on the stats endpoint: the full id is the tenant's public URL. */
const shortIds = (u: NodeUsage | null): NodeUsage | null =>
  u?.deployments ? { ...u, deployments: u.deployments.map((d) => ({ ...d, id: d.id.slice(0, 8) })) } : u;

/**
 * Nodes bound to a payout wallet. earnedUcld = lane A + B entries (not clawed) paid to that
 * wallet for jobs this node completed (reward_entries → work_jobs.node), plus hosting lane A for
 * hours this node served (reward_entries.job_id = deployment_bills.id → deployment_bills.node).
 */
export async function listNodesForPayout(payout: string, now = Date.now()): Promise<MyNode[]> {
  const rows = await getD1()
    .prepare(
      "SELECT n.*, (SELECT COALESCE(SUM(r.amount_ucld), 0) FROM reward_entries r JOIN work_jobs w ON w.id = r.job_id " +
        "WHERE w.node = n.address AND r.address = n.payout AND r.lane IN ('A','B') AND r.status != 'clawed') " +
        "+ (SELECT COALESCE(SUM(r.amount_ucld), 0) FROM reward_entries r JOIN deployment_bills b ON b.id = r.job_id " +
        "WHERE b.node = n.address AND r.address = n.payout AND r.lane = 'A' AND r.status != 'clawed') AS earned_ucld, " +
        "(SELECT COUNT(*) FROM deployments d WHERE d.node = n.address AND d.status = 'running') AS deployments_running " +
        "FROM nodes n WHERE n.payout = ? ORDER BY n.bound_at, n.address",
    )
    .bind(normalizeAddress(payout))
    .all<NodeRow & { earned_ucld: number; deployments_running: number; usage_json: string | null; usage_at: number | null }>();
  const uptime = await uptimeByNode(payout, now);
  const cutoff = now - getEnv().NODE_ACTIVE_SECONDS * 1000;
  return (rows.results ?? []).map((r) => ({
    address: r.address,
    lastSeen: r.last_seen,
    online: (r.last_seen ?? 0) >= cutoff,
    state: r.state ?? "active",
    stateReason: r.state_reason ?? null,
    boundAt: r.bound_at,
    manifest: r.manifest_json ? (JSON.parse(r.manifest_json) as MyNode["manifest"]) : null,
    throughputMmacPerSec: r.throughput_mmac_s,
    workTypes: r.work_types ? (JSON.parse(r.work_types) as string[]) : [],
    fleetId: r.fleet_id ?? null,
    jobsDone: r.jobs_done,
    jobsFailed: r.jobs_failed,
    earnedUcld: r.earned_ucld,
    deploymentsRunning: r.deployments_running,
    uptime: uptime.get(r.address) ?? { h24: null, d7: null, d30: null },
    usage: shortIds(parseUsage(r.usage_json)),
    usageAt: r.usage_at ?? null,
    agentVersion: r.agent_version ?? null,
  }));
}

/**
 * One heartbeat write: last_seen always; relay_at when the agent reports its relay socket open; agent_version when the
 * heartbeat carries one (a changed value is simply overwritten); usage_json / usage_at when it carries a valid usage
 * report (JSON, already validated). One statement instead of three per beat (B-5), batched with the node's uptime
 * bucket (and `event`, when the caller has one) so a beat stays one round trip.
 */
export async function touchNode(
  address: string,
  opts: { relay?: boolean; agentVersion?: string | null; usage?: string | null; event?: { message: string; level: NodeEventLevel }; now?: number } = {},
): Promise<void> {
  const now = opts.now ?? Date.now();
  const key = normalizeAddress(address);
  const db = getD1();
  // The report's deployments are cut to those live on this node in the same statement: a node cannot attach usage to
  // a deployment it does not run.
  const usage =
    "CASE WHEN ?4 IS NULL THEN usage_json WHEN json_type(?4, '$.deployments') IS NULL THEN ?4 ELSE json_set(?4, '$.deployments', " +
    "json((SELECT json_group_array(json(d.value)) FROM json_each(?4, '$.deployments') d WHERE json_extract(d.value, '$.id') IN " +
    "(SELECT id FROM deployments WHERE node = ?5 AND status IN ('assigned','running','unreachable'))))) END";
  await db.batch([
    db
      .prepare(
        "UPDATE nodes SET last_seen = ?1, relay_at = COALESCE(?2, relay_at), agent_version = COALESCE(?3, agent_version), " +
          `usage_json = ${usage}, usage_at = CASE WHEN ?4 IS NULL THEN usage_at ELSE ?1 END, offline_at = NULL WHERE address = ?5`,
      )
      .bind(now, opts.relay ? now : null, opts.agentVersion ?? null, opts.usage ?? null, key),
    // Known nodes only: any key can sign a heartbeat, and buckets for unknown addresses would only grow the table.
    db
      .prepare(
        "INSERT INTO node_uptime (address, hour, beats) SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM nodes WHERE address = ?1) " +
          "ON CONFLICT(address, hour) DO UPDATE SET beats = beats + 1",
      )
      .bind(key, hourOf(now)),
    ...(opts.event ? [nodeEventStatement(key, opts.event.message, opts.event.level, now)] : []),
  ]);
}

export type UnbindResult = { ok: true; requeued: number } | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * The payout wallet lets a node go (B-10): payout, fleet and binding cleared, its live deployments re-queued for
 * other nodes, a fresh bind code on its next announce. Pending earnings stay with the wallet that earned them. A
 * node bound to another wallet (or unknown) is reported as not found, like every other cross-tenant read. Refused
 * while the node has an open challenge (B-26): the answer, or its failure, settles against the wallet first.
 */
export async function unbindOwnNode(payout: string, address: string, now = Date.now()): Promise<UnbindResult> {
  const nodeKey = normalizeAddress(address);
  const openChallenge = "EXISTS (SELECT 1 FROM work_jobs WHERE node = ?1 AND status = 'assigned' AND challenge_expires_at IS NOT NULL)";
  const db = getD1();
  const r = await db
    .prepare(`UPDATE nodes SET payout = NULL, fleet_id = NULL, bound_at = NULL, bind_code = NULL WHERE address = ?1 AND payout = ?2 AND NOT ${openChallenge}`)
    .bind(nodeKey, normalizeAddress(payout))
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    const open = await db.prepare(`SELECT 1 AS x FROM nodes WHERE address = ?1 AND payout = ?2 AND ${openChallenge}`).bind(nodeKey, normalizeAddress(payout)).first();
    if (open) return { ok: false, code: "conflict", message: "finish or forfeit the open challenge first" };
    return { ok: false, code: "not_found", message: "no such node is bound to this wallet" };
  }
  const { requeueNodeDeployments } = await import("./deployment-duties.service.js");
  const requeued = await requeueNodeDeployments([nodeKey], "node unbound by its owner", now);
  return { ok: true, requeued };
}

export type StateResult = { ok: true; state: NodeState; requeued: number } | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * The owner drains a node (B-8): no new jobs, deployments or storage copies; what runs keeps running and billing
 * until it ends. Resume puts it back to active. A suspension is Cloudana's and is not the owner's to lift.
 */
export async function setOwnNodeDraining(payout: string, address: string, draining: boolean, reason: string | null, now = Date.now()): Promise<StateResult> {
  const nodeKey = normalizeAddress(address);
  const payoutKey = normalizeAddress(payout);
  const db = getD1();
  const state: NodeState = draining ? "draining" : "active";
  // One conditional write: a suspension that lands between a read and this write can never be overwritten.
  const r = await db
    .prepare("UPDATE nodes SET state = ?, state_reason = ?, state_at = ? WHERE address = ? AND payout = ? AND COALESCE(state, 'active') <> 'suspended'")
    .bind(state, draining ? reason : null, now, nodeKey, payoutKey)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    const row = await db.prepare("SELECT state FROM nodes WHERE address = ? AND payout = ?").bind(nodeKey, payoutKey).first<{ state: NodeState | null }>();
    if (!row) return { ok: false, code: "not_found", message: "no such node is bound to this wallet" };
    return { ok: false, code: "conflict", message: "this node is suspended by Cloudana; contact support" };
  }
  return { ok: true, state, requeued: 0 };
}

/**
 * Admin: suspend (no new work, live deployments re-queued now — the node is owed a stop for each — and no relay
 * ticket; heartbeats still answer so the node learns to stop) or lift the suspension.
 */
export async function setNodeSuspended(address: string, suspended: boolean, reason: string | null, now = Date.now()): Promise<StateResult> {
  const nodeKey = normalizeAddress(address);
  const state: NodeState = suspended ? "suspended" : "active";
  const r = await getD1()
    .prepare("UPDATE nodes SET state = ?, state_reason = ?, state_at = ? WHERE address = ?")
    .bind(state, suspended ? reason : null, now, nodeKey)
    .run();
  if ((r.meta?.changes ?? 0) === 0) return { ok: false, code: "not_found", message: "unknown node" };
  const requeued = suspended ? await afterNodeSuspended(nodeKey, reason, now) : 0;
  return { ok: true, state, requeued };
}

/**
 * What a suspension does beyond the node row (the row itself is written by the caller): live deployments re-queued,
 * and the relay socket dropped — no probe, check or visitor request reaches the node until it reconnects, and a
 * suspended node gets no ticket to do so. Returns the deployments re-queued.
 */
export async function afterNodeSuspended(nodeKey: string, reason: string | null, now = Date.now()): Promise<number> {
  const { requeueNodeDeployments } = await import("./deployment-duties.service.js");
  const requeued = await requeueNodeDeployments([nodeKey], `node suspended${reason ? `: ${reason}` : ""}`, now);
  const relay = getRelay();
  if (relay) await relay(nodeKey, "/kick").catch(() => undefined);
  return requeued;
}

/** EMA weight for a new throughput sample. */
export const THROUGHPUT_ALPHA = 0.2;

/**
 * The most a single sample may claim, MMAC/s: above any one machine today (an H100 is on the order of 1e6 MMAC/s at
 * int8). A node that already knows the answer (its operator queued the job) can submit the moment the job is
 * delivered; this keeps that trick from buying more than a top machine's weight, and the cluster share cap bounds the
 * rest.
 */
export const THROUGHPUT_SAMPLE_MAX_MMAC_S = 2_000_000;

/** Next throughput from a verified job: n³/1e6 MMAC over the seconds from delivery to submit, capped per sample. */
export function nextThroughput(previous: number, units: number, seconds: number): number {
  const sample = Math.min(units / 1e6 / Math.max(seconds, 0.001), THROUGHPUT_SAMPLE_MAX_MMAC_S);
  return (1 - THROUGHPUT_ALPHA) * previous + THROUGHPUT_ALPHA * sample;
}
