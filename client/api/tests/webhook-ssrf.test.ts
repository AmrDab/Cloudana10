/**
 * Spend webhooks on the Node runtime (lib/public-https.ts): deliveries reach public addresses only. Every resolved
 * address is checked inside the connection's own lookup, so the connect uses the address that passed (no DNS rebinding);
 * IP literals and single-label names are refused before any lookup; redirects are never followed.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { BlockedDestination, blockedAddress, destinationProblem, guardedLookup, publicHttpsTransport, type Resolver } from "../src/lib/public-https.js";
import { sendTestEvent, setWebhook, setWebhookTransport } from "../src/services/webhooks.service.js";

const fixed = (...addresses: string[]): Resolver => (_host, cb) => cb(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));

describe("blockedAddress", () => {
  it("refuses loopback, private, link-local, CGNAT, unspecified, multicast and reserved addresses", () => {
    for (const ip of [
      "127.0.0.1", "127.255.0.9", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
      "100.127.255.254", "0.0.0.0", "0.1.2.3", "224.0.0.1", "239.255.255.250", "255.255.255.255", "240.0.0.1", "192.0.0.8", "198.18.0.1", "198.19.255.1", "::ffff:192.0.0.8", "::ffff:c612:1",
      "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "febf::1", "ff02::1", "fec0::1",
      "::ffff:127.0.0.1", "::ffff:10.1.2.3", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b::192.168.0.1",
      // Special-purpose v6 that can tunnel to an IPv4 or is not global unicast: NAT64 (both prefixes), 6to4, Teredo and
      // the rest of 2001::/23, documentation, ORCHID, the IPv4-compatible block and the discard prefix.
      "64:ff9b::808:808", "64:ff9b:1::a00:1", "2002:7f00:1::1", "2002:c0a8:101::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1", "2001:10::1", "2001:1ff::1", "2001:db8::1", "3fff::1", "::808:808", "100::1", "4000::1",
      "not-an-ip", "",
    ]) expect(blockedAddress(ip), ip).toBe(true);
  });

  it("lets public addresses through", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "172.15.255.255", "100.63.255.255", "100.128.0.1", "169.255.0.1", "11.0.0.1", "198.20.0.1", "192.0.1.1",
      "2606:4700::6810:84e5", "2001:4860:4860::8888", "::ffff:93.184.216.34", "2001:200::1", "2a00:1450:4001::200e", "2400:cb00::1"]) expect(blockedAddress(ip), ip).toBe(false);
  });
});

describe("destinationProblem", () => {
  it("refuses IP literals, single-label names and non-https before any lookup", () => {
    expect(destinationProblem(new URL("https://127.0.0.1/x"))).toMatch(/non-public/);
    expect(destinationProblem(new URL("https://[::1]/x"))).toMatch(/non-public/);
    expect(destinationProblem(new URL("https://93.184.216.34/x"))).toMatch(/IP address/);
    expect(destinationProblem(new URL("https://intranet/x"))).toMatch(/single-label/);
    expect(destinationProblem(new URL("https://relay./x"))).toMatch(/single-label/);
    expect(destinationProblem(new URL("http://hooks.example.com/x"))).toMatch(/https/);
    expect(destinationProblem(new URL("https://hooks.example.com/x"))).toBeNull();
  });
});

describe("guardedLookup", () => {
  const run = (resolver: Resolver, opts: { all?: boolean; family?: number } = {}) =>
    new Promise<{ err: Error | null; address: unknown; family?: number }>((done) =>
      guardedLookup(resolver)("hooks.example.com", opts, (err, address, family) => done({ err, address, family })),
    );

  it("hands the connection the public address it checked, in both lookup forms", async () => {
    expect(await run(fixed("93.184.216.34"))).toEqual({ err: null, address: "93.184.216.34", family: 4 });
    expect((await run(fixed("93.184.216.34", "2606:4700::1"), { all: true })).address).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700::1", family: 6 },
    ]);
    expect(await run(fixed("93.184.216.34", "2606:4700::1"), { family: 6 })).toEqual({ err: null, address: "2606:4700::1", family: 6 });
  });

  it("refuses a name that resolves to any non-public address", async () => {
    for (const r of [fixed("127.0.0.1"), fixed("10.0.0.5"), fixed("93.184.216.34", "169.254.169.254"), fixed("::ffff:192.168.0.10")]) {
      const { err } = await run(r, { all: true });
      expect(err).toBeInstanceOf(BlockedDestination);
    }
    expect((await run(fixed())).err?.message).toMatch(/no address/);
  });

  it("checks each lookup on its own: a rebinding answer on the connect is refused", async () => {
    let calls = 0;
    const rebinding: Resolver = (_h, cb) => cb(null, [{ address: ++calls === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }]);
    const lookup = guardedLookup(rebinding);
    const once = () => new Promise<Error | null>((done) => lookup("hooks.example.com", {}, (err) => done(err)));
    expect(await once()).toBeNull();
    expect(await once()).toBeInstanceOf(BlockedDestination);
  });
});

describe("publicHttpsTransport", () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
    setWebhookTransport(null);
    vi.unstubAllGlobals();
  });

  it("never opens a connection to a refused destination", async () => {
    let connections = 0;
    server = createServer((s) => {
      connections++;
      s.destroy();
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const send = publicHttpsTransport(fixed("127.0.0.1"));
    const init = { headers: {}, body: "{}", signal: AbortSignal.timeout(2000) };
    await expect(send(`https://hooks.example.com:${port}/x`, init)).rejects.toBeInstanceOf(BlockedDestination);
    await expect(send(`https://127.0.0.1:${port}/x`, init)).rejects.toBeInstanceOf(BlockedDestination);
    await expect(send(`https://localhost:${port}/x`, init)).rejects.toBeInstanceOf(BlockedDestination);
    expect(connections).toBe(0);
  });

  it("a webhook whose name resolves to a private address is not delivered (Node transport installed)", async () => {
    await setupV1Db({ DEV_MODE: "true" });
    const owner = "0x" + "e7".repeat(20);
    expect((await setWebhook(owner, "https://hooks.example.com/hook"))?.secret).toBeTruthy();
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    setWebhookTransport(publicHttpsTransport(fixed("10.0.0.7")));
    expect(await sendTestEvent(owner)).toEqual({ ok: false, error: "the URL does not resolve to a public address" });
    expect(fetchSpy).not.toHaveBeenCalled();
    // Without a transport (the Worker), delivery is fetch with redirects not followed, as before.
    setWebhookTransport(null);
    expect(await sendTestEvent(owner)).toMatchObject({ ok: true, status: 200 });
    expect((fetchSpy.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: "manual" });
  });
});

beforeAll(() => {
  process.env.JWT_SECRET ??= "x".repeat(40);
});
