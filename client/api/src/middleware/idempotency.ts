/**
 * Idempotency keys (docs/AGENT_API.md) for the POSTs that hold credits: POST /v1/deployments, POST /v1/jobs and
 * POST /v1/deployments/{id}/start.
 *
 * A caller may send `Idempotency-Key: <1–255 printable ASCII characters>`. The key is kept per owner for
 * IDEMPOTENCY_TTL_MS with a sha256 of method, path and body:
 *  - the same key with the same request replays the stored status and body (header `Idempotent-Replayed: true`) and
 *    runs nothing, so nothing is created or held twice;
 *  - the same key with a different request answers 422;
 *  - while the first request is still running, 409 with Retry-After. A request that stopped without an answer (the
 *    isolate died) frees its key after IN_FLIGHT_LEASE_MS;
 *  - a 5xx answer is not stored (the key is freed, so the request can be retried); 2xx and 4xx are.
 * Runs after requireAuth (middleware/security.ts), so the caller is known; without the header nothing changes.
 * Expired rows are deleted by the duties cron (sweepIdempotencyKeys).
 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { z } from "@hono/zod-openapi";
import { getD1 } from "../lib/storage.js";
import { fail } from "../lib/http.js";
import { normalizeAddress } from "../lib/eth.js";
import { log } from "../lib/logger.js";
import type { AuthVariables } from "./auth.js";

export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
/** How long an answerless request keeps its key before a retry may run it again. */
export const IN_FLIGHT_LEASE_MS = 60_000;
const KEY_RE = /^[\x20-\x7e]{1,255}$/;

/** The header as route docs describe it (the middleware checks it itself: it runs before the route's validators). */
export const IdempotencyHeaders = z.object({
  "idempotency-key": z
    .string()
    .regex(KEY_RE, "1–255 printable ASCII characters")
    .optional()
    .openapi({
      description:
        "Optional. Retrying with the same key and the same request replays the first answer (header Idempotent-Replayed: true) " +
        "and creates or holds nothing again; a different request with the key is 422; while the first is still running, 409 with Retry-After. " +
        "Kept 24 h per account; 5xx answers are not kept.",
    }),
});

export const idempotent: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  const key = c.req.header("Idempotency-Key");
  if (key === undefined) return next();
  if (!KEY_RE.test(key)) return fail(c, "validation_failed", "Idempotency-Key: 1–255 printable ASCII characters");
  const owner = normalizeAddress(c.get("jwtPayload").sub);
  const hash = createHash("sha256").update(`${c.req.method} ${c.req.path}\n${await c.req.text()}`).digest("hex");
  const db = getD1();
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Date.now();
    // Take the key: a new row, an expired one, or this same request's row whose run ended without an answer.
    const taken = await db
      .prepare(
        "INSERT INTO idempotency_keys (owner, key, request_hash, status, body, created_at, expires_at) VALUES (?, ?, ?, NULL, NULL, ?, ?) " +
          "ON CONFLICT(owner, key) DO UPDATE SET request_hash = excluded.request_hash, status = NULL, body = NULL, " +
          "created_at = excluded.created_at, expires_at = excluded.expires_at " +
          "WHERE idempotency_keys.expires_at <= ? OR (idempotency_keys.status IS NULL AND idempotency_keys.created_at <= ? " +
          "AND idempotency_keys.request_hash = excluded.request_hash)",
      )
      .bind(owner, key, hash, now, now + IDEMPOTENCY_TTL_MS, now, now - IN_FLIGHT_LEASE_MS)
      .run();
    if ((taken.meta?.changes ?? 0) > 0) return runAndStore(c, next, owner, key, now);
    const row = await db
      .prepare("SELECT request_hash, status, body FROM idempotency_keys WHERE owner = ? AND key = ?")
      .bind(owner, key)
      .first<{ request_hash: string; status: number | null; body: string | null }>();
    if (!row) continue; // freed by a 5xx in between: take it again
    if (row.request_hash !== hash) {
      return fail(c, "unprocessable", "Idempotency-Key was already used with a different request (method, path or body); use a new key");
    }
    if (row.status === null) {
      c.header("Retry-After", "1");
      return fail(c, "conflict", "A request with this Idempotency-Key is still in progress; retry shortly");
    }
    return new Response(row.body, { status: row.status, headers: { "Content-Type": "application/json", "Idempotent-Replayed": "true" } });
  }
  c.header("Retry-After", "1");
  return fail(c, "conflict", "A request with this Idempotency-Key is still in progress; retry shortly");
};

/** Run the route; keep its answer unless it is a 5xx (or threw), which frees the key for a retry. */
async function runAndStore(c: Parameters<typeof idempotent>[0], next: () => Promise<void>, owner: string, key: string, takenAt: number): Promise<void> {
  const db = getD1();
  // created_at = takenAt identifies this run: a row taken over after the lease is not touched.
  const free = () =>
    db
      .prepare("DELETE FROM idempotency_keys WHERE owner = ? AND key = ? AND created_at = ? AND status IS NULL")
      .bind(owner, key, takenAt)
      .run()
      .catch((err) => log.api.warn("[idempotency] could not free a key:", err));
  try {
    await next();
  } catch (err) {
    await free();
    throw err;
  }
  if (c.res.status >= 500) {
    await free();
    return;
  }
  const body = await c.res.clone().text();
  await db
    .prepare("UPDATE idempotency_keys SET status = ?, body = ? WHERE owner = ? AND key = ? AND created_at = ? AND status IS NULL")
    .bind(c.res.status, body, owner, key, takenAt)
    .run()
    // Left in flight: a retry gets 409 until the lease ends, then runs again.
    .catch((err) => log.api.warn("[idempotency] could not store an answer:", err));
}

/** Delete expired keys (the duties cron, once an hour). */
export async function sweepIdempotencyKeys(now = Date.now()): Promise<number> {
  const r = await getD1().prepare("DELETE FROM idempotency_keys WHERE expires_at <= ?").bind(now).run();
  return r.meta?.changes ?? 0;
}
