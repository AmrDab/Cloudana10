/**
 * Self-hosted API behind our proxy (TRUST_PROXY): the client IP is the last X-Forwarded-For entry (the one Caddy adds);
 * client-sent CF-Connecting-IP and earlier X-Forwarded-For entries are ignored. On the Worker (request.cf present)
 * Cloudflare's header is trusted as before.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Hono } from "hono";
import { clientIp, trustedClientIp } from "../src/middleware/rate-limit.js";
import { resetEnv } from "../src/config/env.js";

process.env.JWT_SECRET ??= "x".repeat(40);
const app = new Hono();
app.get("/ip", (c) => c.json({ client: clientIp(c), trusted: trustedClientIp(c) }));

/** A request; `socket` plays @hono/node-server's c.env.incoming, `cf` the Worker's request.cf. */
async function ip(headers: Record<string, string>, opts: { socket?: string; cf?: boolean } = {}) {
  const req = new Request("http://api.test/ip", { headers });
  if (opts.cf) Object.defineProperty(req, "cf", { value: { country: "US" } });
  const env = opts.socket ? { incoming: { socket: { remoteAddress: opts.socket } } } : undefined;
  return (await app.fetch(req, env)).json() as Promise<{ client: string; trusted: string }>;
}

const setProxy = (on: boolean) => {
  if (on) process.env.TRUST_PROXY = "true";
  else delete process.env.TRUST_PROXY;
  resetEnv();
};
beforeEach(() => setProxy(true));
afterAll(() => setProxy(false));

describe("TRUST_PROXY on the Node runtime", () => {
  it("takes the last X-Forwarded-For entry, the address the proxy saw", async () => {
    expect(await ip({ "x-forwarded-for": "203.0.113.9" }, { socket: "172.18.0.2" })).toEqual({ client: "203.0.113.9", trusted: "203.0.113.9" });
    // A client that sends its own X-Forwarded-For only adds entries before the proxy's.
    expect(await ip({ "x-forwarded-for": "1.2.3.4, 5.6.7.8 , 203.0.113.9" }, { socket: "172.18.0.2" })).toEqual({ client: "203.0.113.9", trusted: "203.0.113.9" });
    expect(await ip({ "x-forwarded-for": "::ffff:198.51.100.4" })).toEqual({ client: "198.51.100.4", trusted: "198.51.100.4" });
  });

  it("ignores a client-sent CF-Connecting-IP entirely", async () => {
    expect(await ip({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "203.0.113.9" }, { socket: "172.18.0.2" })).toEqual({ client: "203.0.113.9", trusted: "203.0.113.9" });
    // Without the proxy's header (a call from inside the network): the socket, never the spoofable header.
    expect(await ip({ "cf-connecting-ip": "1.1.1.1" }, { socket: "::ffff:172.18.0.5" })).toEqual({ client: "172.18.0.5", trusted: "172.18.0.5" });
    expect(await ip({ "cf-connecting-ip": "1.1.1.1" })).toEqual({ client: "unknown", trusted: "unknown" });
  });

  it("without TRUST_PROXY the checks that matter use the socket, not the headers", async () => {
    setProxy(false);
    expect((await ip({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" }, { socket: "203.0.113.20" })).trusted).toBe("203.0.113.20");
    expect((await ip({ "cf-connecting-ip": "1.1.1.1" })).trusted).toBe("unknown");
  });

  it("on the Worker (request.cf present) Cloudflare's CF-Connecting-IP is used, whatever TRUST_PROXY says", async () => {
    expect(await ip({ "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "9.9.9.9, 8.8.8.8" }, { cf: true })).toEqual({ client: "198.51.100.7", trusted: "198.51.100.7" });
    setProxy(false);
    expect(await ip({ "cf-connecting-ip": "198.51.100.7" }, { cf: true })).toEqual({ client: "198.51.100.7", trusted: "198.51.100.7" });
  });
});
