// cloudana-gateway on Node (self-hosted, no Cloudflare): the Worker's handle() (src/index.ts) unchanged, behind a
// node:http server, with Node stand-ins for what the Worker gets from Cloudflare:
//   cache     caches.default → MemoryCache (honours max-age; the 5 s / 2 s route cache and the 300 s static-site cache,
//             LRU-capped by GATEWAY_CACHE_MAX_BYTES)
//   relay     the RelayNode binding → HTTP to RELAY_INTERNAL_URL (/proxy, /stream) with x-relay-node + x-internal-key
//   KEY_LIMIT the ratelimit binding → MemoryRateLimiter, same numbers (600 per key per 60 s)
//   upgrades  Workers hand a 101 Response back; here handle() runs on the http `upgrade` event, and when it opens a
//             relay stream the visitor's socket is spliced to the relay's (the WebSocket handshake is end to end:
//             visitor ↔ relay, the gateway only checks and pipes).
// It sits behind Caddy (TLS). x-forwarded-* are trusted only from TRUSTED_PROXIES (default loopback); from anyone
// else they are dropped and the scheme is the socket's (http). Run: `npm run start:node` (tsx).
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable, type Duplex } from "node:stream";
import { handle, deploymentIdFromHost, type Deps, type Env, type RateLimiter, type RelayStub } from "./index.js";
import { log as defaultLog, rawFetch, toWebRequest, writeRawResponse, writeResponse, type RawFetchInit } from "../../shared/node-http.js";

// ── Cache (caches.default stand-in) ─────────────────────────────────────────────────────────────────────────

interface Entry {
  status: number;
  headers: [string, string][];
  body: Uint8Array | null;
  expires: number;
  size: number;
}

/** Statuses whose Response must have no body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
export const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * In-memory stand-in for the Workers Cache API as handle() uses it: match(key) / put(key, response), keyed by URL,
 * kept for the response's `max-age` (no max-age or max-age=0: not stored). Least recently used entries go first once
 * the total passes `maxBytes`; a single entry larger than that is not stored.
 */
export class MemoryCache {
  private entries = new Map<string, Entry>();
  private total = 0;

  constructor(private maxBytes = DEFAULT_CACHE_MAX_BYTES, private now: () => number = Date.now) {}

  get size(): number {
    return this.total;
  }

  get count(): number {
    return this.entries.size;
  }

  async match(key: Request | string | URL): Promise<Response | undefined> {
    const k = keyOf(key);
    const e = this.entries.get(k);
    if (!e) return undefined;
    if (e.expires <= this.now()) {
      this.remove(k, e);
      return undefined;
    }
    // Most recently used goes to the end.
    this.entries.delete(k);
    this.entries.set(k, e);
    return new Response(e.body ? e.body.slice() : null, { status: e.status, headers: e.headers });
  }

  async put(key: Request | string | URL, response: Response): Promise<void> {
    const maxAge = /(?:^|[,\s])max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "")?.[1];
    if (!maxAge || Number(maxAge) <= 0 || response.status === 206) {
      await response.body?.cancel();
      return;
    }
    const body = NULL_BODY.has(response.status) ? null : new Uint8Array(await response.arrayBuffer());
    const headers = [...response.headers];
    const size = (body?.byteLength ?? 0) + headers.reduce((n, [a, b]) => n + a.length + b.length, 0) + 64;
    if (size > this.maxBytes) return;
    const k = keyOf(key);
    const old = this.entries.get(k);
    if (old) this.remove(k, old);
    for (const [ok, oe] of this.entries) {
      if (this.total + size <= this.maxBytes) break;
      this.remove(ok, oe);
    }
    this.entries.set(k, { status: response.status, headers, body, expires: this.now() + Number(maxAge) * 1000, size });
    this.total += size;
  }

  private remove(k: string, e: Entry) {
    this.entries.delete(k);
    this.total -= e.size;
  }
}

const keyOf = (key: Request | string | URL) => (typeof key === "string" ? key : key instanceof URL ? key.href : key.url);

// ── Rate limit (KEY_LIMIT stand-in) ─────────────────────────────────────────────────────────────────────────

/** The KEY_LIMIT binding's numbers (wrangler.toml: limit 600, period 60 s). */
export const KEY_LIMIT = { limit: 600, periodSec: 60 };

/** Fixed-window counter per key, as relay/src/rate-limiter.ts counts (exact within one process). */
export class MemoryRateLimiter implements RateLimiter {
  private counts = new Map<string, { w: number; n: number }>();

  constructor(private max = KEY_LIMIT.limit, private periodSec = KEY_LIMIT.periodSec, private now: () => number = Date.now) {}

  async limit({ key }: { key: string }): Promise<{ success: boolean }> {
    const w = Math.floor(this.now() / 1000 / this.periodSec);
    if (this.counts.size > 10_000) for (const [k, v] of this.counts) if (v.w < w) this.counts.delete(k);
    const c = this.counts.get(key);
    const n = c && c.w === w ? c.n + 1 : 1;
    this.counts.set(key, { w, n });
    return { success: n <= this.max };
  }
}

// ── The server ──────────────────────────────────────────────────────────────────────────────────────────────

export interface GatewayOptions {
  /** API_URL, SITES_DOMAIN, INTERNAL_API_KEY, FIRST_PARTY_DOMAIN as for the Worker. */
  env: Env;
  /** The relay's internal surface (relay/src/server.ts), e.g. http://relay:8790; unset → no relay (relayed sites 503). */
  relayInternalUrl?: string;
  port: number;
  host?: string;
  /** Peers whose x-forwarded-* headers are believed: exact addresses, or "*" (only when the port is reachable from the proxy alone). */
  trustedProxies?: string[];
  cacheMaxBytes?: number;
  keyLimit?: RateLimiter;
  now?: () => number;
  log?: typeof defaultLog;
}

export interface Gateway {
  port: number;
  cache: MemoryCache;
  close(): Promise<void>;
}

/** Headers a direct (untrusted) client may not set: they would claim a scheme or address the gateway did not see. */
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded", "x-real-ip"];

/** A relay error the way the relay would answer it (handle() reads x-relay-error). */
const relayOffline = () => new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "content-type": "application/json", "x-relay-error": "offline" } });

const normalizeAddress = (a: string | undefined) => (a ?? "").replace(/^::ffff:/, "");
const WS_KEY = /^[+/0-9A-Za-z]{22}==$/;

/**
 * Answer an upgrade request that is not spliced (an error page, or an ordinary response to an `Upgrade:` the gateway
 * does not take) as a normal streamed HTTP response on its socket, then close it: never buffered whole.
 */
function respondOnSocket(req: http.IncomingMessage, socket: Duplex, response: Response): Promise<void> {
  const res = new http.ServerResponse(req);
  res.shouldKeepAlive = false;
  res.assignSocket(socket as net.Socket);
  res.once("finish", () => {
    res.detachSocket(socket as net.Socket);
    socket.end();
  });
  return writeResponse(res, response, req.method);
}

interface Pending {
  res: http.IncomingMessage;
  socket: Duplex;
  head: Buffer;
}

export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const log = opts.log ?? defaultLog;
  const env: Env = { ...opts.env, KEY_LIMIT: opts.keyLimit ?? new MemoryRateLimiter(KEY_LIMIT.limit, KEY_LIMIT.periodSec, opts.now) };
  const domain = env.SITES_DOMAIN ?? "sites.cloudana.io";
  const cache = new MemoryCache(opts.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES, opts.now);
  const trusted = new Set((opts.trustedProxies ?? ["127.0.0.1", "::1"]).map(normalizeAddress));
  const relayBase = opts.relayInternalUrl?.replace(/\/$/, "") ?? null;
  const internalKey = env.INTERNAL_API_KEY ?? "";
  const apiBase = (env.API_URL ?? "https://api.cloudana.io").replace(/\/$/, "");
  /** Responses that stand for "the relay accepted the upgrade" (handle() passes them through untouched). */
  const upgraded = new WeakSet<Response>();

  const waitUntil = (p: Promise<unknown>) => void p.catch((err) => log("warn", "background task failed", { error: (err as Error)?.message }));

  /** Scheme and host the visitor used, and the headers to drop from what they sent. */
  function origin(req: http.IncomingMessage): { origin: string; drop: string[] } {
    const isTrusted = trusted.has("*") || trusted.has(normalizeAddress(req.socket.remoteAddress));
    const fwd = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
    const proto = isTrusted && (fwd === "https" || fwd === "http") ? fwd : "http";
    return { origin: `${proto}://${req.headers.host ?? "localhost"}`, drop: isTrusted ? [] : PROXY_HEADERS };
  }

  /** Deps for one visitor request: its abort signal reaches the relay, and an upgrade may splice the sockets. */
  function depsFor(signal: AbortSignal, upgrade: { req: http.IncomingMessage; pending: Pending | null } | null): Deps {
    const relay = (node: string): RelayStub | null => {
      if (!relayBase) return null;
      return {
        fetch: async (url: string, init: RequestInit = {}) => {
          const path = new URL(url).pathname;
          const headers = new Headers(init.headers);
          headers.set("x-relay-node", node);
          headers.set("x-internal-key", internalKey);
          if (path === "/stream") return upgrade ? openStream(headers, upgrade) : relayOffline();
          return rawFetch(`${relayBase}${path}`, {
            method: init.method,
            headers,
            body: init.body as BodyInit | null | undefined,
            signal: init.signal ? AbortSignal.any([init.signal as AbortSignal, signal]) : signal,
          });
        },
      };
    };
    // The API is ours; anything else handle() fetches is a legacy node origin a tenant reported, so it must be public.
    const fetchFor = (input: string | URL | Request, init: RawFetchInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return rawFetch(input, url.startsWith(`${apiBase}/`) ? init : { ...init, publicOnly: true });
    };
    return { fetch: fetchFor as unknown as typeof fetch, cache: cache as unknown as Deps["cache"], waitUntil, relay };
  }

  /** The relay's /stream upgrade with the visitor's handshake fields; a 101 is held until handle() returns. */
  function openStream(headers: Headers, upgrade: { req: http.IncomingMessage; pending: Pending | null }): Promise<Response> {
    const v = upgrade.req.headers;
    headers.set("connection", "Upgrade");
    headers.set("upgrade", "websocket");
    headers.set("sec-websocket-key", String(v["sec-websocket-key"] ?? ""));
    headers.set("sec-websocket-version", String(v["sec-websocket-version"] ?? "13"));
    headers.delete("sec-websocket-extensions");
    const url = new URL(`${relayBase}/stream`);
    return new Promise<Response>((ok, fail) => {
      const req = (url.protocol === "https:" ? https : http).request(url, { method: "GET", headers: Object.fromEntries(headers) });
      req.on("upgrade", (res, socket, head) => {
        upgrade.pending = { res, socket, head };
        const r = new Response(null, { status: 200 });
        upgraded.add(r);
        ok(r);
      });
      req.on("response", (res) => {
        const h = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) h.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        const status = res.statusCode && res.statusCode >= 200 && res.statusCode <= 599 ? res.statusCode : 502;
        ok(new Response(NULL_BODY.has(status) ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), { status, headers: h }));
      });
      req.on("error", fail);
      req.end();
    });
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.url === "/health" && !deploymentIdFromHost(req.headers.host ?? "", domain)) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("ok");
      return;
    }
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const o = origin(req);
    let request: Request;
    try {
      request = toWebRequest(req, o.origin, abort.signal, o.drop);
    } catch {
      res.writeHead(400).end("bad request");
      return;
    }
    const response = await handle(request, env, depsFor(abort.signal, null));
    await writeResponse(res, response, req.method);
  }

  async function onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    const abort = new AbortController();
    socket.once("close", () => abort.abort());
    // A WebSocket handshake the relay would refuse is refused here, before the API is asked or a stream exists.
    if (req.headers.upgrade?.toLowerCase() === "websocket" && (req.method !== "GET" || !WS_KEY.test(String(req.headers["sec-websocket-key"] ?? "")) || req.headers["sec-websocket-version"] !== "13")) {
      return writeRawResponse(socket, new Response("bad websocket handshake", { status: 400 }));
    }
    const o = origin(req);
    const ctx = { req, pending: null as Pending | null };
    let request: Request;
    try {
      request = toWebRequest(req, o.origin, abort.signal, o.drop);
    } catch {
      return writeRawResponse(socket, new Response("bad request", { status: 400 }));
    }
    let response: Response;
    try {
      response = await handle(request, env, depsFor(abort.signal, ctx));
    } catch (err) {
      (ctx.pending as Pending | null)?.socket.destroy();
      throw err;
    }
    const p = ctx.pending as Pending | null;
    if (!p || !upgraded.has(response)) {
      p?.socket.destroy();
      return respondOnSocket(req, socket, response);
    }
    if (socket.destroyed) return void p.socket.destroy();
    // The relay's 101 (Sec-WebSocket-Accept for the visitor's key, the chosen subprotocol) goes to the visitor as is.
    const lines = ["HTTP/1.1 101 Switching Protocols"];
    for (let i = 0; i + 1 < p.res.rawHeaders.length; i += 2) lines.push(`${p.res.rawHeaders[i]}: ${p.res.rawHeaders[i + 1]}`);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (p.head.length) socket.write(p.head);
    if (head.length) p.socket.write(head);
    for (const s of [socket, p.socket]) (s as unknown as { setNoDelay?: (v: boolean) => void }).setNoDelay?.(true);
    p.socket.on("error", () => {});
    const end = () => {
      socket.destroy();
      p.socket.destroy();
    };
    socket.once("close", end);
    p.socket.once("close", end);
    socket.pipe(p.socket);
    p.socket.pipe(socket);
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      log("error", "request failed", { host: req.headers.host, error: (err as Error).message });
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    onUpgrade(req, socket, head).catch((err) => {
      log("error", "upgrade failed", { host: req.headers.host, error: (err as Error).message });
      socket.destroy();
    });
  });

  const port = await new Promise<number>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port, opts.host ?? "0.0.0.0", () => ok((server.address() as { port: number }).port));
  });
  log("info", "gateway listening", { port, domain, relay: !!relayBase });

  return {
    port,
    cache,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

// ── Entry point (`npm run start:node`) ─────────────────────────────────────────────────────────────────────

async function main() {
  const e = process.env;
  if (!e.INTERNAL_API_KEY) defaultLog("warn", "INTERNAL_API_KEY is not set: route lookups and the relay will refuse the gateway");
  const gw = await startGateway({
    env: {
      API_URL: e.API_URL ?? "https://api.cloudana.io",
      SITES_DOMAIN: e.SITES_DOMAIN ?? "cloudana.run",
      INTERNAL_API_KEY: e.INTERNAL_API_KEY,
      FIRST_PARTY_DOMAIN: e.FIRST_PARTY_DOMAIN,
    },
    relayInternalUrl: e.RELAY_INTERNAL_URL,
    port: Number(e.GATEWAY_PORT ?? 8789),
    host: e.GATEWAY_HOST ?? "0.0.0.0",
    trustedProxies: e.TRUSTED_PROXIES ? e.TRUSTED_PROXIES.split(",").map((s: string) => s.trim()).filter(Boolean) : undefined,
    cacheMaxBytes: e.GATEWAY_CACHE_MAX_BYTES ? Number(e.GATEWAY_CACHE_MAX_BYTES) : undefined,
  });
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    defaultLog("info", "shutting down", { signal });
    setTimeout(() => process.exit(0), 10_000).unref();
    gw.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  // Logged, not fatal: one bad event must not drop every visitor's connection.
  process.on("uncaughtException", (err) => defaultLog("error", "uncaught exception", { error: err.message, stack: err.stack }));
  process.on("unhandledRejection", (reason) => defaultLog("error", "unhandled rejection", { error: String((reason as Error)?.message ?? reason) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    defaultLog("error", "gateway failed to start", { error: (err as Error).message });
    process.exit(1);
  });
}
