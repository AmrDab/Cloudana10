/**
 * Outbound HTTPS to public addresses only (Node runtime): spend webhook delivery (webhooks.service setWebhookTransport).
 *
 * The Worker's fetch cannot reach private networks; a self-hosted Node API can (its relay, databases, cloud metadata).
 * So on Node a webhook POST goes through node:https with a guarded DNS lookup: every address the name resolves to is
 * checked, and the connection is made to the address that passed — the same answer, in the same call — so a name that
 * re-resolves to a private address between a check and the connect (DNS rebinding) never gets through. IP literals and
 * single-label names are refused before any lookup. Redirects are never followed (a 3xx is a failed delivery).
 *
 * Node only: src/index.ts imports this file; the Worker bundle never does.
 */
import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";

/** A refused destination (not a public address); webhooks.service reports it as such. */
export class BlockedDestination extends Error {
  override name = "BlockedDestination";
}

function v4Blocked(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || // "this network", incl. 0.0.0.0
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && ip.split(".")[2] === "0") || // IETF protocol assignments 192.0.0/24
    (a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18/15
    a >= 224 // multicast 224/4, reserved 240/4, broadcast
  );
}

/** The 8 groups of an IPv6 address (an embedded dotted IPv4 tail becomes two groups); null when malformed. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const o = dotted[1].split(".").map(Number);
    s = s.slice(0, -dotted[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(0, fill)).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * True for an address a webhook must never reach: loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local
 * (169.254/16, fe80::/10), CGNAT (100.64/10), unspecified, multicast and reserved ranges — also inside IPv4-mapped,
 * IPv4-compatible and NAT64 (64:ff9b::/96) IPv6 forms. Anything that is not an IP address counts as blocked.
 */
export function blockedAddress(ip: string): boolean {
  const kind = isIP(ip.split("%")[0]);
  if (kind === 4) return v4Blocked(ip);
  if (kind !== 6) return true;
  const g = v6Groups(ip);
  if (!g) return true;
  const embedded = () => v4Blocked(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) {
    // ::, ::1, ::a.b.c.d (IPv4-compatible) and ::ffff:a.b.c.d (IPv4-mapped)
    return g[5] === 0 && g[6] === 0 ? true : embedded();
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(); // NAT64
  return (
    (g[0] & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (g[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (g[0] & 0xffc0) === 0xfec0 || // site-local (deprecated) fec0::/10
    (g[0] & 0xff00) === 0xff00 // multicast ff00::/8
  );
}

export type ResolvedAddress = { address: string; family: number };
export type Resolver = (host: string, cb: (err: NodeJS.ErrnoException | null, addrs: ResolvedAddress[]) => void) => void;

const systemResolver: Resolver = (host, cb) => dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => cb(err, addrs ?? []));

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | ResolvedAddress[], family?: number) => void;

/**
 * A `lookup` for net/https: resolves with `resolve`, refuses the host when any address it resolves to is blocked, and
 * hands the connection exactly the addresses it checked.
 */
export function guardedLookup(resolve: Resolver = systemResolver) {
  return (hostname: string, options: { family?: unknown; all?: boolean } | LookupCallback, callback?: LookupCallback): void => {
    const opts = typeof options === "function" ? {} : options;
    const cb = (typeof options === "function" ? options : callback)!;
    resolve(hostname, (err, addrs) => {
      if (err) return cb(err, "");
      const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
      const list = family ? addrs.filter((a) => a.family === family) : addrs;
      if (list.length === 0) return cb(Object.assign(new Error(`${hostname}: no address`), { code: "ENOTFOUND" }), "");
      if (list.some((a) => blockedAddress(a.address))) return cb(new BlockedDestination(`${hostname} resolves to a non-public address`), "");
      if (opts.all) cb(null, list);
      else cb(null, list[0].address, list[0].family);
    });
  };
}

/** Why `url` may not be contacted before any lookup (scheme, IP literal, single-label name), or null. */
export function destinationProblem(url: URL): string | null {
  if (url.protocol !== "https:") return "only https";
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return blockedAddress(host) ? "a non-public address" : "an IP address instead of a host name";
  if (!host.includes(".")) return "a single-label host name";
  return null;
}

export type WebhookTransport = (url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>;

/** POST over node:https to public addresses only; never follows a redirect. */
export function publicHttpsTransport(resolve: Resolver = systemResolver): WebhookTransport {
  const lookup = guardedLookup(resolve);
  return (raw, init) =>
    new Promise((done, fail) => {
      const url = new URL(raw);
      const problem = destinationProblem(url);
      if (problem) return fail(new BlockedDestination(`refused: ${problem}`));
      const req = request(
        {
          host: url.hostname,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: { ...init.headers, "Content-Length": String(Buffer.byteLength(init.body)) },
          lookup: lookup as never,
          signal: init.signal,
          agent: false, // a fresh connection each time: a pooled socket would skip the lookup
        },
        (res) => {
          res.resume();
          done({ status: res.statusCode ?? 0 });
        },
      );
      req.on("error", fail);
      req.end(init.body);
    });
}
