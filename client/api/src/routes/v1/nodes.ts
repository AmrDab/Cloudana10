/**
 * Provider nodes.
 *   POST /v1/nodes/announce  (node-signed) — register hardware + work types; optional fleetToken binds at once
 *   POST /v1/nodes/bind      (payout wallet signs the binding message)
 *   POST /v1/nodes/heartbeat (node-signed) — liveness; runs this node's hosting duties; returns its signed work
 *   GET  /v1/nodes/instruction-key — address of the key that signs node instructions (agents pin it)
 *   POST /v1/nodes/relay/ticket (node-signed) — short-lived ticket to open the relay socket (docs/V4_RELAY_CONTRACT.md)
 *   GET  /v1/nodes/mine      (JWT) — nodes bound to the caller's wallet
 *   GET  /v1/nodes/mine/{address}/stats (JWT) — one own node: uptime hours, events, deployments, earnings by epoch
 * Global duties (dead-node requeue, preemption, matmul assignment) run from the cron, not here.
 */
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { ok, fail } from "../../lib/http.js";
import { requireNode, type NodeVariables } from "../../middleware/node-auth.js";
import { rateLimit, trustedClientIp, verifiedNodeKey } from "../../middleware/rate-limit.js";
import type { AuthVariables } from "../../middleware/auth.js";
import { EthAddressSchema } from "../../schemas/common.schema.js";
import { NODE_STATES, announceNode, bindNode, bindNodeToFleet, getNode, listNodesForPayout, setOwnNodeDraining, touchNode, unbindOwnNode } from "../../services/nodes.service.js";
import { fleetForToken } from "../../services/fleets.service.js";
import { getActiveAssignment, runAssignment } from "../../services/jobs.service.js";
import { workTypeIds } from "../../services/work-types.js";
import { nodeActivity, requeueAwaitingSecrets, requeuePinnedOffFleet, runDeploymentDuties } from "../../services/deployment-duties.service.js";
import { CONTAINER_VOLUMES_CAPABILITY, endpointAllowed, NAMED_PORTS_CAPABILITY } from "../../services/deployment-spec.js";
import { announceMessages, backOnlineMessage, nodeEventStatement, nodeStats } from "../../services/node-stats.service.js";
import { AUTO_UPDATE_CAPABILITY, agentUpdateFor, agentVersionAllowed, instructionSignerAddress, minAgentVersion, signInstruction } from "../../services/instruction-signing.service.js";
import { STORAGE_CAPABILITY, recordNodeNetwork, storageCapable, storageInstructions } from "../../services/storage.service.js";
import { EGRESS_CAPABILITY, egressInstructions } from "../../services/egress-log.service.js";
import { EgressQueryOpSchema } from "./egress-log.js";
import { requestAsn, requestRegion } from "../../services/regions.js";
import { getEnv, isMainnet, MAINNET_HEARTBEAT_SECONDS } from "../../config/env.js";
import { issueTicket } from "../../../../../shared/relay-ticket.js";
import { STREAMS_CAPABILITY } from "../../../../../shared/relay-protocol.js";
import { pubkeyMatchesAddress } from "../../lib/eth.js";
import { log } from "../../lib/logger.js";
import { getD1 } from "../../lib/storage.js";
import { maintenanceOn } from "../../lib/maintenance.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const nodesRouter = createRouter<AuthVariables & NodeVariables>();
const TAGS = ["Nodes"];
/** Capabilities a node may advertise besides registered work types (V3 §2). */
/** "any-image": runs images outside the curated list (CLOUDANA_ANY_IMAGE=1; endpoint replicas need it). */
/** "sandbox" (non-GPU containers under gVisor) and "egress-v2" (mail ports blocked): trust "community" needs both (docs/TRUST_TIERS.md). */
/** "encrypted-volumes" (LUKS workstation volumes, agents ≥ 1.12.0): machines need it (docs/WORKSTATIONS.md §11). */
/** "egress-log" (agents ≥ 1.15.0): tenant connection metadata kept on the node, answered to egress queries (docs/ABUSE.md). */
/** "container-volumes" (agents ≥ 1.19.0): plain containers mount spec.volume (hosting foundations A2). */
/** "named-ports" (agents ≥ 1.20.0): relayed requests for <id>--<name> reach the container port named so (A4). */
const HOSTING_CAPABILITIES = ["hosting", "container", "gpu", "any-image", "sandbox", "egress-v2", "encrypted-volumes", EGRESS_CAPABILITY, CONTAINER_VOLUMES_CAPABILITY, NAMED_PORTS_CAPABILITY];
const NODE_SIGNED =
  "Node-signed: X-Node, X-Node-Timestamp (ms, ±60 s), X-Nonce (16 bytes hex, single use within 120 s), " +
  "X-Node-Signature = personal_sign(\"<METHOD> <path> <timestamp> <sha256(body) hex> <nonce>\").";
const HOST = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*)$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
/** The request's ASN: request.cf.asn on the Worker; off Cloudflare, the GeoIP lookup of the trusted client IP (GEOIP_DB_PATH). */
const cfAsn = (c: Context) => requestAsn(c.req.raw, trustedClientIp(c));
/** Per-node limits, after requireNode so they key on the verified address (see middleware/security.ts). */
// Signed node traffic is limited per isolate, not in KV: every node heartbeats every 15 s, and two KV operations per
// heartbeat would spend the Worker's KV write quota in minutes (rate-limit.ts).
const announceLimit = rateLimit({ bucket: "nodes-announce", limit: 10, windowSec: 60, keyBy: verifiedNodeKey, store: "memory" });
const heartbeatLimit = rateLimit({ bucket: "nodes-heartbeat", limit: 12, windowSec: 60, keyBy: verifiedNodeKey, store: "memory" });
const ticketLimit = rateLimit({ bucket: "nodes-relay-ticket", limit: 12, windowSec: 60, keyBy: verifiedNodeKey, store: "memory" });
/** Capability a relay-capable agent announces; kept only when this API runs the relay (RELAY_TICKET_SECRET). */
export const RELAY_CAPABILITY = "relay";
/** Byte streams (SSH) and WebSockets through the relay (docs/TRUST_TIERS.md §5); kept on the same terms as "relay". */
const RELAY_STREAMS_CAPABILITY = "relay-streams";
/** A hostname or IP as the node stores and compares it: lowercase, IPv6 without brackets. */
export const normalizeHost = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "");

const AnnounceSchema = z.object({
  manifest: z.object({
    cpuThreads: z.number().int().min(0).max(4096),
    ramGB: z.number().min(0).max(1e5),
    gpus: z.array(z.object({ name: z.string().max(128), vramGB: z.number().min(0).max(1e4) })).max(64),
    os: z.string().max(128),
    diskGB: z.number().min(0).max(1e7).optional(),
  }),
  benchmarkMmacPerSec: z.number().min(0).max(1e9),
  /** Work types and capabilities: "matmul", plus "hosting" (static sites) / "container" (Docker present) / "gpu" (Docker + nvidia-smi) / "any-image" (uncurated images) / "relay" (serves through the relay socket) / "relay-streams" (SSH and WebSockets through it) / "sandbox" (non-GPU containers under gVisor) / "egress-v2" (outbound mail ports blocked). */
  workTypes: z.array(z.string().max(64)).min(1).max(32),
  /** Uncompressed secp256k1 public key of the node key ("04" + 128 hex, no 0x); sealed secrets are encrypted to it. */
  pubkey: z
    .string()
    .regex(/^(0x)?04[0-9a-fA-F]{128}$/, "pubkey must be an uncompressed secp256k1 key (04 + 128 hex)")
    .optional(),
  /** Datacenter fleet token (cft_…): binds the node to the fleet owner's payout, no bind code. */
  fleetToken: z.string().min(1).max(128).optional(),
  /** Host the node serves hosting endpoints on; every endpoint it reports must use exactly this host. */
  publicHost: z.string().max(253).regex(HOST, "publicHost must be a hostname or IP").optional(),
  /** Agent version (semver). Nodes below MIN_AGENT_VERSION receive no work. */
  agentVersion: z.string().regex(SEMVER, "agentVersion must be x.y.z").optional(),
  /** Storage quota in GB (agent ≥ 1.4.0 with the `storage` capability and the relay; docs/V4_STORAGE_PHASE1_CONTRACT.md). */
  storageGb: z.number().min(0).max(1_000_000).optional(),
});

const announceRoute = createRoute({
  method: "post",
  path: "/nodes/announce",
  tags: TAGS,
  description:
    `${NODE_SIGNED} With fleetToken the node is bound to the fleet owner's payout immediately (bindCode null); ` +
    "an unknown or revoked token is 401, a node already bound to another wallet is 409.",
  middleware: [requireNode, announceLimit] as const,
  request: { body: { required: true, content: { "application/json": { schema: AnnounceSchema } } } },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          bound: z.boolean(),
          payout: z.string().nullable(),
          bindCode: z.string().nullable(),
          fleetId: z.string().nullable(),
        }),
        "Announced",
      ),
    },
    400,
    401,
    409,
  ),
});

nodesRouter.openapi(announceRoute, async (c) => {
  const body = c.req.valid("json");
  const relayOn = !!getEnv().RELAY_TICKET_SECRET;
  const storage = storageCapable(body.agentVersion, body.storageGb, relayOn && body.workTypes.includes(RELAY_CAPABILITY));
  // relay-streams (SSH and WebSockets through the relay) means something only next to a relay this API runs.
  const streams = relayOn && body.workTypes.includes(RELAY_CAPABILITY);
  // auto-update (agents ≥ 1.16.0 under the cloudana-node unit): the heartbeat may carry a signed agentUpdate.
  const known = [
    ...workTypeIds(), ...HOSTING_CAPABILITIES, ...(relayOn ? [RELAY_CAPABILITY] : []), ...(storage ? [STORAGE_CAPABILITY] : []),
    ...(streams ? [STREAMS_CAPABILITY] : []), AUTO_UPDATE_CAPABILITY,
  ];
  let workTypes = body.workTypes.filter((w) => known.includes(w));
  if (workTypes.length === 0) return fail(c, "validation_failed", `workTypes must include one of: ${known.join(", ")}`);
  // A relay node serves through its outbound socket, so hosting needs no public IP (docs/V4_RELAY_CONTRACT.md).
  const relay = workTypes.includes(RELAY_CAPABILITY);
  // A node whose announced host is not publicly reachable (or missing) cannot serve hosting: never place it there,
  // so a misconfigured home node is not handed sites it then has to refuse. Reported endpoints are later checked
  // against this host, so outside DEV_MODE it must also be the IP the announce itself came from: a self-chosen
  // host would let a node bill for sites that another machine serves.
  const dev = getEnv().DEV_MODE;
  const publicHost = body.publicHost ? normalizeHost(body.publicHost) : undefined;
  const hostPublic = !!publicHost && endpointAllowed(`http://${body.publicHost}/`, dev) && (dev || publicHost === normalizeHost(trustedClientIp(c)));
  if (!hostPublic && !relay) workTypes = workTypes.filter((w) => !HOSTING_CAPABILITIES.includes(w));
  if (workTypes.every((w) => w === RELAY_CAPABILITY || w === STORAGE_CAPABILITY || w === STREAMS_CAPABILITY || w === AUTO_UPDATE_CAPABILITY)) {
    return fail(c, "validation_failed", "hosting capabilities need the relay or a public publicHost equal to the node's own IP");
  }
  // Only a verified public host is stored: endpoints (legacy direct nodes, workstation SSH) are checked against it.
  const storedHost = hostPublic ? publicHost : undefined;
  // The host of a live deployment's endpoint cannot move: changing it would orphan the endpoint checks on sites
  // still being billed. Stop them first (the node re-announces every few heartbeats while unbound anyway).
  const current = await getNode(c.get("node"));
  if (current?.public_host && current.public_host !== (storedHost ?? null)) {
    const live = await getD1()
      .prepare("SELECT COUNT(*) AS n FROM deployments WHERE node = ? AND status IN ('assigned','running','unreachable')")
      .bind(c.get("node"))
      .first<{ n: number }>();
    if ((live?.n ?? 0) > 0) return fail(c, "conflict", "publicHost cannot change while this node has live deployments");
  }
  const fleet = body.fleetToken ? await fleetForToken(body.fleetToken) : null;
  if (body.fleetToken && !fleet) return fail(c, "unauthorized", "Invalid or revoked fleet token");
  // Stored as sent (the agent sends 130 hex chars, no 0x) and returned to owners as nodePubkey.
  const pubkey = body.pubkey;
  if (pubkey && !pubkeyMatchesAddress(pubkey, c.get("node"))) {
    return fail(c, "validation_failed", "pubkey is not the public key of the signing node");
  }
  const node = await announceNode(c.get("node"), body.manifest, body.benchmarkMmacPerSec, workTypes, pubkey, {
    publicHost: storedHost,
    agentVersion: body.agentVersion,
  });
  const quotaMb = workTypes.includes(STORAGE_CAPABILITY) ? Math.floor((body.storageGb ?? 0) * 1024) : 0;
  // The region Cloudflare (or the GeoIP file, off Cloudflare) places the request in (docs/REGIONS.md); else kept as it was.
  await getD1()
    .prepare("UPDATE nodes SET storage_quota_mb = ?, region = COALESCE(?, region) WHERE address = ?")
    .bind(quotaMb, requestRegion(c.req.raw, trustedClientIp(c)), node.address)
    .run();
  await recordNodeNetwork(node.address, trustedClientIp(c), cfAsn(c));
  // The owner's event log, for bound nodes only: an unbound agent re-announces every few beats and no one reads its log.
  const logAnnounce = () => {
    const now = Date.now();
    const back = backOnlineMessage(current?.last_seen, now, getEnv().NODE_ACTIVE_SECONDS);
    const events = announceMessages(current, { agentVersion: body.agentVersion, workTypes }).map((m) => nodeEventStatement(node.address, m, "info", now));
    return getD1().batch([...(back ? [nodeEventStatement(node.address, back, "warn", now)] : []), ...events]);
  };
  if (fleet) {
    const r = await bindNodeToFleet(node.address, fleet);
    if (!r.ok) return fail(c, r.code, r.message);
    // On every fleet bind, not only on a detected move: work pinned to another fleet may not stay on this node (the
    // query finds nothing when nothing is mispinned; the cron sweep requeueMispinned catches anything missed here).
    await requeuePinnedOffFleet(node.address, fleet.id);
    await logAnnounce();
    return ok(c, { bound: true, payout: fleet.owner, bindCode: null, fleetId: fleet.id });
  }
  if (node.payout) await logAnnounce();
  return ok(c, {
    bound: !!node.payout,
    payout: node.payout,
    bindCode: node.payout ? null : node.bind_code ?? null,
    fleetId: node.fleet_id ?? null,
  });
});

const BindSchema = z.object({
  node: EthAddressSchema,
  payout: EthAddressSchema,
  message: z.string().min(1).max(512),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "Invalid signature"),
  code: z.string().regex(/^[0-9a-f]{16}$/, "Invalid bind code"),
});

const bindRoute = createRoute({
  method: "post",
  path: "/nodes/bind",
  tags: TAGS,
  description:
    "Bind a payout wallet to a node. The payout wallet signs exactly " +
    "\"Cloudana node binding\nNode: <node lowercase>\nPayout: <payout lowercase>\nIssued: <ISO>\" (Issued within 10 min). First binding wins.",
  request: { body: { required: true, content: { "application/json": { schema: BindSchema } } } },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), bound: z.literal(true) }), "Bound") }, 400, 401, 404, 409),
});

nodesRouter.openapi(bindRoute, async (c) => {
  const { node, payout, message, signature, code } = c.req.valid("json");
  const r = await bindNode(node, payout, message, signature, code);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { bound: true as const });
});

const AssignmentSchema = z.object({
  jobId: z.string(),
  workType: z.string(),
  n: z.number().int(),
  matrixA: z.array(z.number()),
  matrixB: z.array(z.number()),
  sigma: z.string(),
  expiresAt: z.number(),
  /** Challenge-mode work types only (matrixA and matrixB are then empty): sha256 of the input's JSON. */
  inputHash: z.string().optional(),
  /** Challenge-mode, agents below 1.9.0 only: the job's input. 1.9.0+ fetch it (GET /v1/work/jobs/{id}/input) and check inputHash. */
  input: z.record(z.unknown()).optional(),
});

const NodeDeploymentSchema = z.object({
  id: z.string(),
  action: z.enum(["start", "stop", "purge"]),
  kind: z.enum(["static", "container", "workstation"]),
  spec: z.record(z.unknown()).nullable(),
  sealedEnv: z.string().optional(),
  imageAllowed: z.boolean().optional(),
  /** "start": serve it through this node's relay socket (fixed at placement). */
  relayed: z.boolean().optional(),
  /** "start" of a workstation with an encrypted volume: its key, sealed to this node (shared/sealed.ts volumeKeyAad). */
  volumeKey: z.string().optional(),
  /** "start" with sealedEnv of a workstation whose template declares secretEnv: agents ≥ 1.16.0 take only these keys from it. */
  secretKeys: z.array(z.string()).optional(),
});

const StorageOpSchema = z.union([
  z.object({ op: z.literal("fetch"), copy: z.string(), size: z.number().int(), leaves: z.number().int(), root: z.string() }),
  z.object({ op: z.literal("delete"), copy: z.string() }),
]);

const HeartbeatResponseSchema = z.object({
  status: z.literal("success"),
  assignment: AssignmentSchema.nullable(),
  deployments: z.array(NodeDeploymentSchema),
  /** Storage-capable nodes only (docs/V4_STORAGE_PHASE1_CONTRACT.md): signed with assignment and deployments. */
  storage: z.array(StorageOpSchema).optional(),
  /** `egress-log` nodes, only while an egress query for them is pending (docs/ABUSE.md): signed with the rest. */
  egress: z.array(EgressQueryOpSchema).optional(),
  /** `auto-update` nodes on an agent below RECOMMENDED_AGENT_VERSION only: the version to move to, signed with the rest. */
  agentUpdate: z.object({ version: z.string() }).optional(),
  /** Signature over { nodeAddress, ts, nonce, body: { assignment, deployments } } — see GET /v1/nodes/instruction-key. Absent only when the API has no signing key. */
  sig: z.string().optional(),
  ts: z.number().optional(),
  nonce: z.string().optional(),
  minAgentVersion: z.string(),
  /** True when this node's agent is below minAgentVersion: it got no work (stops are still delivered). */
  upgradeRequired: z.boolean(),
  /** Whether a wallet is bound; an agent that thought it was bound re-announces when this is false. */
  bound: z.boolean().optional(),
  /** Mainnet only (unsigned, informational): the heartbeat period agents should keep, 30 s; testnet agents beat every 15 s. */
  heartbeatSeconds: z.number().int().optional(),
});

/** Heartbeat `usage` (agents ≥ 1.13.0, at most once a minute): every part optional; deployments are this node's only. */
const UsageSchema = z.object({
  load1: z.number().finite().min(0).max(100_000).optional(),
  threads: z.number().int().min(0).max(4096).optional(),
  memUsedMb: z.number().finite().min(0).max(1e8).optional(),
  memTotalMb: z.number().finite().min(0).max(1e8).optional(),
  diskUsedGb: z.number().finite().min(0).max(1e7).optional(),
  diskTotalGb: z.number().finite().min(0).max(1e7).optional(),
  deployments: z
    .array(z.object({ id: z.string().uuid(), cpuPct: z.number().finite().min(0).max(409_600), memMb: z.number().finite().min(0).max(1e8) }))
    .max(32)
    .optional(),
});

const heartbeatRoute = createRoute({
  method: "post",
  path: "/nodes/heartbeat",
  tags: TAGS,
  description:
    `${NODE_SIGNED} Body {} (optionally { agentVersion, relay, usage }; usage = { load1, threads, memUsedMb, memTotalMb, diskUsedGb, ` +
    `diskTotalGb, deployments: [{ id, cpuPct, memMb }] ≤ 32 }, every part optional, stored for the owner's GET /v1/nodes/mine when ` +
    `valid, deployments other than this node's dropped). Unbound nodes never receive assignments. deployments: "start" (full spec, re-sent until ` +
    `the node reports running/failed) and "stop" / "purge" (spec null, re-sent until the node reports stopped; "purge" also ` +
    `deletes a workstation's volume). Stops/purges come before starts. The response is signed (sig, ts, nonce) with the ` +
    `instruction key; agents verify it against the pinned signer and ignore unsigned or stale instructions.`,
  middleware: [requireNode, heartbeatLimit] as const,
  responses: responses({ 200: json(HeartbeatResponseSchema, "Current assignment and hosting instructions, signed") }, 401, 404, 429),
});

nodesRouter.openapi(heartbeatRoute, async (c) => {
  const node = c.get("node");
  const now = Date.now();
  // Maintenance (lib/maintenance.ts): the database is being exported, and anything written now is lost at the cutover.
  // The beat keeps the node online and hands out nothing: it writes last_seen (plus the node_nonces row requireNode writes
  // for every signed request), no duties, draws, assignments or storage and egress work, and returns an empty signed
  // body, so the agent keeps running what it has.
  if (await maintenanceOn()) {
    await getD1().prepare("UPDATE nodes SET last_seen = ? WHERE address = ?").bind(now, node.toLowerCase()).run();
    const row = await getNode(node);
    const instructions = { assignment: null, deployments: [] };
    return ok(c, {
      ...instructions,
      ...((await signInstruction(node, instructions)) ?? {}),
      minAgentVersion: minAgentVersion(),
      upgradeRequired: !agentVersionAllowed(row?.agent_version ?? null),
      bound: !!row?.payout,
      ...(isMainnet() && { heartbeatSeconds: MAINNET_HEARTBEAT_SECONDS }),
    });
  }
  const body = (c.get("nodeBody") ?? {}) as { agentVersion?: unknown; relay?: unknown; usage?: unknown };
  const reported = typeof body.agentVersion === "string" && SEMVER.test(body.agentVersion) ? body.agentVersion : null;
  // An invalid report is ignored (the beat itself still counts); a valid one is stored as parsed (unknown keys dropped).
  const usage = body.usage === undefined ? null : UsageSchema.safeParse(body.usage);
  // Read before the write: the previous last_seen says whether the node was offline (an event for its owner).
  const before = await getNode(node);
  const back = backOnlineMessage(before?.last_seen, now, getEnv().NODE_ACTIVE_SECONDS);
  // One write round trip per beat: liveness, the relay socket being open (relayed placement may use this node), the
  // agent version, the usage report and the node's uptime bucket.
  await touchNode(node, {
    relay: body.relay === true,
    agentVersion: reported,
    usage: usage?.success ? JSON.stringify(usage.data) : null,
    ...(back && { event: { message: back, level: "warn" as const } }),
    now,
  });
  // The row as the write left it (the fields the duties below read), without reading it again.
  const row = before && { ...before, last_seen: now, relay_at: body.relay === true ? now : before.relay_at, agent_version: reported ?? before.agent_version };
  if (row) await recordNodeNetwork(node, trustedClientIp(c), cfAsn(c), row);
  // A node that moved (or announced before regions existed) gets its region here; written only when it changed.
  const region = requestRegion(c.req.raw, trustedClientIp(c));
  if (row && region && region !== row.region) await getD1().prepare("UPDATE nodes SET region = ? WHERE address = ?").bind(region, node).run();
  const version = reported ?? row?.agent_version ?? null;
  const allowed = agentVersionAllowed(version);
  // One statement says what this node has to do; idle nodes skip every scan (deployment-duties B-5).
  const activity = row
    ? await nodeActivity(node, now).catch((err) => {
        log.api.warn("[nodes] activity scan on heartbeat failed:", err);
        return null;
      })
    : null;
  let deployments = row && activity
    ? await runDeploymentDuties(node, now, { row, activity }).catch((err) => {
        log.api.warn("[nodes] deployment duties on heartbeat failed:", err);
        return [];
      })
    : [];
  // Below the minimum version, or suspended: no new work (stops and purges still go out so the node winds down
  // cleanly). A draining node finishes what it was already handed; placement stops at claim().
  const suspended = (row?.state ?? "active") === "suspended";
  if (!allowed || suspended) deployments = deployments.filter((d) => d.action !== "start");
  // Storage-capable nodes get a third signed key; others keep the exact { assignment, deployments } body 1.3.x verifies.
  const storage = row ? await storageInstructions(node, row.work_types ?? null, allowed && !suspended).catch(() => null) : null;
  // Egress queries (abuse tracing) reach suspended and outdated nodes too: answering one is not work.
  const egress = row ? await egressInstructions(node, row.work_types ?? null, now).catch(() => null) : null;
  // Updates reach suspended and outdated nodes too (a fix may be what they need): never lower than what they run.
  const agentUpdate = row ? agentUpdateFor(version, row.work_types) : null;
  // An idle node with a user job queued that it can run: draw now (the same weighted draw) rather than at the next cron
  // tick, up to 60 s away. The draw may pick another node; that one gets it on its own next beat.
  const drawn =
    allowed && !suspended && !!row?.payout && activity && activity.assignedJobs === 0 && (activity.queuedJobs ?? 0) > 0
      ? (await runAssignment(now).catch((err) => {
          log.api.warn("[nodes] job draw on heartbeat failed:", err);
          return 0;
        })) > 0
      : false;
  const instructions = {
    assignment:
      allowed && !suspended && activity && (activity.assignedJobs > 0 || drawn)
        ? await getActiveAssignment(node, now, version).catch((err) => {
            log.api.warn("[nodes] assignment on heartbeat failed:", err); // e.g. an unreadable input artifact: the rest of the beat still goes out
            return null;
          })
        : null,
    deployments,
    ...(storage ? { storage } : {}),
    ...(egress ? { egress } : {}),
    ...(agentUpdate ? { agentUpdate } : {}),
  };
  const envelope = await signInstruction(node, instructions);
  if (!envelope) log.api.warn("[nodes] INSTRUCTION_SIGNING_KEY is not set — heartbeat instructions go out unsigned (agents ignore them)");
  // `bound` (unsigned, informational): an agent unbound from the console re-announces and prints a fresh bind link.
  return ok(c, {
    ...instructions,
    ...(envelope ?? {}),
    minAgentVersion: minAgentVersion(),
    upgradeRequired: !allowed,
    bound: !!row?.payout,
    ...(isMainnet() && { heartbeatSeconds: MAINNET_HEARTBEAT_SECONDS }),
  });
});

const ticketRoute = createRoute({
  method: "post",
  path: "/nodes/relay/ticket",
  tags: TAGS,
  description:
    `${NODE_SIGNED} Body {}. A single-use ticket (valid 60 s) to open wss://<relay>/connect?ticket=… ` +
    "(docs/V4_RELAY_CONTRACT.md). 503 not_configured when this API runs no relay — the agent stays in legacy mode.",
  middleware: [requireNode, ticketLimit] as const,
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          ticket: z.string(),
          url: z.string(),
          urls: z.array(z.string()).optional().openapi({ description: "Every relay the ticket opens, in order of preference (RELAY_URLS; url is the first). Absent when only url is set." }),
          expiresAt: z.number(),
        }),
        "Ticket",
      ),
    },
    401,
    403,
    429,
    503,
  ),
});

nodesRouter.openapi(ticketRoute, async (c) => {
  const env = getEnv();
  if (!env.RELAY_TICKET_SECRET) return fail(c, "not_configured", "this API runs no relay");
  // Only an announced, bound node gets a socket (an evicted or unknown key reconnects to nothing). 403, never 404:
  // the agent reads 404 as "this API has no relay" and would fall back to legacy mode.
  const row = await getNode(c.get("node"));
  if (!row?.payout) return fail(c, "forbidden", "announce and bind this node before opening the relay");
  if (row.state === "suspended") return fail(c, "forbidden", "this node is suspended; contact support");
  const { ticket, expiresAt } = await issueTicket(env.RELAY_TICKET_SECRET, c.get("node"));
  const urls = env.RELAY_URLS;
  return ok(c, { ticket, url: urls?.[0] ?? env.RELAY_URL, ...(urls && { urls }), expiresAt });
});

const instructionKeyRoute = createRoute({
  method: "get",
  path: "/nodes/instruction-key",
  tags: TAGS,
  description:
    "Address of the key that signs node instructions (heartbeat sig). Agents pin it (CLOUDANA_INSTRUCTION_SIGNER); " +
    "this endpoint is for operators to confirm the pin, not a trust anchor. 503 when the API has no signing key.",
  responses: responses({ 200: json(z.object({ status: z.literal("success"), signer: z.string(), minAgentVersion: z.string() }), "Signer") }, 503),
});

nodesRouter.openapi(instructionKeyRoute, async (c) => {
  const signer = instructionSignerAddress();
  if (!signer) return fail(c, "not_configured", "INSTRUCTION_SIGNING_KEY is not configured");
  return ok(c, { signer, minAgentVersion: minAgentVersion() });
});

const MyNodeSchema = z.object({
  address: z.string(),
  lastSeen: z.number().nullable(),
  online: z.boolean(),
  state: z.enum(NODE_STATES).openapi({ description: "active · draining (no new work; POST/DELETE /nodes/mine/{address}/drain) · suspended (by Cloudana)" }),
  stateReason: z.string().nullable(),
  boundAt: z.number().nullable(),
  manifest: z
    .object({
      cpuThreads: z.number(),
      ramGB: z.number(),
      gpus: z.array(z.object({ name: z.string(), vramGB: z.number() })),
      os: z.string(),
      diskGB: z.number().optional(),
      benchmarkMmacPerSec: z.number().optional(),
    })
    .nullable(),
  throughputMmacPerSec: z.number(),
  workTypes: z.array(z.string()),
  fleetId: z.string().nullable(),
  jobsDone: z.number().int(),
  jobsFailed: z.number().int(),
  earnedUcld: z.number().int(),
  deploymentsRunning: z.number().int(),
  uptime: z
    .object({ h24: z.number().nullable(), d7: z.number().nullable(), d30: z.number().nullable() })
    .openapi({ description: "Share (0..1) of the expected 15 s heartbeats in the last 24 h / 7 d / 30 d, counted from when the node was bound; null without data" }),
  usage: z
    .object({
      load1: z.number().optional(),
      threads: z.number().optional(),
      memUsedMb: z.number().optional(),
      memTotalMb: z.number().optional(),
      diskUsedGb: z.number().optional(),
      diskTotalGb: z.number().optional(),
      deployments: z.array(z.object({ id: z.string().openapi({ description: "First 8 characters of the deployment id" }), cpuPct: z.number(), memMb: z.number() })).optional(),
    })
    .nullable()
    .openapi({ description: "The node's last usage report (every part optional); deployments are only those it runs" }),
  usageAt: z.number().nullable(),
  agentVersion: z.string().nullable(),
});

const NodeStatsSchema = z.object({
  status: z.literal("success"),
  hours: z.array(z.object({ hour: z.number().int(), beats: z.number().int() })).openapi({ description: "Heartbeats per hour (hour = floor(ms / 3 600 000)), last 30 days; 240 = a whole hour online" }),
  events: z.array(z.object({ at: z.number(), level: z.string(), message: z.string() })).openapi({ description: "Latest 50, newest first" }),
  deployments: z
    .array(
      z.object({
        id: z.string().openapi({ description: "First 8 characters of the deployment id" }),
        kind: z.enum(["machine", "workstation", "endpoint", "container", "static"]),
        cpu: z.number().openapi({ description: "Millicores" }),
        memMb: z.number(),
        startedAt: z.number().nullable(),
        usage: z.object({ cpuPct: z.number(), memMb: z.number() }).nullable(),
        earningUcldPerHour: z.number().int().openapi({ description: "This node's lane A share of the hourly price" }),
      }),
    )
    .openapi({ description: "Deployments running on this node" }),
  earnings: z
    .object({ pendingUcld: z.number().int(), closedUcld: z.number().int(), postedUcld: z.number().int(), settledUcld: z.number().int() })
    .openapi({ description: "earnedUcld split by epoch: not closed yet, closed (or vetoed), posted on-chain, settled" }),
});

const mineRoute = createRoute({
  method: "get",
  path: "/nodes/mine",
  tags: TAGS,
  description:
    "Nodes bound to the caller's wallet. online = seen within NODE_ACTIVE_SECONDS. manifest.benchmarkMmacPerSec is the " +
    "self-reported benchmark; throughputMmacPerSec is the verified weight. earnedUcld = lane A + B for this node's jobs " +
    "plus hosting lane A for the hours it served; deploymentsRunning = its deployments in status running.",
  security: BEARER_AUTH,
  responses: responses({ 200: json(z.object({ status: z.literal("success"), nodes: z.array(MyNodeSchema) }), "Your nodes") }, 401),
});

nodesRouter.openapi(mineRoute, async (c) => ok(c, { nodes: await listNodesForPayout(c.get("jwtPayload").sub) }));

const statsRoute = createRoute({
  method: "get",
  path: "/nodes/mine/{address}/stats",
  tags: TAGS,
  description:
    "One of your nodes in detail: heartbeats per hour (30 days), its latest events, the deployments running on it (short " +
    "id, kind, size, usage, your share of the price; nothing about their owners) and its earnings by epoch status. 404 " +
    "when no such node is bound to the caller.",
  security: BEARER_AUTH,
  request: { params: z.object({ address: EthAddressSchema }) },
  responses: responses({ 200: json(NodeStatsSchema, "Node stats") }, 400, 401, 404),
});

nodesRouter.openapi(statsRoute, async (c) => {
  const stats = await nodeStats(c.get("jwtPayload").sub, c.req.valid("param").address);
  if (!stats) return fail(c, "not_found", "no such node is bound to this wallet");
  return ok(c, { ...stats });
});

const unbindRoute = createRoute({
  method: "delete",
  path: "/nodes/mine/{address}",
  tags: TAGS,
  description:
    "Let a node go: its payout binding (and fleet) is cleared, its live deployments are re-queued for other nodes, and " +
    "it prints a fresh bind link on its next announce. Earnings already recorded stay with this wallet. 404 when no such " +
    "node is bound to the caller; 409 while the node has an open int8-mlp challenge (finish or forfeit it first).",
  security: BEARER_AUTH,
  request: { params: z.object({ address: EthAddressSchema }) },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), unbound: z.string(), requeued: z.number().int() }), "Unbound") }, 400, 401, 404, 409),
});

nodesRouter.openapi(unbindRoute, async (c) => {
  const address = c.req.valid("param").address;
  const r = await unbindOwnNode(c.get("jwtPayload").sub, address);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { unbound: address.toLowerCase(), requeued: r.requeued });
});

// ── Owner: drain / resume (ENGINEERING_BACKLOG B-8) ─────────────────────────
const StateParams = z.object({ address: EthAddressSchema });
const StateAnswer = json(z.object({ status: z.literal("success"), address: z.string(), state: z.enum(NODE_STATES) }), "State changed");

const drainRoute = createRoute({
  method: "post",
  path: "/nodes/mine/{address}/drain",
  tags: TAGS,
  description:
    "Drain a node you own: from now it takes no new jobs, deployments or storage copies; what it runs keeps running (and " +
    "billing) until it ends. Resume with DELETE. 409 while Cloudana has the node suspended. Body may be {}.",
  security: BEARER_AUTH,
  request: {
    params: StateParams,
    body: { required: true, content: { "application/json": { schema: z.object({ reason: z.string().trim().max(200).optional() }) } } },
  },
  responses: responses({ 200: StateAnswer }, 400, 401, 404, 409),
});

nodesRouter.openapi(drainRoute, async (c) => {
  const { address } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const r = await setOwnNodeDraining(c.get("jwtPayload").sub, address, true, reason?.trim() || null);
  if (!r.ok) return fail(c, r.code, r.message);
  // Containers still waiting for their secrets on this node go back to the queue now: no start went out, and the
  // owner would otherwise seal to a node that is leaving. What runs finishes on it (that is what draining means).
  await requeueAwaitingSecrets(address, `node ${address.toLowerCase()} is draining`);
  return ok(c, { address: address.toLowerCase(), state: r.state });
});

const resumeRoute = createRoute({
  method: "delete",
  path: "/nodes/mine/{address}/drain",
  tags: TAGS,
  description: "Stop draining: the node takes work again on its next heartbeat. 409 while suspended.",
  security: BEARER_AUTH,
  request: { params: StateParams },
  responses: responses({ 200: StateAnswer }, 400, 401, 404, 409),
});

nodesRouter.openapi(resumeRoute, async (c) => {
  const { address } = c.req.valid("param");
  const r = await setOwnNodeDraining(c.get("jwtPayload").sub, address, false, null);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { address: address.toLowerCase(), state: r.state });
});
