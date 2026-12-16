/**
 * OAuth consent for MCP clients (docs/MCP.md "Sign in with OAuth"; services/oauth.service.ts).
 *
 * GET  /v1/oauth/requests/{id} — what the console's consent page shows: the client's name, where the answer goes, scopes
 * POST /v1/oauth/consent       — the owner's answer: the URL to send the browser to (with a code, or error=access_denied)
 *
 * Wallet session only: a key can never approve a connection (api-keys.service scopeFor). The session arrives as the
 * bearer header, never a cookie, so another site cannot make the browser answer for the owner (no CSRF).
 */
import { createRoute, z } from "@hono/zod-openapi";
import { fail, ok } from "../../lib/http.js";
import { SCOPES } from "../../services/api-keys.service.js";
import { usdToUcld } from "../../services/deployment-spec.js";
import { DEFAULT_MONTHLY_CAP_USD, apiOrigin, decideRequest, getPendingRequest } from "../../services/oauth.service.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const oauthRouter = createRouter();
const TAGS = ["OAuth"];
const RequestId = z.string().min(20).max(100);

const getRequestRoute = createRoute({
  method: "get",
  path: "/oauth/requests/{id}",
  tags: TAGS,
  description: "An authorization request waiting for consent (10 minutes after the app started it). Wallet session only.",
  security: BEARER_AUTH,
  request: { params: z.object({ id: RequestId }) },
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          request: z.object({
            id: z.string(),
            clientId: z.string(),
            clientName: z.string().openapi({ description: "Chosen by the app when it registered: anyone can register any name" }),
            redirectUri: z.string(),
            redirectHost: z.string().openapi({ description: "Where the answer (and the code) is sent" }),
            scopes: z.array(z.enum(SCOPES)),
            expiresAt: z.number(),
          }),
        }),
        "The request",
      ),
    },
    400,
    401,
    403,
    404,
    429,
  ),
});

oauthRouter.openapi(getRequestRoute, async (c) => {
  const r = await getPendingRequest(c.req.valid("param").id);
  if (!r) return fail(c, "not_found", "This request expired or was already answered. Start again from the app.");
  return ok(c, { request: r });
});

const consentRoute = createRoute({
  method: "post",
  path: "/oauth/consent",
  tags: TAGS,
  description:
    "Allow or deny an authorization request. Allow: the app gets a one-time code for an API key of this wallet with the " +
    `requested scopes and this monthly hosting cap (monthlyCapUsd; null = no cap; omitted = $${DEFAULT_MONTHLY_CAP_USD}). ` +
    "Answers the URL to send the browser to. Wallet session only.",
  security: BEARER_AUTH,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            request: RequestId,
            allow: z.boolean(),
            monthlyCapUsd: z.number().min(0).max(1_000_000).nullable().optional(),
          }),
        },
      },
    },
  },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), redirect: z.string() }), "Where to send the browser") }, 400, 401, 403, 404, 409, 429),
});

oauthRouter.openapi(consentRoute, async (c) => {
  const body = c.req.valid("json");
  const usd = body.monthlyCapUsd === undefined ? DEFAULT_MONTHLY_CAP_USD : body.monthlyCapUsd;
  const cap = usd === null ? null : usd === 0 ? 0 : usdToUcld(usd);
  const r = await decideRequest(c.get("jwtPayload").sub, body.request, body.allow, cap, apiOrigin(c.req.url));
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { redirect: r.redirect });
});
