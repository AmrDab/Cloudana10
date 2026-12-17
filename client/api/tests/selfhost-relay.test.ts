/**
 * Self-hosted API (Node runtime, RELAY_INTERNAL_URL): the relay is reached over HTTP with the same paths and x-relay-*
 * headers as the Durable Object binding, plus X-Internal-Key.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { relayFromBinding, relayOverHttp } from "../src/lib/relay.js";

const NODE = "0x" + "ab".repeat(20);
let close: (() => void) | null = null;
afterEach(() => close?.());

describe("relayOverHttp", () => {
  it("sends the binding's request to {RELAY_INTERNAL_URL}{path} with x-relay-node and X-Internal-Key", async () => {
    const key = randomBytes(32).toString("hex");
    const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders }> = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      if (req.headers["x-internal-key"] !== key) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"online":true}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    const relay = relayOverHttp(base, key);
    const res = await relay(NODE, "/proxy", { method: "POST", headers: { "x-relay-port": "8080", "x-relay-path": "/health" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ online: true });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/proxy",
      headers: expect.objectContaining({ "x-relay-node": NODE, "x-relay-port": "8080", "x-relay-path": "/health", "x-internal-key": key }),
    });
    expect((await relay(NODE, "/status")).status).toBe(200);
    expect(seen[1]).toMatchObject({ method: "GET", url: "/status" });
    // A wrong key is the relay's 401, passed through.
    expect((await relayOverHttp(base, "wrong-" + key)(NODE, "/kick", { method: "POST" })).status).toBe(401);
  });

  it("never follows a redirect, so the key never reaches another host", async () => {
    const key = randomBytes(32).toString("hex");
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      seen.push(req.url);
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    const res = await relayOverHttp(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, key)(NODE, "/status");
    expect(res.status).toBe(302);
    expect(seen).toEqual(["/status"]);
  });

  it("matches what the Durable Object binding receives (path, method, headers), plus the key", async () => {
    const viaBinding: Request[] = [];
    const ns = {
      idFromName: (n: string) => n,
      get: () => ({ fetch: async (url: string, init: RequestInit) => (viaBinding.push(new Request(url, init)), new Response("ok")) }),
    } as unknown as DurableObjectNamespace;
    const viaHttp: Request[] = [];
    const fake = (async (url: string, init: RequestInit) => (viaHttp.push(new Request(url, init)), new Response("ok"))) as typeof fetch;
    const init = { method: "POST", headers: { "x-relay-port": "22" } };
    await relayFromBinding(ns)(NODE, "/kick", init);
    await relayOverHttp("http://relay:8788", "k".repeat(32), fake)(NODE, "/kick", init);
    const [b, h] = [viaBinding[0], viaHttp[0]];
    expect(new URL(h.url).pathname).toBe(new URL(b.url).pathname);
    expect(h.url).toBe("http://relay:8788/kick");
    expect(h.method).toBe(b.method);
    for (const [k, v] of b.headers) expect(h.headers.get(k)).toBe(v);
    expect(h.headers.get("x-internal-key")).toBe("k".repeat(32));
    expect(b.headers.get("x-internal-key")).toBeNull();
  });
});
