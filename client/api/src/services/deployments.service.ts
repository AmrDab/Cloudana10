/**
 * Hosted deployments (docs/V3_CONTRACT.md §2–§4): static sites and containers run by node agents.
 * GPU endpoints (docs/V4_ENDPOINTS_CONTRACT.md): a parent row (replicas > 0, never on a node) plus one relayed
 * container row per replica (parent_id). The parent's visible status is derived from its replicas.
 *
 * status: queued → assigned → running ⇄ unreachable → stopped | failed
 * Money: the first hour is held at create; billing (deployment-duties.service) captures each
 * full hour and re-holds the next. held_ucld tracks what is held for this deployment, so a hold
 * is settled exactly once (conditional UPDATE … WHERE held_ucld = ?).
 * Stop: status becomes 'stopped' at once; stop_acked_at stays NULL until the node confirms with
 * POST /nodes/deployments/{id}/status {status:"stopped"} (heartbeats carry action "stop" until then).
 */
import { getD1 } from "../lib/storage.js";
import { getRelay } from "../lib/relay.js";
import { readCapped } from "../lib/read-capped.js";
import { getNode } from "./nodes.service.js";
import { STREAMS_CAPABILITY } from "../../../../shared/relay-protocol.js";
import { compareVersions } from "./instruction-signing.service.js";
import { createHash, randomBytes } from "node:crypto";
import { normalizeAddress } from "../lib/eth.js";
import { log } from "../lib/logger.js";
import { getEnv } from "../config/env.js";
import { captureStatement, hold, release } from "./balance.service.js";
import { keyCapRefusal, spendCapRefusal } from "./spend-caps.service.js";
import { hostingRewardStatements } from "./ledger.service.js";
import {
  checkSpec,
  imageAllowed,
  priceUcldPerHour,
  priceUsdPerHour,
  redactSpec,
  replicaSpec,
  trustOf,
  COMMUNITY_CAPABILITIES,
  CONTAINER_VOLUMES_CAPABILITY,
  ENCRYPTED_VOLUMES_CAPABILITY,
  NAMED_PORTS_CAPABILITY,
  portNames,
  type ApiKind,
  type ContainerSpec,
  type DeploymentKind,
  type EndpointSpec,
  type StaticSpec,
  type TrustTier,
  type WorkstationSpec,
} from "./deployment-spec.js";
import { eligibleGpus, type Gpu } from "./workstation.js";
import { TemplateService } from "./template.service.js";
import { effectiveRegionSql, regionLabel } from "./regions.js";

export const HOUR_MS = 3_600_000;

export type DeploymentStatus = "queued" | "assigned" | "running" | "unreachable" | "stopped" | "failed";

export interface DeploymentRow {
  id: string;
  owner: string;
  template_id: string | null;
  name: string;
  kind: DeploymentKind;
  spec_json: string;
  sealed_env: string | null;
  price_ucld_per_hour: number;
  status: DeploymentStatus;
  status_reason: string | null;
  node: string | null;
  endpoint: string | null;
  assigned_at: number | null;
  started_at: number | null;
  stopped_at: number | null;
  last_billed_at: number | null;
  last_probe_at: number | null;
  probe_fail: number;
  created_at: number;
  held_ucld: number;
  stop_acked_at: number | null;
  /** 1 = a workstation (stored with kind "container"; docs/WORKSTATIONS.md). */
  workstation: number;
  /** Workstation sshd as "host:port", reported by the node. */
  ssh_endpoint: string | null;
  /** 1 = served through the node's relay socket (docs/V4_RELAY_CONTRACT.md); endpoint stays null. */
  relayed: number;
  /** Workstation web token the node could not put in the URL (owner-only, detail view only). */
  web_token: string | null;
  /** 1 = the owner asked to purge the volume: the node owes a "purge" until stop_acked_at; stays 1 (never started again). */
  purge_pending: number;
  /** Static sites: the file the probe fetches and the sha256 hex it must serve (db/migrations-hosting.ts). Endpoint replicas: the health path (no hash). */
  probe_path: string | null;
  probe_hash: string | null;
  /** Endpoint replica: the parent (endpoint) row. */
  parent_id: string | null;
  /** > 0 = an endpoint parent row (docs/V4_ENDPOINTS_CONTRACT.md). */
  replicas: number;
  /** The node's `docker logs` tail from its last failed report. */
  last_logs: string | null;
  last_ok_at: number | null;
  /** Inconclusive probes in a row (the relay binding failed); INCONCLUSIVE_MAX of them count as a failure. */
  probe_inconclusive: number | null;
  /** Start timeouts so far: assigned, start sent, never reported (deployment-duties G4). */
  start_attempts: number | null;
  seal_timeouts: number | null;
  /**
   * A workstation started again on the node that holds its volume (owner resume, or reopening an encrypted volume after
   * that node restarted): no re-queue moves it elsewhere; if it cannot start there it goes back to stopped.
   */
  volume_node: string | null;
  /** Stopped with its volume kept: storage billed up to here (null: from stopped_at). */
  volume_billed_at?: number | null;
  /** The API key that created it (null: a wallet session): its spend counts to that key's cap (docs/SPEND_CAPS.md). */
  created_by_key?: string | null;
  /** The owner's labels as a JSON object (docs/AGENT_API.md); null = none. */
  labels_json?: string | null;
  /** When it last started waiting for a node (null: created_at); the queue deadline runs from here. */
  queued_at?: number | null;
}

export const isEndpoint = (r: Pick<DeploymentRow, "replicas">) => r.replicas > 0;

/** Hostname under which the gateway serves sites: https://{id}.{SITES_DOMAIN}. */
export function sitesDomain(): string {
  // Integration: add `SITES_DOMAIN: z.string().default("sites.cloudana.io")` to envSchema; until then the
  // parsed env strips the key, so fall back to the raw variable.
  return (getEnv() as { SITES_DOMAIN?: string }).SITES_DOMAIN ?? process.env.SITES_DOMAIN ?? "sites.cloudana.io";
}

/** The deployment's public URL through the gateway (null for direct workstations, which connect by token URL/SSH). */
export const publicUrl = (r: Pick<DeploymentRow, "id" | "workstation" | "relayed" | "parent_id">) =>
  (r.workstation && !r.relayed) || r.parent_id ? null : `https://${r.id}.${sitesDomain()}`;

const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** index.html if present, else the first file (sorted by path), with the sha256 hex of its bytes. */
export async function staticProbe(spec: StaticSpec): Promise<{ path: string; hash: string }> {
  const file = spec.files.find((f) => f.path === "index.html") ?? [...spec.files].sort((a, b) => (a.path < b.path ? -1 : 1))[0];
  const bytes = Uint8Array.from(atob(file.contentBase64), (c) => c.charCodeAt(0));
  return { path: file.path, hash: toHex(await crypto.subtle.digest("SHA-256", bytes)) };
}

/** Workstation-only fields of a Deployment (docs/WORKSTATIONS.md §4). */
export interface WorkstationView {
  tier: WorkstationSpec["tier"];
  maxHours: number;
  /** Hours since it started running on its current node (0 before). */
  hoursUsed: number;
  /** maxHours − hoursUsed, ≥ 0; 0 once stopped. */
  hoursLeft: number;
  /** Present while running/unreachable: web = the endpoint as reported (may carry a token); ssh = a ready command. */
  connect: { web?: string; ssh?: string; webToken?: string };
  /** Once assigned: the requested count and the node's matching GPU names. */
  gpu: { count: number; names: string[] } | null;
  /** Ended with its volume kept on its node: until when POST /deployments/{id}/start may start it again there. */
  resumableUntil: number | null;
}

/** One replica of an endpoint, as shown under its parent. */
export interface ReplicaView {
  id: string;
  status: DeploymentStatus;
  statusReason: string | null;
  node: string | null;
  startedAt: number | null;
  probeOk: boolean | null;
  /** True while the replica expects sealed secrets that have not arrived (PATCH /deployments/{replicaId}/secrets). */
  awaitingSecrets: boolean;
  /** Detail only, once a node with a key is assigned: seal this replica's secrets to it (it must derive to `node`). */
  nodePubkey?: string;
  /** Detail only: the node's log tail from this replica's last failure. */
  logs?: string;
  /** Once on a node: that node's fleet (B-9), so the owner sees it before sealing; null = a node in no fleet. */
  nodeFleet?: FleetRef | null;
}

export interface Deployment extends Partial<WorkstationView> {
  id: string;
  templateId: string | null;
  name: string;
  kind: ApiKind;
  /** Endpoint replicas: the endpoint they belong to. */
  parentId?: string;
  /** Endpoints: replicas in creation order, and who may call it. */
  replicas?: ReplicaView[];
  auth?: EndpointSpec["auth"];
  /** Detail only: the node's log tail from the last failure. */
  logs?: string;
  status: DeploymentStatus;
  statusReason: string | null;
  /** True while a start waits for sealed secrets (an endpoint: while any replica does). */
  awaitingSecrets: boolean;
  node: string | null;
  endpoint: string | null;
  /** Public gateway URL (https://{id}.{SITES_DOMAIN}); null for workstations. */
  url: string | null;
  priceUcldPerHour: number;
  createdAt: number;
  assignedAt: number | null;
  startedAt: number | null;
  stoppedAt: number | null;
  lastProbeAt: number | null;
  probeOk: boolean | null;
  spec: Record<string, unknown>;
  /** B-9: pinned to this fleet (spec.placement): only its nodes run it; region: only nodes there (docs/REGIONS.md). */
  placement?: { fleetId?: string; region?: string };
  /** Containers, workstations and endpoints: the lowest host tier it runs on (docs/TRUST_TIERS.md §3). */
  trust?: TrustTier;
  /** Once on a node: that node's fleet, so the owner sees it before sealing secrets; null = a node in no fleet. */
  nodeFleet?: FleetRef | null;
  /** The owner's labels (docs/AGENT_API.md); {} when none. */
  labels: Record<string, string>;
}

export interface DeploymentEvent {
  at: number;
  level: "info" | "warn" | "error";
  message: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** "ssh -p <port> <user>@<host>" from a "host:port" endpoint. */
export function sshCommand(sshEndpoint: string, user = "root"): string {
  const i = sshEndpoint.lastIndexOf(":");
  return `ssh -p ${sshEndpoint.slice(i + 1)} ${user}@${sshEndpoint.slice(0, i).replace(/^\[|\]$/g, "")}`;
}

function workstationView(r: DeploymentRow, spec: WorkstationSpec, nodeGpus: Gpu[] | undefined, now: number, detail: boolean): WorkstationView {
  const used = r.started_at === null ? 0 : Math.max(0, ((r.stopped_at ?? now) - r.started_at) / HOUR_MS);
  const ended = r.status === "stopped" || r.status === "failed";
  const live = r.status === "running" || r.status === "unreachable";
  const count = spec.gpu?.count ?? 0;
  return {
    tier: spec.tier,
    maxHours: spec.maxHours,
    hoursUsed: round2(used),
    hoursLeft: ended ? 0 : round2(Math.max(0, spec.maxHours - used)),
    connect: live
      ? {
          // Relayed: the gateway URL plus the app's path (token included); direct: the endpoint as reported.
          ...(spec.access.web && r.endpoint && { web: r.relayed ? `https://${r.id}.${sitesDomain()}${r.endpoint}` : r.endpoint }),
          // Relayed: SSH goes through the relay (the CLI is the transport); direct: the reported host:port.
          ...(spec.access.ssh && r.relayed && { ssh: `cloudana ssh ${r.id}` }),
          ...(spec.access.ssh && !r.relayed && r.ssh_endpoint && { ssh: sshCommand(r.ssh_endpoint, spec.access.ssh.user) }),
          ...(detail && r.web_token && { webToken: r.web_token }),
        }
      : {},
    gpu: r.node && nodeGpus ? { count, names: eligibleGpus(nodeGpus, spec.gpu ?? { count }).slice(0, count).map((g) => g.name) } : null,
    resumableUntil: volumeKeptUntil(r, now),
  };
}

const DAY_MS = 86_400_000;

/**
 * Until when the node keeps an ended deployment's volume, i.e. it may be started again there: stopped_at +
 * spec.volume.keepDays (the agent counts from when it closed the volume, a little later). Null when there is none:
 * not ended, never on a node, purged, no volume or keepDays 0, or the keep period is over.
 */
export function volumeKeptUntil(
  r: Pick<DeploymentRow, "status" | "node" | "purge_pending" | "stopped_at" | "stop_acked_at" | "spec_json">,
  now = Date.now(),
): number | null {
  // Not before the node confirmed the stop: until then a start is refused (409), so nothing is offered.
  if ((r.status !== "stopped" && r.status !== "failed") || !r.node || r.purge_pending || r.stopped_at === null || r.stop_acked_at === null) return null;
  const keepDays = (JSON.parse(r.spec_json) as Partial<WorkstationSpec>).volume?.keepDays ?? 0;
  const until = r.stopped_at + keepDays * DAY_MS;
  return until > now ? until : null;
}

/**
 * An endpoint's status is its replicas': running while any replica serves; otherwise the most advanced replica
 * state; failed/stopped only once every replica (or the parent itself) has ended.
 */
export function endpointStatus(parent: Pick<DeploymentRow, "status">, replicas: Pick<DeploymentRow, "status">[]): DeploymentStatus {
  if (parent.status === "stopped" || parent.status === "failed") return parent.status;
  for (const s of ["running", "unreachable", "assigned", "queued", "failed"] as const) if (replicas.some((r) => r.status === s)) return s;
  return "stopped";
}

/**
 * A node's fleet as the deployment's owner may see it (B-9): the name always, the id only when the fleet is theirs or
 * the one they pinned to. A fleet's id is its owner's to share — shown to every tenant whose work landed there, it
 * would let anyone pin to (say) a one-node partner fleet, i.e. choose a single machine.
 */
function visibleFleet(r: DeploymentRow, fleets: Map<string, FleetInfo | null>): FleetRef | null {
  const f = r.node ? fleets.get(r.node) : null;
  if (!f) return null;
  const pin = (JSON.parse(r.spec_json) as { placement?: { fleetId?: string } }).placement?.fleetId;
  return { id: f.owner === r.owner || f.id === pin ? f.id : null, name: f.name };
}

const replicaView = (r: DeploymentRow, detail: boolean, pubkeys?: Map<string, string | null>, fleets?: Map<string, FleetInfo | null>): ReplicaView => ({
  id: r.id,
  status: r.status,
  statusReason: r.status_reason,
  node: r.node,
  startedAt: r.started_at,
  probeOk: r.last_probe_at === null ? null : r.probe_fail === 0,
  awaitingSecrets: awaitingSecrets(r),
  ...(detail && r.node && pubkeys?.get(r.node) && { nodePubkey: pubkeys.get(r.node)! }),
  ...(detail && r.last_logs && { logs: r.last_logs }),
  ...(r.node && fleets && { nodeFleet: visibleFleet(r, fleets) }),
});

/**
 * `nodeGpus` = the assigned node's manifest GPUs (workstations only; see presentDeployments).
 * `replicas` = an endpoint's replica rows (presentDeployments loads them).
 * `detail` adds what the single-deployment view alone shows (connect.webToken, logs).
 * `fleets` = each node's fleet (B-9), shown beside the node.
 */
export function toDeployment(
  r: DeploymentRow,
  nodeGpus?: Gpu[],
  now = Date.now(),
  detail = false,
  replicas: DeploymentRow[] = [],
  pubkeys?: Map<string, string | null>,
  fleets?: Map<string, FleetInfo | null>,
): Deployment {
  const spec = JSON.parse(r.spec_json);
  const endpoint = isEndpoint(r);
  return {
    id: r.id,
    templateId: r.template_id,
    name: r.name,
    kind: r.workstation ? "workstation" : endpoint ? "endpoint" : r.kind,
    status: endpoint ? endpointStatus(r, replicas) : r.status,
    statusReason: r.status_reason,
    awaitingSecrets: endpoint ? replicas.some(awaitingSecrets) : awaitingSecrets(r),
    node: r.node,
    endpoint: r.endpoint,
    url: publicUrl(r),
    // An endpoint's price is what all its replicas cost per hour.
    priceUcldPerHour: r.price_ucld_per_hour * (endpoint ? r.replicas : 1),
    createdAt: r.created_at,
    assignedAt: r.assigned_at,
    startedAt: r.started_at,
    stoppedAt: r.stopped_at,
    lastProbeAt: r.last_probe_at,
    probeOk: r.last_probe_at === null ? null : r.probe_fail === 0,
    spec: redactSpec(r.kind, spec),
    labels: r.labels_json ? (JSON.parse(r.labels_json) as Record<string, string>) : {},
    ...((spec as ContainerSpec).placement && { placement: (spec as ContainerSpec).placement }),
    ...(r.kind === "container" && { trust: trustOf(spec as ContainerSpec) }),
    ...(r.node && fleets && { nodeFleet: visibleFleet(r, fleets) }),
    ...(r.parent_id && { parentId: r.parent_id }),
    ...(endpoint && { replicas: replicas.map((x) => replicaView(x, detail, pubkeys, fleets)), auth: (spec as EndpointSpec).auth }),
    ...(detail && r.last_logs && { logs: r.last_logs }),
    ...(r.workstation ? workstationView(r, spec as WorkstationSpec, nodeGpus, now, detail) : {}),
    ...(!r.workstation && (spec as ContainerSpec).volume && { resumableUntil: volumeKeptUntil(r, now) }),
    ...(r.kind === "container" && portNames(spec).length && { portUrls: Object.fromEntries(portNames(spec).map((n) => [n, `https://${r.id}--${n}.${sitesDomain()}`])) }),
  };
}

/** The replica rows of `parents` (creation order), keyed by parent id. */
export async function replicasOf(parents: string[]): Promise<Map<string, DeploymentRow[]>> {
  const out = new Map<string, DeploymentRow[]>();
  if (parents.length === 0) return out;
  const res = await getD1()
    .prepare(`SELECT * FROM deployments WHERE parent_id IN (${parents.map(() => "?").join(",")}) ORDER BY created_at, rowid`)
    .bind(...parents)
    .all<DeploymentRow>();
  for (const r of res.results ?? []) out.set(r.parent_id!, [...(out.get(r.parent_id!) ?? []), r]);
  return out;
}

/**
 * toDeployment for many rows, loading the replicas of endpoints and, in one statement, every node a row or replica is
 * on: its fleet (B-9, shown beside the node), its manifest (workstations) and its key (detail only, so the owner can
 * seal each replica's secrets).
 */
export async function presentDeployments(rows: DeploymentRow[], detail = false): Promise<Deployment[]> {
  const replicas = await replicasOf(rows.filter(isEndpoint).map((r) => r.id));
  const nodes = new Set(rows.filter((r) => r.node).map((r) => r.node!));
  for (const rs of replicas.values()) for (const r of rs) if (r.node) nodes.add(r.node);
  const gpus = new Map<string, Gpu[]>();
  const pubkeys = new Map<string, string | null>();
  const fleets = new Map<string, FleetInfo | null>();
  if (nodes.size) {
    // The addresses go in as one JSON parameter: a full list can name more nodes than D1 binds in one statement.
    const res = await getD1()
      .prepare(
        "SELECT n.address, n.manifest_json, n.pubkey, n.fleet_id, f.name AS fleet_name, f.owner AS fleet_owner FROM nodes n LEFT JOIN fleets f ON f.id = n.fleet_id " +
          "WHERE n.address IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify([...nodes]))
      .all<{ address: string; manifest_json: string | null; pubkey: string | null; fleet_id: string | null; fleet_name: string | null; fleet_owner: string | null }>();
    for (const n of res.results ?? []) {
      gpus.set(n.address, (JSON.parse(n.manifest_json ?? "{}").gpus ?? []) as Gpu[]);
      pubkeys.set(n.address, n.pubkey);
      fleets.set(n.address, n.fleet_id ? { id: n.fleet_id, name: n.fleet_name, owner: n.fleet_owner ?? "" } : null);
    }
  }
  const now = Date.now();
  return rows.map((r) => toDeployment(r, r.node ? gpus.get(r.node) ?? [] : undefined, now, detail, replicas.get(r.id) ?? [], pubkeys, fleets));
}

export async function addEvent(id: string, level: DeploymentEvent["level"], message: string, now = Date.now()): Promise<void> {
  await getD1()
    .prepare("INSERT INTO deployment_events (id, deployment_id, at, level, message) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), id, now, level, message.slice(0, 500))
    .run();
}

export async function getDeploymentRow(id: string): Promise<DeploymentRow | null> {
  return getD1().prepare("SELECT * FROM deployments WHERE id = ?").bind(id).first<DeploymentRow>();
}

/** The owner's deployment, or null (another owner's answers the same as a missing one). */
export async function getOwnedRow(owner: string, id: string): Promise<DeploymentRow | null> {
  const row = await getDeploymentRow(id);
  return row && row.owner === normalizeAddress(owner) ? row : null;
}

/**
 * Bound nodes seen within NODE_ACTIVE_SECONDS that advertise `capability` (only those of `fleetId` when given; only
 * those that may host `trust` work when given: a verified fleet's, or sandboxed ones — docs/TRUST_TIERS.md §3; only those
 * in `region` when given — docs/REGIONS.md).
 */
export async function capableNodesOnline(capability: string, now = Date.now(), minAgent?: string, fleetId?: string, trust?: TrustTier, region?: string): Promise<number> {
  const tier =
    trust === "verified"
      ? " AND EXISTS (SELECT 1 FROM fleets f WHERE f.id = nodes.fleet_id AND f.verified_at IS NOT NULL AND f.revoked_at IS NULL)"
      : trust === "community"
        ? COMMUNITY_CAPABILITIES.map(() => " AND EXISTS (SELECT 1 FROM json_each(nodes.work_types) c WHERE c.value = ?)").join("")
        : "";
  const rows =
    (
      await getD1()
        .prepare(
          "SELECT nodes.agent_version AS v FROM nodes, json_each(nodes.work_types) w " +
            `WHERE nodes.payout IS NOT NULL AND nodes.last_seen >= ? AND w.value = ?${fleetId ? " AND nodes.fleet_id = ?" : ""}${tier}` +
            (region ? ` AND ${effectiveRegionSql("nodes")} = ?` : ""),
        )
        .bind(
          now - getEnv().NODE_ACTIVE_SECONDS * 1000, capability, ...(fleetId ? [fleetId] : []), ...(trust === "community" ? COMMUNITY_CAPABILITIES : []),
          ...(region ? [region] : []),
        )
        .all<{ v: string | null }>()
    ).results ?? [];
  return minAgent ? rows.filter((r) => !!r.v && compareVersions(r.v, minAgent) >= 0).length : rows.length;
}

/** A fleet as a deployment's owner may see it (B-9): its id and name, never its owner. */
export type FleetRef = { id: string | null; name: string | null };
/** Internal: the fleet with its owner, which is never presented (visibleFleet decides what the caller sees). */
type FleetInfo = { id: string; name: string | null; owner: string };

/**
 * The warning a new deployment gets when no online node could run it (a secret-carrying one needs a newer agent; its
 * trust tier needs a verified fleet or a sandboxed node; its region a node there). A pinned one (B-9) counts only the
 * nodes of its fleet.
 */
async function capableWarning(kind: string, spec: unknown, now: number, fleet: FleetRef | null): Promise<string | null> {
  const cap = neededCapability(kind as never, spec as never);
  if ((await capableNodesOnline(cap, now, undefined, fleet?.id ?? undefined)) === 0) {
    return fleet ? `waiting for a node in fleet ${fleet.name ?? fleet.id}` : "waiting for a capable node";
  }
  const trust = kind === "static" ? undefined : trustOf(spec as ContainerSpec);
  if (trust && (await capableNodesOnline(cap, now, undefined, fleet?.id ?? undefined, trust)) === 0) {
    return trust === "verified"
      ? `waiting for a node in a verified fleet${fleet ? ` (pinned to fleet ${fleet.name ?? fleet.id}, which must be verified)` : ""}: trust "verified" runs only on fleets Cloudana has verified`
      : `waiting for a node with ${COMMUNITY_CAPABILITIES.join(" and ")}: trust "community" runs only on sandboxed nodes, and community hosting is not open yet`;
  }
  const region = kind === "static" ? undefined : (spec as ContainerSpec).placement?.region;
  if (region && (await capableNodesOnline(cap, now, undefined, fleet?.id ?? undefined, trust, region)) === 0) {
    return `waiting for a node in region ${regionLabel(region) ?? region}`;
  }
  const secrets = (spec as { expectsSecrets?: boolean }).expectsSecrets === true;
  if (secrets && (await capableNodesOnline(cap, now, SEALED_V2_MIN_AGENT, fleet?.id ?? undefined)) === 0) {
    return `waiting for a node running agent ${SEALED_V2_MIN_AGENT} or newer (sealed secrets need it)`;
  }
  return null;
}

/** A container whose start must wait for sealed secrets (V3 §6: they are sealed to the assigned node). */
export function awaitingSecrets(r: Pick<DeploymentRow, "kind" | "spec_json" | "sealed_env">): boolean {
  return r.kind === "container" && !r.sealed_env && (JSON.parse(r.spec_json) as ContainerSpec).expectsSecrets === true;
}

/** A container that carries, or will carry, sealed secrets: it may only go to a node whose agent opens v2 payloads. */
export function carriesSecrets(r: Pick<DeploymentRow, "kind" | "spec_json" | "sealed_env">): boolean {
  return r.kind === "container" && (r.sealed_env !== null || (JSON.parse(r.spec_json) as ContainerSpec).expectsSecrets === true);
}

/**
 * Sealed secrets v2 (shared/sealed.ts): bound to the deployment id, so the API cannot move one deployment's secrets
 * into another's container. The first agent that opens them; older agents never receive a deployment with secrets.
 */
export const SEALED_V2_MIN_AGENT = "1.5.0";
/** First byte of a v2 payload (shared/sealed.ts SEALED_V2_TAG; the API does not import the crypto). */
const SEALED_V2_TAG = 0x02;
const SEALED_V2_MIN_BYTES = 1 + 65 + 24 + 16;

/** True when `sealedEnv` has the shape of a v2 payload: the v2 tag, then an uncompressed ephemeral key, nonce and tag. */
export function isSealedV2(sealedEnv: string): boolean {
  let buf: Buffer;
  try {
    buf = Buffer.from(sealedEnv, "base64");
  } catch {
    return false;
  }
  return buf.length >= SEALED_V2_MIN_BYTES && buf[0] === SEALED_V2_TAG && buf[1] === 0x04;
}

export const capabilityFor = (kind: DeploymentKind) => (kind === "static" ? "hosting" : "container");

/** The capability a new deployment waits for: "any-image" / "gpu" / "encrypted-volumes" when its image, GPUs or volume need it. */
function neededCapability(kind: ApiKind, spec: unknown): string {
  if (kind === "static") return "hosting";
  const c = spec as ContainerSpec;
  if (!imageAllowed(c.image)) return "any-image";
  if ((c.gpu?.count ?? 0) > 0) return "gpu";
  if (c.volume?.encrypted === true) return ENCRYPTED_VOLUMES_CAPABILITY;
  if (c.volume && kind === "container") return CONTAINER_VOLUMES_CAPABILITY;
  if (portNames(c).length) return NAMED_PORTS_CAPABILITY;
  return "container";
}

type CreateRefusal = { ok: false; code: "validation_failed" | "payload_too_large" | "unprocessable" | "forbidden"; message: string; details?: unknown };
export type CreateResult = { ok: true; id: string; priceUcldPerHour: number; priceUsdPerHour: number; usdPerCld: number } | CreateRefusal;

export interface CreateInput {
  owner: string;
  templateId?: string;
  name: string;
  kind: ApiKind;
  spec: unknown;
  /** The API key making the request (docs/SPEND_CAPS.md): recorded, and its own cap checked. */
  createdByKey?: string;
  labels?: Record<string, string>;
}

/** A create request checked and priced, before anything is held or written (createDeployment, and POST /v1/quote). */
export type Prepared = {
  ok: true;
  owner: string;
  /** The checked spec with its template's defaults applied: what is stored. */
  spec: unknown;
  /** µCLD per hour for one replica (the row's price_ucld_per_hour). */
  price: number;
  replicas: number;
  /** µCLD held for the first hour: price × replicas. */
  holdUcld: number;
  /** What the create answers: the hourly price for all replicas, in µCLD and dollars, and the rate used. */
  quote: { priceUcldPerHour: number; priceUsdPerHour: number; usdPerCld: number };
  fleet: FleetRef | null;
};

/**
 * Everything createDeployment checks before it holds credits: the abuse switch, the spec (with its template), the
 * price and the fleet pin. Side-effect free, so POST /v1/quote answers exactly what a create would.
 */
export async function prepareDeployment(input: CreateInput): Promise<Prepared | CreateRefusal> {
  // The abuse switch (docs/TRUST_TIERS.md §4): a suspended wallet creates nothing.
  const suspension = await accountSuspension(input.owner);
  if (suspension) return { ok: false, code: "forbidden", message: suspendedMessage(suspension.reason) };
  // A workstation template is read first: one that declares secretEnv lets its spec expect sealed secrets.
  const wsTemplate = input.kind === "workstation" && input.templateId ? await new TemplateService().getTemplateById(input.templateId) : null;
  const templateSecrets = wsTemplate?.kind === "workstation" && !!wsTemplate.secretEnv?.length;
  const checked = checkSpec(input.kind, input.spec, { templateSecrets });
  if (!checked.ok) return checked;
  // The dollar price, converted to µCLD at the reference rate now and fixed for this deployment.
  const usd = priceUsdPerHour(input.kind, checked.spec);
  const price = priceUcldPerHour(input.kind, checked.spec);
  if (input.kind === "container" && input.templateId && (checked.spec as ContainerSpec).expectsSecrets === undefined) {
    // A template that declares secretEnv means the browser will seal secrets after assignment — unless the client said
    // so itself (the console sends true or false from what the user typed; an explicit false is honoured).
    const t = await new TemplateService().getTemplateById(input.templateId);
    if (t?.secretEnv?.length) (checked.spec as ContainerSpec).expectsSecrets = true;
  }
  if (wsTemplate?.kind === "workstation") {
    // The node agent reads these from the spec; the template is their source when the console leaves them out.
    const t = wsTemplate;
    const w = checked.spec as WorkstationSpec;
    w.workdir ??= t.workdir;
    w.sshPort ??= t.sshPort;
    w.tokenEnv ??= t.tokenEnv;
    w.tokenQuery ??= t.tokenQuery;
    for (const k of ["workdir", "sshPort", "tokenEnv", "tokenQuery"] as const) if (w[k] === undefined) delete w[k];
    const missing = (t.requiredEnv ?? []).find((k) => !w.env?.[k]?.trim());
    if (missing) return { ok: false, code: "validation_failed", message: `spec.env.${missing}: the ${t.id} template needs it` };
    // Its secrets are sealed in the client after assignment, as for containers (an explicit false is honoured).
    if (templateSecrets) w.expectsSecrets ??= true;
  }
  // B-9: a pin names a live fleet — the owner's own or a partner's (whose owner is never revealed).
  const pin = input.kind === "static" ? undefined : (checked.spec as ContainerSpec).placement?.fleetId;
  const fleet = pin
    ? await getD1().prepare("SELECT id, name FROM fleets WHERE id = ? AND revoked_at IS NULL").bind(pin).first<FleetRef>()
    : null;
  if (pin && !fleet) return { ok: false, code: "validation_failed", message: "spec.placement.fleetId: no such fleet" };
  const replicas = input.kind === "endpoint" ? (checked.spec as EndpointSpec).replicas : 1;
  return {
    ok: true,
    owner: normalizeAddress(input.owner),
    spec: checked.spec,
    price,
    replicas,
    holdUcld: price * replicas,
    // The dollar figure is for display: 12 significant digits drop float slivers (0.0024000000000000002); µCLD is unchanged.
    quote: { priceUcldPerHour: price * replicas, priceUsdPerHour: Number((usd * replicas).toPrecision(12)), usdPerCld: getEnv().USD_PER_CLD },
    fleet,
  };
}

export async function createDeployment(input: CreateInput): Promise<CreateResult> {
  const p = await prepareDeployment(input);
  if (!p.ok) return p;
  const { owner, price, replicas, fleet, holdUcld } = p;
  const pin = fleet?.id;
  const labels = input.labels && Object.keys(input.labels).length ? JSON.stringify(input.labels) : null;
  const capped = (await spendCapRefusal(owner, holdUcld)) ?? (await keyCapRefusal(input.createdByKey, holdUcld));
  if (capped) return { ok: false, code: "unprocessable", message: capped };
  if (!(await hold(owner, holdUcld))) {
    const what = replicas > 1 ? `${replicas} replicas cost ${holdUcld} µCLD for the first hour` : `the first hour costs ${price} µCLD`;
    return { ok: false, code: "unprocessable", message: `Insufficient credits: ${what}` };
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const stmt = getD1().prepare(
    "INSERT INTO deployments (id, owner, template_id, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at, workstation, parent_id, replicas, probe_path, labels_json, created_by_key) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  if (input.kind === "endpoint") {
    // The parent holds nothing itself: each replica is its own relayed container with its own hour held.
    // Labels are the endpoint's: on the parent row only.
    const e = p.spec as EndpointSpec;
    const child = replicaSpec(e);
    const key = input.createdByKey ?? null;
    const rows = [stmt.bind(id, owner, input.templateId ?? null, input.name, "container", JSON.stringify(e), price, 0, now, 0, null, replicas, null, labels, key)];
    for (let i = 1; i <= replicas; i++) {
      rows.push(stmt.bind(crypto.randomUUID(), owner, null, `${input.name} #${i}`, "container", JSON.stringify(child), price, price, now + i, 0, id, 0, child.health!.path!, null, key));
    }
    await getD1().batch(rows);
    if (pin && (await pinRevokedSince(id, pin, now))) return { ok: false, code: "validation_failed", message: "spec.placement.fleetId: no such fleet" };
    const suspended = await suspendedSince(id, owner);
    if (suspended) return suspended;
    await addEvent(id, "info", `queued ${replicas} replica${replicas > 1 ? "s" : ""} at ${price} µCLD/replica-hour; first hour held`, now);
    const waiting = await capableWarning(input.kind, p.spec, now, fleet);
    if (waiting) await addEvent(id, "warn", waiting, now);
    return { ok: true, id, ...p.quote };
  }
  await stmt
    .bind(
      id, owner, input.templateId ?? null, input.name, input.kind === "static" ? "static" : "container",
      JSON.stringify(p.spec), price, price, now, input.kind === "workstation" ? 1 : 0, null, 0, null, labels, input.createdByKey ?? null,
    )
    .run();
  if (pin && (await pinRevokedSince(id, pin, now))) return { ok: false, code: "validation_failed", message: "spec.placement.fleetId: no such fleet" };
  const suspended = await suspendedSince(id, owner);
  if (suspended) return suspended;
  if (input.kind === "static") {
    // Separate statement so creation keeps working on a database that has not run HOSTING_MIGRATIONS yet
    // (the probe then has no hash to check, as for rows uploaded before the migration).
    const probe = await staticProbe(p.spec as StaticSpec);
    await getD1()
      .prepare("UPDATE deployments SET probe_path = ?, probe_hash = ? WHERE id = ?")
      .bind(probe.path, probe.hash, id)
      .run()
      .catch((err) => log.api.warn("[deployments] probe columns not written (run HOSTING_MIGRATIONS):", err));
  }
  await addEvent(id, "info", `queued at ${price} µCLD/hour; first hour held`, now);
  const waiting = await capableWarning(input.kind, p.spec, now, fleet);
  if (waiting) await addEvent(id, "warn", waiting, now);
  return { ok: true, id, ...p.quote };
}

/** The owner's deployments, newest first; with `labels`, only those carrying every one of them (key = value). */
export async function listDeployments(owner: string, limit = 100, labels: [string, string][] = []): Promise<Deployment[]> {
  // Keys match LABEL_KEY (no quote or backslash), so the quoted JSON path is safe; it is still bound, not inlined.
  const rows = await getD1()
    .prepare(
      "SELECT * FROM deployments WHERE owner = ? AND parent_id IS NULL" +
        labels.map(() => " AND json_extract(labels_json, ?) = ?").join("") +
        " ORDER BY created_at DESC LIMIT ?",
    )
    .bind(normalizeAddress(owner), ...labels.flatMap(([k, v]) => [`$."${k}"`, v]), limit)
    .all<DeploymentRow>();
  return presentDeployments(rows.results ?? []);
}

/** Labels (docs/AGENT_API.md): up to 16; keys like DNS labels (lower case, digits, `.`, `_`, `-`), values up to 63 characters. */
export const LABEL_KEY = /^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/;
export const LABEL_VALUE = /^[A-Za-z0-9._-]{0,63}$/;
export const MAX_LABELS = 16;

/** Replace the owner's labels on one of their deployments; false when it is not theirs. */
export async function setLabels(owner: string, id: string, labels: Record<string, string>): Promise<boolean> {
  const r = await getD1()
    .prepare("UPDATE deployments SET labels_json = ? WHERE id = ? AND owner = ?")
    .bind(Object.keys(labels).length ? JSON.stringify(labels) : null, id, normalizeAddress(owner))
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

export type WaitTarget = "running" | "stopped" | "deleted";

/**
 * GET /v1/deployments/{id}/wait: "reached" when the deployment is in `target`; "terminal" when it ended in a way that
 * will not reach it on its own (failed or stopped while waiting for running; failed while waiting for stopped); null
 * to keep waiting. deleted = ended (stopped or failed) and every node that held it confirmed the stop, so nothing of it
 * runs anywhere. An endpoint's status is its replicas' (endpointStatus); deleted waits for each replica's node too.
 */
export function waitOutcome(r: DeploymentRow, replicas: DeploymentRow[], target: WaitTarget): "reached" | "terminal" | null {
  const status = isEndpoint(r) ? endpointStatus(r, replicas) : r.status;
  const ended = status === "stopped" || status === "failed";
  if (target === "running") return status === "running" ? "reached" : ended ? "terminal" : null;
  if (target === "stopped") return status === "stopped" ? "reached" : status === "failed" ? "terminal" : null;
  const offNode = (x: DeploymentRow) => !x.node || x.stop_acked_at !== null;
  return ended && offNode(r) && replicas.every(offNode) ? "reached" : null;
}

/** An endpoint's events include its replicas', each prefixed with the replica's name. */
export async function listEvents(id: string, limit = 50, replicas: Pick<DeploymentRow, "id" | "name">[] = []): Promise<DeploymentEvent[]> {
  const ids = [id, ...replicas.map((r) => r.id)];
  const rows = await getD1()
    .prepare(
      `SELECT deployment_id, at, level, message FROM deployment_events WHERE deployment_id IN (${ids.map(() => "?").join(",")}) ` +
        "ORDER BY at DESC, rowid DESC LIMIT ?",
    )
    .bind(...ids, limit)
    .all<DeploymentEvent & { deployment_id: string }>();
  const names = new Map(replicas.map((r) => [r.id, r.name]));
  return (rows.results ?? []).map(({ deployment_id, ...e }) => (deployment_id === id ? e : { ...e, message: `${names.get(deployment_id)}: ${e.message}` }));
}

export async function nodePubkey(node: string | null): Promise<string | null> {
  if (!node) return null;
  const row = await getD1().prepare("SELECT pubkey FROM nodes WHERE address = ?").bind(node).first<{ pubkey: string | null }>();
  return row?.pubkey ?? null;
}

export type Update = { ok: true } | { ok: false; code: "not_found" | "conflict" | "validation_failed"; message: string };

/**
 * Store a sealed payload. `sealedFor` is the node the client sealed to (the console checks the key derives to that
 * address): the payload lands only while the row is assigned to exactly that node — a re-queue that raced the seal
 * would otherwise hand the next node a payload it cannot open, and while queued there is no key it could have been
 * sealed to. It lands only once: an agent never re-reads sealedEnv for an id it is starting, so a "replacement"
 * after the start went out would be reported as applied while the container runs the old one; for the same reason
 * a container created without expectsSecrets (its start goes out on the first heartbeat, without a payload) takes
 * none. The start-timeout clock restarts at that first seal: no start could go out before the secrets existed.
 * Workstations take sealed env only when their template declares secretEnv (expectsSecrets set at create) — otherwise
 * their access token is issued by the node (tokenEnv) and nothing else is injected; a `deployments`-
 * scoped key must not be able to inject environment into a workstation it is not allowed to connect to.
 */
export async function setSealedEnv(owner: string, id: string, sealedEnv: string, sealedFor: string, now = Date.now()): Promise<Update> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (row.kind !== "container") return { ok: false, code: "validation_failed", message: "sealed secrets are for containers only" };
  if (row.workstation && (JSON.parse(row.spec_json) as WorkstationSpec).expectsSecrets !== true) {
    return {
      ok: false,
      code: "validation_failed",
      message: "this workstation takes no sealed secrets (its template declares none): the node issues the access token (tokenEnv) and nothing else is injected",
    };
  }
  if (isEndpoint(row)) return { ok: false, code: "validation_failed", message: "seal secrets per replica (each is sealed to its node): PATCH /deployments/{replicaId}/secrets" };
  if (!isSealedV2(sealedEnv)) {
    return {
      ok: false,
      code: "validation_failed",
      message: "sealedEnv must be a v2 payload bound to this deployment (shared/sealed.ts seal(pubkey, plaintext, sealedEnvAad(id))); reload the console and seal again",
    };
  }
  if ((JSON.parse(row.spec_json) as ContainerSpec).expectsSecrets !== true) {
    return { ok: false, code: "validation_failed", message: "this container does not expect secrets: its start goes out without them on the first heartbeat, so a payload sealed now would never be applied — redeploy with expectsSecrets" };
  }
  const target = normalizeAddress(sealedFor);
  const r = await getD1()
    // The seal restarts the start clock: the start-timeout duty measures from assigned_at, and a row that waited for
    // its secrets must not be re-queued (sealed_env wiped) minutes after the owner finally sealed them.
    // … and only onto an active node: a draining or suspended one takes no start, and the row is on its way back
    // to the queue (nodes.service / routes: drain hands awaiting rows back).
    .prepare(
      "UPDATE deployments SET sealed_env = ?, assigned_at = ? WHERE id = ? AND status = 'assigned' AND node = ? AND sealed_env IS NULL " +
        "AND EXISTS (SELECT 1 FROM nodes WHERE address = ? AND COALESCE(state, 'active') = 'active')",
    )
    .bind(sealedEnv, now, id, target, target)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    const fresh = (await getDeploymentRow(id)) ?? row;
    const n = fresh.status === "assigned" && fresh.node === target ? await getNode(target) : null;
    if (n && (n.state ?? "active") !== "active") {
      return { ok: false, code: "conflict", message: `node ${target} is ${n.state}: the deployment moves to another node — seal to that node's key once it is assigned` };
    }
    if (fresh.status === "queued") {
      return { ok: false, code: "conflict", message: "no node holds the deployment yet, so there is no key to seal to: wait for one to be assigned (nodePubkey on GET /deployments/{id}), then seal to it" };
    }
    if (fresh.status !== "assigned") {
      return { ok: false, code: "conflict", message: `secrets can only be sealed while assigned to a node (status is ${fresh.status})` };
    }
    if (fresh.node !== target) {
      return { ok: false, code: "conflict", message: `the deployment moved to node ${fresh.node} since its key was fetched — seal to that node's key and send again` };
    }
    return { ok: false, code: "conflict", message: "the start already went out with the secrets sealed earlier (a node never re-reads them): stop and redeploy to change them" };
  }
  await addEvent(id, "info", "sealed secrets updated", now);
  return { ok: true };
}

/**
 * Settle the hold when a deployment ends. A running deployment pays the elapsed part of its
 * current hour (pro rata, credited to the provider like a full hour); otherwise the hold is released.
 */
export async function settleHold(row: DeploymentRow, now = Date.now(), attempt = 0): Promise<void> {
  if (row.held_ucld <= 0) return;
  const db = getD1();
  // The claim covers the billing clock as well as the amount: a bill that ran since `row` was read re-held the same
  // amount for a later hour, and the elapsed part must be measured from its clock — from the stale one it would be a
  // full hour, charged a second time. On a miss the fresh amount and clock are read and the settle retried.
  const r = await db
    .prepare("UPDATE deployments SET held_ucld = 0 WHERE id = ? AND held_ucld = ? AND last_billed_at IS ?")
    .bind(row.id, row.held_ucld, row.last_billed_at)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    if (attempt >= 3) return;
    const fresh = await getDeploymentRow(row.id);
    if (!fresh || fresh.held_ucld <= 0) return; // already settled elsewhere
    return settleHold({ ...row, held_ucld: fresh.held_ucld, last_billed_at: fresh.last_billed_at }, now, attempt + 1);
  }
  let charged = 0;
  if (row.status === "running" && row.last_billed_at !== null && row.node) {
    const elapsed = Math.max(0, Math.min(HOUR_MS, now - row.last_billed_at));
    charged = Math.min(row.held_ucld, Math.floor((row.price_ucld_per_hour * elapsed) / HOUR_MS));
  }
  if (charged > 0 && !(await chargeHour(row, charged, now))) await addEvent(row.id, "warn", unchargedHour(charged), now);
  if (row.held_ucld - charged > 0) await release(row.owner, row.held_ucld - charged);
}

/** The event a caller writes instead of "billed …" when chargeHour captured nothing: the state to reconcile. */
export const unchargedHour = (fee: number) =>
  `hour of ${fee} µCLD not charged: the owner's hold for it was missing (nothing captured, nothing paid out) — needs reconciliation`;

/**
 * Capture `fee` from the owner's hold and credit the node's payout wallet (lane A + treasury, no lane B), in one batch.
 * False when the hold was not there: then there is no bill and no reward, and the caller must say so instead of "billed".
 */
export async function chargeHour(row: DeploymentRow, fee: number, now = Date.now()): Promise<boolean> {
  const [billed] = await getD1().batch(chargeStatements(row, fee, await payoutOf(row.node), crypto.randomUUID(), now));
  if ((billed?.meta?.changes ?? 0) === 0) {
    log.api.warn(`[deployments] ${row.id}: hour of ${fee} µCLD not captured (hold missing) — no bill, no reward`);
    return false;
  }
  return true;
}

/** The payout wallet a node's hosting is credited to (null: none bound, so the bill earns nobody). */
export async function payoutOf(node: string | null): Promise<string | null> {
  const r = await getD1().prepare("SELECT payout FROM nodes WHERE address = ?").bind(node).first<{ payout: string | null }>();
  return r?.payout ?? null;
}

/**
 * One charge as statements for a single `db.batch`, the bill first (its changes say whether `fee` was charged): the bill
 * is written only while the owner's hold covers `fee`, the provider's reward entries and the capture only with that bill
 * and that hold, and all of them only while `when` (an SQL condition over its binds) holds. A batch is all or nothing,
 * so a fee is never captured without its bill, nor billed without its rewards, and nothing is minted for a fee that was
 * not captured (as for jobs). The hold is checked unchanged by every statement, so a bill that already existed under
 * `billId` is never captured again: writing it a second time fails the whole batch on the primary key.
 */
export function chargeStatements(
  row: DeploymentRow,
  fee: number,
  provider: string | null,
  billId: string,
  now: number,
  when: { sql: string; binds: unknown[] } = { sql: "1", binds: [] },
): D1PreparedStatement[] {
  const db = getD1();
  const owner = normalizeAddress(row.owner);
  const covered = `EXISTS (SELECT 1 FROM balances WHERE address = ? AND held_ucld >= ?) AND ${when.sql}`;
  const billed = `EXISTS (SELECT 1 FROM deployment_bills WHERE id = ?) AND ${covered}`;
  const rewards = provider
    ? hostingRewardStatements(
        { billId, workType: row.kind === "static" ? "hosting" : "container", provider, feeUcld: fee, now },
        { sql: billed, binds: [billId, owner, fee, ...when.binds] },
      ).statements
    : [];
  return [
    db
      .prepare(`INSERT INTO deployment_bills (id, deployment_id, owner, node, provider, fee_ucld, billed_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${covered}`)
      .bind(billId, row.id, row.owner, row.node, provider, fee, now, owner, fee, ...when.binds),
    ...rewards,
    // Last: the statements before it check the hold this takes.
    captureStatement(owner, fee, billed, billId, owner, fee, ...when.binds),
  ];
}

/**
 * Move a live deployment to 'stopped' (or 'failed') and settle its hold. `acked` = the node
 * already knows (it reported this itself, or the deployment never reached a node).
 */
export async function endDeployment(
  row: DeploymentRow,
  status: "stopped" | "failed",
  reason: string,
  opts: { acked: boolean; level?: DeploymentEvent["level"]; now?: number; unsealedSince?: number } = { acked: false },
): Promise<boolean> {
  const now = opts.now ?? Date.now();
  const acked = opts.acked || !row.node ? now : null;
  // `unsealedSince`: end only while the row is still unsealed since that assignment (a seal that just landed stays).
  const r = await getD1()
    .prepare(
      "UPDATE deployments SET status = ?, status_reason = ?, stopped_at = ?, stop_acked_at = ? " +
        "WHERE id = ? AND status = ?" +
        (opts.unsealedSince !== undefined ? " AND sealed_env IS NULL AND assigned_at = ?" : ""),
    )
    .bind(status, reason, now, acked, row.id, row.status, ...(opts.unsealedSince !== undefined ? [opts.unsealedSince] : []))
    .run();
  if ((r.meta?.changes ?? 0) === 0) return false;
  await settleHold(row, now);
  await addEvent(row.id, opts.level ?? (status === "failed" ? "error" : "info"), `${status}: ${reason}`, now);
  return true;
}

/** Owner raises a workstation's maxHours while it is assigned or running (docs/WORKSTATIONS.md §3). */
export async function extendWorkstation(owner: string, id: string, maxHours: number): Promise<Update> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (!row.workstation) return { ok: false, code: "validation_failed", message: "maxHours applies to workstations only" };
  const spec = JSON.parse(row.spec_json) as WorkstationSpec;
  if (maxHours <= spec.maxHours) {
    return { ok: false, code: "validation_failed", message: `maxHours can only be extended (currently ${spec.maxHours})` };
  }
  const r = await getD1()
    .prepare("UPDATE deployments SET spec_json = ? WHERE id = ? AND status IN ('assigned','running') AND spec_json = ?")
    .bind(JSON.stringify({ ...spec, maxHours }), id, row.spec_json)
    .run();
  if ((r.meta?.changes ?? 0) === 0) {
    return { ok: false, code: "conflict", message: `maxHours can only change while assigned or running (status is ${row.status})` };
  }
  await addEvent(id, "info", `extended to ${maxHours} h`);
  return { ok: true };
}

/**
 * Owner stop. `purge` (deployments with a volume): the node also deletes the volume now ("purge" instead of "stop",
 * until it confirms); without it the volume is kept keepDays. Purge also works on an already stopped one.
 */
export async function stopDeployment(owner: string, id: string, purge = false): Promise<Update> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (purge && !(JSON.parse(row.spec_json) as Partial<ContainerSpec>).volume) return { ok: false, code: "validation_failed", message: "purge applies to deployments with a volume only" };
  if (isEndpoint(row)) await endReplicas(id, "endpoint stopped by owner");
  const ended = row.status === "stopped" || row.status === "failed";
  if (!ended && !(await endDeployment(row, "stopped", "stopped by owner"))) {
    return { ok: false, code: "conflict", message: "deployment changed while stopping — retry" };
  }
  if (purge && row.node) {
    const r = await getD1()
      .prepare("UPDATE deployments SET purge_pending = 1, stop_acked_at = NULL WHERE id = ? AND purge_pending = 0")
      .bind(id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) await addEvent(id, "info", "volume purge requested");
  }
  return { ok: true };
}

/**
 * B-9: the fleet was checked before the insert; a revoke that ran in between found no row to fail. Re-read it after the
 * insert (one side always sees the other) and fail the new row at once, hold released. True when it was revoked.
 */
async function pinRevokedSince(id: string, pin: string, now: number): Promise<boolean> {
  const f = await getD1().prepare("SELECT revoked_at FROM fleets WHERE id = ?").bind(pin).first<{ revoked_at: number | null }>();
  if (f && !f.revoked_at) return false;
  const reason = `its fleet ${pin} was revoked; a pinned deployment runs on no other fleet`;
  const row = await getDeploymentRow(id);
  if (row?.replicas) await failEndpoint(id, reason, now);
  else if (row) await endDeployment(row, "failed", reason, { acked: true, level: "error", now });
  return true;
}

/** Abandon an endpoint: every live replica and the parent fail and their holds come back. Returns the rows ended. */
export async function failEndpoint(parentId: string, reason: string, now = Date.now()): Promise<number> {
  const ended = (r: DeploymentRow) => r.status === "stopped" || r.status === "failed";
  let n = 0;
  for (const r of (await replicasOf([parentId])).get(parentId) ?? []) {
    if (ended(r)) continue;
    if (await endDeployment(r, "failed", reason, { acked: false, level: "error", now })) {
      n++;
      continue;
    }
    const fresh = await getDeploymentRow(r.id);
    if (fresh && !ended(fresh) && (await endDeployment(fresh, "failed", reason, { acked: false, level: "error", now }))) n++;
  }
  const parent = await getDeploymentRow(parentId);
  if (parent && !ended(parent) && (await endDeployment(parent, "failed", reason, { acked: true, level: "error", now }))) n++;
  return n;
}

/** Stop every live replica of an endpoint; one that changed state meanwhile is re-read and stopped again. */
async function endReplicas(id: string, reason: string, now = Date.now()): Promise<void> {
  const ended = (r: DeploymentRow) => r.status === "stopped" || r.status === "failed";
  for (const r of (await replicasOf([id])).get(id) ?? []) {
    if (ended(r) || (await endDeployment(r, "stopped", reason, { acked: false, now }))) continue;
    const fresh = await getDeploymentRow(r.id);
    if (fresh && !ended(fresh)) await endDeployment(fresh, "stopped", reason, { acked: false, now });
  }
}

/** What the gateway needs to proxy a deployment (internal: the gateway sends X-Internal-Key). */
export interface PublicRoute {
  id: string;
  state: DeploymentStatus;
  kind: DeploymentKind | "endpoint";
  workstation: boolean;
  /** Served through a node's relay socket: the gateway asks the RelayNode of `targets[i].node` for `targets[i].dep`. */
  relayed: boolean;
  /** What serves it while running: one entry per running replica (an endpoint), else at most one. */
  targets: { node: string; dep: string }[];
  /** Legacy direct nodes only: the node's http endpoint while running; null otherwise. */
  endpoint: string | null;
  /** Endpoints: who may call it, and (auth "key") the sha256 of every live key. */
  auth?: EndpointSpec["auth"];
  keys?: string[];
  /** Running and relayed on a node with `relay-streams`: the gateway may pass WebSocket upgrades through. */
  streams?: boolean;
}

/** Whether `node` announced relay byte streams (it keeps them only next to `relay`; routes/v1/nodes.ts announce). */
async function nodeStreams(node: string): Promise<boolean> {
  const n = await getD1().prepare("SELECT work_types FROM nodes WHERE address = ?").bind(node).first<{ work_types: string | null }>();
  const caps = JSON.parse(n?.work_types ?? "[]") as string[];
  return caps.includes("relay") && caps.includes(STREAMS_CAPABILITY);
}

export type SshTargetResult =
  | { ok: true; target: { node: string; dep: string } }
  | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * The gateway's SSH lookup (docs/V4_RELAY_CONTRACT.md "Byte streams"), for an authenticated caller: the node to open
 * a raw stream on, only for the caller's own running relayed workstation with SSH on a `relay-streams` node. Another
 * owner's deployment is not_found, as everywhere.
 */
export async function sshTarget(owner: string, id: string): Promise<SshTargetResult> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  const spec = JSON.parse(row.spec_json) as Partial<WorkstationSpec>;
  if (!row.workstation || !spec.access?.ssh) return { ok: false, code: "conflict", message: "this deployment has no SSH access" };
  if (!row.relayed) return { ok: false, code: "conflict", message: "this workstation's SSH is direct: use the command in connect.ssh" };
  if ((row.status !== "running" && row.status !== "unreachable") || !row.node) {
    return { ok: false, code: "conflict", message: `the workstation is not running (${row.status})` };
  }
  if (!(await nodeStreams(row.node))) return { ok: false, code: "conflict", message: "the node's agent does not carry SSH through the relay" };
  return { ok: true, target: { node: row.node, dep: row.id } };
}

/**
 * Route info; null for a missing id, a direct workstation (reached by its own token URL / SSH, not the gateway) and
 * an endpoint replica (reachable only through its endpoint's route, which carries the key check; by its own id it
 * would be an open door around the key).
 */
export async function publicRoute(id: string): Promise<PublicRoute | null> {
  const row = await getDeploymentRow(id);
  if (!row || (row.workstation && !row.relayed) || row.parent_id) return null;
  if (isEndpoint(row)) {
    const replicas = (await replicasOf([id])).get(id) ?? [];
    const auth = (JSON.parse(row.spec_json) as EndpointSpec).auth;
    const keys = auth === "key" ? await liveKeyHashes(id) : undefined;
    return {
      id: row.id,
      state: endpointStatus(row, replicas),
      kind: "endpoint",
      workstation: false,
      relayed: true,
      targets: replicas.filter((r) => r.status === "running" && r.node).map((r) => ({ node: r.node!, dep: r.id })),
      endpoint: null,
      auth,
      ...(keys && { keys }),
    };
  }
  const running = row.status === "running";
  return {
    id: row.id,
    state: row.status,
    kind: row.kind,
    workstation: !!row.workstation,
    relayed: !!row.relayed,
    targets: running && row.node ? [{ node: row.node, dep: row.id }] : [],
    endpoint: running && !row.relayed ? row.endpoint : null,
    ...(running && row.relayed && row.node && (await nodeStreams(row.node)) && { streams: true }),
    ...(row.kind === "container" && portNames(JSON.parse(row.spec_json)).length && { ports: portNames(JSON.parse(row.spec_json)) }),
  };
}

// ── Endpoint keys (docs/V4_ENDPOINTS_CONTRACT.md) ───────────────────────────
export const KEY_PREFIX = "cld_ek_";
export const MAX_KEYS_PER_ENDPOINT = 20;

export interface EndpointKey {
  id: string;
  name: string;
  /** The first 8 characters after cld_ek_, to tell keys apart in a list. */
  prefix: string;
  createdAt: number;
  revokedAt: number | null;
}

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export type KeyResult =
  | { ok: true; key: EndpointKey & { key: string } }
  | { ok: false; code: "not_found" | "validation_failed" | "conflict"; message: string };

/** A new key for an endpoint the owner has. The key itself is returned once; only its hash is stored. */
export async function createKey(owner: string, id: string, name: string, now = Date.now()): Promise<KeyResult> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (!isEndpoint(row)) return { ok: false, code: "validation_failed", message: "keys are for endpoints only" };
  const db = getD1();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM endpoint_keys WHERE deployment_id = ? AND revoked_at IS NULL").bind(id).first<{ n: number }>();
  if ((n?.n ?? 0) >= MAX_KEYS_PER_ENDPOINT) return { ok: false, code: "conflict", message: `an endpoint has at most ${MAX_KEYS_PER_ENDPOINT} live keys` };
  const key = KEY_PREFIX + randomBytes(24).toString("hex");
  const k = { id: crypto.randomUUID(), name, prefix: key.slice(KEY_PREFIX.length, KEY_PREFIX.length + 8), createdAt: now, revokedAt: null };
  await db
    .prepare("INSERT INTO endpoint_keys (id, deployment_id, name, prefix, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(k.id, id, name, k.prefix, hashKey(key), now)
    .run();
  await addEvent(id, "info", `key "${name}" (${k.prefix}…) created`, now);
  return { ok: true, key: { ...k, key } };
}

export async function listKeys(owner: string, id: string): Promise<EndpointKey[] | null> {
  const row = await getOwnedRow(owner, id);
  if (!row || !isEndpoint(row)) return null;
  const res = await getD1()
    .prepare("SELECT id, name, prefix, created_at, revoked_at FROM endpoint_keys WHERE deployment_id = ? ORDER BY created_at")
    .bind(id)
    .all<{ id: string; name: string; prefix: string; created_at: number; revoked_at: number | null }>();
  return (res.results ?? []).map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.created_at, revokedAt: k.revoked_at }));
}

export async function revokeKey(owner: string, id: string, keyId: string, now = Date.now()): Promise<Update> {
  const row = await getOwnedRow(owner, id);
  if (!row || !isEndpoint(row)) return { ok: false, code: "not_found", message: "deployment not found" };
  const r = await getD1()
    .prepare("UPDATE endpoint_keys SET revoked_at = ? WHERE id = ? AND deployment_id = ? AND revoked_at IS NULL")
    .bind(now, keyId, id)
    .run();
  if ((r.meta?.changes ?? 0) === 0) return { ok: false, code: "not_found", message: "key not found or already revoked" };
  await addEvent(id, "warn", `key ${keyId.slice(0, 8)}… revoked`, now);
  return { ok: true };
}

async function liveKeyHashes(id: string): Promise<string[]> {
  const res = await getD1().prepare("SELECT hash FROM endpoint_keys WHERE deployment_id = ? AND revoked_at IS NULL").bind(id).all<{ hash: string }>();
  return (res.results ?? []).map((k) => k.hash);
}

/**
 * Admin stop (internal key): status 'stopped', reason 'admin' (or `reason`). Like an owner stop, the node then receives
 * action "stop" on its heartbeats until it confirms (stop_acked_at stays NULL). Idempotent once ended.
 */
export async function adminStop(id: string, reason = "admin"): Promise<Update> {
  const row = await getDeploymentRow(id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (isEndpoint(row)) await endReplicas(id, reason);
  if (row.status === "stopped" || row.status === "failed") return { ok: true };
  if (!(await endDeployment(row, "stopped", reason, { acked: false, level: "warn" }))) {
    return { ok: false, code: "conflict", message: "deployment changed while stopping — retry" };
  }
  return { ok: true };
}

// ── Abuse switch (docs/TRUST_TIERS.md §4) ───────────────────────────────────
export interface Suspension {
  suspendedAt: number;
  reason: string;
}

/** The wallet's suspension, or null. */
export async function accountSuspension(owner: string): Promise<Suspension | null> {
  const r = await getD1()
    .prepare("SELECT suspended_at, reason FROM account_suspensions WHERE address = ?")
    .bind(normalizeAddress(owner))
    .first<{ suspended_at: number; reason: string }>();
  return r ? { suspendedAt: r.suspended_at, reason: r.reason } : null;
}

export const suspendedMessage = (reason: string) => `this account is suspended: ${reason}. It cannot create deployments until Cloudana lifts the suspension.`;

/** A stop that met a concurrent change is retried once from a fresh read (adminStop re-reads the row). */
async function adminStopRetry(id: string, reason: string): Promise<Update> {
  const r = await adminStop(id, reason);
  return !r.ok && r.code === "conflict" ? adminStop(id, reason) : r;
}

/**
 * The create checked the suspension before its insert; a suspension that landed in between found no row to stop.
 * Re-read it after the insert (one side always sees the other) and stop the new row at once, hold released.
 */
async function suspendedSince(id: string, owner: string): Promise<CreateResult | null> {
  const s = await accountSuspension(owner);
  if (!s) return null;
  await adminStopRetry(id, `account suspended: ${s.reason}`);
  return { ok: false, code: "forbidden", message: suspendedMessage(s.reason) };
}

export type AbuseResult =
  | { ok: true; owner: string; suspendedAt: number; stopped: number }
  | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * An abuse report upheld by an admin: the deployment (an endpoint as a whole, when a replica is named) stops, its owner's
 * wallet is suspended (no new deployments) and every other live deployment of that wallet stops. Each stop's reason
 * lands in the deployment's events, so the tenant and the provider see why. Idempotent: a retry finishes what a
 * half-failed run left. `stopped` counts the deployments this call stopped.
 */
export async function stopForAbuse(id: string, reason: string, now = Date.now()): Promise<AbuseResult> {
  const named = await getDeploymentRow(id);
  if (!named) return { ok: false, code: "not_found", message: "deployment not found" };
  const target = named.parent_id ?? named.id;
  const owner = named.owner;
  const db = getD1();
  // Suspended first: a create racing this sees it after its insert (suspendedSince) or is listed below.
  await db
    .prepare("INSERT INTO account_suspensions (address, suspended_at, reason) VALUES (?, ?, ?) ON CONFLICT(address) DO NOTHING")
    .bind(owner, now, reason)
    .run();
  const suspension = (await accountSuspension(owner))!;
  const live = await db
    .prepare("SELECT id FROM deployments WHERE owner = ? AND parent_id IS NULL AND status IN ('queued','assigned','running','unreachable') AND id <> ?")
    .bind(owner, target)
    .all<{ id: string }>();
  const work: [string, string][] = [
    [target, `stopped after an abuse report: ${reason}`],
    ...(live.results ?? []).map((r): [string, string] => [r.id, `account suspended after an abuse report: ${reason}`]),
  ];
  let stopped = 0;
  let failed = 0;
  for (const [dep, why] of work) {
    const before = await getDeploymentRow(dep);
    const r = await adminStopRetry(dep, why);
    if (!r.ok) failed++;
    else if (before && before.status !== "stopped" && before.status !== "failed") stopped++;
  }
  if (failed > 0) return { ok: false, code: "conflict", message: `${failed} deployment(s) changed while stopping — retry` };
  return { ok: true, owner, suspendedAt: suspension.suspendedAt, stopped };
}

/** Admin lifts a wallet's suspension: it may create deployments again (nothing stopped is restarted). False = none. */
export async function liftSuspension(owner: string): Promise<boolean> {
  const r = await getD1().prepare("DELETE FROM account_suspensions WHERE address = ?").bind(normalizeAddress(owner)).run();
  return (r.meta?.changes ?? 0) > 0;
}

// ── Container logs through the relay (ENGINEERING_BACKLOG B-14) ─────────────
export const LOGS_TAIL_DEFAULT = 200;
export const LOGS_TAIL_MAX = 1000;
/** Most the API hands back (the agent's ops server keeps the same cap). */
export const LOGS_MAX_BYTES = 64 * 1024;
const LOGS_TIMEOUT_MS = 10_000;
/** Agents from this version serve the reserved relay dep "agent" (`GET /logs/{id}`, node-agent/src/ops.ts). */
export const LOGS_MIN_AGENT = "1.6.0";

export type LogsResult =
  | { ok: true; id: string; node: string | null; tail: number; source: "node" | "last_failure"; logs: string; truncated: boolean }
  | { ok: false; code: "not_found" | "validation_failed" | "conflict" | "not_configured" | "upstream_failed"; message: string };

/**
 * The owner's view of a container's last log lines, read live from its node through the relay (nothing is stored
 * here). A deployment no longer on a node answers with the tail its last failure report kept, if any.
 */
export async function deploymentLogs(owner: string, id: string, tail = LOGS_TAIL_DEFAULT): Promise<LogsResult> {
  const row = await getOwnedRow(owner, id);
  if (!row) return { ok: false, code: "not_found", message: "deployment not found" };
  if (row.kind !== "container") return { ok: false, code: "validation_failed", message: "logs are for containers, workstations and endpoint replicas; a static site has none" };
  if (isEndpoint(row)) {
    return { ok: false, code: "validation_failed", message: "ask a replica: GET /deployments/{replicaId}/logs (replica ids are in GET /deployments/{id}.replicas)" };
  }
  const onNode = !!row.node && (row.status === "assigned" || row.status === "running" || row.status === "unreachable");
  if (!onNode) {
    if (row.last_logs) return { ok: true, id: row.id, node: row.node, tail, source: "last_failure", logs: row.last_logs, truncated: false };
    return { ok: false, code: "conflict", message: `no node runs it now (status ${row.status}) and no failure logs were kept` };
  }
  // The logs go through the node's relay socket whatever the deployment's own path is (a direct workstation on a
  // relay-capable node has logs too): what matters is that the socket is up.
  const nodeRow = await getNode(row.node!);
  const socketFresh = (nodeRow?.relay_at ?? 0) >= Date.now() - getEnv().RELAY_FRESH_SECONDS * 1000;
  if (!socketFresh) {
    return {
      ok: false,
      code: "conflict",
      message: nodeRow?.relay_at
        ? "the node's relay socket is down right now; try again shortly"
        : "this deployment's node runs without the relay (direct, public-IP mode); logs are served through the relay only",
    };
  }
  const relay = getRelay();
  if (!relay) return { ok: false, code: "not_configured", message: "this API runs no relay" };
  let res: Response;
  try {
    res = await relay(row.node!, "/proxy", {
      method: "GET",
      headers: { "x-relay-dep": "agent", "x-relay-class": "endpoint", "x-relay-path": `/logs/${row.id}?tail=${tail}`, "x-relay-probe": "1" },
      signal: AbortSignal.timeout(LOGS_TIMEOUT_MS),
    });
  } catch (err) {
    const timeout = (err as Error)?.name === "TimeoutError";
    return { ok: false, code: "upstream_failed", message: timeout ? "the node did not answer within 10 s" : `relay: ${(err as Error).message}` };
  }
  const relayError = res.headers.get("x-relay-error");
  if (relayError) {
    await res.body?.cancel().catch(() => undefined);
    const why =
      relayError === "not_serving" ? `the node's agent does not serve logs (agents from ${LOGS_MIN_AGENT} do)`
      : relayError === "offline" ? "the node's relay socket is down"
      : `relay: ${relayError}`;
    return { ok: false, code: "upstream_failed", message: why };
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, code: "conflict", message: "the node no longer runs it" };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, code: "upstream_failed", message: `the node answered ${res.status}` };
  }
  let bytes: Uint8Array | null;
  try {
    // Read at most the cap: a node that sends more is misbehaving (its agent caps answers at the same size).
    bytes = await readCapped(res, LOGS_MAX_BYTES);
  } catch {
    return { ok: false, code: "upstream_failed", message: "the node broke off while sending logs" };
  }
  if (bytes === null) return { ok: false, code: "upstream_failed", message: `the node sent more than ${LOGS_MAX_BYTES} bytes of logs (agents cap answers at that size)` };
  return { ok: true, id: row.id, node: row.node, tail, source: "node", logs: new TextDecoder().decode(bytes), truncated: res.headers.get("x-cld-truncated") === "1" };
}
