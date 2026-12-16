/**
 * Epoch settlement for the keeper (header X-Internal-Key = INTERNAL_API_KEY).
 * Every payload carries chainId (84532 testnet, 8453 mainnet). Once posted, an epoch's leaves and totals never change:
 * nothing rewrites a closed epoch's row except a re-close after a veto (the keeper's watcher relies on this).
 *   POST /v1/admin/epochs/close        — close ended epochs → EpochPayload[] (root computed here)
 *   GET  /v1/admin/epochs?status=      — re-read closed/posted/settled/vetoed epochs (stateless keeper)
 *   POST /v1/admin/epochs/:id/posted   { root, txHash } — root must equal the one computed at close
 *   POST /v1/admin/epochs/:id/settled  { txHash }
 *   POST /v1/admin/epochs/:id/vetoed   { txHash?, reason? } — reopen: posted entries → pending; next close re-closes it
 *   POST /v1/admin/epochs/:id/entries/:entryId/claw          — claw one pending entry before the re-close
 *   POST /v1/admin/claws/:jobId/reverse                      — undo a failed sampled check's claw (held entries only)
 *   POST /v1/admin/refunds/:id/cancel                        — mainnet: cancel a requested refund, credits back
 */
import { createRoute, z } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
import { getEnv, isMainnet, TESTNET_CHAIN_ID } from "../../config/env.js";
import { ok, fail } from "../../lib/http.js";
import {
  clawEntry, closeEpochs, listEpochs, markEpochPosted, markEpochSettled, markEpochVetoed, reverseSampleClaw, type EpochPayload,
} from "../../services/ledger.service.js";
import { cancelRefund } from "../../services/refunds.service.js";
import { createRouter, json, responses } from "./_openapi.js";
import { safeEqual } from "../../lib/safe-equal.js";

export const adminEpochsRouter = createRouter();
const TAGS = ["Admin"];

export const requireInternalKey = createMiddleware(async (c, next) => {
  const key = getEnv().INTERNAL_API_KEY;
  if (!key) return fail(c, "not_configured", "INTERNAL_API_KEY is not set");
  if (!(await safeEqual(c.req.header("x-internal-key") ?? "", key))) return fail(c, "unauthorized", "Invalid X-Internal-Key");
  await next();
});

const Hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 0x + 64 hex");
const IdParam = z.object({ id: z.coerce.number().int().min(0) });
const Done = json(z.object({ status: z.literal("success") }), "Updated");

const EpochPayloadSchema = z.object({
  chainId: z.number().int().openapi({ description: "The chain this API settles on: 84532 (Base Sepolia) or 8453 (Base); the keeper refuses a mismatch" }),
  epoch: z.number().int(),
  root: Hex32.openapi({
    description:
      "OZ double-hash leaves keccak256(abi.encode(epoch, account, laneAWei, laneBWei)) — on mainnet keccak256(abi.encode(epoch, " +
      "account, laneAWei, laneBWei, refundWei)); amounts µCLD × 1e12",
  }),
  feesBurnedUcld: z.number().int(),
  totalLaneAUcld: z.number().int(),
  totalLaneBUcld: z.number().int(),
  treasuryUcld: z.number().int(),
  totalRefundUcld: z.string().optional().openapi({ description: "Mainnet only: postEpoch's totalRefund in µCLD (decimal string); absent on testnet" }),
  leaves: z.array(
    z.object({
      account: z.string(),
      laneAUcld: z.number().int(),
      laneBUcld: z.number().int(),
      refundUcld: z.string().optional().openapi({ description: "Mainnet only: the leaf's refund in µCLD (decimal string); absent on testnet" }),
    }),
  ),
  status: z.string(),
});
const EpochsResponse = json(z.object({ status: z.literal("success"), epochs: z.array(EpochPayloadSchema) }), "Epoch payloads");

const closeRoute = createRoute({
  method: "post",
  path: "/admin/epochs/close",
  tags: TAGS,
  description: "Close every ended epoch with unposted entries (lane A does not wait for the lane-B vest).",
  middleware: [requireInternalKey] as const,
  responses: responses({ 200: EpochsResponse }, 401, 503),
});

/** Every admin payload names its chain, so a keeper pointed at the other network's API refuses it. */
const withChain = (epochs: EpochPayload[]) => {
  const chainId = getEnv().CHAIN_ID ?? TESTNET_CHAIN_ID;
  return epochs.map((e) => ({ chainId, ...e }));
};

adminEpochsRouter.openapi(closeRoute, async (c) => ok(c, { epochs: withChain(await closeEpochs()) }));

const listRoute = createRoute({
  method: "get",
  path: "/admin/epochs",
  tags: TAGS,
  description: "Epochs in one status, oldest first, with their persisted leaves — for a stateless keeper.",
  middleware: [requireInternalKey] as const,
  request: { query: z.object({ status: z.enum(["closed", "posted", "settled", "vetoed"]) }) },
  responses: responses({ 200: EpochsResponse }, 400, 401, 503),
});

adminEpochsRouter.openapi(listRoute, async (c) => ok(c, { epochs: withChain(await listEpochs(c.req.valid("query").status)) }));

const postedRoute = createRoute({
  method: "post",
  path: "/admin/epochs/{id}/posted",
  tags: TAGS,
  middleware: [requireInternalKey] as const,
  request: {
    params: IdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ root: Hex32, txHash: Hex32 }) } } },
  },
  responses: responses({ 200: Done }, 400, 401, 404, 409, 503),
});

adminEpochsRouter.openapi(postedRoute, async (c) => {
  const { root, txHash } = c.req.valid("json");
  const r = await markEpochPosted(c.req.valid("param").id, root, txHash);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const settledRoute = createRoute({
  method: "post",
  path: "/admin/epochs/{id}/settled",
  tags: TAGS,
  middleware: [requireInternalKey] as const,
  request: {
    params: IdParam,
    body: { required: true, content: { "application/json": { schema: z.object({ txHash: Hex32 }) } } },
  },
  responses: responses({ 200: Done }, 400, 401, 404, 409, 503),
});

adminEpochsRouter.openapi(settledRoute, async (c) => {
  const r = await markEpochSettled(c.req.valid("param").id, c.req.valid("json").txHash);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const vetoedRoute = createRoute({
  method: "post",
  path: "/admin/epochs/{id}/vetoed",
  tags: TAGS,
  description:
    "The epoch's root was vetoed on-chain. Its posted A/B/treasury entries go back to pending and its root and " +
    "fees_burned are cleared; the next close returns it again under the same id. Repeating is a no-op; settled → 409.",
  middleware: [requireInternalKey] as const,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: { "application/json": { schema: z.object({ txHash: Hex32.optional(), reason: z.string().max(500).optional() }) } },
    },
  },
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), entriesReopened: z.number().int() }), "Reopened") },
    400,
    401,
    404,
    409,
    503,
  ),
});

adminEpochsRouter.openapi(vetoedRoute, async (c) => {
  const r = await markEpochVetoed(c.req.valid("param").id, c.req.valid("json"));
  return r.ok ? ok(c, { entriesReopened: r.entriesReopened }) : fail(c, r.code, r.message);
});

const clawRoute = createRoute({
  method: "post",
  path: "/admin/epochs/{id}/entries/{entryId}/claw",
  tags: TAGS,
  description: "Claw one pending reward entry of the epoch (excluded from the next close and from minted/earned totals). Posted/settled → 409.",
  middleware: [requireInternalKey] as const,
  request: { params: IdParam.extend({ entryId: z.string().min(1).max(128) }) },
  responses: responses({ 200: Done }, 400, 401, 404, 409, 503),
});

adminEpochsRouter.openapi(clawRoute, async (c) => {
  const { id, entryId } = c.req.valid("param");
  const r = await clawEntry(id, entryId);
  return r.ok ? ok(c, {}) : fail(c, r.code, r.message);
});

const reverseClawRoute = createRoute({
  method: "post",
  path: "/admin/claws/{jobId}/reverse",
  tags: TAGS,
  description:
    "Undo the claw of a failed sampled check (a false positive): every entry it clawed that is still in an epoch after " +
    "the open one goes back to pending. Entries of the open epoch or earlier, and closed or posted epochs, are never " +
    "touched. Lifting the node's suspension is DELETE /v1/admin/nodes/{address}/suspend.",
  middleware: [requireInternalKey] as const,
  request: { params: z.object({ jobId: z.string().min(1).max(64) }) },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), restored: z.number().int() }), "Reversed") }, 400, 401, 404, 503),
});

adminEpochsRouter.openapi(reverseClawRoute, async (c) => {
  const restored = await reverseSampleClaw(c.req.valid("param").jobId);
  return restored === null ? fail(c, "not_found", "no job with a failed (or reversed) sampled check by that id") : ok(c, { restored });
});

const cancelRefundRoute = createRoute({
  method: "post",
  path: "/admin/refunds/{id}/cancel",
  tags: TAGS,
  description:
    "Mainnet only. Cancel a requested refund: in one transaction it becomes cancelled, its amount goes back to the user's " +
    "spendable credits and a credit line lands in their history. For an epoch the guardian vetoed because of a refund " +
    "(veto first: that makes its refunds requested again), so the next close builds a different root. Posted or settled " +
    "→ 409; repeating is a no-op. 404 on testnet.",
  middleware: [requireInternalKey] as const,
  request: { params: z.object({ id: z.string().min(1).max(64) }) },
  responses: responses(
    {
      200: json(
        z.object({ status: z.literal("success"), refund: z.object({ id: z.string(), amountUcld: z.number().int(), epoch: z.number().int(), status: z.string() }) }),
        "Cancelled",
      ),
    },
    400,
    401,
    404,
    409,
    503,
  ),
});

adminEpochsRouter.openapi(cancelRefundRoute, async (c) => {
  if (!isMainnet()) return fail(c, "not_found", "Not found");
  const r = await cancelRefund(c.req.valid("param").id);
  return r.ok ? ok(c, { refund: r.refund }) : fail(c, r.code, r.message);
});
