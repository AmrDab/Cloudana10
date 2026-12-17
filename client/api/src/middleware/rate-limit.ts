/**
 * Fixed-window rate limiting keyed by client IP.
 *
 * Backed by Cloudflare KV on the Worker (shared across isolates, eventually
 * consistent — good enough to stop abuse, not a precise quota) and by an
 * in-memory map on the Node orchestrator, where KV is not bound.
 *
 * `store: "memory"` keeps a limit per isolate on purpose: signed node traffic
 * (announce, heartbeat, tickets, storage reports) is bounded by the protocol
 * itself, and two KV operations per heartbeat would spend the free tier's KV
 * write quota (1 000 a day) within minutes of midnight UTC.
 *
 * Public, IP-keyed limits count in the Workers rate-limiting binding when one
 * is bound for their (limit, window) — wrangler.toml `[[unsafe.bindings]]`
 * named `RL_<limit>_<period>`, registered by setRateLimiters (B-25) — else in
 * KV; when KV's quota is gone they degrade to per-isolate memory (the catch
 * below), never to an outage. The binding's period is 10 or 60 s, so the
 * hourly buckets (keys, fleets) stay in KV.
 */
import type { Context, Next } from "hono";
import { createMiddleware } from "hono/factory";
import { getKV } from "../lib/storage.js";
import { fail } from "../lib/http.js";
import { getEnv } from "../config/env.js";

export interface RateLimitOptions {
  /** Namespace so different routes don't share a counter. */
  bucket: string;
  /** Max requests per window per IP. */
  limit: number;
  /** Window length in seconds. KV enforces a 60 s minimum TTL. */
  windowSec: number;
  /** Counter key for a request (default: client IP). E.g. the X-Node address for node routes. */
  keyBy?: (c: Context) => string;
  /** "memory": count in this isolate only (never touches KV); default "shared". */
  store?: "shared" | "memory";
}

/**
 * Per-node key for limits placed AFTER requireNode: the verified address. Keying on the raw X-Node header would let
 * anyone exhaust a victim node's quota with unsigned requests.
 */
export function verifiedNodeKey(c: Context): string {
  return c.get("node") as string;
}

/** The Workers rate-limiting binding: `limit({ key })` → success within its fixed (limit, period). */
export interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

const limiters = new Map<string, RateLimiter>();

/** The strict counter (RateLimiterDO), as rate-limit.ts calls it; structural so the Node runtime needs no Worker types. */
export interface StrictCounter {
  hit(key: string, limit: number, windowSec: number): Promise<{ success: boolean; remaining: number }>;
}
let strict: StrictCounter | null = null;

/** Worker start-up: the RATE_LIMITER Durable Object namespace, when bound, counts every shared window ≤ 60 s exactly. */
export function setStrictCounter(counter: StrictCounter | null): void {
  strict = counter;
}

/** Worker start-up: every binding named `RL_<limit>_<period>` serves the shared buckets with that limit and window. */
export function setRateLimiters(env: Record<string, unknown>): void {
  limiters.clear();
  for (const [name, value] of Object.entries(env)) {
    const m = /^RL_(\d+)_(\d+)$/.exec(name);
    if (m && value && typeof (value as RateLimiter).limit === "function") limiters.set(`${m[1]}/${m[2]}`, value as RateLimiter);
  }
}

const memory = new Map<string, { count: number; resetAt: number }>();

const onWorker = (c: Context) => (c.req.raw as Request & { cf?: unknown }).cf !== undefined;

/** The TCP peer on the Node runtime (@hono/node-server's c.env.incoming), else null. */
function socketIp(c: Context): string | null {
  const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  return socket?.replace(/^::ffff:/, "") || null;
}

/**
 * Node behind our proxy (TRUST_PROXY): the last X-Forwarded-For entry, the one the proxy added for the peer it saw
 * (Caddy's reverse_proxy sets it; entries before it are whatever the client sent). CF-Connecting-IP is client-sent here
 * (there is no Cloudflare edge) and never read. No header (a call from inside the network) → the socket.
 */
function proxiedIp(c: Context): string | null {
  const last = c.req.header("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last?.replace(/^::ffff:/, "") || socketIp(c);
}

/** TRUST_PROXY; false when the configuration cannot be read (the request log must still name the caller). */
function trustProxy(): boolean {
  try {
    return getEnv().TRUST_PROXY;
  } catch {
    return false;
  }
}

export function clientIp(c: Context): string {
  if (!onWorker(c) && trustProxy()) return proxiedIp(c) ?? "unknown";
  return (
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/**
 * Client IP for checks that must not be spoofable (credit caps, a node's announced host). On the Worker every
 * request carries `request.cf`, and Cloudflare sets CF-Connecting-IP itself. On Node the proxy's X-Forwarded-For entry
 * is trusted only with TRUST_PROXY (proxiedIp); otherwise the socket address, else "unknown".
 */
export function trustedClientIp(c: Context): string {
  if (onWorker(c) || getEnv().TRUST_PROXY) return clientIp(c);
  return socketIp(c) ?? "unknown";
}

function bumpMemory(key: string, ttl: number): number {
  const now = Date.now();
  if (memory.size > 10_000) for (const [k, e] of memory) if (e.resetAt <= now) memory.delete(k);
  const entry = memory.get(key);
  if (!entry || entry.resetAt <= now) {
    memory.set(key, { count: 1, resetAt: now + ttl * 1000 });
    return 1;
  }
  entry.count += 1;
  return entry.count;
}

async function bump(key: string, windowSec: number, store: "shared" | "memory"): Promise<number> {
  const ttl = Math.max(60, windowSec);
  if (store === "memory") return bumpMemory(key, ttl);
  try {
    const kv = getKV();
    const raw = await kv.get(key);
    const count = (raw ? Number(raw) : 0) + 1;
    await kv.put(key, String(count), { expirationTtl: ttl });
    return count;
  } catch {
    // No KV binding (Node runtime), or KV failing / out of quota — fall back to process memory.
    return bumpMemory(key, ttl);
  }
}

/** The cap bucket for an address: IPv4 as is, IPv6 by its /64 (one host usually owns a whole /64). */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const groups = head.split(":").filter(Boolean);
  const missing = 8 - groups.length - tail.split(":").filter(Boolean).length;
  const full = [...groups, ...Array<string>(Math.max(0, missing)).fill("0"), ...tail.split(":").filter(Boolean)];
  return `${full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function rateLimit(opts: RateLimitOptions) {
  return createMiddleware(async (c: Context, next: Next) => {
    // Per-IP limits count IPv6 per /64: one host rotating its addresses would otherwise get a fresh limit each time.
    const id = opts.keyBy ? opts.keyBy(c) : ipBucket(clientIp(c));
    c.header("X-RateLimit-Limit", String(opts.limit));
    const shared = (opts.store ?? "shared") === "shared";
    const key = `${opts.bucket}:${id}`;
    // Exact counter first (windows ≤ 60 s); else the approximate binding, which reports only pass/fail (no Remaining
    // header). Either failing falls through to the KV / memory counter below.
    let verdict: boolean | null = null;
    if (shared && strict && opts.windowSec <= 60) {
      verdict = await strict.hit(key, opts.limit, opts.windowSec).then((r) => {
        c.header("X-RateLimit-Remaining", String(r.remaining));
        return r.success;
      }, (err) => {
        console.warn("[rate-limit] strict counter failed, falling back:", err instanceof Error ? err.message : String(err));
        return null;
      });
    }
    const limiter = shared && verdict === null ? limiters.get(`${opts.limit}/${opts.windowSec}`) : undefined;
    if (limiter) verdict = await limiter.limit({ key }).then((r) => r.success, () => null);
    let over = verdict === false;
    if (verdict === null) {
      const window = Math.floor(Date.now() / 1000 / opts.windowSec);
      const count = await bump(`rl:${opts.bucket}:${id}:${window}`, opts.windowSec, opts.store ?? "shared");
      c.header("X-RateLimit-Remaining", String(Math.max(0, opts.limit - count)));
      over = count > opts.limit;
    }
    if (over) {
      c.header("Retry-After", String(opts.windowSec));
      return fail(c, "rate_limited", "Too many requests", { retryAfterSec: opts.windowSec });
    }
    return next();
  });
}
