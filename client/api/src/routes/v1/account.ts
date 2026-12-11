/** GET /v1/account — the signed-in wallet's credits in µCLD; GET/PUT/DELETE /v1/account/spend-cap — its monthly hosting cap. */
import { createRoute, z } from "@hono/zod-openapi";
import { ok } from "../../lib/http.js";
import { getBalanceUcld } from "../../services/balance.service.js";
import { clearSpendCap, monthStart, monthToDateUcld, setSpendCap, spendStatus } from "../../services/spend-caps.service.js";
import { usdToUcld } from "../../services/deployment-spec.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const accountRouter = createRouter();

const accountRoute = createRoute({
  method: "get",
  path: "/account",
  tags: ["Account"],
  security: BEARER_AUTH,
  responses: responses(
    {
      200: json(
        z.object({ status: z.literal("success"), address: z.string(), balanceUcld: z.number().int(), heldUcld: z.number().int() }),
        "Spendable and held credits",
      ),
    },
    401,
  ),
});

accountRouter.openapi(accountRoute, async (c) => {
  const address = c.get("jwtPayload").sub;
  const { balanceUcld, heldUcld } = await getBalanceUcld(address);
  return ok(c, { address, balanceUcld, heldUcld });
});

// ── Monthly hosting spend cap (docs/SPEND_CAPS.md) ────────────────────────────────────────────────────────────────
// GET with a wallet session or a read key; PUT and DELETE need the wallet (scopeFor gives a key no scope for them),
// so a leaked key can never raise or remove the ceiling.

const SpendCapSchema = z.object({
  status: z.literal("success"),
  monthlyCapUcld: z.number().int().nullable().openapi({ description: "Null when no cap is set" }),
  monthToDateUcld: z.number().int().openapi({ description: "Hosting charged since 00:00 UTC on the 1st, plus held now" }),
  monthStartedAt: z.number().int(),
  updatedAt: z.number().int().nullable(),
});

const spendCapBody = (c: { monthlyCapUcld: number; updatedAt: number } | null, mtd: number, start: number) => ({
  monthlyCapUcld: c?.monthlyCapUcld ?? null,
  monthToDateUcld: mtd,
  monthStartedAt: start,
  updatedAt: c?.updatedAt ?? null,
});

const getSpendCapRoute = createRoute({
  method: "get",
  path: "/account/spend-cap",
  tags: ["Account"],
  description: "Your monthly hosting spend cap, if any, and what hosting has charged or holds this UTC month.",
  security: BEARER_AUTH,
  responses: responses({ 200: json(SpendCapSchema, "Cap and month-to-date spend") }, 401, 403),
});

accountRouter.openapi(getSpendCapRoute, async (c) => {
  const s = await spendStatus(c.get("jwtPayload").sub);
  return ok(c, spendCapBody(s.cap, s.monthToDateUcld, s.monthStartedAt));
});

const putSpendCapRoute = createRoute({
  method: "put",
  path: "/account/spend-cap",
  tags: ["Account"],
  description:
    "Set your monthly hosting spend cap, in µCLD or in US dollars at the reference rate (give exactly one). A new " +
    "deployment or restart that would pass it is refused; a running deployment whose next hour would pass it is " +
    "billed for the hour it served and then stopped. Wallet session only.",
  security: BEARER_AUTH,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              monthlyCapUcld: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
              monthlyCapUsd: z.number().min(0).max(1_000_000).optional(),
            })
            .refine((b) => (b.monthlyCapUcld === undefined) !== (b.monthlyCapUsd === undefined), {
              message: "give exactly one of monthlyCapUcld or monthlyCapUsd",
            }),
        },
      },
    },
  },
  responses: responses({ 200: json(SpendCapSchema, "The cap now in force") }, 400, 401, 403),
});

accountRouter.openapi(putSpendCapRoute, async (c) => {
  const owner = c.get("jwtPayload").sub;
  const body = c.req.valid("json");
  const ucld = body.monthlyCapUcld ?? (body.monthlyCapUsd === 0 ? 0 : usdToUcld(body.monthlyCapUsd!));
  const now = Date.now();
  const cap = await setSpendCap(owner, ucld, now);
  return ok(c, spendCapBody(cap, await monthToDateUcld(owner, now), monthStart(now)));
});

const deleteSpendCapRoute = createRoute({
  method: "delete",
  path: "/account/spend-cap",
  tags: ["Account"],
  description: "Remove your monthly hosting spend cap. Wallet session only.",
  security: BEARER_AUTH,
  responses: responses({ 200: json(z.object({ status: z.literal("success"), removed: z.boolean() }), "Removed (false when none was set)") }, 401, 403),
});

accountRouter.openapi(deleteSpendCapRoute, async (c) => ok(c, { removed: await clearSpendCap(c.get("jwtPayload").sub) }));
