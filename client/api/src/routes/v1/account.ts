/**
 * GET /v1/account — the signed-in wallet's credits in µCLD; GET /v1/account/charges — what it has been charged, item by
 * item; GET/PUT/DELETE /v1/account/spend-cap — its monthly hosting
 * cap; GET/PUT/DELETE /v1/account/webhook and POST /v1/account/webhook/test — its spend webhook (wallet session only).
 */
import { createRoute, z } from "@hono/zod-openapi";
import { fail, ok } from "../../lib/http.js";
import { getBalanceUcld } from "../../services/balance.service.js";
import { clearSpendCap, listCharges, monthStart, monthToDateUcld, setSpendCap, spendStatus } from "../../services/spend-caps.service.js";
import { usdToUcld } from "../../services/deployment-spec.js";
import { deleteWebhook, getWebhook, sendTestEvent, setWebhook, WEBHOOK_URL_MAX, webhookUrlProblem } from "../../services/webhooks.service.js";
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

// ── Charges ───────────────────────────────────────────────────────────────────────────────────────────────────────
// Wallet session or a read key (scopeFor: GET under /v1/account is "read").

const chargesRoute = createRoute({
  method: "get",
  path: "/account/charges",
  tags: ["Account"],
  description:
    "What you have been charged, newest first: each hosting bill of your deployments and each compute job whose fee was " +
    "captured. Credits held for running work are not charges until billed. Page with `limit` (≤ 200, default 50) and `offset`.",
  security: BEARER_AUTH,
  request: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }),
  },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          charges: z.array(
            z.object({
              kind: z.enum(["hosting", "job"]),
              id: z.string().openapi({ description: "The bill id (hosting) or the job id (job)" }),
              deploymentId: z.string().optional(),
              jobId: z.string().optional(),
              name: z.string().openapi({ description: "The deployment's name, or the job's work type" }),
              amountUcld: z.number().int(),
              at: z.string().openapi({ description: "When it was charged (ISO 8601)" }),
              apiKeyId: z.string().nullable().openapi({ description: "The API key that created the deployment; null for a wallet session or a job" }),
            }),
          ),
          pagination: z.object({ total: z.number().int(), limit: z.number().int(), offset: z.number().int(), hasMore: z.boolean() }),
        }),
        "Charges, newest first",
      ),
    },
    400,
    401,
    403,
  ),
});

accountRouter.openapi(chargesRoute, async (c) => {
  const { limit = 50, offset = 0 } = c.req.valid("query");
  const { charges, total } = await listCharges(c.get("jwtPayload").sub, limit, offset);
  return ok(c, { charges, pagination: { total, limit, offset, hasMore: offset + charges.length < total } });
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

// ── Spend webhook (docs/SPEND_CAPS.md "Webhooks") ─────────────────────────────────────────────────────────────────
// Wallet session only, reads included (scopeFor gives a key no scope under /v1/account/webhook): a leaked key can
// neither silence the alerts nor point them elsewhere.

const WebhookSchema = z.object({
  status: z.literal("success"),
  url: z.string().nullable().openapi({ description: "Null when no webhook is set" }),
  createdAt: z.number().int().nullable(),
  updatedAt: z.number().int().nullable(),
});

const getWebhookRoute = createRoute({
  method: "get",
  path: "/account/webhook",
  tags: ["Account"],
  description: "Your spend webhook, if any (never its secret). Wallet session only.",
  security: BEARER_AUTH,
  responses: responses({ 200: json(WebhookSchema, "The webhook") }, 401, 403),
});

accountRouter.openapi(getWebhookRoute, async (c) => {
  const w = await getWebhook(c.get("jwtPayload").sub);
  return ok(c, { url: w?.url ?? null, createdAt: w?.createdAt ?? null, updatedAt: w?.updatedAt ?? null });
});

const putWebhookRoute = createRoute({
  method: "put",
  path: "/account/webhook",
  tags: ["Account"],
  description:
    "Register your spend webhook, or change its URL (https, a public host name, no IP address). Events: spend_cap.80, " +
    "spend_cap.100, key_cap.80, key_cap.100, deployment.stopped. A new webhook answers with its signing secret, once; " +
    "changing the URL keeps the secret (delete and register again for a new one). Wallet session only.",
  security: BEARER_AUTH,
  request: { body: { required: true, content: { "application/json": { schema: z.object({ url: z.string().min(1).max(WEBHOOK_URL_MAX) }) } } } },
  responses: responses(
    { 200: json(WebhookSchema.extend({ secret: z.string().nullable().openapi({ description: "Shown once, when the webhook is created; null after" }) }), "The webhook now in force") },
    400,
    401,
    403,
    503,
  ),
});

accountRouter.openapi(putWebhookRoute, async (c) => {
  const { url } = c.req.valid("json");
  const problem = webhookUrlProblem(url);
  if (problem) return fail(c, "validation_failed", problem);
  const r = await setWebhook(c.get("jwtPayload").sub, url);
  if (!r) return fail(c, "not_configured", "Webhooks are not configured on this server (no key to seal their secrets)");
  return ok(c, { ...r.webhook, secret: r.secret });
});

const deleteWebhookRoute = createRoute({
  method: "delete",
  path: "/account/webhook",
  tags: ["Account"],
  description: "Remove your spend webhook; events not yet delivered are dropped. Wallet session only.",
  security: BEARER_AUTH,
  responses: responses({ 200: json(z.object({ status: z.literal("success"), removed: z.boolean() }), "Removed (false when none was set)") }, 401, 403),
});

accountRouter.openapi(deleteWebhookRoute, async (c) => ok(c, { removed: await deleteWebhook(c.get("jwtPayload").sub) }));

const testWebhookRoute = createRoute({
  method: "post",
  path: "/account/webhook/test",
  tags: ["Account"],
  description: "Send one webhook.test event to your webhook now, signed like every event, and say how it went. Wallet session only.",
  security: BEARER_AUTH,
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          delivered: z.boolean().openapi({ description: "True when your endpoint answered 2xx within 5 s" }),
          responseStatus: z.number().int().nullable().openapi({ description: "Your endpoint's HTTP status; null when it did not answer" }),
        }),
        "The delivery attempt",
      ),
    },
    401,
    403,
    404,
    429,
  ),
});

accountRouter.openapi(testWebhookRoute, async (c) => {
  const r = await sendTestEvent(c.get("jwtPayload").sub);
  if (!r) return fail(c, "not_found", "no webhook is set: PUT /v1/account/webhook first");
  // Only the outcome and the status: never an error text or the receiver's body, so the test send reveals nothing more
  // about what the URL points at.
  return ok(c, { delivered: r.ok, responseStatus: r.status ?? null });
});
