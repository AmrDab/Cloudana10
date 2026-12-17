// Node-only helpers shared by the self-hosted relay (relay/src/server.ts) and gateway (gateway/src/server.ts):
// web Request/Response ↔ node:http, an HTTP client that never decodes bodies, and JSON-line logs. Node builtins only.
// Never imported by a Worker.
import http from "node:http";
import https from "node:https";
import { timingSafeEqual, createHash } from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";

/** Statuses whose Response must have no body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** One JSON line per event on stdout (errors on stderr). Never pass secrets, tickets or tokens as fields. */
export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === "error") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

/** Constant-time string compare (hashes first, so lengths do not leak either). An empty `want` never matches. */
export function safeEqual(got: string | undefined | null, want: string | undefined): boolean {
  if (!want || typeof got !== "string") return false;
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

/** A node:http request as a web Request on `origin` (e.g. "https://abc.cloudana.run"). */
export function toWebRequest(req: http.IncomingMessage, origin: string, signal?: AbortSignal, dropHeaders: string[] = []): Request {
  const headers = new Headers();
  const drop = new Set(dropHeaders);
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (drop.has(raw[i].toLowerCase())) continue;
    try {
      headers.append(raw[i], raw[i + 1]);
    } catch {
      /* a header the platform refuses: drop it */
    }
  }
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? null : (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>);
  return new Request(origin + (req.url ?? "/"), { method, headers, body, signal, duplex: "half" } as RequestInit);
}

/** Flat [k, v, k, v…] raw headers (keeps every Set-Cookie). */
function rawHeaders(h: Headers): string[] {
  const out: string[] = [];
  for (const [k, v] of h) out.push(k, v);
  return out;
}

/**
 * Stream a web Response into a node:http response with back-pressure. If the client goes away, the body is cancelled
 * (for a relayed body that cancels the stream on the node).
 */
export async function writeResponse(res: http.ServerResponse, response: Response, method = "GET"): Promise<void> {
  res.writeHead(response.status, rawHeaders(response.headers));
  const body = response.body;
  if (!body || method === "HEAD" || NULL_BODY.has(response.status)) {
    body?.cancel().catch(() => {});
    res.end();
    return;
  }
  const reader = body.getReader();
  let gone = false;
  const onClose = () => {
    if (!res.writableFinished) {
      gone = true;
      reader.cancel().catch(() => {});
    }
  };
  res.on("close", onClose);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || gone) break;
      if (!res.write(value)) {
        await new Promise<void>((r) => {
          const go = () => {
            res.off("drain", go);
            res.off("close", go);
            r();
          };
          res.on("drain", go);
          res.on("close", go);
        });
      }
    }
    res.end();
  } catch {
    // The body aborted midway (node gone, timeout): cut the response so the client sees it incomplete.
    res.destroy();
  } finally {
    res.off("close", onClose);
  }
}

/** Answer on a raw socket (an upgrade that is not accepted): status, headers, a buffered body, then close. Only for
 * small synthetic responses (relay errors, 400/401/404): the body is read whole. */
export async function writeRawResponse(socket: Duplex, response: Response): Promise<void> {
  const body = response.body && !NULL_BODY.has(response.status) ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
  const lines = [`HTTP/1.1 ${response.status} ${http.STATUS_CODES[response.status] ?? ""}`];
  for (const [k, v] of response.headers) {
    if (k === "content-length" || k === "transfer-encoding" || k === "connection") continue;
    lines.push(`${k}: ${v}`);
  }
  lines.push(`content-length: ${body.byteLength}`, "connection: close");
  if (socket.destroyed) return;
  socket.end(Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n"), body]));
}

export interface RawFetchInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  signal?: AbortSignal | null;
  /** Refuse hosts that are, or resolve to, a non-public address, and single-label names (a tenant-named origin). */
  publicOnly?: boolean;
}

const V4_PRIVATE: [number, number, number][] = [
  // [first octet, second octet low, second octet high]; -1 = any second octet
  [0, -1, -1], [10, -1, -1], [127, -1, -1], [100, 64, 127], [169, 254, 254], [172, 16, 31], [192, 168, 168],
];

/** An IPv6 address as its 16 bytes (embedded dotted IPv4 tails included); null if it is not one. */
export function ipv6Bytes(addr: string): Uint8Array | null {
  if (!net.isIPv6(addr)) return null;
  let s = addr;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [p0, p1, p2, p3] = v4.slice(1).map(Number);
    s = s.slice(0, v4.index) + `${((p0 << 8) | p1).toString(16)}:${((p2 << 8) | p3).toString(16)}`;
  }
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const r = rest === undefined ? null : rest ? rest.split(":") : [];
  const groups = r === null ? h : [...h, ...Array<string>(8 - h.length - r.length).fill("0"), ...r];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  groups.forEach((g, i) => {
    const v = parseInt(g, 16);
    out[2 * i] = v >> 8;
    out[2 * i + 1] = v & 0xff;
  });
  return out;
}

function isPrivateV4(a: string): boolean {
  const [o1, o2] = a.split(".").map(Number);
  if (o1 >= 224) return true;
  return V4_PRIVATE.some(([f, lo, hi]) => o1 === f && (lo < 0 || (o2 >= lo && o2 <= hi)));
}

/**
 * true unless `ip` is a public unicast address. IPv4: loopback, private, link-local, CGNAT, unspecified and
 * multicast/reserved are refused. IPv6: an IPv4-mapped address (::ffff:0:0/96) is judged by its IPv4; otherwise only
 * global unicast 2000::/3 is allowed, minus 2001::/23 (IETF special purpose, Teredo included), 2001:db8::/32 and
 * 3fff::/20 (documentation) and 2002::/16 (6to4). That refuses ::, ::1, ::/96, 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64),
 * fc00::/7, fe80::/10 and ff00::/8. Anything that is not an address is refused.
 */
export function isPrivateAddress(ip: string): boolean {
  const a = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (net.isIPv4(a)) return isPrivateV4(a);
  const b = ipv6Bytes(a);
  if (!b) return true;
  if (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return isPrivateV4(b.subarray(12).join("."));
  if ((b[0] & 0xe0) !== 0x20) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && (b[2] & 0xfe) === 0) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  if (b[0] === 0x20 && b[1] === 0x02) return true;
  if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0) return true;
  return false;
}

type Resolver = (hostname: string, options: dns.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

/** A `lookup` for http.request that fails when any address a name resolves to is not public. */
export function publicOnlyLookup(resolver: Resolver = dns.lookup as unknown as Resolver): net.LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, cb: (...args: unknown[]) => void) => {
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return cb(err);
      if (!addresses.length || addresses.some((x) => isPrivateAddress(x.address))) {
        return cb(Object.assign(new Error(`${hostname} does not resolve to a public address`), { code: "ENOTPUBLIC" }));
      }
      if (options.all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    });
  }) as unknown as net.LookupFunction;
}

/**
 * fetch() over node:http(s) that hands bodies over exactly as sent: Node's built-in fetch (undici) decompresses
 * gzip/br bodies but keeps their Content-Encoding header, which would corrupt what the gateway passes on. Never
 * follows redirects (the gateway asks for redirect: "manual" anyway). Extra RequestInit fields (cf, redirect) are ignored.
 */
export function rawFetch(input: string | URL | Request, init: RawFetchInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const mod = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (!mod) return Promise.reject(new TypeError(`unsupported protocol ${url.protocol}`));
  const signal = init.signal ?? undefined;
  let lookup: net.LookupFunction | undefined;
  if (init.publicOnly) {
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (net.isIP(host) ? isPrivateAddress(host) : !host.includes(".")) {
      return Promise.reject(Object.assign(new Error(`refused non-public host ${host}`), { code: "ENOTPUBLIC" }));
    }
    lookup = publicOnlyLookup();
  }
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    // Headers iteration joins repeated request headers with ", " (what HTTP allows), so an object is exact here.
    const req = mod.request(url, { method, headers: Object.fromEntries(headers), signal, ...(lookup && { lookup }) });
    req.on("error", reject);
    req.on("response", (res) => {
      const h = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
        try {
          h.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        } catch {
          /* invalid header: drop */
        }
      }
      const status = res.statusCode ?? 502;
      const nullBody = method === "HEAD" || NULL_BODY.has(status);
      if (nullBody) res.resume();
      try {
        resolve(new Response(nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), { status, headers: h }));
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    void sendBody(req, init.body ?? null).catch((err) => req.destroy(err as Error));
  });
}

async function sendBody(req: http.ClientRequest, body: BodyInit | null): Promise<void> {
  if (body === null || body === undefined) return void req.end();
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const buf = typeof body === "string" ? Buffer.from(body) : body instanceof ArrayBuffer ? Buffer.from(body) : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    return void req.end(buf);
  }
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!req.write(value)) await new Promise((r) => req.once("drain", r));
    }
    return void req.end();
  }
  // Blob, FormData, URLSearchParams: let the platform serialise it.
  req.end(Buffer.from(await new Response(body).arrayBuffer()));
}
