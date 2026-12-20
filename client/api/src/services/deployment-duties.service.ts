/**
 * Orchestrator duties for hosted deployments (V3 §4, docs/IMPL_SPEC_2026-10.md).
 *
 * Global duties run from the cron (runDutiesCron — integration wires the Worker `scheduled` handler),
 * never from a heartbeat, so a swarm of node keys cannot make every heartbeat scan the whole table:
 *   G1. re-queue live deployments of nodes silent for DEAD_NODE_FACTOR × NODE_ACTIVE_SECONDS
 *   G2. preempt the youngest interruptible workstation for on-demand work no online node can take
 *   G3. matmul job assignment (jobs.service runAssignment)
 *   G4. take back deployments a live node never started within DEPLOY_START_TIMEOUT_*; fail after DEPLOY_START_ATTEMPTS
 *   G5. fail work jobs and deployments still queued after QUEUE_DEADLINE_SECONDS (holds released)
 *
 * Per-node duties run inside that node's heartbeat (runDeploymentDuties):
 *   N1. auto-stop this node's workstations past maxHours
 *   N2. assign queued deployments this node can run (capability + fleet + trust tier + region + resource fit; GPUs for workstations),
 *       leaving a fresh container/workstation to a better-fitting live node (best fit, BEST_FIT_GRACE_MS)
 *   N3. probe this node's running/unreachable deployments that are due (content hash when the row has one)
 *   N4. bill this node's running deployments for each full hour since last_billed_at
 *   N5. return the node's instructions: "start" for assigned, "stop" for stopped-but-unconfirmed
 *       and for deployments taken from this node while it was offline
 * plus the node's own status reports (POST /nodes/deployments/{id}/status).
 */
import { createHash } from "node:crypto";
import { getD1 } from "../lib/storage.js";
import { getEnv, isMainnet, MAINNET_HEARTBEAT_SECONDS } from "../config/env.js";
import { log } from "../lib/logger.js";
import { normalizeAddress } from "../lib/eth.js";
import { getBalanceUcld, heldMismatches, hold, holdStatement, release } from "./balance.service.js";
import { getKeyCap, getSpendCap, keyCapRefusal, keyMonthToDateUcld, monthToDateUcld, spendCapRefusal } from "./spend-caps.service.js";
import { queueEvent } from "./webhooks.service.js";
import {
  HOUR_MS,
  SEALED_V2_MIN_AGENT,
  addEvent,
  awaitingSecrets,
  carriesSecrets,
  chargeHour,
  chargeStatements,
  payoutOf,
  unchargedHour,
  endDeployment,
  failEndpoint,
  getDeploymentRow,
  getOwnedRow,
  accountSuspension,
  isSealedV2,
  prepareDeployment,
  suspendedMessage,
  volumeKeptUntil,
  type CreateInput,
  type DeploymentRow,
} from "./deployments.service.js";
import { compareVersions, recommendedAgentVersion } from "./instruction-signing.service.js";
import { markOfflineNodes, pruneNodeStats } from "./node-stats.service.js";
import { sweepIdempotencyKeys } from "../middleware/idempotency.js";

/** Whether a node's agent opens v2 (deployment-bound) sealed secrets; older agents never get a deployment that has any. */
export const opensSealedV2 = (agentVersion: string | null | undefined): boolean =>
  !!agentVersion && compareVersions(agentVersion, SEALED_V2_MIN_AGENT) >= 0;

/** Capability of a node that runs images outside the curated list (agent: CLOUDANA_ANY_IMAGE=1). */
export const ANY_IMAGE_CAPABILITY = "any-image";
import { volumeKeyFor } from "./volume-keys.service.js";
import { TemplateService } from "./template.service.js";
import { effectiveRegionSql, regionLabel } from "./regions.js";
import { COMMUNITY_CAPABILITIES, CONTAINER_VOLUMES_CAPABILITY, endpointAllowed, NAMED_PORTS_CAPABILITY, portNames, usdToUcld, imageAllowed, replicaSpec, requiredCapabilities, trustOf, type ApiKind, type ContainerSpec, type DeploymentKind, type EndpointSpec, type WorkstationSpec } from "./deployment-spec.js";
export { imageAllowed };
import { gpusFit, type Gpu, type GpuRequest } from "./workstation.js";
import { expireQueuedJobs, issueProtocolWork, runAssignment } from "./jobs.service.js";
import { getRelay } from "../lib/relay.js";
import { STREAMS_CAPABILITY } from "../../../../shared/relay-protocol.js";
import { readCapped } from "../lib/read-capped.js";
/** Hosting probes in flight per node at once (the hub reserves PROBE_SLOTS for all of the API's checks). */
const HOSTING_PROBES_AT_ONCE = 2;
import type { NodeManifest } from "./nodes.service.js";

/**
 * Live deployments per node, per kind. Containers are placed by cpu, memory and disk (fits); 50 is only a guard on the
 * node's own bookkeeping (probes, relay routes), far above what the resources of a typical server allow.
 */
export const NODE_CAPACITY: Record<DeploymentKind, number> = { static: 20, container: 50 };
/** Containers on a node outside a verified fleet: its cpu, memory and disk are self-reported, so a node that overstates them draws no more tenants than before. */
const UNVERIFIED_NODE_CONTAINERS = 5;
const PROBE_TIMEOUT_MS = 3000;
/** Probes through the relay cross one more hop (Worker → Durable Object → node socket). */
const RELAY_PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 4 * 1024 * 1024;
/** Inconclusive probes in a row before the next one counts as a failure. */
const INCONCLUSIVE_MAX = 3;
/** Hours billed per heartbeat at most (a long-silent orchestrator catches up over a few beats). */
const MAX_HOURS_PER_BEAT = 24;
/** RAM kept back for the host when fitting containers onto a node. */
const HOST_RESERVE_MB = 1024;
/** Disk kept back for the host (images, logs, the agent): 10 % of the node's disk, at least 20 GB. */
const diskReserveMb = (diskGB: number) => Math.max(20 * 1024, diskGB * 1024 * 0.1);

export interface NodeInstruction {
  id: string;
  /** "purge" = stop and also delete the workstation's volume (owner asked, DELETE ?purge=1). */
  action: "start" | "stop" | "purge";
  kind: ApiKind;
  /** Full spec (container env included) for "start"; null for "stop". */
  spec: Record<string, unknown> | null;
  sealedEnv?: string;
  /** Containers/workstations: the image is on the curated list (or IMAGE_ALLOWLIST). The agent refuses others. */
  imageAllowed?: boolean;
  /** "start": serve it through the node's relay socket (fixed at placement; docs/V4_RELAY_CONTRACT.md). */
  relayed?: boolean;
  /** "start" of a workstation with an encrypted volume: its key, sealed to this node (volume-keys.service.ts). */
  volumeKey?: string;
  /**
   * "start" with sealedEnv of a workstation whose template declares secretEnv: the agent (≥ 1.16.0) takes only these
   * keys from the payload, so sealed env cannot override plain spec env (a Coder workspace's CODER_AGENT_URL). Not sent
   * for containers: the console lets their owner mark any variable secret.
   */
  secretKeys?: string[];
}

const LIVE = "('assigned','running','unreachable')";
/** A node silent for this many NODE_ACTIVE_SECONDS has gone offline: its deployments are re-queued. */
export const DEAD_NODE_FACTOR = 3;

/**
 * Re-queue the live deployments of `rows` (their nodes went offline or were unbound). Billing pauses
 * (last_billed_at cleared) and the current hour's hold stays held for the next node. The old node is
 * owed a "stop" (deployment_stale_nodes) in case it comes back still serving. Secrets were sealed to
 * the old node's key, so they are cleared and the next start waits for the owner to re-seal.
 */
async function requeueRows(
  rows: DeploymentRow[],
  reason: string,
  now: number,
  opts: { settleHour?: boolean; unsealed?: boolean; sealTimeout?: boolean } = {},
): Promise<number> {
  const db = getD1();
  let requeued = 0;
  for (const row of rows) {
    // A container with a volume that ran has its data on that node: like one started again there (volume_node), it is
    // never moved to another node, which would start it on an empty volume.
    if (row.volume_node || (!row.workstation && row.started_at !== null && specOf(row).volume)) {
      // It goes back to stopped (the hold settled as for any stop; the node owes a stop should it come back), and the
      // owner starts it again later.
      if (await endDeployment(row, "stopped", `${reason}; its volume stays on that node — start it again later`, { acked: false, level: "warn", now })) requeued++;
      continue;
    }
    const reseal = row.sealed_env !== null;
    const spec = reseal ? JSON.stringify({ ...JSON.parse(row.spec_json), expectsSecrets: true }) : row.spec_json;
    // Settling the hour it was in captures part of its hold, so the statement that re-queues the row also claims that
    // hold (held_ucld → 0), against the snapshot's amount and billing clock: a bill that ran since the row was read
    // (it charged the hour, moved the clock and re-held) makes this pass skip the row instead of charging it twice.
    const settle = !!opts.settleHour && settleable(row);
    const r = await db
      .prepare(
        "UPDATE deployments SET status = 'queued', status_reason = ?, node = NULL, endpoint = NULL, ssh_endpoint = NULL, web_token = NULL, " +
          "assigned_at = NULL, last_billed_at = NULL, last_probe_at = NULL, probe_fail = 0, sealed_env = NULL, spec_json = ?" +
          (settle ? ", held_ucld = 0" : "") +
          // A secrets timeout counts its cycle in this same statement (only if the re-queue itself lands).
          (opts.sealTimeout ? ", seal_timeouts = COALESCE(seal_timeouts, 0) + 1" : "") +
          // A row that was serving waits for a node anew (the queue deadline runs from here); one never started keeps its clock.
          (row.status !== "assigned" ? ", queued_at = ?" : "") +
          " WHERE id = ? AND status = ? AND node = ?" +
          (settle ? " AND held_ucld = ? AND last_billed_at IS ?" : "") +
          // A row re-queued for never being sealed: only while that is still so (a seal that just landed stays).
          (opts.unsealed ? " AND sealed_env IS NULL AND assigned_at = ?" : ""),
      )
      .bind(reason, spec, ...(row.status !== "assigned" ? [now] : []), row.id, row.status, row.node, ...(settle ? [row.held_ucld, row.last_billed_at] : []), ...(opts.unsealed ? [row.assigned_at] : []))
      .run();
    if ((r.meta?.changes ?? 0) === 0) continue;
    requeued++;
    await db
      .prepare("INSERT OR IGNORE INTO deployment_stale_nodes (deployment_id, node, at) VALUES (?, ?, ?)")
      .bind(row.id, row.node, now)
      .run();
    await addEvent(row.id, "warn", `${reason} — re-queued`, now);
    if (reseal) await addEvent(row.id, "warn", "secrets were sealed to the old node — re-seal them for the next node", now);
    if (settle) await settleElapsed(row, now);
  }
  return requeued;
}

/** A row whose current hour can be settled: it was serving, on a billing clock, with its hour held. */
const settleable = (row: DeploymentRow) => row.status === "running" && row.last_billed_at !== null && row.held_ucld > 0 && !!row.node;

/**
 * A row that was serving until its re-queue (the node is still up; its app failed its probes) pays the elapsed part
 * of the hour it was in, so a tenant whose health path fails at minute 57 does not get 57 free GPU minutes each hour.
 * The hold is then topped back up to a full hour for the next node; an owner who cannot cover that has nothing to
 * re-place, so the (already re-queued) row ends as out of credits and the rest of its hold goes back.
 */
async function settleElapsed(row: DeploymentRow, now: number): Promise<void> {
  // `row` is the snapshot whose hold requeueRows just claimed (the row's held_ucld is 0; the owner's pool still
  // holds `full`): capture the elapsed part, then put a full hour back onto the row — only while it is still live.
  const db = getD1();
  const full = row.held_ucld;
  const elapsed = Math.max(0, Math.min(HOUR_MS, now - row.last_billed_at!));
  const charged = Math.min(full, Math.floor((row.price_ucld_per_hour * elapsed) / HOUR_MS));
  if (charged > 0) {
    const paid = await chargeHour(row, charged, now);
    await addEvent(row.id, paid ? "info" : "warn", paid ? `billed ${charged} µCLD for the ${Math.round(elapsed / 60_000)} min served before the re-queue` : unchargedHour(charged), now);
  }
  if (charged <= 0 || (await hold(row.owner, charged))) {
    const r = await db.prepare("UPDATE deployments SET held_ucld = ? WHERE id = ? AND held_ucld = 0 AND status IN ('queued','assigned','running')").bind(full, row.id).run();
    if ((r.meta?.changes ?? 0) === 0) await release(row.owner, full); // ended meanwhile: nothing will settle it
    return;
  }
  // The owner cannot cover the next hour: the rest of the hold goes back and the (already re-queued) row ends — even
  // when another node claimed it in between: a row that ran on with nothing held would never be billed again.
  const remaining = full - charged;
  const r = await db.prepare("UPDATE deployments SET held_ucld = ? WHERE id = ? AND held_ucld = 0 AND status = 'queued'").bind(remaining, row.id).run();
  if ((r.meta?.changes ?? 0) === 0) {
    if (remaining > 0) await release(row.owner, remaining);
    await endFresh(row.id, "out of credits", now);
    return;
  }
  if (await endDeployment({ ...row, status: "queued", node: null, last_billed_at: null, held_ucld: remaining }, "stopped", "out of credits", { acked: true, level: "warn", now })) {
    await queueStopped(row, "out of credits", now);
  } else {
    await endFresh(row.id, "out of credits", now);
  }
}

/**
 * The row moved (another node claimed it) between a claim and the end: end whatever it is now, never leave it running
 * on nothing. Every caller is billing (out of credits, a spend cap): the owner's webhook hears of it.
 */
async function endFresh(id: string, reason: string, now: number): Promise<void> {
  const fresh = await getDeploymentRow(id);
  if (!fresh || fresh.status === "stopped" || fresh.status === "failed") return;
  if (await endDeployment(fresh, "stopped", reason, { acked: false, level: "warn", now })) await queueStopped(fresh, reason, now);
}

/** `deployment.stopped` for the owner's webhook (webhooks.service); never fails the billing that stopped it. */
async function queueStopped(row: DeploymentRow, reason: string, now: number): Promise<void> {
  await queueEvent(row.owner, "deployment.stopped", { deploymentId: row.parent_id ?? row.id, ...(row.parent_id && { replicaId: row.id }), name: row.name, reason }, null, now).catch((err) =>
    log.api.warn("[deployments] deployment.stopped event not queued:", err),
  );
}

/**
 * A node that begins draining hands back the containers waiting for their secrets on it: no start went out, and the
 * owner would otherwise seal to a node that is leaving (the seal itself is refused on a non-active node).
 */
export async function requeueAwaitingSecrets(node: string, reason: string, now = Date.now()): Promise<number> {
  const rows = await getD1()
    .prepare("SELECT * FROM deployments WHERE node = ? AND status = 'assigned' AND sealed_env IS NULL")
    .bind(normalizeAddress(node))
    .all<DeploymentRow>();
  const waiting = (rows.results ?? []).filter(awaitingSecrets);
  return waiting.length ? requeueRows(waiting, reason, now, { unsealed: true }) : 0;
}

/** G1: re-queue live deployments whose node went offline (all of them, or one owner's). */
export async function requeueDeadNodeDeployments(now = Date.now(), owner?: string): Promise<number> {
  const cutoff = now - DEAD_NODE_FACTOR * getEnv().NODE_ACTIVE_SECONDS * 1000;
  const rows = await getD1()
    .prepare(
      `SELECT d.* FROM deployments d LEFT JOIN nodes n ON n.address = d.node ` +
        `WHERE d.status IN ${LIVE} AND COALESCE(n.last_seen, 0) < ?${owner ? " AND d.owner = ?" : ""}`,
    )
    .bind(...(owner ? [cutoff, normalizeAddress(owner)] : [cutoff]))
    .all<DeploymentRow>();
  return requeueRows(rows.results ?? [], "node went offline", now);
}

/**
 * G4. A deployment that was assigned (its "start" went out on heartbeats) but never reported running or failed within
 * its start timeout is taken back from that node. Without this a node that keeps heartbeating without starting it
 * (a wedged agent, a pull that never ends, an image the engine rejects silently) holds the deployment and the owner's
 * first-hour hold for ever: dead-node re-queue (G1) only fires for silent nodes. It goes back to the queue with that
 * node recorded as having refused it (assign() skips the node for it) and the node owed a "stop" should it start late;
 * after DEPLOY_START_ATTEMPTS timeouts on as many nodes it fails and the hold is released. Rows still waiting for the
 * owner's sealed secrets are not counted: no start was sent.
 */
export async function requeueStuckAssigned(now = Date.now()): Promise<number> {
  const env = getEnv();
  const db = getD1();
  let n = 0;
  // Rows waiting for their secrets on a node that is draining or suspended go back to the queue here as well: the
  // drain route hands them back as it flips the state, but a hand-back that failed (or a drain from before it
  // existed) must not leave a row that no seal can reach — the seal refuses a non-active node — until the secrets
  // timeout fails it. Idempotent: a row already handed back is queued and does not match.
  const parked = await db
    .prepare(
      "SELECT d.*, n.state AS node_state FROM deployments d JOIN nodes n ON n.address = d.node " +
        "WHERE d.status = 'assigned' AND d.sealed_env IS NULL AND COALESCE(n.state, 'active') <> 'active'",
    )
    .all<DeploymentRow & { node_state: string | null }>();
  for (const row of (parked.results ?? []).filter(awaitingSecrets)) {
    n += await requeueRows([row], `node ${row.node} is ${row.node_state ?? "not active"}`, now, { unsealed: true });
  }
  const shortest = Math.min(env.DEPLOY_START_TIMEOUT_SECONDS, env.DEPLOY_START_TIMEOUT_STATIC_SECONDS) * 1000;
  const rows = await db
    .prepare("SELECT * FROM deployments WHERE status = 'assigned' AND node IS NOT NULL AND assigned_at IS NOT NULL AND assigned_at <= ?")
    .bind(now - shortest)
    .all<DeploymentRow>();
  for (const row of rows.results ?? []) {
    const timeoutMs = (row.kind === "static" ? env.DEPLOY_START_TIMEOUT_STATIC_SECONDS : env.DEPLOY_START_TIMEOUT_SECONDS) * 1000;
    if (awaitingSecrets(row)) {
      // No start went out, so the start timeout does not apply — but the row holds one of the node's container slots.
      // An owner who never comes back to seal loses the deployment after DEPLOY_SECRETS_TIMEOUT_SECONDS (hold released).
      const limit = env.DEPLOY_SECRETS_TIMEOUT_SECONDS * 1000;
      if (row.assigned_at! <= now - limit) {
        const hours = Math.round(limit / 3_600_000);
        if (row.parent_id) {
          // An endpoint replica is not failed on its own (nothing would replace it; the endpoint would run short one
          // replica while priced for all): it goes back to the queue, refused by this node so it is not claimed
          // straight back — for DEPLOY_START_ATTEMPTS cycles (counted in seal_timeouts, apart from start timeouts).
          // After that the endpoint is abandoned: every replica and the parent fail and the holds come back.
          const cycles = (row.seal_timeouts ?? 0) + 1;
          if (cycles >= env.DEPLOY_START_ATTEMPTS) {
            const reason = `secrets were not sealed within ${hours} h of assignment, ${cycles} times — endpoint abandoned`;
            // This replica first, and only while still unsealed: a seal that just landed keeps the endpoint.
            if (!(await endDeployment(row, "failed", reason, { acked: false, level: "error", now, unsealedSince: row.assigned_at! }))) continue;
            n += 1 + (await failEndpoint(row.parent_id, reason, now));
            continue;
          }
          n += await requeueRows([row], `${nodeRefusalPrefix(row.node!)} secrets were not sealed within ${hours} h of assignment`, now, { unsealed: true, sealTimeout: true });
          continue;
        }
        // Only while still unsealed: a seal that lands between this read and the write is not failed.
        const ended = await endDeployment(row, "failed", `secrets were not sealed within ${hours} h of assignment`, { acked: false, level: "error", now, unsealedSince: row.assigned_at! });
        if (ended) n++;
      }
      continue;
    }
    if (row.assigned_at! > now - timeoutMs) continue;
    const attempts = (row.start_attempts ?? 0) + 1;
    const minutes = Math.round(timeoutMs / 60_000);
    if (row.volume_node) {
      // Pinned to its volume's node: there is no other node to try, so one timeout ends it (requeueRows stops it).
      n += await requeueRows([row], `its node did not start it within ${minutes} min`, now);
      continue;
    }
    if (attempts >= env.DEPLOY_START_ATTEMPTS) {
      // endDeployment leaves stop_acked_at NULL (the node may still start it late and must be told to stop) and
      // releases the whole hold: nothing was served.
      const ended = await endDeployment(row, "failed", `not started by ${attempts} nodes within ${minutes} min each`, { acked: false, level: "error", now });
      if (ended) n++;
      continue;
    }
    const r = await db
      .prepare("UPDATE deployments SET start_attempts = ? WHERE id = ? AND status = 'assigned' AND node = ? AND COALESCE(start_attempts, 0) = ?")
      .bind(attempts, row.id, row.node, attempts - 1)
      .run();
    if ((r.meta?.changes ?? 0) === 0) continue;
    n += await requeueRows([row], `${nodeRefusalPrefix(row.node!)} did not start it within ${minutes} min`, now);
  }
  return n;
}

/** Re-queue everything live on `nodes` (they were unbound: fleet revoked or node evicted). */
export async function requeueNodeDeployments(nodes: string[], reason: string, now = Date.now()): Promise<number> {
  if (nodes.length === 0) return 0;
  const rows = await getD1()
    .prepare(`SELECT * FROM deployments WHERE status IN ${LIVE} AND node IN (${nodes.map(() => "?").join(",")})`)
    .bind(...nodes.map(normalizeAddress))
    .all<DeploymentRow>();
  return requeueRows(rows.results ?? [], reason, now);
}

/**
 * B-9 sweep (every cron tick): any live deployment whose node is no longer in the fleet it is pinned to goes back to
 * the queue — whatever moved the node (a fleet move whose hand-back failed, a direct database change). Idempotent.
 */
export async function requeueMispinned(now = Date.now()): Promise<number> {
  const rows = await getD1()
    .prepare(
      `SELECT d.* FROM deployments d JOIN nodes n ON n.address = d.node WHERE d.status IN ${LIVE} ` +
        "AND json_extract(d.spec_json, '$.placement.fleetId') IS NOT NULL " +
        "AND (n.fleet_id IS NULL OR n.fleet_id <> json_extract(d.spec_json, '$.placement.fleetId'))",
    )
    .all<DeploymentRow>();
  return requeueRows(rows.results ?? [], "its node is no longer in the fleet it is pinned to", now);
}

/**
 * B-9: a node that moved into another fleet hands back what is pinned to a different one (the pin is the fleet), and
 * (docs/TRUST_TIERS.md §3) its trust "verified" work when the fleet it joined is not verified.
 */
export async function requeuePinnedOffFleet(node: string, fleetId: string, now = Date.now()): Promise<number> {
  const rows = await getD1()
    .prepare(
      `SELECT * FROM deployments WHERE node = ? AND status IN ${LIVE} AND (` +
        "(json_extract(spec_json, '$.placement.fleetId') IS NOT NULL AND json_extract(spec_json, '$.placement.fleetId') <> ?) " +
        "OR (kind = 'container' AND COALESCE(json_extract(spec_json, '$.trust'), 'verified') = 'verified' " +
        "AND NOT EXISTS (SELECT 1 FROM fleets f WHERE f.id = ? AND f.verified_at IS NOT NULL AND f.revoked_at IS NULL)))",
    )
    .bind(normalizeAddress(node), fleetId, fleetId)
    .all<DeploymentRow>();
  return requeueRows(rows.results ?? [], "its node moved to another fleet that is pinned elsewhere or not verified", now);
}

/**
 * B-9: once a fleet is revoked no node can ever be in it again, so what is pinned to it could never be placed. It
 * fails instead of waiting for ever on its owner's hold: the hold comes back, a node still holding it is owed a stop,
 * and an endpoint fails with every replica. Run after the fleet's live deployments were re-queued.
 */
export async function failPinnedTo(fleetId: string, now = Date.now()): Promise<number> {
  const rows = await getD1()
    .prepare(
      "SELECT * FROM deployments WHERE kind = 'container' AND parent_id IS NULL AND status IN ('queued','assigned','running','unreachable') " +
        "AND json_extract(spec_json, '$.placement.fleetId') = ?",
    )
    .bind(fleetId)
    .all<DeploymentRow>();
  const reason = `its fleet ${fleetId} was revoked; a pinned deployment runs on no other fleet`;
  let n = 0;
  for (const row of rows.results ?? []) {
    if (row.replicas > 0) n += await failEndpoint(row.id, reason, now);
    else if (await endDeployment(row, "failed", reason, { acked: false, level: "error", now })) n++;
  }
  return n;
}

/**
 * G5. A deployment still waiting for a node QUEUE_DEADLINE_SECONDS after it was queued (created, started again, or taken
 * from a node it was serving on; a node refusing it does not restart the clock, so two refusing nodes cannot pass it
 * back and forth for ever) fails and its hold comes back. An endpoint replica fails its endpoint, unless another of its
 * replicas is serving.
 */
export async function failQueuedPastDeadline(now = Date.now()): Promise<number> {
  const seconds = getEnv().QUEUE_DEADLINE_SECONDS;
  const rows = await getD1()
    .prepare(
      "SELECT * FROM deployments d WHERE status = 'queued' AND replicas = 0 AND COALESCE(queued_at, created_at) < ? AND (parent_id IS NULL " +
        "OR NOT EXISTS (SELECT 1 FROM deployments s WHERE s.parent_id = d.parent_id AND s.status = 'running')) ORDER BY created_at LIMIT 50",
    )
    .bind(now - seconds * 1000)
    .all<DeploymentRow>();
  const reason = `no node could take it within ${Math.round(seconds / 3600)} h of queueing`;
  let n = 0;
  for (const row of rows.results ?? []) {
    if (row.parent_id) n += await failEndpoint(row.parent_id, reason, now);
    else if (await endDeployment(row, "failed", reason, { acked: false, level: "error", now })) n++;
  }
  return n;
}

/**
 * docs/TRUST_TIERS.md §3 rule 3: a fleet that is no longer verified hands back what runs on it at trust "verified" (a
 * spec without a tier counts as verified); assign() then places it only on verified fleets. Work pinned to this fleet
 * waits in the queue until the fleet is verified again (unlike a revocation, un-verifying can be undone). Idempotent.
 */
export async function requeueUnverified(fleetId: string, now = Date.now()): Promise<number> {
  const rows = await getD1()
    .prepare(
      `SELECT d.* FROM deployments d JOIN nodes n ON n.address = d.node WHERE n.fleet_id = ? AND d.kind = 'container' AND d.status IN ${LIVE} ` +
        "AND COALESCE(json_extract(d.spec_json, '$.trust'), 'verified') = 'verified'",
    )
    .bind(fleetId)
    .all<DeploymentRow>();
  return requeueRows(rows.results ?? [], `its node's fleet ${fleetId} is no longer verified (trust tier verified)`, now);
}

type Queued = Pick<DeploymentRow, "id" | "kind" | "spec_json" | "sealed_env" | "workstation" | "parent_id">;
const QUEUED_COLS = "id, kind, spec_json, sealed_env, workstation, parent_id, status_reason, created_at";

/** What a node has in use for containers + workstations (they share its maxContainers). */
interface NodeState {
  caps: string[];
  gpus: Gpu[];
  /** Millicores / MB the node has for tenants (manifest minus a host reserve). */
  cpuCapacity: number;
  memCapacityMb: number;
  /** MB of disk for tenants' storage and volumes; Infinity when the agent does not report its disk (before 1.18.0). */
  diskCapacityMb: number;
  /** NODE_CAPACITY.container in a verified fleet, else UNVERIFIED_NODE_CONTAINERS. */
  maxContainers: number;
  containers: number;
  gpusUsed: number;
  cpuUsed: number;
  memUsedMb: number;
  diskUsedMb: number;
}

type NodeHardware = Pick<NodeManifest, "cpuThreads" | "ramGB" | "gpus" | "diskGB">;

function nodeState(caps: string[], hw: Partial<NodeHardware> | null | undefined, fleetVerified: boolean): NodeState {
  return {
    caps,
    gpus: (hw?.gpus ?? []) as Gpu[],
    cpuCapacity: Math.max(0, (hw?.cpuThreads ?? 0) * 1000),
    memCapacityMb: Math.max(0, (hw?.ramGB ?? 0) * 1024 - HOST_RESERVE_MB),
    diskCapacityMb: hw?.diskGB ? Math.max(0, hw.diskGB * 1024 - diskReserveMb(hw.diskGB)) : Infinity,
    maxContainers: fleetVerified ? NODE_CAPACITY.container : UNVERIFIED_NODE_CONTAINERS,
    containers: 0,
    gpusUsed: 0,
    cpuUsed: 0,
    memUsedMb: 0,
    diskUsedMb: 0,
  };
}

/** Disk a deployment holds on its node: its writable layer cap plus its volume. */
const diskMbOf = (spec: Partial<ContainerSpec & WorkstationSpec>) => (spec.storageMb ?? 0) + (spec.volume?.sizeGb ?? 0) * 1024;

/**
 * MB of disk per node held by ended deployments whose volume the node still keeps (volumeKeptUntil): no longer live,
 * but their volume can be started again there, so it stays counted. All nodes, or only `node`.
 */
async function keptVolumeMb(now: number, node?: string): Promise<Map<string, number>> {
  const rows = await getD1()
    .prepare(`SELECT status, node, purge_pending, stopped_at, stop_acked_at, spec_json FROM deployments WHERE ${MAYBE_KEPT_SQL} ` + (node ? "AND node = ?" : ""))
    .bind(...(node ? [now - 31 * 86_400_000, node] : [now - 31 * 86_400_000]))
    .all<Pick<DeploymentRow, "status" | "node" | "purge_pending" | "stopped_at" | "stop_acked_at" | "spec_json">>();
  const out = new Map<string, number>();
  for (const r of rows.results ?? []) out.set(r.node!, (out.get(r.node!) ?? 0) + keptMb(r, now));
  return out;
}

/** Ended containers that may still keep a volume on their node (bind: now − 31 days); keptMb() decides. */
const MAYBE_KEPT_SQL =
  "kind = 'container' AND json_extract(spec_json, '$.volume') IS NOT NULL AND status IN ('stopped','failed') AND node IS NOT NULL AND stopped_at > ?";
/** MB of disk an ended row's volume still holds on its node (0 once volumeKeptUntil() says it is gone). */
const keptMb = (r: Pick<DeploymentRow, "status" | "node" | "purge_pending" | "stopped_at" | "stop_acked_at" | "spec_json">, now: number) =>
  volumeKeptUntil(r, now) === null ? 0 : (specOf(r).volume?.sizeGb ?? 0) * 1024;

const specOf = (r: Pick<DeploymentRow, "spec_json">) => JSON.parse(r.spec_json) as ContainerSpec & Partial<WorkstationSpec>;
const gpuRequest = (r: Pick<DeploymentRow, "workstation" | "spec_json">): GpuRequest | undefined => specOf(r).gpu;
const gpusHeld = (r: Pick<DeploymentRow, "workstation" | "spec_json">) => gpuRequest(r)?.count ?? 0;

/**
 * docs/WORKSTATIONS.md §3 + spec: container capability, gpu capability if GPUs are asked for, free matching
 * GPUs, under the node's maxContainers, and the spec's cpu, memory and disk (storage + volume) fit what the node has left.
 */
function fits(q: Pick<DeploymentRow, "workstation" | "spec_json">, n: NodeState): boolean {
  if (!neededCapabilities(q).every((c) => n.caps.includes(c)) || n.containers >= n.maxContainers) return false;
  const spec = specOf(q);
  if (n.cpuUsed + (spec.cpu ?? 0) > n.cpuCapacity || n.memUsedMb + (spec.memMb ?? 0) > n.memCapacityMb) return false;
  if (n.diskUsedMb + diskMbOf(spec) > n.diskCapacityMb) return false;
  return gpusFit(n.gpus, n.gpusUsed, gpuRequest(q));
}

/**
 * SQL prefilter for queued rows, the size half of fits(): the spec's cpu, memory, disk (storage + volume) and GPU count
 * are at most the binds specWithin() gives. fits() stays the authority (GPU tier and vRAM, capabilities).
 */
const SPEC_WITHIN_SQL =
  "COALESCE(json_extract(spec_json, '$.cpu'), 0) <= ? AND COALESCE(json_extract(spec_json, '$.memMb'), 0) <= ? " +
  "AND COALESCE(json_extract(spec_json, '$.storageMb'), 0) + COALESCE(json_extract(spec_json, '$.volume.sizeGb'), 0) * 1024 <= ? " +
  "AND COALESCE(json_extract(spec_json, '$.gpu.count'), 0) <= ?";
const specWithin = (cpu: number, memMb: number, diskMb: number, gpus: number) => [cpu, memMb, Number.isFinite(diskMb) ? diskMb : Number.MAX_SAFE_INTEGER, gpus];

/**
 * The capabilities a node needs for a container row: container, container-volumes for a plain container with a volume,
 * named-ports and relay for named ports, gpu when GPUs are asked for, any-image when the image
 * is not curated (the agent refuses it otherwise), and requiredCapabilities (machines: encrypted-volumes, sandbox, relay + relay-streams).
 */
const neededCapabilities = (q: Pick<DeploymentRow, "workstation" | "spec_json">) => [
  "container",
  ...(!q.workstation && specOf(q).volume ? [CONTAINER_VOLUMES_CAPABILITY] : []),
  // Named ports are reached only through the relay (<id>--<name>): a relayed agent that maps them.
  ...(portNames(specOf(q)).length ? [NAMED_PORTS_CAPABILITY, "relay"] : []),
  ...((gpuRequest(q)?.count ?? 0) > 0 ? ["gpu"] : []),
  ...(imageAllowed(String(specOf(q).image ?? "")) ? [] : [ANY_IMAGE_CAPABILITY]),
  ...requiredCapabilities(specOf(q)),
];

function addUsage(n: NodeState, r: Pick<DeploymentRow, "workstation" | "spec_json">, sign: 1 | -1): void {
  const spec = specOf(r);
  n.containers += sign;
  n.gpusUsed += sign * gpusHeld(r);
  n.cpuUsed += sign * (spec.cpu ?? 0);
  n.memUsedMb += sign * (spec.memMb ?? 0);
  n.diskUsedMb += sign * diskMbOf(spec);
}

/**
 * The SQL condition (and its binds) that `node` may take `q` now, for the statement that places it: the node is active,
 * in the fleet `q` is pinned to (B-9), in a verified, unrevoked fleet when `q` is trust "verified" (TRUST_TIERS §3), in
 * the region `q` asks for (its fleet's override, else its own; docs/REGIONS.md), and announces every one of `caps`.
 * Shared by claim() and startAgain().
 */
function nodeTakes(node: string, q: Pick<DeploymentRow, "kind" | "spec_json">, caps: string[] = []): [string, unknown[]] {
  const pin = q.kind === "container" ? specOf(q).placement?.fleetId ?? null : null;
  const region = q.kind === "container" ? specOf(q).placement?.region ?? null : null;
  const verified = q.kind === "container" && trustOf(specOf(q)) === "verified" ? 1 : 0;
  return [
    "EXISTS (SELECT 1 FROM nodes WHERE address = ? AND COALESCE(state, 'active') = 'active' AND (? IS NULL OR fleet_id = ?) " +
      "AND (? = 0 OR EXISTS (SELECT 1 FROM fleets f WHERE f.id = nodes.fleet_id AND f.verified_at IS NOT NULL AND f.revoked_at IS NULL)) " +
      `AND (? IS NULL OR ${effectiveRegionSql("nodes")} = ?)` +
      caps.map(() => " AND EXISTS (SELECT 1 FROM json_each(nodes.work_types) c WHERE c.value = ?)").join("") +
      ")",
    [node, pin, pin, verified, region, region, ...caps],
  ];
}

async function claim(node: string, q: Queued, now: number, relayed: boolean, streams = false): Promise<boolean> {
  // Workstations need SSH and WebSockets (Jupyter kernels, terminals): relayed only on a node whose agent carries
  // byte streams (`relay-streams`); elsewhere they stay direct (B-13 retires that once nodes upgrade).
  relayed = relayed && (!q.workstation || streams);
  const db = getD1();
  const [takes, binds] = nodeTakes(node, q);
  const r = await db
    // The node's state is checked in the same statement: a suspension or drain that landed after this heartbeat's
    // snapshot of the node row cannot be raced into a placement. So is its fleet for a pinned deployment (B-9): an
    // eviction or revocation since the snapshot cannot either; nor, for trust "verified", an un-verify (TRUST_TIERS §3).
    .prepare(`UPDATE deployments SET status = 'assigned', node = ?, assigned_at = ?, relayed = ? WHERE id = ? AND status = 'queued' AND ${takes}`)
    .bind(node, now, relayed ? 1 : 0, q.id, ...binds)
    .run();
  if ((r.meta?.changes ?? 0) === 0) return false;
  // Back on the node that lost it: its "start" replaces the owed stop.
  await db.prepare("DELETE FROM deployment_stale_nodes WHERE deployment_id = ? AND node = ?").bind(q.id, node).run();
  await addEvent(q.id, "info", `assigned to node ${node}`, now);
  if (awaitingSecrets(q)) await addEvent(q.id, "info", "waiting for sealed secrets", now);
  return true;
}

/**
 * Whether this API runs the relay (the binding is installed and nodes can get tickets). Then the relay is how sites
 * and containers are served, and a node that is not on it takes GPU workstations only (owner decision 2026-10-21,
 * B-13): direct (public-IP) serving stays only for workstations, until the relay carries their WebSockets. Without a
 * relay (local stacks, the Node runtime) direct nodes serve everything, as before.
 */
const relayRunning = () => getRelay() !== null && !!getEnv().RELAY_TICKET_SECRET;
/** The B-13 rule, shared by assign() and preemptForOnDemand(): may this node serve `q` given how it is reached? */
const reachableFor = (q: Pick<Queued, "workstation">, relayed: boolean) => !!q.workstation || relayed || !relayRunning();
/**
 * The B-9 rule, shared by assign() and preemptForOnDemand() (claim() checks it again in its statement): a deployment
 * pinned to a fleet (spec.placement.fleetId) runs only on a node of that fleet.
 */
const fleetAllows = (q: Pick<Queued, "spec_json">, fleetId: string | null) => {
  const pin = specOf(q).placement?.fleetId;
  return !pin || pin === fleetId;
};
/**
 * The region rule (docs/REGIONS.md), shared by assign(), preemptForOnDemand() and resume (claim() and startAgain() check
 * it again in their statements): a deployment with spec.placement.region runs only on a node whose effective region
 * (its fleet's override, else its own) is that one.
 */
const regionAllows = (q: Pick<Queued, "spec_json">, region: string | null) => {
  const want = specOf(q).placement?.region;
  return !want || want === region;
};

/** A node's effective region (docs/REGIONS.md): its fleet's override, else the region derived from its requests. */
async function nodeRegion(node: string): Promise<string | null> {
  const r = await getD1().prepare(`SELECT ${effectiveRegionSql("nodes")} AS region FROM nodes WHERE address = ?`).bind(node).first<{ region: string | null }>();
  return r?.region ?? null;
}

/**
 * The trust-tier rule (docs/TRUST_TIERS.md §3), shared by assign() and preemptForOnDemand() (claim() checks the fleet
 * again in its statement): verified runs only on a node of a verified, unrevoked fleet; community only on a node that
 * advertises every COMMUNITY_CAPABILITIES, and never with GPUs (the sandbox covers non-GPU containers only) or an
 * image outside the curated list (create refuses both specs; this keeps any such row off community nodes). It combines
 * with a pin: pinned + verified = that fleet, and it is verified.
 */
export const tierAllows = (q: Pick<Queued, "spec_json">, fleetVerified: boolean, caps: string[]) =>
  trustOf(specOf(q)) === "verified"
    ? fleetVerified
    : (specOf(q).gpu?.count ?? 0) === 0 && imageAllowed(String(specOf(q).image ?? "")) && COMMUNITY_CAPABILITIES.every((c) => caps.includes(c));

/** Whether a fleet is verified and not revoked (TRUST_TIERS §3 rule 3). */
async function isFleetVerified(fleetId: string): Promise<boolean> {
  return !!(await getD1().prepare("SELECT 1 FROM fleets WHERE id = ? AND verified_at IS NOT NULL AND revoked_at IS NULL").bind(fleetId).first());
}

// ── Resume (docs/WORKSTATIONS.md §11.4) ──────────────────────────────────────
export type StartResult =
  | { ok: true }
  | { ok: false; code: "not_found" | "conflict" | "validation_failed" | "unprocessable" | "forbidden"; message: string };

/** The capabilities a node must announce to take `row` back: what fits() needs, plus the sandbox for trust community. */
const resumeCapabilities = (row: DeploymentRow) => [
  ...neededCapabilities(row),
  ...(trustOf(specOf(row)) === "community" ? COMMUNITY_CAPABILITIES : []),
];

/**
 * Why `row`'s node may not take it back now, by the rules assign() and claim() apply to any placement: the node is bound
 * and active, still in the fleet the row is pinned to, of a verified fleet for trust "verified" (sandboxed for
 * community), announces the capabilities it needs, and runs its image (still curated, or the node runs any image). Null when it may.
 */
async function resumeRefusal(row: DeploymentRow): Promise<string | null> {
  const n = await getD1()
    .prepare("SELECT payout, state, fleet_id, work_types FROM nodes WHERE address = ?")
    .bind(row.node)
    .first<{ payout: string | null; state: string | null; fleet_id: string | null; work_types: string | null }>();
  if (!n?.payout) return "its node left the network: the volume went with it";
  const state = n.state ?? "active";
  if (state !== "active") return `its node is ${state}: it takes no work now`;
  if (!fleetAllows(row, n.fleet_id)) return "its node is no longer in the fleet it is pinned to";
  const want = specOf(row).placement?.region;
  if (want && !regionAllows(row, await nodeRegion(row.node!))) return `its node is no longer in region ${regionLabel(want) ?? want}`;
  const caps = JSON.parse(n.work_types ?? "[]") as string[];
  if (!tierAllows(row, !!n.fleet_id && (await isFleetVerified(n.fleet_id)), caps)) {
    return trustOf(specOf(row)) === "verified"
      ? "its node's fleet is no longer verified (trust verified runs only on verified fleets)"
      : `its node no longer announces ${COMMUNITY_CAPABILITIES.join(" and ")} (trust community)`;
  }
  // An image dropped from the curated list runs again only on a node that runs any image.
  if (!imageAllowed(String(specOf(row).image ?? "")) && !caps.includes(ANY_IMAGE_CAPABILITY)) return "its image is no longer on the curated list";
  const missing = resumeCapabilities(row).filter((c) => !caps.includes(c));
  if (missing.length) return `its node no longer announces ${missing.join(", ")}`;
  return null;
}

/**
 * Start again without a volume (hosting foundations A3): nothing ties it to its old node, so it goes back to the queue
 * and placement chooses a node, as at create (the first hour held, the monthly cap checked). Secrets were sealed to the
 * old node's key: they are dropped and the start waits for the owner to seal them again (expectsSecrets), as a re-queue
 * does. The old node must have confirmed the stop, so a late "stopped" report cannot end the new run.
 */
async function startFresh(row: DeploymentRow, secrets: { sealedEnv: string; node?: string } | undefined, now: number): Promise<StartResult> {
  if (secrets) return { ok: false, code: "validation_failed", message: "sealedEnv: a deployment without a volume may land on any node — seal after it is assigned (PATCH /deployments/{id}/secrets)" };
  if (row.node && row.stop_acked_at === null) return { ok: false, code: "conflict", message: "its node has not confirmed the stop yet: try again once it has (usually within a minute)" };
  // Pinned to a fleet that is gone or revoked: nothing would ever place it (create refuses the same pin).
  const pin = row.kind === "static" ? undefined : specOf(row).placement?.fleetId;
  if (pin && !(await getD1().prepare("SELECT 1 FROM fleets WHERE id = ? AND revoked_at IS NULL").bind(pin).first())) {
    return { ok: false, code: "conflict", message: `its fleet ${pin} was revoked or removed; a pinned deployment runs on no other fleet — deploy it anew` };
  }
  const price = row.price_ucld_per_hour;
  const capped = (await spendCapRefusal(row.owner, price, now)) ?? (await keyCapRefusal(row.created_by_key, price, now));
  if (capped) return { ok: false, code: "unprocessable", message: capped };
  if (!(await hold(row.owner, price))) return { ok: false, code: "unprocessable", message: `Insufficient credits: the first hour costs ${price} µCLD` };
  const reseal = row.sealed_env !== null;
  const spec = reseal ? JSON.stringify({ ...JSON.parse(row.spec_json), expectsSecrets: true }) : row.spec_json;
  const r = await getD1()
    .prepare(
      "UPDATE deployments SET status = 'queued', status_reason = NULL, node = NULL, assigned_at = NULL, started_at = NULL, stopped_at = NULL, " +
        "stop_acked_at = NULL, endpoint = NULL, ssh_endpoint = NULL, web_token = NULL, last_billed_at = NULL, last_probe_at = NULL, last_ok_at = NULL, " +
        "probe_fail = 0, probe_inconclusive = 0, start_attempts = 0, seal_timeouts = 0, held_ucld = ?, volume_node = NULL, sealed_env = NULL, spec_json = ?, queued_at = ? " +
        "WHERE id = ? AND status = ? AND held_ucld = 0 AND (node IS NULL OR stop_acked_at IS NOT NULL) " +
        "AND NOT EXISTS (SELECT 1 FROM account_suspensions WHERE address = ?)",
    )
    .bind(price, spec, now, row.id, row.status, row.owner)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    await release(row.owner, price);
    return { ok: false, code: "conflict", message: "it changed while starting — retry" };
  }
  await addEvent(row.id, "info", "started again by the owner — waiting for a node", now);
  if (reseal) await addEvent(row.id, "warn", "secrets were sealed to the old node — seal them again once it is assigned", now);
  return { ok: true };
}

/**
 * Owner resume (docs/WORKSTATIONS.md §11.4): a stopped deployment with a volume (or a failed one whose volume is still kept) starts
 * again on the same node, where its volume is. The first hour is held as at create; the row goes back to `assigned` on
 * that node with its per-run fields reset and `volume_node` set, so no re-queue moves it elsewhere. The next heartbeat
 * sends `start` with the spec and, for an encrypted volume, the sealed key stored for (id, node): the same key, so the
 * agent reopens the same volume. The node must have confirmed the stop (its volume is closed and kept, and a late
 * "stopped" report cannot end the new run), and must still be one placement would choose (resumeRefusal) — checked
 * again in the statement that re-assigns it, with the owner's suspension, so neither can be raced in.
 *
 * `secrets`: a workstation whose template declares secretEnv (expectsSecrets) may carry a new sealed payload for this
 * run — sealed to its node with the deployment-bound aad, as PATCH /secrets takes it — which replaces the stored one in
 * the same statement (a Coder workspace's agent token is new on every start). Without it the stored payload, sealed to
 * the same node, goes out again; a row that has none waits for PATCH /secrets as at create.
 */
export async function startAgain(owner: string, id: string, secrets?: { sealedEnv: string; node?: string }, now = Date.now()): Promise<StartResult> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (row.replicas > 0 || row.parent_id) return { ok: false, code: "validation_failed", message: "an endpoint (or one of its replicas) is not started again: deploy it anew" };
  const suspension = await accountSuspension(row.owner);
  if (suspension) return { ok: false, code: "forbidden", message: suspendedMessage(suspension.reason) };
  if (row.status !== "stopped" && row.status !== "failed") return { ok: false, code: "conflict", message: `it is ${row.status}: only a stopped one can be started again` };
  if (row.kind === "static" || !specOf(row).volume) return startFresh(row, secrets, now);
  // A plain container whose volume was never made (no node) or not kept (keepDays 0) has nothing to resume: it starts
  // again on a fresh one, anywhere.
  if (!row.workstation && (!row.node || !specOf(row).volume!.keepDays)) return startFresh(row, secrets, now);
  if (row.purge_pending) return { ok: false, code: "conflict", message: "its volume was purged: there is nothing to start again" };
  if (!row.node) return { ok: false, code: "conflict", message: "it never reached a node, so no volume was kept" };
  const keepDays = specOf(row).volume?.keepDays ?? 0;
  if (keepDays <= 0) return { ok: false, code: "conflict", message: "its volume was not kept (keepDays 0): deploy a new one" };
  if (row.stop_acked_at === null) return { ok: false, code: "conflict", message: "its node has not confirmed the stop yet: try again once it has (usually within a minute)" };
  if (volumeKeptUntil(row, now) === null) {
    return { ok: false, code: "conflict", message: `volume no longer kept: its node keeps it ${keepDays} ${keepDays === 1 ? "day" : "days"} after the stop` };
  }
  if (secrets) {
    if (specOf(row).expectsSecrets !== true) {
      return { ok: false, code: "validation_failed", message: "sealedEnv: this workstation takes no sealed secrets (its template declares none)" };
    }
    if (!isSealedV2(secrets.sealedEnv)) {
      return {
        ok: false,
        code: "validation_failed",
        message: "sealedEnv must be a v2 payload bound to this deployment (shared/sealed.ts seal(pubkey, plaintext, sealedEnvAad(id)))",
      };
    }
    if (!secrets.node) return { ok: false, code: "validation_failed", message: "node: name the node the payload was sealed to" };
    if (normalizeAddress(secrets.node) !== row.node) {
      return { ok: false, code: "conflict", message: `its volume is kept on node ${row.node}, not ${normalizeAddress(secrets.node)}: seal to that node's key (nodePubkey on GET /deployments/{id})` };
    }
  }
  const refused = await resumeRefusal(row);
  if (refused) return { ok: false, code: "conflict", message: refused };
  const price = row.price_ucld_per_hour;
  const capped = (await spendCapRefusal(row.owner, price, now)) ?? (await keyCapRefusal(row.created_by_key, price, now));
  if (capped) return { ok: false, code: "unprocessable", message: capped };
  if (!(await hold(row.owner, price))) return { ok: false, code: "unprocessable", message: `Insufficient credits: the first hour costs ${price} µCLD` };
  const [takes, binds] = nodeTakes(row.node, row, resumeCapabilities(row));
  const r = await getD1()
    .prepare(
      "UPDATE deployments SET status = 'assigned', status_reason = NULL, assigned_at = ?, started_at = NULL, stopped_at = NULL, stop_acked_at = NULL, " +
        "endpoint = NULL, ssh_endpoint = NULL, web_token = NULL, last_billed_at = NULL, last_probe_at = NULL, last_ok_at = NULL, probe_fail = 0, " +
        "probe_inconclusive = 0, start_attempts = 0, seal_timeouts = 0, held_ucld = ?, volume_node = node, sealed_env = COALESCE(?, sealed_env) " +
        "WHERE id = ? AND status = ? AND node = ? AND purge_pending = 0 AND held_ucld = 0 AND stop_acked_at IS NOT NULL " +
        // The placement rules and the owner's standing, in the same statement: a fleet un-verified or revoked, a node
        // drained, unbound or stripped of a capability, or a suspension since the checks above cannot be raced in.
        `AND ${takes} AND EXISTS (SELECT 1 FROM nodes WHERE address = ? AND payout IS NOT NULL) ` +
        "AND NOT EXISTS (SELECT 1 FROM account_suspensions WHERE address = ?)",
    )
    .bind(now, price, secrets?.sealedEnv ?? null, id, row.status, row.node, ...binds, row.node, row.owner)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    await release(row.owner, price);
    const s = await accountSuspension(row.owner);
    if (s) return { ok: false, code: "forbidden", message: suspendedMessage(s.reason) };
    const fresh = await getDeploymentRow(id);
    const why = fresh && fresh.status === row.status ? await resumeRefusal(fresh) : null;
    return { ok: false, code: "conflict", message: why ?? "deployment changed while starting — retry" };
  }
  await addEvent(id, "info", `started again by the owner on node ${row.node}; first hour held${secrets ? "; sealed secrets replaced for this run" : ""}`, now);
  return { ok: true };
}

/** A node as placement sees it from the nodes table: what it has in use and how it is reached and trusted. */
type NodeView = NodeState & { publicHost: boolean; sealedV2: boolean; relayed: boolean; streams: boolean; fleetId: string | null; fleetVerified: boolean; region: string | null };

/**
 * The rules assign() checks inline for the heartbeating node, for any other node (preemption, best fit): workstations
 * only on a verified public host or a relay-streams node; secrets only on an agent that opens them; while the relay
 * runs, a node off it serves workstations only; a pinned deployment only on its fleet's nodes; its trust tier only on
 * a verified fleet or a sandboxed node; its region only on a node there.
 */
const canTake = (q: Queued, s: NodeView) =>
  (!q.workstation || s.publicHost || s.streams) &&
  (!carriesSecrets(q) || s.sealedV2) &&
  reachableFor(q, s.relayed) &&
  fleetAllows(q, s.fleetId) &&
  tierAllows(q, s.fleetVerified, s.caps) &&
  regionAllows(q, s.region);

/** `node` just refused `q` (its status_reason says so): assign() skips that node for it. */
const refusedBy = (q: Pick<DeploymentRow, "status_reason">, node: string) =>
  q.status_reason === gpuRefusalReason(node) || !!q.status_reason?.startsWith(nodeRefusalPrefix(node));

/**
 * Best fit, nothing starves (docs/WORKSTATIONS.md §3). Placement is pulled: a node claims queued work on its own
 * heartbeat. While a deployment has been queued for less than BEST_FIT_GRACE_MS (two 15 s heartbeats), a node that
 * fits it still skips it when another live node that passes every same rule is a better fit by fitScore(); that node
 * claims it on its next heartbeat. After the grace any node that fits takes it, as before.
 */
export const BEST_FIT_GRACE_MS = 30_000;
/** Two heartbeats: 30 s on testnet, 60 s on mainnet (30 s beats). */
export function bestFitGraceMs(): number {
  return isMainnet() ? 2 * MAINNET_HEARTBEAT_SECONDS * 1000 : BEST_FIT_GRACE_MS;
}

/**
 * How well a node fits a deployment needing `cpu` millicores and `memMb`: [in a verified fleet, on the recommended agent
 * version (or newer), MB of memory left after placing it, millicores left]. Compared in that order (memory runs out first
 * on these boxes); a tie keeps the heartbeating node. Verified first: capacity is self-reported, so a node outside a
 * verified fleet cannot draw work away from one by announcing more than it has.
 */
const fitScore = (n: NodeState, verified: boolean, recommended: boolean, cpu = 0, memMb = 0) => [verified ? 1 : 0, recommended ? 1 : 0, n.memCapacityMb - n.memUsedMb - memMb, n.cpuCapacity - n.cpuUsed - cpu];
const beats = (a: number[], b: number[]) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};
const onRecommended = (agentVersion: string | null | undefined) => {
  const target = recommendedAgentVersion();
  return !!target && !!agentVersion && compareVersions(agentVersion, target) >= 0;
};

/** A live node best fit compares against: its view, plus the endpoints it has a replica of. */
type Rival = NodeView & { address: string; recommended: boolean; parents: Set<string> };

/**
 * Every node that could claim new hosting work now (bound, active, seen within NODE_ACTIVE_SECONDS, and a relay node
 * only with a fresh socket, as runDeploymentDuties requires), with its live deployments and kept volumes counted. Two
 * statements; assign() reads them at most once per heartbeat, and only when a fresh queued deployment fits its node.
 */
async function liveNodes(now: number): Promise<Rival[]> {
  const db = getD1();
  const env = getEnv();
  const seen = now - env.NODE_ACTIVE_SECONDS * 1000;
  const nodes = await db
    .prepare(
      "SELECT n.address, n.work_types, n.manifest_json, n.public_host, n.agent_version, n.fleet_id, n.relay_at, " +
        `(f.verified_at IS NOT NULL AND f.revoked_at IS NULL) AS fleet_verified, ${effectiveRegionSql("n")} AS region ` +
        "FROM nodes n LEFT JOIN fleets f ON f.id = n.fleet_id " +
        "WHERE n.payout IS NOT NULL AND COALESCE(n.state, 'active') = 'active' AND n.last_seen >= ?",
    )
    .bind(seen)
    .all<{
      address: string;
      work_types: string | null;
      manifest_json: string | null;
      public_host: string | null;
      agent_version: string | null;
      fleet_id: string | null;
      relay_at: number | null;
      fleet_verified: number | null;
      region: string | null;
    }>();
  const out = new Map<string, Rival>();
  for (const n of nodes.results ?? []) {
    const caps = JSON.parse(n.work_types ?? "[]") as string[];
    const relayed = caps.includes("relay");
    if (relayed && (n.relay_at ?? 0) < now - env.RELAY_FRESH_SECONDS * 1000) continue;
    out.set(n.address, {
      ...nodeState(caps, JSON.parse(n.manifest_json ?? "{}"), !!n.fleet_verified),
      address: n.address,
      publicHost: !!n.public_host,
      sealedV2: opensSealedV2(n.agent_version),
      relayed,
      streams: relayed && caps.includes(STREAMS_CAPABILITY),
      fleetId: n.fleet_id,
      fleetVerified: !!n.fleet_verified,
      region: n.region,
      recommended: onRecommended(n.agent_version),
      parents: new Set(),
    });
  }
  if (!out.size) return [];
  const rows = await db
    .prepare(
      "SELECT node, kind, status, workstation, spec_json, parent_id, purge_pending, stopped_at, stop_acked_at FROM deployments " +
        "WHERE node IN (SELECT address FROM nodes WHERE payout IS NOT NULL AND COALESCE(state, 'active') = 'active' AND last_seen >= ?) " +
        `AND (status IN ${LIVE} OR (${MAYBE_KEPT_SQL}))`,
    )
    .bind(seen, now - 31 * 86_400_000)
    .all<Pick<DeploymentRow, "node" | "kind" | "status" | "workstation" | "spec_json" | "parent_id" | "purge_pending" | "stopped_at" | "stop_acked_at">>();
  for (const r of rows.results ?? []) {
    const s = out.get(r.node!);
    if (!s) continue;
    if (r.status === "stopped" || r.status === "failed") s.diskUsedMb += keptMb(r, now);
    else if (r.kind !== "static") {
      addUsage(s, r, 1);
      if (r.parent_id) s.parents.add(r.parent_id);
    }
  }
  return [...out.values()];
}

/** The best-scoring node other than `node` that `takes` the deployment and beats `mine` (fitScore), if any. */
function betterRival(rivals: Rival[], node: string, mine: number[], takes: (r: Rival) => boolean, cpu = 0, memMb = 0): Rival | null {
  let best: Rival | null = null;
  for (const r of rivals) {
    if (r.address === node || !takes(r)) continue;
    const score = fitScore(r, r.fleetVerified, r.recommended, cpu, memMb);
    if (beats(score, mine)) [best, mine] = [r, score];
  }
  return best;
}

/**
 * N2. Static sites go to any bound hosting node. Containers and workstations go only to nodes that announced
 * `container` AND belong to a fleet (testnet: home nodes do compute + static hosting only). While the relay runs, a
 * node off the relay takes workstations only. A deployment pinned to a fleet (B-9) goes only to that fleet's nodes.
 * Trust "verified" goes only to a verified fleet's nodes; "community" only to sandboxed nodes (tierAllows). A deployment with a region goes only to nodes in it (regionAllows).
 * A fresh container or workstation that a better-fitting live node can take is left to that node (best fit, BEST_FIT_GRACE_MS).
 */
async function assign(
  node: string,
  capabilities: string[],
  hw: NodeHardware | null,
  fleetId: string | null,
  now: number,
  relayed: boolean,
  publicHost: boolean,
  agentVersion: string | null,
): Promise<void> {
  const db = getD1();
  // Best fit (BEST_FIT_GRACE_MS): the other live nodes, read once, only when a fresh queued deployment fits this one.
  let rivals: Rival[] | null = null;
  const fresh = (q: Pick<DeploymentRow, "created_at">) => now - q.created_at < bestFitGraceMs();
  if (capabilities.includes("hosting") && reachableFor({ workstation: 0 }, relayed)) {
    const live = await db
      .prepare(`SELECT COUNT(*) AS n FROM deployments WHERE node = ? AND kind = 'static' AND status IN ${LIVE}`)
      .bind(node)
      .first<{ n: number }>();
    const room = NODE_CAPACITY.static - (live?.n ?? 0);
    if (room > 0) {
      const queued = await db
        .prepare(`SELECT ${QUEUED_COLS} FROM deployments WHERE status = 'queued' AND kind = 'static' ORDER BY created_at LIMIT ?`)
        .bind(room + 5)
        .all<Queued & Pick<DeploymentRow, "status_reason" | "created_at">>();
      let taken = 0;
      for (const q of queued.results ?? []) {
        if (taken >= room) break;
        if (q.status_reason?.startsWith(nodeRefusalPrefix(node))) continue; // this node just refused it
        // Static sites are first come: tiny, so waiting for a better node costs more than it saves.
        if (await claim(node, q, now, relayed)) taken++;
      }
    }
  }
  if (!capabilities.includes("container") || !fleetId) return;
  const live = await db
    .prepare(`SELECT workstation, spec_json FROM deployments WHERE node = ? AND kind = 'container' AND status IN ${LIVE}`)
    .bind(node)
    .all<Pick<DeploymentRow, "workstation" | "spec_json">>();
  const fleetVerified = await isFleetVerified(fleetId);
  const state = nodeState(capabilities, hw, fleetVerified);
  for (const r of live.results ?? []) addUsage(state, r, 1);
  if (state.containers >= state.maxContainers) return;
  state.diskUsedMb += (await keptVolumeMb(now, node)).get(node) ?? 0;
  // Containers, workstations and endpoint replicas in arrival order; one that does not fit here does not block the
  // rest. Endpoint parents (replicas > 0) are never placed: their replicas are. Only rows within what this node has
  // left, of its fleet (B-9), its trust tier and its region, that it can reach, are read: a backlog this node can never
  // take (e.g. 64 vCPU templates) must not hide what it can. The checks below stay the authority.
  const queued = await db
    .prepare(
      `SELECT ${QUEUED_COLS} FROM deployments WHERE status = 'queued' AND kind = 'container' AND replicas = 0 AND ${SPEC_WITHIN_SQL} ` +
        "AND COALESCE(json_extract(spec_json, '$.placement.fleetId'), ?) = ? " +
        "AND (? = 1 OR json_extract(spec_json, '$.trust') = 'community') " +
        `AND COALESCE(json_extract(spec_json, '$.placement.region'), '') IN ('', COALESCE((SELECT ${effectiveRegionSql("nodes")} FROM nodes WHERE address = ?), '')) ` +
        "AND (CASE workstation WHEN 1 THEN ? ELSE ? END) = 1 ORDER BY created_at LIMIT 50",
    )
    .bind(
      ...specWithin(state.cpuCapacity - state.cpuUsed, state.memCapacityMb - state.memUsedMb, state.diskCapacityMb - state.diskUsedMb, state.gpus.length - state.gpusUsed),
      fleetId, fleetId, fleetVerified ? 1 : 0, node,
      publicHost || (relayed && capabilities.includes(STREAMS_CAPABILITY)) ? 1 : 0, reachableFor({ workstation: 0 }, relayed) ? 1 : 0,
    )
    .all<Queued & Pick<DeploymentRow, "status_reason" | "created_at">>();
  if (!queued.results?.length) return;
  const region = queued.results?.some((q) => specOf(q).placement?.region) ? await nodeRegion(node) : null;
  for (const q of queued.results ?? []) {
    if (state.containers >= state.maxContainers) break;
    if (refusedBy(q, node)) continue; // this node just refused it
    // A workstation needs a verified public host, unless the relay carries its SSH and WebSockets (relay-streams).
    if (q.workstation && !publicHost && !(relayed && capabilities.includes(STREAMS_CAPABILITY))) continue;
    if (!reachableFor(q, relayed)) continue; // sites and containers are served through the relay
    if (!fleetAllows(q, fleetId)) continue; // pinned to another fleet
    if (!tierAllows(q, fleetVerified, capabilities)) continue; // its trust tier needs a verified fleet or a sandboxed node
    if (!regionAllows(q, region)) continue; // it asks for another region
    if (carriesSecrets(q) && !opensSealedV2(agentVersion)) continue; // its secrets are bound to the deployment; this agent cannot open them
    if (q.parent_id && !(await replicaFits(node, q, relayed))) continue;
    if (!fits(q, state)) continue;
    if (fresh(q)) {
      rivals ??= await liveNodes(now);
      const spec = specOf(q);
      const takes = (r: Rival) =>
        r.caps.includes("container") && !!r.fleetId && !refusedBy(q, r.address) && canTake(q, r) && (!q.parent_id || (r.relayed && !r.parents.has(q.parent_id))) && fits(q, r);
      const better = betterRival(rivals, node, fitScore(state, fleetVerified, onRecommended(agentVersion), spec.cpu, spec.memMb), takes, spec.cpu, spec.memMb);
      if (better) {
        // It claims this one on its own heartbeat: count it there, so the next queued row is not promised the same room.
        addUsage(better, q, 1);
        if (q.parent_id) better.parents.add(q.parent_id);
        continue;
      }
    }
    if (await claim(node, q, now, relayed, capabilities.includes(STREAMS_CAPABILITY))) addUsage(state, q, 1);
  }
}

/**
 * POST /v1/quote: whether a live node could take this deployment right now, by placement's own rules (assign(), and
 * best fit's `takes`): a static site needs a hosting node with room; a container, workstation or machine a fleet node
 * that canTake() it and fits() it; an endpoint such a relay node for one replica (it serves once one runs).
 */
export async function capacityNow(kind: ApiKind, spec: unknown, now = Date.now()): Promise<boolean> {
  const nodes = await liveNodes(now);
  if (kind === "static") {
    const hosts = nodes.filter((n) => n.caps.includes("hosting") && reachableFor({ workstation: 0 }, n.relayed));
    if (!hosts.length) return false;
    const live = await getD1()
      .prepare(`SELECT node, COUNT(*) AS n FROM deployments WHERE kind = 'static' AND status IN ${LIVE} AND node IN (SELECT value FROM json_each(?)) GROUP BY node`)
      .bind(JSON.stringify(hosts.map((h) => h.address)))
      .all<{ node: string; n: number }>();
    const used = new Map((live.results ?? []).map((r) => [r.node, r.n]));
    return hosts.some((h) => (used.get(h.address) ?? 0) < NODE_CAPACITY.static);
  }
  const endpoint = kind === "endpoint";
  const q: Queued = {
    id: "",
    kind: "container",
    spec_json: JSON.stringify(endpoint ? replicaSpec(spec as EndpointSpec) : spec),
    sealed_env: null,
    workstation: kind === "workstation" ? 1 : 0,
    parent_id: endpoint ? "quote" : null,
  };
  return nodes.some((n) => n.caps.includes("container") && !!n.fleetId && canTake(q, n) && (!endpoint || n.relayed) && fits(q, n));
}

export type QuoteResult =
  | {
      ok: true;
      pricePerHourUcld: number;
      pricePerHourUsd: number;
      holdUcld: number;
      balanceUcld: number;
      capacityNow: boolean;
      spendCap: { allowed: boolean; monthlyCapUcld: number | null; monthToDateUcld: number };
      /** The calling API key's own cap (docs/SPEND_CAPS.md); null for a wallet session. */
      keyCap: { allowed: boolean; monthlyCapUcld: number | null; monthToDateUcld: number } | null;
    }
  | Exclude<Awaited<ReturnType<typeof prepareDeployment>>, { ok: true }>;

/**
 * POST /v1/quote: what POST /v1/deployments with the same body would hold, and whether it would go through now —
 * the same checks and price (prepareDeployment), the caller's spendable balance, the monthly cap's verdict on the
 * hold (spendCapRefusal), the calling key's cap (keyCapRefusal) and live capacity. Nothing is held or written, and no
 * spend alert is raised.
 */
export async function quoteDeployment(input: CreateInput, now = Date.now()): Promise<QuoteResult> {
  const p = await prepareDeployment(input);
  if (!p.ok) return p;
  const key = input.createdByKey;
  const [balance, cap, mtd, refusal, capacity, keyCap] = await Promise.all([
    getBalanceUcld(p.owner),
    getSpendCap(p.owner),
    monthToDateUcld(p.owner, now),
    spendCapRefusal(p.owner, p.holdUcld, now, false),
    capacityNow(input.kind, p.spec, now),
    key
      ? Promise.all([getKeyCap(key), keyMonthToDateUcld(key, now), keyCapRefusal(key, p.holdUcld, now, false)]).then(([k, spent, no]) => ({
          allowed: no === null,
          monthlyCapUcld: k?.monthlyCapUcld ?? null,
          monthToDateUcld: spent,
        }))
      : null,
  ]);
  return {
    ok: true,
    pricePerHourUcld: p.quote.priceUcldPerHour,
    pricePerHourUsd: p.quote.priceUsdPerHour,
    holdUcld: p.holdUcld,
    balanceUcld: balance.balanceUcld,
    capacityNow: capacity,
    spendCap: { allowed: refusal === null, monthlyCapUcld: cap?.monthlyCapUcld ?? null, monthToDateUcld: mtd },
    keyCap,
  };
}

/**
 * docs/V4_ENDPOINTS_CONTRACT.md: a replica needs a relay node (its traffic is POSTs through the hub) and no sibling
 * replica already on this node (fits() checks that the node runs its image: curated, or `any-image`).
 */
async function replicaFits(node: string, q: Queued, relayed: boolean): Promise<boolean> {
  if (!relayed) return false;
  const sibling = await getD1()
    .prepare(`SELECT 1 FROM deployments WHERE parent_id = ? AND node = ? AND status IN ${LIVE} LIMIT 1`)
    .bind(q.parent_id, node)
    .first();
  return !sibling;
}

/** When a deployment started on its node (youngest = largest). */
const startedAt = (r: DeploymentRow) => r.started_at ?? r.assigned_at ?? r.created_at;

/**
 * G2. Preemption (docs/WORKSTATIONS.md §3): a queued on-demand container/workstation that no online fleet node
 * can take now stops the youngest interruptible workstation whose node would then fit it. Elapsed time is
 * billed pro rata (endDeployment → settleHold); the volume is the node's to keep. On-demand is never preempted.
 */
export async function preemptForOnDemand(now = Date.now()): Promise<number> {
  const db = getD1();
  const nodes = await db
    .prepare(
      "SELECT n.address, n.work_types, n.manifest_json, n.public_host, n.agent_version, n.fleet_id, " +
        `(f.verified_at IS NOT NULL AND f.revoked_at IS NULL) AS fleet_verified, ${effectiveRegionSql("n")} AS region ` +
        "FROM nodes n LEFT JOIN fleets f ON f.id = n.fleet_id " +
        "WHERE n.payout IS NOT NULL AND n.fleet_id IS NOT NULL AND n.state = 'active' AND n.last_seen >= ?",
    )
    .bind(now - getEnv().NODE_ACTIVE_SECONDS * 1000)
    .all<{
      address: string;
      work_types: string | null;
      manifest_json: string | null;
      public_host: string | null;
      agent_version: string | null;
      fleet_id: string;
      fleet_verified: number | null;
      region: string | null;
    }>();
  type Candidate = NodeView & { victims: DeploymentRow[] };
  const states = new Map<string, Candidate>();
  for (const n of nodes.results ?? []) {
    const caps = JSON.parse(n.work_types ?? "[]") as string[];
    if (!caps.includes("container")) continue;
    states.set(n.address, {
      ...nodeState(caps, JSON.parse(n.manifest_json ?? "{}"), !!n.fleet_verified),
      victims: [],
      publicHost: !!n.public_host,
      sealedV2: opensSealedV2(n.agent_version),
      relayed: caps.includes("relay"),
      streams: caps.includes("relay") && caps.includes(STREAMS_CAPABILITY),
      fleetId: n.fleet_id,
      fleetVerified: !!n.fleet_verified,
      region: n.region,
    });
  }
  // Only rows that fit some node once emptied: one larger than every node (preemption cannot help it) must not hide
  // the rest. canTake() and fits() below stay the authority.
  const largest = (f: (s: Candidate) => number) => Math.max(0, ...[...states.values()].map(f));
  const queued = await db
    .prepare(
      "SELECT id, kind, spec_json, sealed_env, workstation, parent_id FROM deployments WHERE status = 'queued' AND kind = 'container' " +
        `AND replicas = 0 AND parent_id IS NULL AND (workstation = 0 OR json_extract(spec_json, '$.tier') = 'on-demand') AND ${SPEC_WITHIN_SQL} ` +
        "ORDER BY created_at LIMIT 20",
    )
    .bind(...specWithin(largest((s) => s.cpuCapacity), largest((s) => s.memCapacityMb), largest((s) => s.diskCapacityMb), largest((s) => s.gpus.length)))
    .all<Queued>();
  if (!queued.results?.length) return 0;
  // Same rules as assign() (canTake), so nothing is preempted for work the node cannot take.
  const live = await db.prepare(`SELECT * FROM deployments WHERE kind = 'container' AND status IN ${LIVE}`).all<DeploymentRow>();
  for (const r of live.results ?? []) {
    const s = r.node ? states.get(r.node) : undefined;
    if (!s) continue;
    addUsage(s, r, 1);
    if (r.workstation && (JSON.parse(r.spec_json) as WorkstationSpec).tier === "interruptible") s.victims.push(r);
  }
  for (const [node, mb] of await keptVolumeMb(now)) {
    const s = states.get(node);
    if (s) s.diskUsedMb += mb;
  }
  let preempted = 0;
  for (const q of queued.results) {
    const fitting = [...states.values()].find((s) => canTake(q, s) && fits(q, s));
    if (fitting) {
      addUsage(fitting, q, 1); // it will be assigned there; do not count that room twice
      continue;
    }
    let best: { s: Candidate; v: DeploymentRow } | null = null;
    for (const s of states.values()) {
      if (!canTake(q, s)) continue;
      for (const v of s.victims) {
        const trial = { ...s };
        addUsage(trial, v, -1);
        if (fits(q, trial) && (!best || startedAt(v) > startedAt(best.v))) best = { s, v };
      }
    }
    if (!best) continue;
    if (!(await endDeployment(best.v, "stopped", "preempted by on-demand work", { acked: false, level: "warn", now }))) continue;
    preempted++;
    best.s.victims = best.s.victims.filter((v) => v.id !== best!.v.id);
    addUsage(best.s, best.v, -1);
    addUsage(best.s, q, 1);
  }
  return preempted;
}

/** N1. Auto-stop (docs/WORKSTATIONS.md §3): this node's workstations past startedAt + maxHours. */
async function autoStop(node: string, now: number): Promise<void> {
  const rows = await getD1()
    .prepare(
      "SELECT * FROM deployments WHERE node = ? AND workstation = 1 AND status IN ('running','unreachable') AND started_at IS NOT NULL " +
        "AND started_at + json_extract(spec_json, '$.maxHours') * ? <= ?",
    )
    .bind(node, HOUR_MS, now)
    .all<DeploymentRow>();
  for (const r of rows.results ?? []) await endDeployment(r, "stopped", "max hours reached", { acked: false, now });
}

/** A reported endpoint may carry a token path/query (Jupyter, code-server): probe only its origin then. */
export function probeTarget(endpoint: string): string {
  const u = new URL(endpoint);
  return u.pathname === "/" && !u.search && !u.hash ? endpoint : `${u.origin}/`;
}

/** URL of the content probe: `probePath` (relative, no leading slash) under the endpoint's origin. */
export function probeUrl(endpoint: string, probePath: string): string {
  return `${new URL(endpoint).origin}/${probePath.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`;
}

export const sha256Hex = (data: ArrayBuffer | Uint8Array) => createHash("sha256").update(new Uint8Array(data)).digest("hex");

/**
 * One probe. With a content hash: GET the probe path and require sha256(body) == probe_hash (a node that
 * points its endpoint at any live site, or serves other content, fails). Without one: reachability (2xx/3xx).
 */
export async function probeOne(endpoint: string, probe?: { path: string; hash: string } | null): Promise<boolean> {
  try {
    const url = probe ? probeUrl(endpoint, probe.path) : probeTarget(endpoint);
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return await probePassed(res, probe);
  } catch {
    return false;
  }
}

/**
 * With a content hash: 200 and sha256(body) == hash, reading at most PROBE_MAX_BYTES (relayed responses carry no
 * content-length, so the cap is enforced while reading). Without: reachability (2xx/3xx). A body that breaks off throws.
 */
async function probePassed(res: Response, probe?: { path: string; hash: string } | null): Promise<boolean> {
  if (!probe) {
    await res.body?.cancel().catch(() => undefined);
    return res.status >= 200 && res.status < 400;
  }
  if (res.status !== 200 || Number(res.headers.get("content-length") ?? 0) > PROBE_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return false;
  }
  const body = await readCapped(res, PROBE_MAX_BYTES);
  return body !== null && sha256Hex(body) === probe.hash.toLowerCase();
}

/** "inconclusive": nobody reached the app, so the probe neither passes nor counts as a failure. */
export type ProbeResult = boolean | "inconclusive";

/**
 * The same probe through the node's relay socket (docs/V4_RELAY_CONTRACT.md): the node can only answer for a
 * deployment it serves, so a content hash still proves the right site is up. No relay binding → fails (billing
 * pauses rather than charging for something nobody checked). Probes carry `x-relay-probe: 1`, which the hub admits
 * into slots visitor traffic can never fill (shared PROBE_SLOTS), so load never refuses a probe: `busy`, a timeout, offline
 * or not serving all fail (a node that answered `busy` to dodge checks kept billing before — docs/V4_REVIEW_STORAGE.md
 * #5). Only the relay call itself failing (the binding) is inconclusive: once the node has answered, a body that breaks
 * off or runs past the deadline fails (a node could otherwise answer 200 and abort to dodge every content check).
 */
export async function probeRelayed(
  node: string,
  row: Pick<DeploymentRow, "id" | "kind" | "probe_path" | "probe_hash">,
  opts: { busyInconclusive?: boolean } = {},
): Promise<ProbeResult> {
  const relay = getRelay();
  if (!relay) return false;
  const probe = row.probe_path && row.probe_hash ? { path: row.probe_path, hash: row.probe_hash } : null;
  // A content probe fetches its file; an endpoint replica its health path (stored verbatim, no hash); else "/".
  const path = probe ? `/${probe.path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}` : row.probe_path || "/";
  let res: Response;
  try {
    res = await relay(node, "/proxy", {
      method: "GET",
      headers: { "x-relay-dep": row.id, "x-relay-class": row.kind === "static" ? "site" : "endpoint", "x-relay-path": path, "x-relay-probe": "1" },
      signal: AbortSignal.timeout(RELAY_PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    return (err as Error)?.name === "TimeoutError" ? false : "inconclusive";
  }
  if (opts.busyInconclusive && res.headers.get("x-relay-error") === "busy") {
    await res.body?.cancel().catch(() => undefined);
    return "inconclusive";
  }
  try {
    return await probePassed(res, probe);
  } catch {
    return false;
  }
}

const probeOf = (r: DeploymentRow) => (r.probe_path && r.probe_hash ? { path: r.probe_path, hash: r.probe_hash } : null);

/** N3. */
async function probe(node: string, now: number): Promise<void> {
  const env = getEnv();
  const db = getD1();
  const due = await db
    .prepare(
      "SELECT * FROM deployments WHERE node = ? AND status IN ('running','unreachable') AND (endpoint IS NOT NULL OR (relayed = 1 AND workstation = 0)) " +
        "AND (last_probe_at IS NULL OR last_probe_at <= ?)",
    )
    .bind(node, now - env.DEPLOY_PROBE_SECONDS * 1000)
    .all<DeploymentRow>();
  const rows = due.results ?? [];
  // A few probes in flight per node at once, within the slots the hub reserves for the API's checks.
  const results: ProbeResult[] = [];
  for (let i = 0; i < rows.length; i += HOSTING_PROBES_AT_ONCE) {
    results.push(...(await Promise.all(rows.slice(i, i + HOSTING_PROBES_AT_ONCE).map((r) => probeRow(node, r)))));
  }
  for (let i = 0; i < rows.length; i++) await recordProbe(node, rows[i], results[i], now);
}

/** One probe of one running/unreachable deployment on `node` (through the relay, or direct for a legacy node). */
function probeRow(node: string, r: DeploymentRow, opts: { busyInconclusive?: boolean } = {}): Promise<ProbeResult> {
  if (r.relayed) return probeRelayed(node, r, opts);
  return endpointAllowed(r.endpoint!, getEnv().DEV_MODE) ? probeOne(r.endpoint!, probeOf(r)) : Promise.resolve(false);
}

/**
 * Time since `row` last passed a probe (or was last billed, if later): what an outage leaves uncharged. Moving
 * last_billed_at forward by this much charges the time served before the outage and none of the outage itself.
 */
function unservedMs(row: Pick<DeploymentRow, "last_billed_at" | "last_ok_at">, now: number): number {
  if (row.last_billed_at === null) return 0;
  return Math.max(0, now - Math.max(row.last_billed_at, row.last_ok_at ?? 0));
}

/** What a probe result does to its deployment: the same for scheduled probes and for those a report triggers. */
async function recordProbe(node: string, row: DeploymentRow, result: ProbeResult, now: number): Promise<void> {
  const env = getEnv();
  const db = getD1();
  if (result === "inconclusive") {
    // Nobody reached the app: try again next time, counting nothing either way — up to INCONCLUSIVE_MAX in a row,
    // then it counts as a failure (nothing a node does should keep it unchecked for good).
    if ((row.probe_inconclusive ?? 0) + 1 < INCONCLUSIVE_MAX) {
      await db.prepare("UPDATE deployments SET last_probe_at = ?, probe_inconclusive = COALESCE(probe_inconclusive, 0) + 1 WHERE id = ?").bind(now, row.id).run();
      return;
    }
    result = false;
  }
  if ((row.probe_inconclusive ?? 0) > 0) {
    await db.prepare("UPDATE deployments SET probe_inconclusive = 0 WHERE id = ?").bind(row.id).run();
  }
  if (result) {
    if (row.status === "unreachable") {
      // Billing resumes: the outage (since the last passing probe) is not charged, the time served before it is.
      const billedTo = row.last_billed_at === null ? now : row.last_billed_at + unservedMs(row, now);
      await db
        .prepare(
          "UPDATE deployments SET status = 'running', status_reason = NULL, probe_fail = 0, last_probe_at = ?, last_ok_at = ?, last_billed_at = ? " +
            "WHERE id = ? AND status = 'unreachable'",
        )
        .bind(now, now, billedTo, row.id)
        .run();
      await addEvent(row.id, "info", "probe ok — reachable again; billing resumed", now);
    } else {
      await db.prepare("UPDATE deployments SET probe_fail = 0, last_probe_at = ?, last_ok_at = ? WHERE id = ?").bind(now, now, row.id).run();
    }
    return;
  }
  const fails = row.probe_fail + 1;
  const toUnreachable = row.status === "running" && fails >= env.DEPLOY_PROBE_FAILS;
  if (toUnreachable && row.parent_id) {
    // An endpoint replica is replaced, not waited for: back to the queue for another node. This node is owed a stop
    // and is skipped for this replica (nodeRefusalPrefix) so it cannot reclaim it while that stop is still running;
    // the part of the hour it served is billed (the app, not the node, failed).
    await requeueRows([row], `${nodeRefusalPrefix(node)} replica failed ${fails} health probes`, now, { settleHour: true });
    return;
  }
  await db
    .prepare(
      `UPDATE deployments SET probe_fail = ?, last_probe_at = ?${toUnreachable ? ", status = 'unreachable', status_reason = ?" : ""} ` +
        "WHERE id = ? AND status = ?",
    )
    .bind(...(toUnreachable ? [fails, now, `${fails} failed probes`, row.id, row.status] : [fails, now, row.id, row.status]))
    .run();
  const what = probeOf(row) ? "content probe failed" : "probe failed";
  if (toUnreachable) await addEvent(row.id, "error", `unreachable after ${fails} failed probes — billing paused`, now);
  else if (row.status === "running") await addEvent(row.id, "warn", `${what} (${fails}/${env.DEPLOY_PROBE_FAILS})`, now);
}

// ── Report a problem (docs/V4_VERIFIED_SERVICES.md §5) ──────────────────────
/** Reports one owner may file per UTC day. */
export const REPORTS_PER_DAY = 5;

export interface ReportOutcome {
  /** The deployment (or endpoint replica) that was probed. */
  id: string;
  /** null: the check could not reach the node (inconclusive) or there was nothing running to check. */
  probeOk: boolean | null;
  /** µCLD of the current hour that will not be charged. */
  forgivenUcld: number;
  message: string;
}

export type ProblemReportResult =
  | { ok: true; results: ReportOutcome[] }
  | { ok: false; code: "not_found" | "conflict" | "rate_limited"; message: string };

/**
 * The owner says it's broken: probe it now (through the relay, like the scheduled probes). If that probe fails (or
 * can't reach the node while the last scheduled one had failed), the time since the last passing probe is not charged
 * (last_billed_at moves forward by it) and the failure counts like any other. A passing probe changes nothing, and
 * failing a check on purpose gains at most the minute since the last scheduled probe. An endpoint reports each live
 * replica. ≤ REPORTS_PER_DAY per owner per UTC day, claimed before probing so parallel reports can't exceed it.
 */
export async function reportProblem(owner: string, id: string, note: string | undefined, now = Date.now()): Promise<ProblemReportResult> {
  const db = getD1();
  const who = normalizeAddress(owner);
  const row = await getDeploymentRow(id);
  if (!row || row.owner !== who || row.parent_id) return { ok: false, code: "not_found", message: "deployment not found" };
  const live =
    row.replicas > 0
      ? ((await db.prepare("SELECT * FROM deployments WHERE parent_id = ? AND status IN ('running','unreachable') ORDER BY created_at").bind(id).all<DeploymentRow>()).results ?? [])
      : row.status === "running" || row.status === "unreachable"
        ? [row]
        : [];
  // Only what the scheduled probes can reach: on a node, through the relay or at a reported endpoint.
  const targets = live.filter((t) => t.node && ((t.relayed && !t.workstation) || t.endpoint));
  if (targets.length === 0) return { ok: false, code: "conflict", message: `nothing is running to check (status ${row.status})` };
  const reportId = crypto.randomUUID();
  const claimed = await db
    .prepare(
      "INSERT INTO deployment_reports (id, deployment_id, owner, at, note) SELECT ?, ?, ?, ?, ? " +
        "WHERE (SELECT COUNT(*) FROM deployment_reports WHERE owner = ? AND at >= ?) < ?",
    )
    .bind(reportId, id, who, now, note?.slice(0, 500) ?? null, who, now - (now % 86_400_000), REPORTS_PER_DAY)
    .run();
  if ((claimed.meta?.changes ?? 0) === 0) {
    return { ok: false, code: "rate_limited", message: `at most ${REPORTS_PER_DAY} reports a day; the network probes every minute anyway` };
  }

  // Replicas sit on different nodes (anti-affinity): probe them together, then record one by one. A report's probe
  // that finds the hub's probe slots taken (scheduled probes in flight) is inconclusive, not the app failing.
  const probed = await Promise.all(targets.map((t) => probeRow(t.node!, t, { busyInconclusive: true })));
  const results: ReportOutcome[] = [];
  for (const [i, t] of targets.entries()) {
    const node = t.node!;
    const result = probed[i];
    const failing = result === false || (result === "inconclusive" && t.probe_fail > 0);
    const skip = failing && t.status === "running" ? unservedMs(t, now) : 0;
    let forgiven = 0;
    let current = t;
    if (skip > 0) {
      const r = await db
        .prepare("UPDATE deployments SET last_billed_at = ? WHERE id = ? AND status = 'running' AND last_billed_at = ?")
        .bind(t.last_billed_at! + skip, t.id, t.last_billed_at)
        .run();
      if ((r.meta?.changes ?? 0) > 0) {
        forgiven = Math.floor((t.price_ucld_per_hour * skip) / HOUR_MS);
        current = { ...t, last_billed_at: t.last_billed_at! + skip };
      }
    }
    await recordProbe(node, current, result, now);
    const message =
      result === "inconclusive"
        ? forgiven > 0
          ? "the check could not reach the node and the last one had failed: the time since its last passing check is not charged"
          : "the check could not reach the node; the network keeps probing every minute"
        : result
          ? t.status === "unreachable"
            ? "probe ok: reachable again, billing resumes"
            : "probe ok: it answered the network's check; if it is still broken for you, check your app's logs"
          : t.status === "unreachable"
            ? "probe failed: already unreachable, billing was paused"
            : "probe failed: the time since its last passing check is not charged";
    await addEvent(t.id, result === false ? "warn" : "info", `reported by the owner — ${message}`, now);
    results.push({ id: t.id, probeOk: result === "inconclusive" ? null : result, forgivenUcld: forgiven, message });
  }
  await db
    .prepare("UPDATE deployment_reports SET probe_ok = ?, forgiven_ucld = ? WHERE id = ?")
    .bind(
      results.every((r) => r.probeOk === true) ? 1 : results.some((r) => r.probeOk === false) ? 0 : null,
      results.reduce((s, r) => s + r.forgivenUcld, 0),
      reportId,
    )
    .run();
  if (row.replicas > 0) await addEvent(id, "info", `reported by the owner: ${results.filter((r) => r.probeOk === false).length} of ${results.length} replicas failed the check`, now);
  return { ok: true, results };
}

/**
 * One due hour of a running row as a single batch (all or nothing, so a failure or a killed Worker anywhere leaves the
 * hour unbilled and the next beat bills it from scratch): [0] claims the hour (last_billed_at → next) while its fee is
 * held on the row, [1…] charge it (chargeStatements: bill, rewards, capture; [1] is the bill), [n−2] holds the next
 * hour (`rehold`: no cap refused it) and [n−1] puts that hold on the row. Between [0] and [n−1] held_ucld carries a
 * marker no committed row ever has: −1 claimed, −2 claimed with the next hour's funds there. Every later statement
 * checks it, so each applies only on this batch's own claim, never on a concurrent one's. The bill's id is the
 * deployment and the hour it starts, so an hour can be billed only once.
 */
function billHourStatements(row: DeploymentRow, fee: number, next: number, rehold: boolean, provider: string | null, now: number): D1PreparedStatement[] {
  const db = getD1();
  const claimedHere = { sql: "EXISTS (SELECT 1 FROM deployments WHERE id = ? AND held_ucld < 0)", binds: [row.id] };
  return [
    db
      .prepare(
        "UPDATE deployments SET last_billed_at = ?, held_ucld = CASE WHEN ? AND EXISTS (SELECT 1 FROM balances WHERE address = ? AND balance_ucld >= ?) THEN -2 ELSE -1 END " +
          "WHERE id = ? AND status = 'running' AND last_billed_at = ? AND held_ucld = ?",
      )
      .bind(next, rehold ? 1 : 0, normalizeAddress(row.owner), fee, row.id, row.last_billed_at, fee),
    ...chargeStatements(row, fee, provider, `${row.id}:${row.last_billed_at}`, now, claimedHere),
    holdStatement(row.owner, fee, "EXISTS (SELECT 1 FROM deployments WHERE id = ? AND held_ucld = -2)", row.id),
    db.prepare("UPDATE deployments SET held_ucld = CASE held_ucld WHEN -2 THEN ? ELSE 0 END WHERE id = ? AND held_ucld < 0").bind(fee, row.id),
  ];
}

/** N4. */
async function bill(node: string, now: number): Promise<void> {
  const db = getD1();
  const due = await db
    .prepare("SELECT * FROM deployments WHERE node = ? AND status = 'running' AND last_billed_at IS NOT NULL AND last_billed_at <= ?")
    .bind(node, now - HOUR_MS)
    .all<DeploymentRow>();
  for (const start of due.results ?? []) {
    let row = start;
    // One row's failure (a D1 error, or its bill id already taken) must not leave the node's other rows unbilled:
    // its batch rolled back whole, so it is logged and the next beat tries it again.
    try {
      for (let h = 0; h < MAX_HOURS_PER_BEAT && row.last_billed_at! + HOUR_MS <= now; h++) {
        const fee = row.price_ucld_per_hour;
        const next = row.last_billed_at! + HOUR_MS;
        // The owner's monthly cap, then the creating key's (docs/SPEND_CAPS.md): the hour now due is billed; the next is
        // not held, and the row ends from a fresh read exactly as when credits run out. Read before the hour is billed: it
        // counts as spent already while held, so the totals are the ones the bill leaves.
        const capped = (await spendCapRefusal(row.owner, fee, now))
          ? "monthly spend cap reached"
          : (await keyCapRefusal(row.created_by_key, fee, now))
            ? "API key spend cap reached"
            : null;
        const results = await db.batch(billHourStatements(row, fee, next, !capped, await payoutOf(node), now));
        const claimed = results[0]!;
        if ((claimed.meta?.changes ?? 0) === 0) {
          // Nothing held for a due hour on a running row (a race left it so): hold the hour now, or end the row —
          // never let it run on with nothing held, which this claim would otherwise skip for ever.
          const fresh = await getDeploymentRow(row.id);
          if (fresh && fresh.status === "running" && fresh.node === node && fresh.held_ucld === 0 && fresh.last_billed_at === row.last_billed_at) {
            if (await hold(fresh.owner, fee)) {
              const r = await db.prepare("UPDATE deployments SET held_ucld = ? WHERE id = ? AND held_ucld = 0 AND status = 'running'").bind(fee, fresh.id).run();
              if ((r.meta?.changes ?? 0) === 0) await release(fresh.owner, fee);
              else await addEvent(fresh.id, "warn", `the hour's hold was missing — ${fee} µCLD held again`, now);
            } else {
              await endFresh(fresh.id, "out of credits", now);
            }
          }
          break;
        }
        const paid = (results[1]?.meta?.changes ?? 0) > 0;
        await addEvent(row.id, paid ? "info" : "warn", paid ? `billed ${fee} µCLD for one hour` : unchargedHour(fee), now);
        if (capped) {
          await endFresh(row.id, capped, now);
          break;
        }
        if ((results[results.length - 2]?.meta?.changes ?? 0) === 0) {
          // From a fresh read: a concurrent heartbeat's backstop may have put an hour's hold back on the row meanwhile,
          // and ending from this snapshot (held 0) would strand it on a stopped row.
          await endFresh(row.id, "out of credits", now);
          break;
        }
        row = { ...row, last_billed_at: next, held_ucld: fee };
      }
    } catch (err) {
      log.api.error(`[billing] ALERT ${row.id} ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Rows whose kept volume has a full hour of storage left to bill inside its keep period: ended, stop confirmed, not
 * purged, and billed-to (volume_billed_at, never before the latest stop) + 1 h ≤ stopped_at + volume.keepDays (the same keep period volumeKeptUntil() gives).
 */
const KEPT_VOLUME_SQL =
  // started_at: it ran since its last start, so its node made the volume (a start that never ran may have none).
  "status IN ('stopped','failed') AND stop_acked_at IS NOT NULL AND purge_pending = 0 AND stopped_at IS NOT NULL AND started_at IS NOT NULL " +
  "AND MAX(COALESCE(volume_billed_at, 0), stopped_at) + 3600000 <= stopped_at + COALESCE(json_extract(spec_json, '$.volume.keepDays'), 0) * 86400000";

/**
 * N4b. Kept volumes are billed while stopped (owner decision 2026-12-14): volume.sizeGb × PRICE_VOLUME per full hour from
 * the stop until the keep period ends (or a purge or a new start ends it first). Each hour is claimed on the row
 * first (volume_billed_at), then held and charged like any hour, so the node's provider earns it. An owner out of
 * credits or at the monthly spend cap is not billed and the volume is not cut short: it stays until its keep period
 * ends, with a warning.
 */
async function billKeptVolumes(node: string, now: number): Promise<void> {
  const db = getD1();
  const rows = await db
    .prepare(`SELECT * FROM deployments WHERE node = ? AND ${KEPT_VOLUME_SQL} AND MAX(COALESCE(volume_billed_at, 0), stopped_at) <= ?`)
    .bind(node, now - HOUR_MS)
    .all<DeploymentRow>();
  for (const row of rows.results ?? []) {
    const until = row.stopped_at! + (specOf(row).volume?.keepDays ?? 0) * 86_400_000;
    const fee = usdToUcld((specOf(row).volume?.sizeGb ?? 0) * getEnv().PRICE_VOLUME_USD_PER_GB_HOUR);
    let from = Math.max(row.volume_billed_at ?? 0, row.stopped_at!); // billed-to before the latest stop (a run since) does not count
    for (let h = 0; h < MAX_HOURS_PER_BEAT && from + HOUR_MS <= Math.min(now, until); h++) {
      const next = from + HOUR_MS;
      const claimed = await db
        .prepare(
          "UPDATE deployments SET volume_billed_at = ? WHERE id = ? AND status IN ('stopped','failed') AND purge_pending = 0 AND stop_acked_at IS NOT NULL " +
            "AND MAX(COALESCE(volume_billed_at, 0), stopped_at) = ?",
        )
        .bind(next, row.id, from)
        .run();
      if ((claimed.meta?.changes ?? 0) === 0) break; // started again, purged or billed by a concurrent beat
      from = next;
      if (fee <= 0) continue;
      // The owner's monthly cap and the creating key's (docs/SPEND_CAPS.md) hold for storage too: a capped hour is not
      // charged, like one without credits.
      const capped = (await spendCapRefusal(row.owner, fee, now)) ? "monthly spend cap reached" : (await keyCapRefusal(row.created_by_key, fee, now)) ? "API key spend cap reached" : null;
      const paid = !capped && (await hold(row.owner, fee)) && (await chargeHour(row, fee, now));
      if (!paid) {
        const why = capped ?? "out of credits";
        await addEvent(row.id, "warn", `kept volume: ${fee} µCLD for an hour of storage not charged (${why}); it stays until ${new Date(until).toISOString()}`, now);
        break;
      }
      await addEvent(row.id, "info", `billed ${fee} µCLD for one hour of kept volume (${specOf(row).volume?.sizeGb} GB)`, now);
    }
  }
}

/** N5. */
async function instructions(node: string): Promise<NodeInstruction[]> {
  const db = getD1();
  const rows = await db
    .prepare(
      "SELECT * FROM deployments WHERE node = ? AND (status = 'assigned' OR (status IN ('stopped','failed') AND stop_acked_at IS NULL)) " +
        "ORDER BY created_at",
    )
    .bind(node)
    .all<DeploymentRow>();
  const stale = await db
    .prepare(
      "SELECT d.id, d.kind, d.workstation FROM deployment_stale_nodes s JOIN deployments d ON d.id = s.deployment_id WHERE s.node = ? ORDER BY s.at",
    )
    .bind(node)
    .all<Pick<DeploymentRow, "id" | "kind" | "workstation">>();
  const kindOf = (r: Pick<DeploymentRow, "kind" | "workstation">): ApiKind => (r.workstation ? "workstation" : r.kind);
  // A container expecting secrets gets "start" only once sealed_env is set (PATCH …/secrets).
  const own: NodeInstruction[] = (rows.results ?? []).filter((r) => r.status !== "assigned" || !awaitingSecrets(r)).map((r) => {
    if (r.status !== "assigned") return { id: r.id, action: r.purge_pending ? "purge" : "stop", kind: kindOf(r), spec: null };
    const spec = JSON.parse(r.spec_json) as Record<string, unknown>;
    return {
      id: r.id,
      action: "start",
      kind: kindOf(r),
      spec,
      ...(r.sealed_env && { sealedEnv: r.sealed_env }),
      ...(r.kind === "container" && { imageAllowed: imageAllowed(String(spec.image ?? "")) }),
      relayed: !!r.relayed,
    };
  });
  // An encrypted workstation volume's start carries its key, sealed to this node (volume-keys.service.ts).
  for (const i of own) if (i.action === "start" && (i.spec?.volume as { encrypted?: boolean } | undefined)?.encrypted === true) i.volumeKey = (await volumeKeyFor(i.id, node)) ?? undefined;
  // A workstation's sealed payload is limited to the keys its template declares secret.
  const templateOf = new Map((rows.results ?? []).map((r) => [r.id, r.template_id]));
  for (const i of own) {
    const templateId = templateOf.get(i.id);
    if (i.action !== "start" || i.kind !== "workstation" || !i.sealedEnv || !templateId) continue;
    const keys = (await new TemplateService().getTemplateById(templateId))?.secretEnv;
    if (keys?.length) i.secretKeys = [...keys];
  }
  const all = [...own, ...(stale.results ?? []).map((r): NodeInstruction => ({ id: r.id, action: "stop", kind: kindOf(r), spec: null }))];
  // Stops first, so a preempted workstation frees its GPUs before the work that preempted it starts.
  return [...all.filter((i) => i.action !== "start"), ...all.filter((i) => i.action === "start")];
}

/** The node columns the per-node duties read (a NodeRow has them; the heartbeat passes its own read in). */
export interface DutiesNodeRow {
  payout: string | null;
  work_types: string | null;
  manifest_json: string | null;
  fleet_id?: string | null;
  relay_at?: number | null;
  public_host?: string | null;
  agent_version?: string | null;
  /** B-8: only an `active` node takes new work (null on old rows = active). */
  state?: string | null;
}

/**
 * What there is to do for one node, in one statement (B-5): every per-node duty below scans a table, and on an idle
 * node every scan comes back empty. Counting first costs one round trip and lets the idle heartbeat skip the rest.
 */
export interface NodeActivity {
  /** Live deployments (assigned / running / unreachable) on this node. */
  live: number;
  /** Running or unreachable workstations (auto-stop candidates). */
  workstations: number;
  /** Running rows with a full hour since last_billed_at. */
  billable: number;
  /** Running / unreachable rows whose probe is due. */
  probeDue: number;
  /** Queued static sites and queued container rows (any owner) — the only thing assign() could pick up. */
  queuedStatic: number;
  queuedContainer: number;
  /** Instructions owed: assigned rows ("start") and stopped/failed rows the node has not confirmed ("stop"/"purge"). */
  owed: number;
  /** Stops owed for deployments taken from this node while it was offline. */
  stale: number;
  /** Unexpired matmul assignments for this node (jobs.service getActiveAssignment would return one). */
  assignedJobs: number;
  /** Queued user jobs (not protocol work) of a work type this node announces: an idle node draws them on its heartbeat. */
  queuedJobs?: number;
  /** Stopped rows whose kept volume owes a full hour of storage. */
  keptDue?: number;
}

export async function nodeActivity(node: string, now = Date.now()): Promise<NodeActivity> {
  const env = getEnv();
  const row = await getD1()
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND status IN ${LIVE}) AS live,
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND workstation = 1 AND status IN ('running','unreachable') AND started_at IS NOT NULL) AS workstations,
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND status = 'running' AND last_billed_at IS NOT NULL AND last_billed_at <= ?2) AS billable,
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND status IN ('running','unreachable') AND (endpoint IS NOT NULL OR (relayed = 1 AND workstation = 0)) AND (last_probe_at IS NULL OR last_probe_at <= ?3)) AS probeDue,
        (SELECT COUNT(*) FROM deployments WHERE status = 'queued' AND kind = 'static') AS queuedStatic,
        (SELECT COUNT(*) FROM deployments WHERE status = 'queued' AND kind = 'container' AND replicas = 0) AS queuedContainer,
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND (status = 'assigned' OR (status IN ('stopped','failed') AND stop_acked_at IS NULL))) AS owed,
        (SELECT COUNT(*) FROM deployment_stale_nodes WHERE node = ?1) AS stale,
        (SELECT COUNT(*) FROM work_jobs WHERE node = ?1 AND status = 'assigned' AND expires_at >= ?4) AS assignedJobs,
        (SELECT COUNT(*) FROM work_jobs w WHERE w.status = 'queued' AND w.protocol = 0 AND EXISTS (SELECT 1 FROM nodes n, json_each(n.work_types) c WHERE n.address = ?1 AND c.value = w.work_type)) AS queuedJobs,
        (SELECT COUNT(*) FROM deployments WHERE node = ?1 AND ${KEPT_VOLUME_SQL} AND MAX(COALESCE(volume_billed_at, 0), stopped_at) <= ?2) AS keptDue`,
    )
    .bind(node, now - HOUR_MS, now - env.DEPLOY_PROBE_SECONDS * 1000, now)
    .first<NodeActivity>();
  return row ?? { live: 0, workstations: 0, billable: 0, probeDue: 0, queuedStatic: 0, queuedContainer: 0, owed: 0, stale: 0, assignedJobs: 0, queuedJobs: 0, keptDue: 0 };
}

/**
 * Everything a heartbeat does for hosting (per-node duties only). Unbound nodes get no new work but still receive
 * stops. `ctx.row` and `ctx.activity` let the heartbeat pass in what it already read; otherwise they are fetched here.
 */
export async function runDeploymentDuties(
  node: string,
  now = Date.now(),
  ctx: { row?: DutiesNodeRow | null; activity?: NodeActivity } = {},
): Promise<NodeInstruction[]> {
  const row =
    ctx.row !== undefined
      ? ctx.row
      : await getD1()
          .prepare("SELECT payout, work_types, manifest_json, fleet_id, relay_at, public_host, agent_version, state FROM nodes WHERE address = ?")
          .bind(node)
          .first<DutiesNodeRow>();
  if (!row) return [];
  const act = ctx.activity ?? (await nodeActivity(node, now));
  const hw = JSON.parse(row.manifest_json ?? "{}") as NodeHardware;
  const caps = JSON.parse(row.work_types ?? "[]") as string[];
  // A relay node takes new hosting work only while its socket is up (fresh `relay: true` heartbeat); a legacy node
  // kept its hosting capabilities only with a verified public host (routes/v1/nodes.ts announce).
  const relayed = caps.includes("relay");
  const reachable = !relayed || (row.relay_at ?? 0) >= now - getEnv().RELAY_FRESH_SECONDS * 1000;
  const active = (row.state ?? "active") === "active";
  const couldAssign =
    !!row.payout && reachable && active && ((act.queuedStatic > 0 && caps.includes("hosting")) || (act.queuedContainer > 0 && caps.includes("container") && !!row.fleet_id));
  const steps: [string, boolean, () => Promise<unknown>][] = [
    ["auto-stop", act.workstations > 0, () => autoStop(node, now)],
    ["assign", couldAssign, () => assign(node, caps, hw, row.fleet_id ?? null, now, relayed, !!row.public_host, row.agent_version ?? null)],
    ["probe", act.probeDue > 0, () => probe(node, now)],
    ["bill", act.billable > 0, () => bill(node, now)],
    ["bill-volumes", (act.keptDue ?? 0) > 0, () => billKeptVolumes(node, now)],
  ];
  // Any step that ran may have changed what is owed (assign claims a start; auto-stop, a failed probe or an empty
  // balance owe a stop): then the instructions are read regardless of the snapshot taken before.
  let ran = false;
  for (const [name, due, step] of steps) {
    if (!due) continue;
    ran = true;
    try {
      await step();
    } catch (err) {
      log.api.warn(`[deployments] ${name} on heartbeat failed:`, err);
    }
  }
  if (!ran && act.owed === 0 && act.stale === 0) return [];
  return instructions(node);
}

export interface DutiesCronResult {
  /** Provider heartbeat: nodes newly seen offline ("went offline" events written). */
  offline: number;
  requeued: number;
  /** B-9: live deployments taken back from a node no longer in the fleet they are pinned to. */
  mispinned: number;
  /** Assigned deployments taken back from a node that never started them (or failed after DEPLOY_START_ATTEMPTS). */
  stuck: number;
  preempted: number;
  /** Work jobs and deployments still queued after QUEUE_DEADLINE_SECONDS: failed, holds released. */
  expired: number;
  /** D1: protocol jobs issued to idle nodes while the queue is empty (PROTOCOL_WORK=on). */
  protocol: number;
  assigned: number;
  /** Provider dashboard rows past their keep period (node uptime buckets, node events); pruned once an hour. */
  pruned: number;
  /** Expired idempotency keys (middleware/idempotency.ts), deleted once an hour. */
  idempotencyKeys: number;
  /** Owners whose held balance does not add up to their live holds (balance.service heldMismatches), checked once an hour. */
  unreconciled: number;
}

/**
 * Logs an ALERT for each owner whose `balances.held_ucld` differs from what their queued/assigned jobs and deployments
 * hold: money held for nothing, or work running on a hold that is not there. Detection only — it needs reconciliation
 * by hand; nothing is corrected. Returns the number of owners.
 */
export async function reportHeldMismatches(): Promise<number> {
  const mismatches = await heldMismatches();
  for (const m of mismatches) {
    log.api.error(
      `[reconcile] ALERT: ${m.address} holds ${m.heldUcld} µCLD but its live jobs and deployments hold ${m.expectedUcld} µCLD — needs reconciliation`,
    );
  }
  return mismatches.length;
}

/** Worker bindings as the `scheduled` handler receives them (integration passes `env` through). */
interface CronBindings {
  DB?: D1Database;
  CLOUDANA_KV?: KVNamespace;
  [key: string]: unknown;
}

/**
 * Global duties, run from the cron (every minute is right: NODE_ACTIVE_SECONDS × DEAD_NODE_FACTOR ≫ 60 s).
 * With Worker bindings given, storage and env are initialised first (the `scheduled` handler has no request
 * middleware). Each step is isolated: one failing never skips the others.
 */
export async function runDutiesCron(env?: CronBindings, now = Date.now()): Promise<DutiesCronResult> {
  if (env?.DB && env.CLOUDANA_KV) {
    const { initStorage } = await import("../lib/storage.js");
    const { resetEnv } = await import("../config/env.js");
    let changed = false;
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string" && process.env[key] !== value) {
        process.env[key] = value;
        changed = true;
      }
    }
    if (changed) resetEnv();
    initStorage(env.DB, env.CLOUDANA_KV);
  }
  const out: DutiesCronResult = { offline: 0, requeued: 0, mispinned: 0, stuck: 0, preempted: 0, expired: 0, protocol: 0, assigned: 0, pruned: 0, idempotencyKeys: 0, unreconciled: 0 };
  const steps: [keyof DutiesCronResult, () => Promise<number>][] = [
    ["offline", () => markOfflineNodes(now, getEnv().NODE_ACTIVE_SECONDS)],
    ["requeued", () => requeueDeadNodeDeployments(now)],
    ["mispinned", () => requeueMispinned(now)],
    ["stuck", () => requeueStuckAssigned(now)],
    ["preempted", () => preemptForOnDemand(now)],
    ["expired", async () => (await expireQueuedJobs(now)) + (await failQueuedPastDeadline(now))],
    ["protocol", () => issueProtocolWork(now)],
    ["assigned", () => runAssignment(now)],
    // The first tick of each hour: the deletes scan their tables, and an hour more of history costs nothing.
    ["pruned", () => (now % HOUR_MS < 60_000 ? pruneNodeStats(now) : Promise.resolve(0))],
    ["idempotencyKeys", () => (now % HOUR_MS < 60_000 ? sweepIdempotencyKeys(now) : Promise.resolve(0))],
    ["unreconciled", () => (now % HOUR_MS < 60_000 ? reportHeldMismatches() : Promise.resolve(0))],
  ];
  for (const [name, step] of steps) {
    try {
      out[name] = await step();
    } catch (err) {
      log.api.warn(`[duties-cron] ${name} failed:`, err);
    }
  }
  return out;
}

/** The agent's message when `docker run --gpus` finds fewer free GPUs than assigned. */
const GPU_REFUSAL = /not enough free GPUs/i;
/** status_reason of a container re-queued after a GPU refusal; assign() skips that node for it. */
export const gpuRefusalReason = (node: string) => `not enough free GPUs on node ${node}`;
/** The agent reports `failed` with this prefix when it cannot serve a deployment at all (e.g. its endpoint was refused). */
export const NODE_CANNOT_SERVE = "node cannot serve:";
/** The agent (≥ 1.14.0) reports `failed` with this prefix when its node restarted and an encrypted volume is closed. */
export const VOLUME_LOCKED = "volume locked:";
const nodeRefusalPrefix = (node: string) => `refused by node ${node}:`;

export type StatusReport = {
  status: "running" | "failed" | "stopped";
  endpoint?: string;
  sshEndpoint?: string;
  webToken?: string;
  /** Relayed workstations: path + query of the web app (stored in `endpoint`, which holds a path for relayed rows). */
  webPath?: string;
  message?: string;
  /** failed: the container's log tail (shown to the owner on GET /deployments/{id}). */
  logs?: string;
};
export type ReportResult = { ok: true; status: string } | { ok: false; code: "not_found" | "conflict" | "validation_failed"; message: string };

const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");

/** Node-supplied free text goes into the event log: a credential-looking query value never does. */
const redactSecrets = (text: string) => text.replace(/\b(token|password|pwd|secret|key)=[^&\s]+/gi, "$1=…");

/**
 * Node reboot recovery (docs/WORKSTATIONS.md §11.4): the node came back with an encrypted volume closed (the kernel
 * forgot its key and the node never stores one), removed the container and kept the file. The deployment goes back to
 * `assigned` on the same node, pinned there (volume_node), so the next heartbeat re-sends `start` with the sealed key
 * and the agent reopens the volume. Billing pauses until it runs again, as for a node that went offline (the hour's
 * hold stays). Bounded by DEPLOY_START_ATTEMPTS (start_attempts, reset once it runs): then it stops, volume kept.
 */
async function reopenVolume(row: DeploymentRow, node: string, now: number): Promise<ReportResult> {
  const attempts = (row.start_attempts ?? 0) + 1;
  if (attempts >= getEnv().DEPLOY_START_ATTEMPTS) {
    const reason = `its node restarted ${attempts} times before the encrypted volume was reopened; its volume stays there — start it again later`;
    await endDeployment(row, "stopped", reason, { acked: true, level: "warn", now });
    return { ok: true, status: "stopped" };
  }
  const what = "node restarted; reopening the encrypted volume";
  const r = await getD1()
    .prepare(
      "UPDATE deployments SET status = 'assigned', status_reason = ?, assigned_at = ?, endpoint = NULL, ssh_endpoint = NULL, web_token = NULL, " +
        "last_billed_at = NULL, last_probe_at = NULL, probe_fail = 0, start_attempts = ?, volume_node = node WHERE id = ? AND status = ? AND node = ?",
    )
    .bind(what, now, attempts, row.id, row.status, node)
    .run();
  if ((r.meta?.changes ?? 0) > 0) await addEvent(row.id, "warn", what, now);
  return { ok: true, status: "assigned" };
}

/** A node reports what happened to a deployment it was given. */
export async function reportDeploymentStatus(node: string, id: string, report: StatusReport, now = Date.now()): Promise<ReportResult> {
  const db = getD1();
  const row = await getDeploymentRow(id);
  if (row && row.node !== node && report.status !== "running") {
    // A node that lost this deployment while offline confirms the stop it was owed.
    const r = await db.prepare("DELETE FROM deployment_stale_nodes WHERE deployment_id = ? AND node = ?").bind(id, node).run();
    if ((r.meta?.changes ?? 0) > 0) {
      await addEvent(id, "info", `previous node ${node} confirmed ${report.status}`, now);
      return { ok: true, status: "stopped" };
    }
  }
  if (!row || row.node !== node) return { ok: false, code: "not_found", message: "deployment not found on this node" };

  if (report.status === "running") {
    if (row.status === "stopped" || row.status === "failed") {
      // e.g. the agent re-reporting saved deployments on boot: accept, and owe it a stop again.
      if (row.stop_acked_at !== null) {
        await db.prepare("UPDATE deployments SET stop_acked_at = NULL WHERE id = ?").bind(id).run();
        await addEvent(id, "warn", "node reports it is still running — stop re-sent", now);
      }
      return { ok: true, status: row.status };
    }
    // Relayed deployments have no public endpoint: traffic reaches them through the node's relay socket.
    if (row.relayed) report = { ...report, endpoint: row.workstation && report.webPath?.startsWith("/") ? report.webPath : undefined };
    else if (report.webPath) return { ok: false, code: "validation_failed", message: "webPath is for relayed deployments only" };
    const dev = getEnv().DEV_MODE;
    if (report.endpoint && !row.relayed && !endpointAllowed(report.endpoint, dev)) {
      return { ok: false, code: "validation_failed", message: "endpoint must be a public http(s) address" };
    }
    if (report.webToken && !row.workstation) {
      return { ok: false, code: "validation_failed", message: "webToken is for workstations only" };
    }
    if (report.sshEndpoint && (!row.workstation || !endpointAllowed(`http://${report.sshEndpoint}`, dev))) {
      return { ok: false, code: "validation_failed", message: "sshEndpoint must be a public host:port of a workstation" };
    }
    // Billing fraud guard: endpoints must live on the host the node announced, never on some other live site.
    // (A relayed row's endpoint is a path on the gateway, so only its SSH endpoint is checked.)
    if ((report.endpoint && !row.relayed) || report.sshEndpoint) {
      const n = await db.prepare("SELECT public_host FROM nodes WHERE address = ?").bind(node).first<{ public_host: string | null }>();
      const announced = n?.public_host?.toLowerCase() ?? null;
      const hosts = [!row.relayed && report.endpoint && hostOf(report.endpoint), report.sshEndpoint && hostOf(`http://${report.sshEndpoint}`)].filter(Boolean);
      if (!announced || hosts.some((h) => h !== announced)) {
        return { ok: false, code: "validation_failed", message: "endpoint host must be the node's announced public host" };
      }
    }
    // A workstation with SSH access only has no web endpoint.
    if (row.status === "assigned" && !row.relayed && !report.endpoint && !(row.workstation && report.sshEndpoint)) {
      return { ok: false, code: "validation_failed", message: "endpoint is required when a deployment starts running" };
    }
    if (row.status === "assigned") {
      const r = await db
        .prepare(
          "UPDATE deployments SET status = 'running', status_reason = NULL, endpoint = ?, ssh_endpoint = ?, web_token = ?, started_at = ?, " +
            "last_billed_at = ?, probe_fail = 0, start_attempts = 0, seal_timeouts = 0 WHERE id = ? AND status = 'assigned'",
        )
        .bind(report.endpoint ?? null, report.sshEndpoint ?? null, report.webToken ?? null, now, now, id)
        .run();
      // A workstation's web URL carries its access token and its SSH host:port is its shell: the event log (which an
      // API key may read, unlike `connect`) names neither. Plain deployments log their public endpoint as before.
      // Readiness follows the access the spec asked for: a relayed SSH-only machine is "ssh ready", never "web ready".
      const access = row.workstation ? specOf(row).access : undefined;
      const at = row.workstation
        ? [access?.web && (report.endpoint || row.relayed) && "web ready", access?.ssh && (report.sshEndpoint || row.relayed) && "ssh ready"].filter(Boolean).join(" · ")
        : [report.endpoint ?? (row.relayed ? "the relay" : null), report.sshEndpoint && `ssh ${report.sshEndpoint}`].filter(Boolean).join(" · ");
      const where = at ? (row.workstation ? ` (${at})` : ` at ${at}`) : "";
      if ((r.meta?.changes ?? 0) > 0) await addEvent(id, "info", `running${where}${report.message ? ` — ${redactSecrets(report.message)}` : ""}`, now);
      return { ok: true, status: "running" };
    }
    if (row.status === "running" || row.status === "unreachable") {
      if (report.endpoint && row.endpoint !== report.endpoint) {
        await db.prepare("UPDATE deployments SET endpoint = ? WHERE id = ?").bind(report.endpoint, id).run();
        await addEvent(id, "info", row.workstation ? "web endpoint changed" : `endpoint changed to ${report.endpoint}`, now);
      }
      if (report.sshEndpoint && row.ssh_endpoint !== report.sshEndpoint) {
        await db.prepare("UPDATE deployments SET ssh_endpoint = ? WHERE id = ?").bind(report.sshEndpoint, id).run();
        await addEvent(id, "info", row.workstation ? "ssh endpoint changed" : `ssh endpoint changed to ${report.sshEndpoint}`, now);
      }
      if (report.webToken && row.web_token !== report.webToken) {
        await db.prepare("UPDATE deployments SET web_token = ? WHERE id = ?").bind(report.webToken, id).run();
      }
      return { ok: true, status: row.status };
    }
    return { ok: false, code: "conflict", message: `deployment is ${row.status}` };
  }

  if (row.status === "stopped" || row.status === "failed") {
    if (row.stop_acked_at === null) {
      // purge_pending stays 1 once confirmed: the volume is gone, and the workstation cannot be started again.
      await db.prepare("UPDATE deployments SET stop_acked_at = ? WHERE id = ?").bind(now, id).run();
      const wiped = row.purge_pending ? " and wiped the volume" : "";
      await addEvent(id, "info", `node confirmed ${report.status}${wiped}${report.message ? `: ${report.message}` : ""}`, now);
    }
    return { ok: true, status: row.status };
  }
  const message = report.message ?? "";
  if (report.logs) await db.prepare("UPDATE deployments SET last_logs = ? WHERE id = ?").bind(report.logs, id).run();
  if (report.status === "failed" && message.startsWith(VOLUME_LOCKED) && specOf(row).volume?.encrypted) {
    return reopenVolume(row, node, now);
  }
  const gpuRefusal = report.status === "failed" && row.kind === "container" && GPU_REFUSAL.test(message);
  const cannotServe = report.status === "failed" && row.status === "assigned" && message.startsWith(NODE_CANNOT_SERVE);
  if ((gpuRefusal || cannotServe) && row.volume_node) {
    // Pinned to this node (its volume is here): not re-queued elsewhere. The node cleaned up and keeps the volume.
    const why = gpuRefusal ? "not enough free GPUs" : message.slice(NODE_CANNOT_SERVE.length).trim();
    await endDeployment(row, "stopped", `its node could not start it (${why}); its volume stays there — start it again later`.slice(0, 300), { acked: true, level: "warn", now });
    return { ok: true, status: "stopped" };
  }
  if (gpuRefusal || cannotServe) {
    // Our placement was wrong for this node (GPUs held elsewhere, or the node cannot serve at all):
    // queue it again for another node, not failed. assign() skips this node for it.
    const reason = gpuRefusal ? gpuRefusalReason(node) : `${nodeRefusalPrefix(node)} ${message.slice(NODE_CANNOT_SERVE.length).trim()}`.slice(0, 300);
    // Like requeueRows: a payload sealed to this node's key is useless to the next one, so it is cleared and the
    // start waits for the owner to seal again (the console shows "needs secrets" from awaitingSecrets).
    const reseal = row.sealed_env !== null;
    const spec = reseal ? JSON.stringify({ ...JSON.parse(row.spec_json), expectsSecrets: true }) : row.spec_json;
    const r = await db
      .prepare(
        "UPDATE deployments SET status = 'queued', status_reason = ?, node = NULL, endpoint = NULL, ssh_endpoint = NULL, web_token = NULL, " +
          "assigned_at = NULL, started_at = NULL, last_billed_at = NULL, last_probe_at = NULL, probe_fail = 0, sealed_env = NULL, spec_json = ? " +
          "WHERE id = ? AND status = ? AND node = ?",
      )
      .bind(reason, spec, id, row.status, node)
      .run();
    if ((r.meta?.changes ?? 0) > 0) {
      await addEvent(id, "warn", gpuRefusal ? `node ${node} had not enough free GPUs — re-queued` : `node ${node} could not serve it — re-queued`, now);
      if (reseal) await addEvent(id, "info", "secrets were sealed to the old node — re-seal them for the next node", now);
    }
    return { ok: true, status: "queued" };
  }
  const reason = message.trim() || (report.status === "failed" ? "failed on node" : "stopped by node");
  await endDeployment(row, report.status, reason, { acked: true, now });
  return { ok: true, status: report.status };
}
