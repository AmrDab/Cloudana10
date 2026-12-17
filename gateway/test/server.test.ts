// The Node gateway (src/server.ts): handle() behind node:http, against a fake API and a fake relay (its internal
// surface as relay/src/server.ts serves it). HTTP proxying, encoded bodies untouched, x-forwarded-* trust, the route
// and static caches, WebSocket/SSH upgrade passthrough, the per-key rate limit.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { ipv6Bytes, isPrivateAddress, publicOnlyLookup, rawFetch } from "../../shared/node-http.js";
import { startGateway, MemoryCache, MemoryRateLimiter, KEY_LIMIT, type Gateway, type GatewayOptions } from "../src/server.js";

const DOMAIN = "cloudana.run";
const KEY = randomBytes(16).toString("hex");
const NODE = "0x" + "ef".repeat(20);
const SITE = "11111111-1111-4111-8111-111111111111";
const CT = "22222222-2222-4222-8222-222222222222";
const EP = "33333333-3333-4333-8333-333333333333";
const WS_ID = "44444444-4444-4444-8444-444444444444";
const OFF = "55555555-5555-4555-8555-555555555555";
const LEG = "77777777-7777-4777-8777-777777777777";
const LEG_API = "88888888-8888-4888-8888-888888888888";
const TOKEN = "cld_sk_" + randomBytes(24).toString("hex");
const EP_KEY = "cld_ek_" + randomBytes(24).toString("hex");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const routes: Record<string, unknown> = {
  [SITE]: { state: "running", kind: "static", relayed: true, targets: [{ node: NODE, dep: SITE }], endpoint: null },
  [CT]: { state: "running", kind: "container", relayed: true, streams: true, targets: [{ node: NODE, dep: CT }], endpoint: null },
  [OFF]: { state: "running", kind: "container", relayed: true, streams: true, targets: [{ node: NODE, dep: "offline" }], endpoint: null },
  [LEG]: { state: "running", kind: "static", relayed: false, endpoint: "http://intranet:8080/" },
  [EP]: { state: "running", kind: "endpoint", relayed: true, auth: "key", keys: [sha(EP_KEY)], targets: [{ node: NODE, dep: EP }], endpoint: null },
};

// ── Fake API ────────────────────────────────────────────────────────────────────────────────────────────────
const apiCalls: { path: string; headers: http.IncomingHttpHeaders }[] = [];
const api = http.createServer((req, res) => {
  apiCalls.push({ path: req.url ?? "", headers: req.headers });
  const m = /^\/v1\/deployments\/([^/]+)\/(route|ssh)$/.exec(req.url ?? "");
  if (req.headers["x-internal-key"] !== KEY || !m) return void res.writeHead(401).end();
  if (m[2] === "ssh") {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthorized", message: "no" } }));
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success", target: { node: NODE, dep: m[1] } }));
  }
  const r = routes[m[1]];
  if (!r) return void res.writeHead(404).end("{}");
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r));
});

// ── Fake relay (internal surface) ───────────────────────────────────────────────────────────────────────────
const relayCalls: { path: string; headers: http.IncomingHttpHeaders }[] = [];
const held: (() => void)[] = [];
const GZ = gzipSync(Buffer.from("compressed by the app ".repeat(50)));
const relay = http.createServer((req, res) => {
  relayCalls.push({ path: req.url ?? "", headers: req.headers });
  if (req.headers["x-internal-key"] !== KEY) return void res.writeHead(401).end();
  const path = String(req.headers["x-relay-path"]);
  if (path === "/hold") {
    // First bytes now, the rest only once the test releases it: a buffering gateway would send nothing until then.
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("first;");
    held.push(() => res.end("last"));
    return;
  }
  if (path === "/gz") return void res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(GZ.length) }).end(GZ);
  const body = `relayed ${req.method} ${path}`;
  res.writeHead(200, { "content-type": "text/plain", "content-length": String(Buffer.byteLength(body)), "set-cookie": "a=1; Domain=cloudana.run" }).end(body);
});
const relayWss = new WebSocketServer({ noServer: true, handleProtocols: (ps) => (ps.has("cloudana-tcp.v1") ? "cloudana-tcp.v1" : ps.has("chat.v1") ? "chat.v1" : false) });
relay.on("upgrade", (req, socket, head) => {
  relayCalls.push({ path: req.url ?? "", headers: req.headers });
  if (req.headers["x-internal-key"] !== KEY) return void socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
  if (req.headers["x-relay-dep"] === "offline") {
    return void socket.end('HTTP/1.1 503 Service Unavailable\r\nx-relay-error: offline\r\ncontent-type: application/json\r\ncontent-length: 19\r\n\r\n{"error":"offline"}');
  }
  relayWss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (d, bin) => ws.send(d, { binary: bin })));
});

let apiUrl = "";
let relayUrl = "";
beforeAll(async () => {
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
});
afterAll(() => {
  api.close();
  relay.close();
});

const gateways: Gateway[] = [];
afterEach(async () => {
  for (const g of gateways.splice(0)) await g.close();
  apiCalls.length = 0;
  relayCalls.length = 0;
});

async function start(over: Partial<GatewayOptions> = {}) {
  const g = await startGateway({
    env: { API_URL: apiUrl, SITES_DOMAIN: DOMAIN, INTERNAL_API_KEY: KEY },
    relayInternalUrl: relayUrl,
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    ...over,
  });
  gateways.push(g);
  return g;
}

/** A visitor request with its own Host header; the body comes back raw (never decoded). */
function visit(g: Gateway, id: string, path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: g.port, path, method, headers: { host: `${id}.${DOMAIN}`, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A visitor WebSocket; resolves open (with messages collected from the start) or the refusal status. */
function wsVisit(g: Gateway, id: string, path: string, protocols: string[] = [], headers: Record<string, string> = {}) {
  return new Promise<{ ws: WebSocket; got: string[] } | { status: number }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${g.port}${path}`, protocols, { headers: { host: `${id}.${DOMAIN}`, ...headers } });
    const got: string[] = [];
    ws.on("message", (d) => got.push(d.toString()));
    ws.once("open", () => resolve({ ws, got }));
    ws.once("unexpected-response", (_q, res) => {
      resolve({ status: res.statusCode ?? 0 });
      res.resume();
    });
    ws.once("error", () => {});
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("HTTP through the Node gateway", () => {
  it("proxies a relayed site through the relay's /proxy with the internal key and the node", async () => {
    const g = await start();
    const res = await visit(g, SITE, "/index.html?x=1");
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("relayed GET /index.html?x=1");
    expect(res.headers["content-security-policy"]).toBe("sandbox allow-scripts allow-forms allow-popups");
    expect(res.headers["set-cookie"]).toBeUndefined(); // static sites stay cookie-less
    const call = relayCalls.find((c) => c.path === "/proxy")!;
    expect([call.headers["x-internal-key"], call.headers["x-relay-node"], call.headers["x-relay-dep"], call.headers["x-relay-class"]]).toEqual([KEY, NODE, SITE, "site"]);
    expect(apiCalls[0].headers["x-internal-key"]).toBe(KEY);
  });

  it("passes an app's gzip body through byte for byte (no decoding on the way)", async () => {
    const g = await start();
    const res = await visit(g, CT, "/gz");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body.equals(GZ)).toBe(true);
  });

  it("containers on the content domain keep host-only cookies and get POST bodies", async () => {
    const g = await start();
    const res = await visit(g, CT, "/form", { "content-type": "text/plain" }, "POST");
    expect(res.body.toString()).toBe("relayed POST /form");
    expect(res.headers["set-cookie"]).toEqual(["a=1"]);
  });

  it("trusts x-forwarded-proto only from a trusted proxy", async () => {
    const trusting = await start();
    await visit(trusting, CT, "/a", { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" });
    let call = relayCalls.find((c) => c.headers["x-relay-path"] === "/a")!;
    expect(call.headers["x-forwarded-proto"]).toBe("https");
    expect(call.headers["x-forwarded-for"]).toBe("203.0.113.9");
    const strict = await start({ trustedProxies: [] });
    await visit(strict, CT, "/b", { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" });
    call = relayCalls.find((c) => c.headers["x-relay-path"] === "/b")!;
    expect(call.headers["x-forwarded-proto"]).toBe("http");
    expect(call.headers["x-forwarded-for"]).toBeUndefined();
  });

  it("unknown deployments get the branded 404; /health answers off the sites domain", async () => {
    const g = await start();
    expect((await visit(g, "99999999-9999-4999-8999-999999999999", "/")).status).toBe(404);
    const h = await fetch(`http://127.0.0.1:${g.port}/health`);
    expect([h.status, await h.text()]).toEqual([200, "ok"]);
  });
});

describe("caches", () => {
  it("the route lookup is cached 5 s while running", async () => {
    let now = 1_000_000;
    const g = await start({ now: () => now });
    await visit(g, CT, "/1");
    await visit(g, CT, "/2");
    expect(apiCalls.filter((c) => c.path.endsWith("/route"))).toHaveLength(1);
    now += 6_000;
    await visit(g, CT, "/3");
    expect(apiCalls.filter((c) => c.path.endsWith("/route"))).toHaveLength(2);
  });

  it("a static site's 200 is served from the cache the second time", async () => {
    const g = await start();
    const first = await visit(g, SITE, "/page");
    expect(first.headers["x-cloudana-cache"]).toBe("miss");
    for (let i = 0; i < 50 && g.cache.count < 2; i++) await sleep(10); // the put runs off the request path
    const second = await visit(g, SITE, "/page");
    expect(second.headers["x-cloudana-cache"]).toBe("hit");
    expect(second.body.toString()).toBe("relayed GET /page");
    expect(relayCalls.filter((c) => c.path === "/proxy")).toHaveLength(1);
  });

  it("MemoryCache: max-age expiry, no max-age not stored, LRU size cap, oversize skipped", async () => {
    let now = 0;
    const c = new MemoryCache(1000, () => now);
    const res = (body: string, cc = "public, max-age=5") => new Response(body, { headers: { "cache-control": cc } });
    await c.put("https://x/a", res("a".repeat(300)));
    expect(await (await c.match("https://x/a"))!.text()).toBe("a".repeat(300));
    await c.put("https://x/none", res("n", "no-store"));
    expect(await c.match("https://x/none")).toBeUndefined();
    now = 5_000;
    expect(await c.match("https://x/a")).toBeUndefined();
    now = 0;
    await c.put("https://x/1", res("1".repeat(300)));
    await c.put("https://x/2", res("2".repeat(300)));
    await c.match("https://x/1"); // 1 is now more recent than 2
    await c.put("https://x/3", res("3".repeat(300)));
    expect(await c.match("https://x/2")).toBeUndefined();
    expect(await c.match("https://x/1")).toBeDefined();
    expect(c.size).toBeLessThanOrEqual(1000);
    await c.put("https://x/big", res("b".repeat(2000)));
    expect(await c.match("https://x/big")).toBeUndefined();
  });
});

describe("upgrades", () => {
  it("SSH: the API checks the bearer token; the visitor's socket is spliced to the relay's raw stream", async () => {
    const g = await start();
    const r = await wsVisit(g, WS_ID, "/_cld/ssh", [`bearer.${TOKEN}`, "cloudana-tcp.v1"]);
    if (!("ws" in r)) throw new Error(`refused ${r.status}`);
    expect(r.ws.protocol).toBe("cloudana-tcp.v1");
    r.ws.send(Buffer.from("SSH-2.0-test\r\n"));
    for (let i = 0; i < 100 && !r.got.length; i++) await sleep(10);
    expect(r.got).toEqual(["SSH-2.0-test\r\n"]);
    const ssh = apiCalls.find((c) => c.path.endsWith("/ssh"))!;
    expect([ssh.headers.authorization, ssh.headers["x-internal-key"]]).toEqual([`Bearer ${TOKEN}`, KEY]);
    const st = relayCalls.find((c) => c.path === "/stream")!;
    expect([st.headers["x-relay-node"], st.headers["x-relay-dep"], st.headers["x-relay-port"], st.headers["x-relay-mode"]]).toEqual([NODE, WS_ID, "ssh", "raw"]);
    // The credential never travels on to the relay.
    expect(st.headers.authorization).toBeUndefined();
    expect(String(st.headers["sec-websocket-protocol"])).not.toContain("bearer");
    r.ws.close();
  });

  it("SSH without a token is 401 and never reaches the relay", async () => {
    const g = await start();
    expect(await wsVisit(g, WS_ID, "/_cld/ssh", ["cloudana-tcp.v1"])).toEqual({ status: 401 });
    expect(relayCalls).toHaveLength(0);
  });

  it("WebSocket passthrough to a relayed container (mode ws, the visitor's path and host)", async () => {
    const g = await start();
    const r = await wsVisit(g, CT, "/socket?room=1", ["chat.v1"]);
    if (!("ws" in r)) throw new Error(`refused ${r.status}`);
    expect(r.ws.protocol).toBe("chat.v1");
    r.ws.send("hello");
    for (let i = 0; i < 100 && !r.got.length; i++) await sleep(10);
    expect(r.got).toEqual(["hello"]);
    const st = relayCalls.find((c) => c.path === "/stream")!;
    expect([st.headers["x-relay-mode"], st.headers["x-relay-port"], st.headers["x-relay-path"], st.headers["x-forwarded-host"]]).toEqual(["ws", "web", "/socket?room=1", `${CT}.${DOMAIN}`]);
    r.ws.close();
  });

  it("a relay error on the stream becomes the gateway's error page status", async () => {
    const g = await start();
    expect(await wsVisit(g, OFF, "/socket")).toEqual({ status: 503 });
  });
});

describe("endpoint key rate limit", () => {
  it("MemoryRateLimiter: 600 per key per minute, then refused until the next window", async () => {
    let now = 0;
    const l = new MemoryRateLimiter(KEY_LIMIT.limit, KEY_LIMIT.periodSec, () => now);
    for (let i = 0; i < 600; i++) expect((await l.limit({ key: "k" })).success).toBe(true);
    expect((await l.limit({ key: "k" })).success).toBe(false);
    expect((await l.limit({ key: "other" })).success).toBe(true);
    now = 60_000;
    expect((await l.limit({ key: "k" })).success).toBe(true);
  });

  it("the server answers 429 once a key passes its limit", async () => {
    const g = await start({ keyLimit: new MemoryRateLimiter(2, 60) });
    const auth = { authorization: `Bearer ${EP_KEY}` };
    expect((await visit(g, EP, "/v1/x", auth)).status).toBe(200);
    expect((await visit(g, EP, "/v1/x", auth)).status).toBe(200);
    expect((await visit(g, EP, "/v1/x", auth)).status).toBe(429);
    expect((await visit(g, EP, "/v1/x")).status).toBe(401);
  });
});

describe("review fixes", () => {
  it("an Upgrade the gateway does not splice is answered as a streamed response, not buffered whole", async () => {
    const g = await start();
    const got = await new Promise<{ status: number; first: string; all: Promise<string> }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: g.port, path: "/hold", headers: { host: `${CT}.${DOMAIN}`, connection: "Upgrade", upgrade: "h2c" } });
      req.on("response", (res) => {
        let all = "";
        const done = new Promise<string>((r) => res.on("end", () => r(all)));
        res.once("data", (c: Buffer) => {
          all += c.toString();
          res.on("data", (d: Buffer) => (all += d.toString()));
          resolve({ status: res.statusCode ?? 0, first: c.toString(), all: done });
        });
      });
      req.on("upgrade", () => reject(new Error("unexpected 101")));
      req.on("error", reject);
      req.end();
    });
    expect(got.status).toBe(200);
    expect(got.first).toContain("first;"); // arrived while the relay still holds the rest
    for (const release of held.splice(0)) release();
    expect(await got.all).toBe("first;last");
  });

  it("a WebSocket upgrade with a bad key or version is 400 before the API or the relay is asked", async () => {
    const g = await start();
    const send = (key: string, version: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1", port: g.port, path: "/_cld/ssh",
          headers: { host: `${WS_ID}.${DOMAIN}`, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": version, authorization: `Bearer ${TOKEN}` },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("upgrade", (_r, sock) => {
          sock.destroy();
          resolve(101);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await send("short", "13")).toBe(400);
    expect(await send(randomBytes(16).toString("base64"), "12")).toBe(400);
    expect(apiCalls).toHaveLength(0);
    expect(relayCalls).toHaveLength(0);
  });

  it("isPrivateAddress: loopback, private, link-local, CGNAT, unspecified and mapped forms are refused", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.255", "0.0.0.0", "224.0.0.1", "::", "::1", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::1]"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "172.32.0.1", "100.128.0.1", "8.8.8.8", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("isPrivateAddress (IPv6): only global unicast 2000::/3 minus the special ranges; mapped IPv4 judged by its IPv4", () => {
    const refused = {
      "unspecified": "::", "loopback": "::1", "IPv4-compatible dotted": "::1.2.3.4", "IPv4-compatible hex": "::a00:1",
      "mapped private dotted": "::ffff:10.0.0.1", "mapped loopback hex": "::ffff:7f00:1", "NAT64": "64:ff9b::808:808",
      "NAT64 dotted": "64:ff9b::8.8.8.8", "local NAT64": "64:ff9b:1::1", "6to4": "2002:c000:204::1", "Teredo": "2001::1",
      "Teredo full": "2001:0:4136:e378:8000:63bf:3fff:fdd2", "IETF special": "2001:1::1", "documentation": "2001:db8::1",
      "documentation 3fff": "3fff::1", "ULA": "fd12:3456::1", "ULA fc": "fc00::1", "link-local": "fe80::1",
      "multicast": "ff02::1", "bracketed loopback": "[::1]", "zone id": "fe80::1%eth0", "garbage": "not-an-ip",
    };
    for (const [what, ip] of Object.entries(refused)) expect(isPrivateAddress(ip), what).toBe(true);
    for (const ip of ["2606:4700::1111", "2a00:1450:4001::1", "2001:4860:4860::8888", "2c0f:fb50::1", "::ffff:8.8.8.8", "::ffff:808:808"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("ipv6Bytes expands :: and dotted tails", () => {
    expect([...ipv6Bytes("::1")!]).toEqual([...Array(15).fill(0), 1]);
    expect([...ipv6Bytes("::ffff:1.2.3.4")!].slice(10)).toEqual([0xff, 0xff, 1, 2, 3, 4]);
    expect([...ipv6Bytes("2001:db8::")!].slice(0, 4)).toEqual([0x20, 0x01, 0x0d, 0xb8]);
    expect(ipv6Bytes("1.2.3.4")).toBeNull();
  });

  it("publicOnlyLookup refuses a name that resolves to any non-public address", async () => {
    const resolveWith = (addrs: string[]) =>
      new Promise<unknown>((ok) =>
        publicOnlyLookup((_h, _o, cb) => cb(null, addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))))("x.example", {}, (err: unknown, address?: unknown) => ok(err ?? address)),
      );
    expect(await resolveWith(["93.184.216.34"])).toBe("93.184.216.34");
    expect(String(await resolveWith(["127.0.0.1"]))).toContain("public");
    expect(String(await resolveWith(["93.184.216.34", "10.0.0.1"]))).toContain("public");
  });

  it("rawFetch publicOnly never connects to loopback, mapped loopback or single-label hosts", async () => {
    let hits = 0;
    const local = http.createServer((_q, r) => {
      hits++;
      r.end("x");
    });
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    const port = (local.address() as AddressInfo).port;
    for (const url of [`http://127.0.0.1:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://intranet:${port}/`, `http://localhost.:${port}/`]) {
      await expect(rawFetch(url, { publicOnly: true }), url).rejects.toThrow();
    }
    expect((await rawFetch(`http://127.0.0.1:${port}/`)).status).toBe(200); // internal calls are not guarded
    expect(hits).toBe(1);
    local.close();
  });

  it("a legacy route on the API's own origin is refused (502), never fetched", async () => {
    const before = apiCalls.length;
    routes[LEG_API] = { state: "running", kind: "static", relayed: false, endpoint: `${apiUrl}/v1/deployments/${CT}/route` };
    const g = await start();
    const res = await visit(g, LEG_API, "/");
    expect(res.status).toBe(502);
    expect(apiCalls.slice(before).map((c) => c.path)).toEqual([`/v1/deployments/${LEG_API}/route`]);
  });

  it("a legacy route naming an internal host is refused (503 page), never fetched", async () => {
    const g = await start();
    const res = await visit(g, LEG, "/");
    expect(res.status).toBe(503);
    expect(res.body.toString()).toContain("did not answer");
  });
});
