/**
 * Hosted deployments (JWT; docs/V3_CONTRACT.md §4).
 *   POST   /v1/deployments               — create; holds the first hour (422 if short)
 *   GET    /v1/deployments               — the caller's deployments, newest first
 *   GET    /v1/deployments/:id           — one deployment + events (≤ 50) + the assigned node's pubkey
 *   PATCH  /v1/deployments/:id           — workstations: extend maxHours while assigned|running
 *   PATCH  /v1/deployments/:id/secrets   — set sealedEnv while queued|assigned (containers)
 *   DELETE /v1/deployments/:id[?purge=1]  — stop now (purge: its volume too); the node confirms on its next heartbeat
 *   POST   /v1/deployments/:id/start     — workstations: start a stopped one again on its node (volume kept); holds the first hour;
 *                                           optional sealedEnv replaces its secrets for the run (templates with secretEnv)
 *   POST/GET /v1/deployments/:id/keys, DELETE …/keys/:keyId — endpoint visitor keys (docs/V4_ENDPOINTS_CONTRACT.md)
 *   GET    /v1/deployments/:id/wait      — long-poll until running | stopped | deleted, a terminal state, or the timeout (docs/AGENT_API.md)
 *   PUT    /v1/deployments/:id/labels    — replace its labels; GET /v1/deployments?label=key=value filters by them
 *   POST   /v1/quote                     — the create body priced and checked; nothing held (docs/AGENT_API.md)
 * POST /v1/deployments and POST /v1/deployments/:id/start take an Idempotency-Key (middleware/idempotency.ts).
 * Another owner's deployment answers 404, the same as a missing one.
 * The GETs first re-queue the caller's deployments whose node went offline (as heartbeats do for all).
 *
 * Hosting gateway (docs/IMPL_SPEC_2026-10.md):
 *   GET    /v1/deployments/:id/route     — public, cached 5 s (2 s when not running): { id, state, endpoint|null, kind } for the gateway
 *   POST   /v1/deployments/:id/ssh       — X-Internal-Key + the visitor's bearer: SSH byte-stream target (owner only)
 *   POST   /v1/admin/deployments/:id/stop — X-Internal-Key: status stopped, reason admin
 *   (the abuse switch, POST /v1/admin/deployments/:id/abuse, is in admin-trust.ts)
 */
import { createRoute, z } from "@hono/zod-openapi";
import { ok, fail } from "../../lib/http.js";
import {
  adminStop,
  createDeployment,
  createKey,
  getOwnedRow,
  isEndpoint,
  listDeployments,
  listEvents,
  listKeys,
  extendWorkstation,
  nodePubkey,
  deploymentLogs,
  LOGS_MIN_AGENT,
  LOGS_TAIL_DEFAULT,
  LOGS_TAIL_MAX,
  presentDeployments,
  publicRoute,
  replicasOf,
  revokeKey,
  setLabels,
  setSealedEnv,
  sshTarget,
  stopDeployment,
  waitOutcome,
  LABEL_KEY,
  LABEL_VALUE,
  MAX_LABELS,
  type DeploymentRow,
  type DeploymentEvent,
} from "../../services/deployments.service.js";
import { REPORTS_PER_DAY, quoteDeployment, reportProblem, requeueDeadNodeDeployments, startAgain } from "../../services/deployment-duties.service.js";
import { IdempotencyHeaders, idempotent } from "../../middleware/idempotency.js";
import { keyStartRefusal } from "../../services/spend-caps.service.js";
import { log } from "../../lib/logger.js";
import { requireInternalKey } from "./admin-epochs.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";
import { EthAddressSchema } from "../../schemas/common.schema.js";

export const deploymentsRouter = createRouter();
const TAGS = ["Deployments"];

const Status = z.enum(["queued", "assigned", "running", "unreachable", "stopped", "failed"]);
const LabelsSchema = z
  .record(
    z.string().regex(LABEL_KEY, "label keys: 1–63 of a-z 0-9 . _ -, starting and ending with a letter or digit"),
    z.string().regex(LABEL_VALUE, "label values: up to 63 of A-Z a-z 0-9 . _ -"),
  )
  .refine((o) => Object.keys(o).length <= MAX_LABELS, `at most ${MAX_LABELS} labels`)
  .openapi({ description: `Your own key/value tags, at most ${MAX_LABELS}; filter with GET /deployments?label=key=value`, example: { env: "prod", team: "ml" } });
const NodeFleetSchema = z.object({ id: z.string().nullable(), name: z.string().nullable() }).nullable().optional().openapi({
  description:
    "Once on a node: that node's fleet (the name its owner gave it; the id only when the fleet is yours or the one you pinned to — " +
    "a fleet's id is its owner's to share; null = a node in no fleet), so you see it before sealing secrets",
});
const ReplicaSchema = z.object({
  id: z.string(),
  status: Status,
  statusReason: z.string().nullable(),
  node: z.string().nullable(),
  startedAt: z.number().nullable(),
  probeOk: z.boolean().nullable(),
  awaitingSecrets: z.boolean().openapi({ description: "True while this replica waits for PATCH /deployments/{replicaId}/secrets" }),
  nodePubkey: z.string().optional().openapi({
    description: "GET /deployments/{id} only, once a node with a key holds the replica: seal its secrets to this key (check it derives to `node` first)",
  }),
  logs: z.string().optional().openapi({ description: "GET /deployments/{id} only: this replica's log tail from its last failure" }),
  nodeFleet: NodeFleetSchema,
});
const DeploymentSchema = z.object({
  id: z.string(),
  templateId: z.string().nullable(),
  name: z.string(),
  kind: z.enum(["static", "container", "workstation", "endpoint"]),
  status: Status,
  statusReason: z.string().nullable(),
  awaitingSecrets: z.boolean().openapi({
    description: "True while the start waits for sealed secrets (re-queued to another node: they must be sealed again). Endpoints: while any replica waits",
  }),
  node: z.string().nullable(),
  endpoint: z.string().nullable().openapi({ description: "The node's origin (owner detail); the public address is `url`" }),
  url: z.string().nullable().openapi({ description: "Public gateway URL https://{id}.{SITES_DOMAIN}; null for workstations" }),
  priceUcldPerHour: z.number().int(),
  createdAt: z.number(),
  assignedAt: z.number().nullable(),
  startedAt: z.number().nullable(),
  stoppedAt: z.number().nullable(),
  lastProbeAt: z.number().nullable(),
  probeOk: z.boolean().nullable(),
  spec: z.record(z.unknown()).openapi({
    description: "static: { files: [{ path, bytes }] }; container/workstation: the spec with env replaced by envKeys: string[]",
  }),
  // Workstations only (docs/WORKSTATIONS.md §4):
  tier: z.enum(["on-demand", "interruptible"]).optional(),
  maxHours: z.number().int().optional(),
  hoursUsed: z.number().optional().openapi({ description: "since it started on its current node; 2 decimals" }),
  hoursLeft: z.number().optional().openapi({ description: "maxHours − hoursUsed, 0 once stopped" }),
  connect: z
    .object({ web: z.string().optional(), ssh: z.string().optional(), webToken: z.string().optional() })
    .optional()
    .openapi({
      description:
        "while running/unreachable: web = full URL (may include a token); ssh = \"ssh -p <port> <user>@<host>\"; " +
        "webToken = password for UIs whose token cannot go in the URL (GET /deployments/{id} only, never in the list)",
    }),
  gpu: z.object({ count: z.number().int(), names: z.array(z.string()) }).nullable().optional(),
  portUrls: z.record(z.string(), z.string()).optional().openapi({ description: "Containers with named ports: the public address of each (https://<id>--<name>.<sites domain>)" }),
  resumableUntil: z.number().nullable().optional().openapi({
    description: "Stopped (or failed) with its volume kept on its node: until when POST /deployments/{id}/start may start it again there (ms); null otherwise",
  }),
  // Endpoints (docs/V4_ENDPOINTS_CONTRACT.md):
  parentId: z.string().optional().openapi({ description: "A replica: the endpoint it belongs to" }),
  replicas: z.array(ReplicaSchema).optional().openapi({ description: "Endpoints: one entry per replica; status is derived from them" }),
  auth: z.enum(["public", "key"]).optional(),
  logs: z.string().optional().openapi({ description: "GET /deployments/{id} only: the node's log tail from the last failure" }),
  placement: z
    .object({ fleetId: z.string().optional(), region: z.string().optional() })
    .optional()
    .openapi({ description: "spec.placement: only nodes of this fleet, and/or only nodes in this region (docs/REGIONS.md), run it" }),
  trust: z.enum(["community", "verified"]).optional().openapi({
    description: "Containers, workstations and endpoints: the lowest host tier it runs on (docs/TRUST_TIERS.md); verified when the spec named none",
  }),
  nodeFleet: NodeFleetSchema,
  labels: z.record(z.string()).openapi({ description: "Your labels ({} when none)" }),
});
const EventSchema = z.object({ at: z.number(), level: z.enum(["info", "warn", "error"]), message: z.string() });
const IdParam = z.object({ id: z.string().uuid("Invalid deployment id") });

const CreateSchema = z.object({
  templateId: z.string().min(1).max(200).optional(),
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["static", "container", "workstation", "endpoint"]),
  spec: z.record(z.unknown()).openapi({
    description:
      "StaticSpec, ContainerSpec (V3 §3), WorkstationSpec (WORKSTATIONS §1) or EndpointSpec (V4_ENDPOINTS_CONTRACT), validated per kind. " +
      "Containers, workstations and endpoints take an optional placement: { fleetId } (flt_ + 16 hex): only nodes of that fleet — " +
      "your own or a partner's, by the id they gave you — run it; never a single node. placement.region (an id from GET " +
      "/network `regions`, docs/REGIONS.md) runs it only on nodes in that region; it combines with fleetId. Static sites cannot be pinned. " +
      "They also take trust: \"verified\" (default: only nodes of fleets Cloudana has verified) or \"community\" (only nodes " +
      "that advertise the sandbox and egress-v2 capabilities; none do yet). A pin and a tier combine. Static sites take no trust.",
  }),
  labels: LabelsSchema.optional(),
});

const createRouteDef = createRoute({
  method: "post",
  path: "/deployments",
  tags: TAGS,
  description:
    "Prices are quoted in US dollars (GET /network `prices`) and converted to CLD at `usdPerCld` when you create: static = " +
    "the hosting price; container = cpu/1000×CPU + memMb/1024×MEM + storageMb/1024×STORAGE + gpu.count × the GPU price of " +
    "its tier (standard | large | h100), at least the hosting price. The first hour is held from your credits " +
    "(× replicas for an endpoint). Static sites need index.html; ≤ 2 MB decoded (and ≤ 1.9 MB encoded — D1 row limit). " +
    "Container specs ≤ 32 KB. An endpoint (your image, one port, 1–8 replicas, auth key|public) is served at " +
    "https://{id}.{SITES_DOMAIN} through the relay; priceUcldPerHour in the answer is for all replicas. " +
    "spec.placement.fleetId must name a fleet that exists and is not revoked (400 otherwise); a fleet revoked later fails what is pinned to it. " +
    "A suspended account (abuse switch) gets 403 with the reason. Fails, with the hold released, if still queued after 24 h. Send an Idempotency-Key to retry safely; POST /quote prices the same body without holding anything.",
  security: BEARER_AUTH,
  middleware: [idempotent] as const,
  request: { headers: IdempotencyHeaders, body: { required: true, content: { "application/json": { schema: CreateSchema } } } },
  responses: responses(
    {
      201: json(
        z.object({
          status: z.literal("success"),
          id: z.string(),
          priceUcldPerHour: z.number().int(),
          priceUsdPerHour: z.number(),
          usdPerCld: z.number(),
          deploymentStatus: z.literal("queued"),
        }),
        "Queued. (The envelope owns `status`, so the deployment status is `deploymentStatus`.)",
      ),
    },
    400,
    401,
    403,
    409,
    413,
    422,
    429,
  ),
});

deploymentsRouter.openapi(createRouteDef, async (c) => {
  const body = c.req.valid("json");
  const r = await createDeployment({ owner: c.get("jwtPayload").sub, ...body, createdByKey: c.get("jwtPayload").keyId });
  if (!r.ok) return fail(c, r.code, r.message, r.details);
  return ok(c, { id: r.id, priceUcldPerHour: r.priceUcldPerHour, priceUsdPerHour: r.priceUsdPerHour, usdPerCld: r.usdPerCld, deploymentStatus: "queued" as const }, 201);
});

const listRoute = createRoute({
  method: "get",
  path: "/deployments",
  tags: TAGS,
  security: BEARER_AUTH,
  request: {
    query: z.object({
      label: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .openapi({ description: "key=value; repeat it to require several (all must match)", example: "env=prod" }),
    }),
  },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), deployments: z.array(DeploymentSchema) }), "Your deployments") },
    400,
    401,
    429,
  ),
});

/**
 * Workstation access (connect: the web URL carries its token; webToken; the ssh command) is for the owner's wallet
 * session only: a developer API key — even one scoped `read` for monitoring — must not be able to open a shell.
 */
function forCaller<T extends object>(auth: string | undefined, d: T): T {
  // A relayed workstation's endpoint is its app path, token included: hidden with the rest.
  // The failure log tail goes too: an image that prints its token URL would hand it over.
  return auth === "key" && "connect" in d ? { ...d, connect: {}, endpoint: null, logs: undefined } : d;
}

/** Credential-looking `name=value` in free text (any `…token=`, `…key=`, `password=`), not preceded by a word character. */
const CREDENTIAL_IN_TEXT = /(?<![A-Za-z0-9_])[A-Za-z0-9_]*(token|password|pwd|secret|key)=[^&\s…]/i;
/** A URL, any host:port, or an address change ("… changed to …"): what `connect` hides from a key. */
const ADDRESS_IN_TEXT = /:\/\/|[\w.-]+:\d{2,5}\b|\]:\d+|\bchanged to\b/i;

/**
 * The event log of a workstation names no address since this fix, but events written before it (and node-supplied
 * text) may: an API key gets none that carries the row's endpoint, ssh host or token, or looks like a token URL.
 */
function eventsForCaller(auth: string | undefined, row: DeploymentRow, events: DeploymentEvent[]): DeploymentEvent[] {
  if (auth !== "key" || !row.workstation) return events;
  const tokenQuery = (JSON.parse(row.spec_json) as { tokenQuery?: string }).tokenQuery;
  const private_ = [row.endpoint, row.ssh_endpoint, row.web_token, tokenQuery && `${tokenQuery}=`].filter((s): s is string => !!s);
  // (`token=…` is the redacted form the duties write: no value follows, nothing to hide.) Older endpoints and ssh
  // hosts no longer on the row are caught by their shape, not their value.
  return events.filter((e) => !CREDENTIAL_IN_TEXT.test(e.message) && !ADDRESS_IN_TEXT.test(e.message) && !private_.some((s) => e.message.includes(s)));
}

/** Cheap per-owner dead-node check, so a deployment does not wait for some node's heartbeat to re-queue it. */
async function requeueMine(owner: string): Promise<void> {
  await requeueDeadNodeDeployments(Date.now(), owner).catch((err) => log.api.warn("[deployments] dead-node requeue failed:", err));
}

deploymentsRouter.openapi(listRoute, async (c) => {
  const { sub: owner, auth } = c.get("jwtPayload");
  const raw = c.req.valid("query").label;
  const labels: [string, string][] = [];
  for (const l of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
    const i = l.indexOf("=");
    const [k, v] = i < 0 ? [l, null] : [l.slice(0, i), l.slice(i + 1)];
    if (v === null || !LABEL_KEY.test(k) || !LABEL_VALUE.test(v)) return fail(c, "validation_failed", `label: "${l.slice(0, 140)}" is not key=value with a valid key and value`);
    labels.push([k, v]);
  }
  await requeueMine(owner);
  return ok(c, { deployments: (await listDeployments(owner, 100, labels)).map((d) => forCaller(auth, d)) });
});

const getRoute = createRoute({
  method: "get",
  path: "/deployments/{id}",
  tags: TAGS,
  description: "nodePubkey (uncompressed secp256k1 hex) is present once a node with a key is assigned — seal secrets to it.",
  security: BEARER_AUTH,
  request: { params: IdParam },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          deployment: DeploymentSchema,
          events: z.array(EventSchema),
          nodePubkey: z.string().optional(),
        }),
        "Deployment",
      ),
    },
    400,
    401,
    404,
    429,
  ),
});

deploymentsRouter.openapi(getRoute, async (c) => {
  const owner = c.get("jwtPayload").sub;
  await requeueMine(owner);
  const row = await getOwnedRow(owner, c.req.valid("param").id);
  if (!row) return fail(c, "not_found", "deployment not found");
  const pubkey = await nodePubkey(row.node);
  const [presented] = await presentDeployments([row], true);
  const deployment = forCaller(c.get("jwtPayload").auth, presented);
  const replicas = isEndpoint(row) ? (await replicasOf([row.id])).get(row.id) ?? [] : [];
  const events = eventsForCaller(c.get("jwtPayload").auth, row, await listEvents(row.id, 50, replicas));
  return ok(c, { deployment, events, ...(pubkey && { nodePubkey: pubkey }) });
});

// ── Wait (docs/AGENT_API.md) ────────────────────────────────────────────────
/** How often GET /deployments/{id}/wait reads the deployment again. */
export const WAIT_POLL_MS = 1500;

const waitRoute = createRoute({
  method: "get",
  path: "/deployments/{id}/wait",
  tags: TAGS,
  description:
    "Long-poll: answers as soon as the deployment reaches `for`, ends in a state that will not reach it (outcome \"terminal\": " +
    "failed or stopped while waiting for running; failed while waiting for stopped), or after `timeout` seconds (outcome \"timeout\", " +
    "reached false; still 200). running = serving; stopped = status stopped (billing ended); deleted = stopped or failed and every node " +
    "that held it confirmed the stop. The deployment is read every ~1.5 s. An endpoint's status is its replicas'.",
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    query: z.object({
      for: z.enum(["running", "stopped", "deleted"]),
      timeout: z.coerce.number().int().min(1).max(60).default(30).openapi({ description: "Seconds, 1–60 (default 30)" }),
    }),
  },
  responses: responses(
    {
      200: json(
        z.object({ status: z.literal("success"), reached: z.boolean(), outcome: z.enum(["reached", "terminal", "timeout"]), deployment: DeploymentSchema }),
        "Reached, ended, or timed out",
      ),
    },
    400,
    401,
    404,
    429,
  ),
});

deploymentsRouter.openapi(waitRoute, async (c) => {
  const { sub: owner, auth } = c.get("jwtPayload");
  const { id } = c.req.valid("param");
  const { for: target, timeout } = c.req.valid("query");
  const deadline = Date.now() + timeout * 1000;
  await requeueMine(owner);
  for (;;) {
    const row = await getOwnedRow(owner, id);
    if (!row) return fail(c, "not_found", "deployment not found");
    const replicas = isEndpoint(row) ? (await replicasOf([row.id])).get(row.id) ?? [] : [];
    const outcome = waitOutcome(row, replicas, target) ?? (Date.now() >= deadline || c.req.raw.signal?.aborted ? "timeout" : null);
    if (outcome) {
      const [presented] = await presentDeployments([row]);
      return ok(c, { reached: outcome === "reached", outcome, deployment: forCaller(auth, presented) });
    }
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(WAIT_POLL_MS, deadline - Date.now()))));
  }
});

// ── Labels (docs/AGENT_API.md) ──────────────────────────────────────────────
const labelsRoute = createRoute({
  method: "put",
  path: "/deployments/{id}/labels",
  tags: TAGS,
  description: `Replaces the deployment's labels with these ({} removes them all). At most ${MAX_LABELS}.`,
  security: BEARER_AUTH,
  request: { params: IdParam, body: { required: true, content: { "application/json": { schema: z.object({ labels: LabelsSchema }) } } } },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), labels: z.record(z.string()) }), "Replaced") }, 400, 401, 404, 429),
});

deploymentsRouter.openapi(labelsRoute, async (c) => {
  const { labels } = c.req.valid("json");
  return (await setLabels(c.get("jwtPayload").sub, c.req.valid("param").id, labels)) ? ok(c, { labels }) : fail(c, "not_found", "deployment not found");
});

// ── Quote (docs/AGENT_API.md) ───────────────────────────────────────────────
const quoteRoute = createRoute({
  method: "post",
  path: "/quote",
  tags: TAGS,
  description:
    "Takes exactly the body of POST /deployments and checks it the same way (same 4xx for a bad body), then answers what that create " +
    "would hold and whether it would go through now. Nothing is held or written. pricePerHour* are for all replicas; holdUcld is the first " +
    "hour the create holds; balanceUcld is your spendable balance; capacityNow is whether a live node could take it right now (placement's own " +
    "rules; an endpoint: one replica); spendCap.allowed is whether the hold stays within your monthly cap (true without one); keyCap is the same for the calling API key's own cap (null for a wallet session).",
  security: BEARER_AUTH,
  request: { body: { required: true, content: { "application/json": { schema: CreateSchema } } } },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          pricePerHourUcld: z.number().int(),
          pricePerHourUsd: z.number(),
          holdUcld: z.number().int(),
          balanceUcld: z.number().int(),
          capacityNow: z.boolean(),
          spendCap: z.object({ allowed: z.boolean(), monthlyCapUcld: z.number().int().nullable(), monthToDateUcld: z.number().int() }),
          keyCap: z.object({ allowed: z.boolean(), monthlyCapUcld: z.number().int().nullable(), monthToDateUcld: z.number().int() }).nullable(),
        }),
        "Quote",
      ),
    },
    400,
    401,
    403,
    413,
    422,
    429,
  ),
});

deploymentsRouter.openapi(quoteRoute, async (c) => {
  const r = await quoteDeployment({ owner: c.get("jwtPayload").sub, ...c.req.valid("json"), createdByKey: c.get("jwtPayload").keyId });
  if (!r.ok) return fail(c, r.code, r.message, r.details);
  const { ok: _ok, ...quote } = r;
  return ok(c, quote);
});

// ── Report a problem (docs/V4_VERIFIED_SERVICES.md §5) ──────────────────────
const reportRoute = createRoute({
  method: "post",
  path: "/deployments/{id}/report",
  tags: TAGS,
  description:
    `Probe it now, through the relay like the scheduled probes. If that probe fails, the time since its last passing probe ` +
    `is not charged and the failure counts like any other (3 in a row: unreachable, or an endpoint replica is replaced). ` +
    `A probe that passes changes nothing. An endpoint checks each live replica. At most ${REPORTS_PER_DAY} reports per account per UTC day.`,
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    body: { required: false, content: { "application/json": { schema: z.object({ note: z.string().trim().max(500).optional() }) } } },
  },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          results: z.array(z.object({ id: z.string(), probeOk: z.boolean().nullable(), forgivenUcld: z.number().int(), message: z.string() })),
        }),
        "Checked",
      ),
    },
    400,
    401,
    404,
    409,
    429,
  ),
});

deploymentsRouter.openapi(reportRoute, async (c) => {
  let note: string | undefined;
  try {
    note = (c.req.valid("json") as { note?: string } | undefined)?.note;
  } catch {
    note = undefined;
  }
  const r = await reportProblem(c.get("jwtPayload").sub, c.req.valid("param").id, note);
  return r.ok ? ok(c, { results: r.results }) : fail(c, r.code, r.message);
});

// ── Endpoint keys (docs/V4_ENDPOINTS_CONTRACT.md) ───────────────────────────
const KeySchema = z.object({ id: z.string(), name: z.string(), prefix: z.string(), createdAt: z.number(), revokedAt: z.number().nullable() });
const KeyIdParam = IdParam.extend({ keyId: z.string().uuid("Invalid key id") });

const createKeyRoute = createRoute({
  method: "post",
  path: "/deployments/{id}/keys",
  tags: TAGS,
  description:
    "A new visitor key for an endpoint (auth \"key\"): callers send `Authorization: Bearer <key>`. The key is returned once; " +
    "only its SHA-256 is stored. At most 20 live keys. A revoked key may work for up to 5 s more (the gateway's route cache).",
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ name: z.string().trim().min(1).max(80) }) } } },
  },
  responses: responses(
    { 201: json(z.object({ status: z.literal("success"), key: KeySchema.extend({ key: z.string() }) }), "Created (key shown once)") },
    400,
    401,
    404,
    409,
    429,
  ),
});

deploymentsRouter.openapi(createKeyRoute, async (c) => {
  const r = await createKey(c.get("jwtPayload").sub, c.req.valid("param").id, c.req.valid("json").name);
  return r.ok ? ok(c, { key: r.key }, 201) : fail(c, r.code, r.message);
});

const listKeysRoute = createRoute({
  method: "get",
  path: "/deployments/{id}/keys",
  tags: TAGS,
  security: BEARER_AUTH,
  request: { params: IdParam },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), keys: z.array(KeySchema) }), "Keys (never the key itself)") }, 400, 401, 404, 429),
});

deploymentsRouter.openapi(listKeysRoute, async (c) => {
  const keys = await listKeys(c.get("jwtPayload").sub, c.req.valid("param").id);
  return keys ? ok(c, { keys }) : fail(c, "not_found", "deployment not found");
});

const revokeKeyRoute = createRoute({
  method: "delete",
  path: "/deployments/{id}/keys/{keyId}",
  tags: TAGS,
  security: BEARER_AUTH,
  request: { params: KeyIdParam },
  responses: responses({ 200: json(z.object({ status: z.literal("success") }), "Revoked") }, 400, 401, 404, 429),
});

deploymentsRouter.openapi(revokeKeyRoute, async (c) => {
  const { id, keyId } = c.req.valid("param");
  const r = await revokeKey(c.get("jwtPayload").sub, id, keyId);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const secretsRoute = createRoute({
  method: "patch",
  path: "/deployments/{id}/secrets",
  tags: TAGS,
  description:
    "sealedEnv = base64(ephemeralPubkey(65) ‖ nonce(24) ‖ ciphertext) sealed to nodePubkey (V3 §6). Containers and endpoint replicas (per replica id) created with expectsSecrets only; " +
    "workstations only when their template declares secretEnv (400 otherwise). Accepted once a node is assigned (nodePubkey on GET) and only once: after the start went out with a payload it cannot be replaced (409) — stop and redeploy " +
    "(a workstation: stop, then POST /deployments/{id}/start with a new sealedEnv).",
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            sealedEnv: z.string().min(1).max(16_384).regex(/^[A-Za-z0-9+/]*={0,2}$/, "sealedEnv must be base64"),
            node: EthAddressSchema.openapi({
              description: "The node whose key the payload was sealed to (the console checks nodePubkey derives to it). The payload lands only while the deployment is assigned to that node and has no payload yet; otherwise 409 says what to do",
            }),
          }),
        },
      },
    },
  },
  responses: responses({ 200: json(z.object({ status: z.literal("success") }), "Updated") }, 400, 401, 404, 409, 429),
});

deploymentsRouter.openapi(secretsRoute, async (c) => {
  const { sealedEnv, node } = c.req.valid("json");
  const r = await setSealedEnv(c.get("jwtPayload").sub, c.req.valid("param").id, sealedEnv, node);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const patchRoute = createRoute({
  method: "patch",
  path: "/deployments/{id}",
  tags: TAGS,
  description:
    "Workstations: extend maxHours (must be larger than the current value) while assigned or running. " +
    "Billing continues hour by hour as before; nothing extra is held.",
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ maxHours: z.number().int().min(1).max(720) }) } } },
  },
  responses: responses({ 200: json(z.object({ status: z.literal("success") }), "Updated") }, 400, 401, 404, 409, 429),
});

deploymentsRouter.openapi(patchRoute, async (c) => {
  const r = await extendWorkstation(c.get("jwtPayload").sub, c.req.valid("param").id, c.req.valid("json").maxHours);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/deployments/{id}",
  tags: TAGS,
  description:
    "Stops billing now (a running deployment pays the elapsed part of its hour; the rest of the hold is released). " +
    "The node receives action \"stop\" (\"purge\" with ?purge=1) on its heartbeats until it confirms. " +
    "purge also works on an already stopped deployment with a volume.",
  security: BEARER_AUTH,
  request: {
    params: IdParam,
    query: z.object({
      purge: z.enum(["1", "true"]).optional().openapi({ description: "Deployments with a volume: also delete it now (default: kept keepDays)" }),
    }),
  },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), deploymentStatus: z.literal("stopped") }), "Stopped") },
    400,
    401,
    404,
    409,
    429,
  ),
});

deploymentsRouter.openapi(deleteRoute, async (c) => {
  const r = await stopDeployment(c.get("jwtPayload").sub, c.req.valid("param").id, !!c.req.valid("query").purge);
  return r.ok ? ok(c, { deploymentStatus: "stopped" as const }) : fail(c, r.code, r.message);
});

const startRoute = createRoute({
  method: "post",
  path: "/deployments/{id}/start",
  tags: TAGS,
  description:
    "Deployments with a volume (workstations, machines, containers with spec.volume): start a stopped one again on the same node, where its volume is kept (until `resumableUntil`; " +
    "also a failed one whose volume is still kept). Holds the first hour as a create does (422 if short). It is never moved to " +
    "another node: if its node cannot start it, it goes back to stopped. 409 when it cannot be started again: not stopped, " +
    "purged, volume no longer kept, keepDays 0, the node has not confirmed the stop yet, its node left the network, is draining or suspended, or is no longer one placement would choose (fleet un-verified or revoked, a needed capability gone, no longer in its region). " +
    "A workstation whose template declares secretEnv may send `sealedEnv` (sealed to its node's key with the deployment-bound aad, as for PATCH /deployments/{id}/secrets) " +
    "with `node` (that node, where the volume is kept): it replaces the stored secrets for this run. Without it the stored payload goes out again. " +
    "Without a volume (static sites, containers without spec.volume): a stopped one goes back to the queue and placement picks any node; the first hour is held, " +
    "secrets sealed to the old node are dropped (seal again once assigned), and its old node must have confirmed the stop. Endpoints are deployed anew instead (400). " +
    "Send an Idempotency-Key to retry safely.",
  security: BEARER_AUTH,
  middleware: [idempotent] as const,
  request: {
    headers: IdempotencyHeaders,
    params: IdParam,
    body: {
      required: false,
      content: {
        "application/json": {
          schema: z.object({
            sealedEnv: z.string().min(1).max(16_384).regex(/^[A-Za-z0-9+/]*={0,2}$/, "sealedEnv must be base64").optional(),
            node: EthAddressSchema.optional().openapi({ description: "The node the payload was sealed to: the one that keeps the volume (`node` on GET)" }),
          }),
        },
      },
    },
  },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), deploymentStatus: z.literal("assigned") }), "Assigned to its node again") },
    400,
    401,
    403,
    404,
    409,
    422,
    429,
  ),
});

deploymentsRouter.openapi(startRoute, async (c) => {
  let body: { sealedEnv?: string; node?: string } = {};
  try {
    body = (c.req.valid("json") as typeof body | undefined) ?? {};
  } catch {
    body = {};
  }
  if (body.node && !body.sealedEnv) return fail(c, "validation_failed", "node: send it with sealedEnv (the node the payload was sealed to)");
  const secrets = body.sealedEnv ? { sealedEnv: body.sealedEnv, node: body.node } : undefined;
  const keyRefused = await keyStartRefusal(c.get("jwtPayload").keyId, c.get("jwtPayload").sub, c.req.valid("param").id);
  if (keyRefused) return fail(c, "forbidden", keyRefused);
  const r = await startAgain(c.get("jwtPayload").sub, c.req.valid("param").id, secrets);
  return r.ok ? ok(c, { deploymentStatus: "assigned" as const }) : fail(c, r.code, r.message);
});

// ── Hosting gateway ─────────────────────────────────────────────────────────
const routeRoute = createRoute({
  method: "get",
  path: "/deployments/{id}/route",
  tags: TAGS,
  description:
    "Internal (X-Internal-Key; the gateway): what it needs to proxy a deployment. Relayed deployments name the node and " +
    "deployment id to ask for (one target per running replica); legacy direct ones carry the node endpoint while running. " +
    "Endpoints add auth and, for auth key, the sha256 of each live key. Direct workstations answer 404. Cached by the gateway 5 s while running, 2 s otherwise.",
  middleware: [requireInternalKey] as const,
  request: { params: IdParam },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          id: z.string(),
          state: Status,
          kind: z.enum(["static", "container", "endpoint"]),
          workstation: z.boolean(),
          relayed: z.boolean(),
          targets: z.array(z.object({ node: z.string(), dep: z.string() })),
          endpoint: z.string().nullable(),
          auth: z.enum(["public", "key"]).optional(),
          keys: z.array(z.string()).optional(),
          streams: z.boolean().optional().openapi({ description: "Running, relayed, and the node carries byte streams (relay-streams): WebSocket upgrades pass through" }),
          ports: z.array(z.string()).optional().openapi({ description: "Containers: the named ports, each served at <id>--<name>" }),
        }),
        "Route",
      ),
    },
    400,
    401,
    404,
    429,
  ),
});

deploymentsRouter.openapi(routeRoute, async (c) => {
  c.header("Cache-Control", "no-store"); // the gateway caches; nothing in between should
  const r = await publicRoute(c.req.valid("param").id);
  if (!r) return fail(c, "not_found", "deployment not found");
  return ok(c, { ...r });
});

const sshRoute = createRoute({
  method: "post",
  path: "/deployments/{id}/ssh",
  tags: TAGS,
  description:
    "Internal (X-Internal-Key; the gateway, for `wss://{id}.{SITES_DOMAIN}/_cld/ssh`) with the visitor's own bearer " +
    "credential (wallet session, or an API key with the deployments scope): the node to open an SSH byte stream on, " +
    "for the caller's running relayed workstation with SSH. Another owner's deployment is 404; one that is not " +
    "reachable this way is 409. Asked on every connect, never cached (docs/V4_RELAY_CONTRACT.md \"Byte streams\").",
  security: BEARER_AUTH,
  middleware: [requireInternalKey] as const,
  request: { params: IdParam },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), target: z.object({ node: z.string(), dep: z.string() }) }), "SSH target") },
    400,
    401,
    403,
    404,
    409,
    429,
  ),
});

deploymentsRouter.openapi(sshRoute, async (c) => {
  c.header("Cache-Control", "no-store");
  // requireAuth (middleware/security.ts) ran before the route's internal-key check, so the caller is set.
  const { sub } = c.get("jwtPayload") as { sub: string };
  const r = await sshTarget(sub, c.req.valid("param").id);
  return r.ok ? ok(c, { target: r.target }) : fail(c, r.code, r.message);
});

const adminStopRoute = createRoute({
  method: "post",
  path: "/admin/deployments/{id}/stop",
  tags: ["Admin"],
  description: "Stops any deployment (status stopped, reason admin); the node receives action \"stop\" on its heartbeats until it confirms.",
  middleware: [requireInternalKey] as const,
  request: { params: IdParam },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), deploymentStatus: z.literal("stopped") }), "Stopped") },
    400,
    401,
    404,
    409,
    503,
  ),
});

deploymentsRouter.openapi(adminStopRoute, async (c) => {
  const r = await adminStop(c.req.valid("param").id);
  return r.ok ? ok(c, { deploymentStatus: "stopped" as const }) : fail(c, r.code, r.message);
});

// ── Logs (ENGINEERING_BACKLOG B-14) ─────────────────────────────────────────
const logsRoute = createRoute({
  method: "get",
  path: "/deployments/{id}/logs",
  tags: TAGS,
  description:
    `The container's last log lines (stdout + stderr), read live from its node through the relay when you ask — nothing is ` +
    `stored. tail = 1…${LOGS_TAIL_MAX} lines (default ${LOGS_TAIL_DEFAULT}), at most 64 KiB. Containers, workstations and endpoint ` +
    `replicas (per replica id). A deployment no longer on a node answers with the tail kept from its last failure, if any. ` +
    `The node needs an agent ≥ ${LOGS_MIN_AGENT}. Rate-limited per deployment.`,
  security: BEARER_AUTH,
  request: { params: IdParam, query: z.object({ tail: z.coerce.number().int().min(1).max(LOGS_TAIL_MAX).default(LOGS_TAIL_DEFAULT) }) },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          id: z.string(),
          node: z.string().nullable(),
          tail: z.number().int(),
          source: z.enum(["node", "last_failure"]),
          logs: z.string(),
          truncated: z.boolean(),
        }),
        "Log tail",
      ),
    },
    400,
    401,
    404,
    409,
    429,
    502,
    503,
  ),
});

deploymentsRouter.openapi(logsRoute, async (c) => {
  const { sub, auth } = c.get("jwtPayload");
  if (auth === "key") {
    // An image may print its access token at start-up: a workstation's logs are for the wallet session only.
    const row = await getOwnedRow(sub, c.req.valid("param").id);
    if (row?.workstation) return fail(c, "forbidden", "workstation logs need a wallet session, not an API key");
  }
  const r = await deploymentLogs(sub, c.req.valid("param").id, c.req.valid("query").tail);
  if (!r.ok) return fail(c, r.code, r.message);
  const { ok: _ok, ...body } = r;
  return ok(c, body);
});
