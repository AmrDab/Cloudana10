/**
 * Refunds of unspent escrow (mainnet only; owner decision M0.4, services/refunds.service.ts):
 *   GET  /v1/payments/refunds  — withdrawable credit, whether the settlement is paused, the caller's refunds
 *   POST /v1/payments/refunds  { amountUcld ≥ MIN_REFUND_UCLD } — debit that much now; it goes back on-chain as a
 *                                `refund` in the leaf of the epoch it is booked into, claimable once that epoch is
 *                                finalized. Operators cancel one with POST /v1/admin/refunds/{id}/cancel (admin-epochs.ts)
 * 404 on testnet. Wallet session only: an API key has no scope under /v1/payments (api-keys.service scopeFor). While
 * the settlement is paused (or its state cannot be read), POST answers 503 contract_paused.
 */
import { createRoute, z } from "@hono/zod-openapi";
import { isMainnet } from "../../config/env.js";
import { fail, ok } from "../../lib/http.js";
import { requireAuth } from "../../middleware/auth.js";
import { listRefunds, MIN_REFUND_UCLD, requestRefund, withdrawable } from "../../services/refunds.service.js";
import { settlementState } from "../../services/settlement-state.service.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const refundsRouter = createRouter();
const TAGS = ["Payments"];

const RefundSchema = z.object({
  id: z.string(),
  amountUcld: z.number().int(),
  epoch: z.number().int().openapi({ description: "The epoch whose leaf carries it" }),
  status: z.enum(["requested", "posted", "settled", "cancelled"]).openapi({
    description:
      "requested: credits debited, waiting for its epoch to close; posted: in a posted root; settled: finalized, claimable; " +
      "cancelled: an operator gave the credits back",
  }),
  createdAt: z.number().int(),
});

const getRoute = createRoute({
  method: "get",
  path: "/payments/refunds",
  tags: TAGS,
  description:
    "Mainnet only. What you can ask back now: the smaller of your spendable credits and your on-chain deposits minus " +
    "refunds already requested. Also whether the settlement contract is paused, and your last 50 refunds.",
  security: BEARER_AUTH,
  middleware: [requireAuth] as const,
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          withdrawableUcld: z.number().int(),
          balanceUcld: z.number().int(),
          heldUcld: z.number().int(),
          depositedUcld: z.number().int(),
          refundedUcld: z.number().int(),
          paused: z.boolean(),
          refunds: z.array(RefundSchema),
        }),
        "Withdrawable credit and refunds",
      ),
    },
    401,
    403,
    404,
    429,
  ),
});

refundsRouter.openapi(getRoute, async (c) => {
  if (!isMainnet()) return fail(c, "not_found", "Not found");
  const address = c.get("jwtPayload").sub;
  const [w, state, refunds] = await Promise.all([withdrawable(address), settlementState(), listRefunds(address)]);
  return ok(c, { ...w, paused: state.paused, refunds });
});

const postRoute = createRoute({
  method: "post",
  path: "/payments/refunds",
  tags: TAGS,
  description:
    "Mainnet only. Ask for unspent credits back as CLD to your wallet. The amount (µCLD, at least 10000 = 0.01 CLD, at " +
    "most withdrawableUcld; requests in one epoch add up into one refund) " +
    "leaves your credits now and goes into your leaf of the current epoch as a refund; once that epoch is posted and its " +
    "veto window has passed, it is claimed to your wallet like provider pay. 503 contract_paused while the settlement " +
    "contract is paused. Wallet session only.",
  security: BEARER_AUTH,
  middleware: [requireAuth] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: z.object({ amountUcld: z.number().int().min(MIN_REFUND_UCLD).max(Number.MAX_SAFE_INTEGER) }) } },
    },
  },
  responses: responses(
    { 201: json(z.object({ status: z.literal("success"), refund: RefundSchema, balanceUcld: z.number().int() }), "Requested") },
    400,
    401,
    403,
    404,
    422,
    429,
    503,
  ),
});

refundsRouter.openapi(postRoute, async (c) => {
  if (!isMainnet()) return fail(c, "not_found", "Not found");
  const state = await settlementState();
  if (state.paused) {
    return fail(
      c,
      "contract_paused",
      state.unknown
        ? `Refunds are on hold: ${state.unknown}, so it cannot be confirmed that the settlement contract is running. Try again shortly.`
        : "The settlement contract is paused, so no new refunds can be posted. Your credits are untouched; try again once it resumes.",
    );
  }
  const r = await requestRefund(c.get("jwtPayload").sub, c.req.valid("json").amountUcld);
  return r.ok ? ok(c, { refund: r.refund, balanceUcld: r.balanceUcld }, 201) : fail(c, r.code, r.message);
});
