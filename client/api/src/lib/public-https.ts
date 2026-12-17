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
import { ipv6Bytes, isPrivateAddress } from "../../../../shared/node-http.js";

/** A refused destination (not a public address); webhooks.service reports it as such. */
export class BlockedDestination extends Error {
  override name = "BlockedDestination";
}

/** The IPv4 octets of `ip`, or of an IPv4-mapped IPv6 address; null otherwise. */
function v4Octets(ip: string): number[] | null {
  const a = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (isIP(a) === 4) return a.split(".").map(Number);
  const b = ipv6Bytes(a);
  return b && b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff ? [...b.subarray(12)] : null;
}

/**
 * True for an address a webhook must never reach. The classifier the self-hosted relay and gateway use
 * (shared/node-http.ts isPrivateAddress): IPv4 loopback, private, link-local, CGNAT, unspecified, multicast and reserved;
 * IPv4-mapped IPv6 judged by its IPv4; otherwise only global unicast 2000::/3, minus IETF special purpose 2001::/23
 * (Teredo included), documentation 2001:db8::/32 and 3fff::/20, and 6to4 2002::/16 — so ::, ::1, NAT64 64:ff9b::/96 and
 * 64:ff9b:1::/48, fc00::/7, fe80::/10 and ff00::/8 are refused. Anything that is not an IP address counts as blocked.
 * Plus, as before, the IPv4 special-purpose 192.0.0.0/24 and benchmarking 198.18.0.0/15 blocks.
 */
export function blockedAddress(ip: string): boolean {
  if (isPrivateAddress(ip)) return true;
  const o = v4Octets(ip);
  return !!o && ((o[0] === 192 && o[1] === 0 && o[2] === 0) || (o[0] === 198 && (o[1] & 0xfe) === 18));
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
