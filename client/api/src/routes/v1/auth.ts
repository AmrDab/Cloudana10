/**
 * Authentication routes — wallet-based JWT login.
 *
 * GET  /v1/auth/nonce?address=0x…  — issue a single-use sign-in message
 * POST /v1/auth/login              — verify the signature over that message, return a JWT
 *
 * A plain wallet's signature (EOA) is checked offline. A smart wallet's (ERC-1271, or ERC-6492 for one not deployed
 * yet) is checked on chain through CHAIN_RPC_URL (else RPC_URL) on CHAIN_NETWORK, within SIGNIN_RPC_TIMEOUT_MS; with
 * neither set, only plain wallets sign in.
 */
import { createRoute, z } from "@hono/zod-openapi";
import { createPublicClient, http, verifyMessage, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";
import { consumeNonce, generateToken, issueNonce, revokeToken } from "../../middleware/auth.js";
import { normalizeAddress } from "../../lib/eth.js";
import { fail, ok } from "../../lib/http.js";
import { getEnv } from "../../config/env.js";
import { BEARER_AUTH, createRouter, json, responses } from "./_openapi.js";

export const authRouter = createRouter();

const addressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address");

const nonceRoute = createRoute({
  method: "get",
  path: "/auth/nonce",
  request: { query: z.object({ address: addressSchema }) },
  responses: {
    200: {
      description: "Message to sign. Valid for five minutes, single use.",
      content: {
        "application/json": {
          schema: z.object({ nonce: z.string(), message: z.string(), expiresAt: z.string() }),
        },
      },
    },
  },
});

authRouter.openapi(nonceRoute, async (c) => {
  const { address } = c.req.valid("query");
  return c.json(await issueNonce(address), 200);
});

const SIGNIN_RPC_TIMEOUT_MS = 5_000;

/** "valid", "invalid", or "unavailable" when a smart-wallet check could not reach the chain in time. */
async function checkSignInSignature(address: Hex, message: string, signature: Hex): Promise<"valid" | "invalid" | "unavailable"> {
  try {
    if (await verifyMessage({ address, message, signature })) return "valid";
  } catch {
    /* not an EOA signature: maybe a smart wallet's */
  }
  const env = getEnv();
  const rpc = env.CHAIN_RPC_URL ?? env.RPC_URL;
  if (!rpc) return "invalid";
  const client = createPublicClient({
    chain: env.CHAIN_NETWORK === "base" ? base : baseSepolia,
    transport: http(rpc, { timeout: SIGNIN_RPC_TIMEOUT_MS, retryCount: 0 }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"unavailable">((resolve) => {
    timer = setTimeout(() => resolve("unavailable"), SIGNIN_RPC_TIMEOUT_MS);
  });
  try {
    // viem answers false for a signature the wallet contract rejects; it throws only when the chain cannot be read.
    return await Promise.race([client.verifyMessage({ address, message, signature }).then((ok): "valid" | "invalid" => (ok ? "valid" : "invalid")), late]);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

const loginSchema = z.object({
  address: addressSchema,
  message: z.string().min(1).max(512),
  signature: z.string().regex(/^0x[a-fA-F0-9]+$/, "Invalid signature"),
});

const loginRoute = createRoute({
  method: "post",
  path: "/auth/login",
  request: { body: { content: { "application/json": { schema: loginSchema } } } },
  responses: {
    200: {
      description: "JWT token",
      content: {
        "application/json": {
          schema: z.object({ token: z.string(), expiresIn: z.number(), address: z.string() }),
        },
      },
    },
    401: { description: "Invalid signature or nonce" },
    503: { description: "A smart-wallet signature could not be checked on chain right now: sign a new message and retry" },
  },
});

authRouter.openapi(loginRoute, async (c) => {
  const { address, message, signature } = c.req.valid("json");

  // The nonce is consumed before signature verification so a failed attempt
  // cannot be retried against the same message.
  if (!(await consumeNonce(address, message))) {
    return fail(c, "unauthorized", "Unknown, expired or already-used sign-in message");
  }

  const checked = await checkSignInSignature(address as Hex, message, signature as Hex);
  if (checked === "unavailable") {
    return fail(c, "service_unavailable", "Could not check the smart-wallet signature on chain right now: request a new sign-in message and try again");
  }
  if (checked !== "valid") return fail(c, "unauthorized", "Invalid signature");

  const token = await generateToken(address, "user");
  return c.json({ token, expiresIn: getEnv().JWT_TTL_SECONDS, address: normalizeAddress(address) }, 200);
});

const logoutRoute = createRoute({
  method: "post",
  path: "/auth/logout",
  tags: ["Auth"],
  description:
    "End this session token now: it is refused from then on, everywhere. " +
    "API keys are revoked with DELETE /v1/keys/{id}, not here.",
  security: BEARER_AUTH,
  responses: responses(
    { 200: json(z.object({ status: z.literal("success"), revoked: z.boolean().openapi({ description: "false for a token minted before revocation existed, or when the revocation list could not be written — then the token stays valid until it expires (sign out again)" }) }), "Session ended") },
    401,
    403,
    429,
  ),
});

authRouter.openapi(logoutRoute, async (c) => {
  const payload = c.get("jwtPayload");
  if (payload.auth === "key") return fail(c, "forbidden", "API keys are revoked with DELETE /v1/keys/{id}");
  return ok(c, { revoked: await revokeToken(payload) });
});
