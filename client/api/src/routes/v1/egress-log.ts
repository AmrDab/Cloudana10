/**
 * Egress queries (docs/ABUSE.md §1; services/egress-log.service.ts): which tenant deployment on a node connected where.
 *
 * POST /v1/admin/nodes/{address}/egress-query — X-Internal-Key: ask the node (carried by its next heartbeats, signed)
 * GET  /v1/admin/egress-queries/{id}          — X-Internal-Key: pending · answered (with the matches) · expired
 * POST /v1/nodes/egress-result                — node-signed: the asked node's answer, once
 */
import { createRoute, z } from "@hono/zod-openapi";
import { fail, ok } from "../../lib/http.js";
import { requireNode, type NodeVariables } from "../../middleware/node-auth.js";
import { rateLimit, verifiedNodeKey } from "../../middleware/rate-limit.js";
import { EthAddressSchema } from "../../schemas/common.schema.js";
import { EGRESS_MAX_MATCHES, EGRESS_QUERY_TTL_MS, acceptEgressResult, createEgressQuery, getEgressQuery } from "../../services/egress-log.service.js";
import { requireInternalKey } from "./admin-epochs.js";
import { createRouter, json, responses } from "./_openapi.js";

export const egressLogRouter = createRouter<NodeVariables>();
const ADMIN = ["Admin"];
const resultLimit = rateLimit({ bucket: "nodes-egress-result", limit: 20, windowSec: 60, keyBy: verifiedNodeKey, store: "memory" });

const Ip = z.string().ip();
const Port = z.number().int().min(0).max(65535);
const MatchSchema = z.object({
  t: z.number().int().min(0).openapi({ description: "When the connection opened (ms, the node's clock)" }),
  dep: z.string().uuid().nullable().openapi({ description: "Deployment id; null for a container on the tenant network that is not a deployment" }),
  proto: z.string().regex(/^[a-z][a-z0-9-]{0,15}$/),
  dst: Ip,
  dport: Port.openapi({ description: "0 for protocols without ports (icmp)" }),
});
const CheckedMatchSchema = MatchSchema.extend({
  verified: z.boolean().openapi({
    description:
      "Cloudana's records agree: the deployment's current run is on this node and covers t (± 60 s). Unverified = the node's claim only, not actionable alone",
  }),
});
/** /v1/nodes/heartbeat `egress` (nodes announcing `egress-log`, only while a query is pending): signed with the rest. */
export const EgressQueryOpSchema = z.object({ id: z.string(), from: z.number(), to: z.number(), dst: z.string().optional(), dport: z.number().optional() });

const createQueryRoute = createRoute({
  method: "post",
  path: "/admin/nodes/{address}/egress-query",
  tags: ADMIN,
  description:
    "Ask a node which of its tenant deployments opened outbound connections in [from, to] (ms, ≤ 24 h), optionally to one " +
    "destination IP and/or port. The node's next heartbeats carry the query (signed) until it answers or 10 minutes pass; " +
    "read the answer with GET /v1/admin/egress-queries/{id}. 409 when the node keeps no egress log (`egress-log`: agent ≥ 1.15.0).",
  middleware: [requireInternalKey] as const,
  request: {
    params: z.object({ address: EthAddressSchema }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ from: z.number().int().min(0), to: z.number().int().min(0), dst: Ip.optional(), dport: Port.optional() }),
        },
      },
    },
  },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), id: z.string(), state: z.literal("pending"), expiresAt: z.number() }), "Query stored for the node") },
    400,
    401,
    404,
    409,
    503,
  ),
});

egressLogRouter.openapi(createQueryRoute, async (c) => {
  const r = await createEgressQuery(c.req.valid("param").address, c.req.valid("json"));
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { id: r.id, state: "pending" as const, expiresAt: r.expiresAt });
});

const getQueryRoute = createRoute({
  method: "get",
  path: "/admin/egress-queries/{id}",
  tags: ADMIN,
  description:
    `An egress query: pending (the node has not answered yet), answered (matches oldest first, at most ${EGRESS_MAX_MATCHES}; ` +
    `truncated when the node had more; each with verified = Cloudana's records agree with the node's attribution) or expired (no answer within ${EGRESS_QUERY_TTL_MS / 60_000} minutes: the node is offline or failed).`,
  middleware: [requireInternalKey] as const,
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          id: z.string(),
          node: z.string(),
          from: z.number(),
          to: z.number(),
          dst: z.string().nullable(),
          dport: z.number().nullable(),
          state: z.enum(["pending", "answered", "expired"]),
          createdAt: z.number(),
          expiresAt: z.number(),
          answeredAt: z.number().nullable(),
          truncated: z.boolean(),
          matches: z.array(CheckedMatchSchema),
        }),
        "The query",
      ),
    },
    400,
    401,
    404,
    503,
  ),
});

egressLogRouter.openapi(getQueryRoute, async (c) => {
  const q = await getEgressQuery(c.req.valid("param").id);
  if (!q) return fail(c, "not_found", "no such egress query");
  return ok(c, { ...q });
});

const resultRoute = createRoute({
  method: "post",
  path: "/nodes/egress-result",
  tags: ["Nodes"],
  description:
    `Node-signed. The answer to an egress query this node was sent: its matching connection records (≤ ${EGRESS_MAX_MATCHES}, ` +
    "truncated when it had more). Accepted once, only from the node asked, only before the query expires (404 / 409 otherwise).",
  middleware: [requireNode, resultLimit] as const,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ id: z.string().uuid(), matches: z.array(MatchSchema).max(EGRESS_MAX_MATCHES), truncated: z.boolean().optional() }),
        },
      },
    },
  },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), accepted: z.literal(true) }), "Stored") }, 400, 401, 404, 409, 429),
});

egressLogRouter.openapi(resultRoute, async (c) => {
  const { id, matches, truncated } = c.req.valid("json");
  const r = await acceptEgressResult(c.get("node"), id, matches, truncated ?? false);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { accepted: true as const });
});
