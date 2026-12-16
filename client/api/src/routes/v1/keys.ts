/**
 * Developer API keys (ENGINEERING_BACKLOG B-7).
 *
 * POST   /v1/keys           — mint one (the token is in this answer only)
 * GET    /v1/keys           — list (prefix, scopes, last use, cap and month-to-date spend; never the token)
 * DELETE /v1/keys/{id}      — revoke
 * PUT    /v1/keys/{id}/cap  — set the key's monthly hosting cap (docs/SPEND_CAPS.md)
 * DELETE /v1/keys/{id}/cap  — remove it
 *
 * Wallet session only: a key cannot reach these routes (middleware/auth.ts → services/api-keys.service.ts scopeFor).
 */
import { createRoute, z } from "@hono/zod-openapi";
import { fail, ok } from "../../lib/http.js";
import { createApiKey, listApiKeys, MAX_KEYS_PER_ACCOUNT, revokeApiKey, SCOPES, setKeyCap } from "../../services/api-keys.service.js";
import { keyMonthToDateUcld, keysMonthToDate } from "../../services/spend-caps.service.js";
import { usdToUcld } from "../../services/deployment-spec.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const keysRouter = createRouter();
const TAGS = ["API keys"];

const KeySchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string().openapi({ description: "The 8 characters after cld_sk_, to tell keys apart" }),
  scopes: z.array(z.enum(SCOPES)),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  expiresAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  monthlyCapUcld: z.number().int().nullable().openapi({ description: "The key's own monthly hosting cap; null: only the account cap applies" }),
  deploymentId: z.string().nullable().openapi({ description: "The key works only on this deployment's routes; null: on any" }),
});
/** The key list also says what the deployments each key created spent or hold this UTC month. */
const ListedKeySchema = KeySchema.extend({ monthToDateUcld: z.number().int() });

/** A cap in µCLD or in US dollars at the reference rate, rounded up (as the account cap). */
const capFields = {
  monthlyCapUcld: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  monthlyCapUsd: z.number().min(0).max(1_000_000).optional(),
};
const capUcld = (b: { monthlyCapUcld?: number; monthlyCapUsd?: number }) =>
  b.monthlyCapUcld ?? (b.monthlyCapUsd === undefined ? undefined : b.monthlyCapUsd === 0 ? 0 : usdToUcld(b.monthlyCapUsd));

const createKeyRoute = createRoute({
  method: "post",
  path: "/keys",
  tags: TAGS,
  description:
    `Mint an API key for scripts, CI and SDKs. Send it as \`Authorization: Bearer cld_sk_…\`. Scopes: read = GET on what ` +
    `you own; jobs = queue and cancel jobs; deployments = create, change and stop deployments and pins. A key can never ` +
    `manage keys, buy credits, touch payments or provider state. At most ${MAX_KEYS_PER_ACCOUNT} live keys; the token is ` +
    `shown once, only its hash is stored. Optional: monthlyCapUcld or monthlyCapUsd, the key's own monthly hosting cap ` +
    `(counted over the deployments it creates, on top of the account cap); deploymentId, one of your deployments the key ` +
    `is limited to (403 on every other route, create and list included). Wallet session only.`,
  security: BEARER_AUTH,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              name: z.string().trim().min(1).max(60),
              scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
              expiresInDays: z.number().int().min(1).max(365).optional(),
              ...capFields,
              deploymentId: z.string().uuid("Invalid deployment id").optional(),
            })
            .refine((b) => b.monthlyCapUcld === undefined || b.monthlyCapUsd === undefined, { message: "give at most one of monthlyCapUcld or monthlyCapUsd" }),
        },
      },
    },
  },
  responses: responses(
    { 201: json(z.object({ status: z.literal("success"), key: KeySchema.extend({ token: z.string() }) }), "The new key, token included (once)") },
    400,
    401,
    403,
    404,
    409,
    429,
  ),
});

keysRouter.openapi(createKeyRoute, async (c) => {
  const body = c.req.valid("json");
  const r = await createApiKey(c.get("jwtPayload").sub, body.name, body.scopes, body.expiresInDays, Date.now(), {
    monthlyCapUcld: capUcld(body),
    deploymentId: body.deploymentId,
  });
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { key: r.key }, 201);
});

const listKeysRoute = createRoute({
  method: "get",
  path: "/keys",
  tags: TAGS,
  security: BEARER_AUTH,
  responses: responses({ 200: json(z.object({ status: z.literal("success"), keys: z.array(ListedKeySchema) }), "Your keys, newest first, revoked ones included") }, 401, 403, 429),
});

keysRouter.openapi(listKeysRoute, async (c) => {
  const owner = c.get("jwtPayload").sub;
  const [keys, spent] = await Promise.all([listApiKeys(owner), keysMonthToDate(owner)]);
  return ok(c, { keys: keys.map((k) => ({ ...k, monthToDateUcld: spent.get(k.id) ?? 0 })) });
});

const revokeKeyRoute = createRoute({
  method: "delete",
  path: "/keys/{id}",
  tags: TAGS,
  description: "Revoke a key. Refused from now on here; within API_KEY_CACHE_SECONDS (30 s) everywhere.",
  security: BEARER_AUTH,
  request: { params: z.object({ id: z.string().uuid("Invalid key id") }) },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), id: z.string(), revokedAt: z.number() }), "Revoked") }, 400, 401, 403, 404, 429),
});

keysRouter.openapi(revokeKeyRoute, async (c) => {
  const { id } = c.req.valid("param");
  const now = Date.now();
  if (!(await revokeApiKey(c.get("jwtPayload").sub, id, now))) return fail(c, "not_found", "key not found or already revoked");
  return ok(c, { id, revokedAt: now });
});

const putKeyCapRoute = createRoute({
  method: "put",
  path: "/keys/{id}/cap",
  tags: TAGS,
  description:
    "Set a key's monthly hosting cap, in µCLD or in US dollars at the reference rate (give exactly one). It counts this " +
    "UTC month's bills and current holds of the deployments the key created; a create or start again that would pass " +
    "it answers 422, and a running deployment whose next hour would pass it is stopped. The account cap applies too. " +
    "Wallet session only: a key never changes its own or another key's cap.",
  security: BEARER_AUTH,
  request: {
    params: z.object({ id: z.string().uuid("Invalid key id") }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object(capFields).refine((b) => (b.monthlyCapUcld === undefined) !== (b.monthlyCapUsd === undefined), {
            message: "give exactly one of monthlyCapUcld or monthlyCapUsd",
          }),
        },
      },
    },
  },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), key: ListedKeySchema }), "The key with its cap") }, 400, 401, 403, 404, 429),
});

keysRouter.openapi(putKeyCapRoute, async (c) => {
  const { id } = c.req.valid("param");
  const r = await setKeyCap(c.get("jwtPayload").sub, id, capUcld(c.req.valid("json"))!);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { key: { ...r.key, monthToDateUcld: await keyMonthToDateUcld(id) } });
});

const deleteKeyCapRoute = createRoute({
  method: "delete",
  path: "/keys/{id}/cap",
  tags: TAGS,
  description: "Remove a key's monthly cap: only the account cap applies to it then. Wallet session only.",
  security: BEARER_AUTH,
  request: { params: z.object({ id: z.string().uuid("Invalid key id") }) },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), key: ListedKeySchema }), "The key without a cap") }, 400, 401, 403, 404, 429),
});

keysRouter.openapi(deleteKeyCapRoute, async (c) => {
  const { id } = c.req.valid("param");
  const r = await setKeyCap(c.get("jwtPayload").sub, id, null);
  if (!r.ok) return fail(c, r.code, r.message);
  return ok(c, { key: { ...r.key, monthToDateUcld: await keyMonthToDateUcld(id) } });
});
