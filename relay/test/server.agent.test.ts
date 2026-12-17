// The Node relay (src/server.ts) with the REAL agent RelayClient (node-agent/src/relay.ts) connected by a real ticket,
// and real apps on 127.0.0.1: what node-agent/src/relay.e2e.selftest.ts proves for the hub alone, here through the
// server's HTTP surface (/proxy, /stream, /status, /kick) as the gateway and the API call it.
// Not type-checked by tsc (tsconfig.json excludes it): the agent's sources import with ".ts" extensions and pull in
// agent-only modules; vitest runs it as-is. The agent client imports only Node builtins and ../shared, so no
// node-agent install is needed.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { issueTicket } from "../../shared/relay-ticket.js";
import { WINDOW_BYTES } from "../../shared/relay-protocol.js";
import { startRelayServer, type RelayServer } from "../src/server.js";
import { RelayClient } from "../../node-agent/src/relay.ts";
import { startGateway } from "../../gateway/src/server.ts";

const SECRET = randomBytes(24).toString("hex");
const KEY = randomBytes(16).toString("hex");
const NODE = "0x" + "cd".repeat(20);
const sha = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let relay: RelayServer;
let client: RelayClient;
let app: http.Server;
let echo: net.Server;
let wsApp: WebSocketServer;
let appPort = 0;
let echoPort = 0;
let wsAppPort = 0;
let tickets = 0;
let lastHeaders: http.IncomingHttpHeaders = {};
let sseAborted = false;
let wsAppHost = "";
let flood: WebSocketServer;
let floodPort = 0;
let floodSent = 0;
let floodClosed = false;
const FLOOD_CAP = 64 * 1024 * 1024;

beforeAll(async () => {
  app = http.createServer((req, res) => {
    lastHeaders = req.headers;
    if (req.url === "/hello") return void res.writeHead(200, { "content-type": "text/plain" }).end("hello from the node");
    if (req.url === "/echo" && req.method === "POST") {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        const body = Buffer.concat(parts);
        res.writeHead(200, { "x-upload-sha": sha(body), "x-upload-len": String(body.length) }).end(Buffer.alloc(3 * 1024 * 1024, 7));
      });
      return;
    }
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let n = 0;
      const t = setInterval(() => {
        res.write(`data: ${++n}\n\n`);
        if (n === 30) {
          clearInterval(t);
          res.end();
        }
      }, 20);
      res.on("close", () => {
        if (!res.writableEnded) sseAborted = true;
        clearInterval(t);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  appPort = (app.address() as AddressInfo).port;

  echo = net.createServer({ allowHalfOpen: true }, (sock) => sock.pipe(sock));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  echoPort = (echo.address() as AddressInfo).port;

  wsApp = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: (ps) => (ps.has("chat.v1") ? "chat.v1" : false) });
  await new Promise<void>((r) => wsApp.once("listening", () => r()));
  wsAppPort = (wsApp.address() as AddressInfo).port;
  wsApp.on("connection", (ws, req) => {
    wsAppHost = req.headers.host ?? "";
    ws.send("welcome");
    ws.on("message", (d, bin) => ws.send(d, { binary: bin }));
  });

  // A WebSocket app that sends as fast as its socket takes it, until closed (or FLOOD_CAP).
  flood = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => flood.once("listening", () => r()));
  floodPort = (flood.address() as AddressInfo).port;
  flood.on("connection", (ws) => {
    const chunk = Buffer.alloc(256 * 1024, 1);
    const pump = () => {
      if (ws.readyState !== ws.OPEN || floodSent >= FLOOD_CAP) return;
      floodSent += chunk.length;
      ws.send(chunk, (err) => (err ? undefined : setImmediate(pump)));
    };
    ws.on("close", () => (floodClosed = true));
    pump();
  });

  relay = await startRelayServer({ ticketSecret: SECRET, internalKey: KEY, dbPath: ":memory:", port: 0, host: "127.0.0.1", log: () => {} });
  client = new RelayClient({
    request: async () => {
      tickets++;
      const t = await issueTicket(SECRET, NODE);
      return { status: "success", ticket: t.ticket, url: `ws://127.0.0.1:${relay.port}/connect`, expiresAt: t.expiresAt };
    },
    announce: async () => {},
    target: (dep: string) => (dep === "dep-1" ? { port: appPort, kind: "container" } : null),
    streamTarget: (dep: string, port: string) => (dep === "dep-1" ? (port === "ssh" ? echoPort : wsAppPort) : dep === "dep-flood" && port === "web" ? floodPort : dep === "dep-2" ? "refused" : null),
    log: () => {},
  });
  await client.start();
  for (let i = 0; i < 100 && relay.connected() === 0; i++) await sleep(20);
});

afterAll(async () => {
  client?.stop();
  await relay?.close();
  app?.close();
  echo?.close();
  wsApp?.close();
  flood?.close();
});

const proxy = (path: string, init: { method?: string; body?: Uint8Array; headers?: Record<string, string>; dep?: string; signal?: AbortSignal } = {}) =>
  fetch(`http://127.0.0.1:${relay.port}/proxy`, {
    method: init.method ?? "GET",
    headers: { "x-internal-key": KEY, "x-relay-node": NODE, "x-relay-dep": init.dep ?? "dep-1", "x-relay-class": "endpoint", "x-relay-path": path, ...init.headers },
    body: init.body,
    signal: init.signal,
  });

const early = new WeakMap<WebSocket, string[]>();

/** A raw or ws byte stream through /stream, as the gateway opens it. */
function openStream(headers: Record<string, string>, protocols: string[] = []): Promise<WebSocket | { status: number; error: string | null }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/stream`, protocols, {
      headers: { "x-internal-key": KEY, "x-relay-node": NODE, "x-relay-dep": "dep-1", ...headers },
    });
    ws.binaryType = "nodebuffer";
    // Messages can arrive in the same chunk as the 101: collect from the start.
    early.set(ws, []);
    ws.on("message", (d) => early.get(ws)?.push(d.toString()));
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_q, res) => {
      resolve({ status: res.statusCode ?? 0, error: (res.headers["x-relay-error"] as string) ?? null });
      res.resume();
    });
    ws.once("error", () => {});
  });
}

describe("real agent ↔ Node relay", () => {
  it("connected with a ticket; status says so", async () => {
    expect(relay.connected()).toBe(1);
    expect(client.mode()).toBe("relay");
    const s = (await (await fetch(`http://127.0.0.1:${relay.port}/status`, { headers: { "x-internal-key": KEY, "x-relay-node": NODE } })).json()) as { connected: boolean };
    expect(s.connected).toBe(true);
  });

  it("GET through /proxy; the public host is the app's Host; the internal key never reaches the app", async () => {
    const res = await proxy("/hello", { headers: { "x-forwarded-host": "abc.cloudana.run" } });
    expect([res.status, await res.text()]).toEqual([200, "hello from the node"]);
    expect(lastHeaders.host).toBe("abc.cloudana.run");
    expect(lastHeaders["x-internal-key"]).toBeUndefined();
    expect(Object.keys(lastHeaders).some((k) => k.startsWith("x-relay-"))).toBe(false);
  });

  it("2 MiB up, 3 MiB down cross the window intact", async () => {
    const up = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < up.length; i++) up[i] = (i * 31) % 251;
    const res = await proxy("/echo", { method: "POST", body: up, headers: { "content-type": "application/octet-stream" } });
    expect(res.headers.get("x-upload-len")).toBe(String(up.length));
    expect(res.headers.get("x-upload-sha")).toBe(sha(up));
    const down = Buffer.from(await res.arrayBuffer());
    expect(down.length).toBe(3 * 1024 * 1024);
    expect(down.every((b) => b === 7)).toBe(true);
  });

  it("SSE streams incrementally; a client that leaves cancels the app's request", async () => {
    const t0 = Date.now();
    const res = await proxy("/sse");
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first.startsWith("data: 1")).toBe(true);
    expect(Date.now() - t0).toBeLessThan(500);
    await reader.cancel();
    for (let i = 0; i < 100 && !sseAborted; i++) await sleep(20);
    expect(sseAborted).toBe(true);
  });

  it("not_serving for a deployment this node does not run", async () => {
    const res = await proxy("/hello", { dep: "someone-else" });
    expect([res.status, res.headers.get("x-relay-error")]).toEqual([502, "not_serving"]);
  });

  it("raw byte stream (SSH) to the echo port: 2 MiB round trip with acks end to end, subprotocol negotiated", async () => {
    const ws = await openStream({ "x-relay-port": "ssh", "x-relay-mode": "raw" }, ["cloudana-tcp.v1"]);
    if (!(ws instanceof WebSocket)) throw new Error(`refused ${JSON.stringify(ws)}`);
    expect(ws.protocol).toBe("cloudana-tcp.v1");
    const sent = randomBytes(2 * 1024 * 1024);
    const got: Buffer[] = [];
    let gotBytes = 0;
    let unacked = 0;
    ws.on("message", (d: Buffer, bin) => {
      if (!bin) return void (unacked -= JSON.parse(d.toString()).n);
      got.push(d);
      gotBytes += d.length;
      ws.send(JSON.stringify({ t: "ack", n: d.length }));
    });
    for (let off = 0; off < sent.length; ) {
      const n = Math.min(64 * 1024, sent.length - off);
      if (unacked + n > WINDOW_BYTES) {
        await sleep(2);
        continue;
      }
      ws.send(sent.subarray(off, off + n));
      unacked += n;
      off += n;
    }
    for (let i = 0; i < 500 && gotBytes < sent.length; i++) await sleep(10);
    expect(gotBytes).toBe(sent.length);
    expect(sha(Buffer.concat(got))).toBe(sha(sent));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.close(1000);
    expect(await closed).toBe(1000);
  });

  it("refused / not_serving byte streams answer with the relay error", async () => {
    expect(await openStream({ "x-relay-dep": "dep-2", "x-relay-port": "ssh", "x-relay-mode": "raw" })).toEqual({ status: 403, error: "refused" });
    expect(await openStream({ "x-relay-dep": "nobody", "x-relay-port": "ssh", "x-relay-mode": "raw" })).toEqual({ status: 502, error: "not_serving" });
  });

  it("WebSocket passthrough (mode ws) to a real WebSocket app", async () => {
    const ws = await openStream({ "x-relay-port": "web", "x-relay-mode": "ws", "x-relay-path": "/socket", "x-forwarded-host": "abc.cloudana.run" }, ["chat.v1"]);
    if (!(ws instanceof WebSocket)) throw new Error(`refused ${JSON.stringify(ws)}`);
    expect(ws.protocol).toBe("chat.v1");
    const got = early.get(ws)!;
    ws.send("hi there");
    for (let i = 0; i < 200 && got.length < 2; i++) await sleep(10);
    expect(got).toEqual(["welcome", "hi there"]);
    expect(wsAppHost).toBe("abc.cloudana.run");
    ws.close();
  });

  it("a visitor that stops reading is cut off (1013) instead of growing the relay's memory", async () => {
    // Raw TCP: do the handshake, then never read again.
    const sock = net.connect(relay.port, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write(
      [
        "GET /stream HTTP/1.1", `Host: 127.0.0.1:${relay.port}`, "Connection: Upgrade", "Upgrade: websocket",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", `x-internal-key: ${KEY}`,
        `x-relay-node: ${NODE}`, "x-relay-dep: dep-flood", "x-relay-port: web", "x-relay-mode: ws", "x-relay-path: /", "", "",
      ].join("\r\n"),
    );
    await new Promise<void>((r) => sock.once("data", () => r()));
    sock.pause();
    for (let i = 0; i < 600 && !floodClosed; i++) await sleep(25);
    expect(floodClosed).toBe(true);
    expect(floodSent).toBeLessThan(FLOOD_CAP);
    sock.destroy();
  });

  it("kick drops the socket; the agent comes back with a fresh ticket", async () => {
    const before = tickets;
    await fetch(`http://127.0.0.1:${relay.port}/kick`, { method: "POST", headers: { "x-internal-key": KEY, "x-relay-node": NODE } });
    for (let i = 0; i < 300 && (tickets === before || relay.connected() === 0); i++) await sleep(25);
    expect(tickets).toBe(before + 1);
    expect(relay.connected()).toBe(1);
    const res = await proxy("/hello");
    expect(await res.text()).toBe("hello from the node");
  });
});

describe("full chain: Node gateway → Node relay → real agent → app", () => {
  const ID = "66666666-6666-4666-8666-666666666666";
  const TOKEN = "cld_sk_" + randomBytes(24).toString("hex");
  let api: http.Server;
  let gw: Awaited<ReturnType<typeof startGateway>>;

  beforeAll(async () => {
    api = http.createServer((req, res) => {
      if (req.headers["x-internal-key"] !== KEY) return void res.writeHead(401).end();
      const json = (b: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (req.url === `/v1/deployments/${ID}/route`) return json({ state: "running", kind: "container", relayed: true, streams: true, targets: [{ node: NODE, dep: "dep-1" }], endpoint: null });
      if (req.url === `/v1/deployments/${ID}/ssh` && req.headers.authorization === `Bearer ${TOKEN}`) return json({ status: "success", target: { node: NODE, dep: "dep-1" } });
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    gw = await startGateway({
      env: { API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, SITES_DOMAIN: "cloudana.run", INTERNAL_API_KEY: KEY },
      relayInternalUrl: `http://127.0.0.1:${relay.port}`,
      port: 0,
      host: "127.0.0.1",
      log: () => {},
    });
  });
  afterAll(async () => {
    await gw?.close();
    api?.close();
  });

  const host = `${ID}.cloudana.run`;

  it("HTTP: a visitor's request reaches the app on the node", async () => {
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: gw.port, path: "/hello", headers: { host } }, (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve(`${res.statusCode} ${b}`));
        })
        .on("error", reject);
    });
    expect(body).toBe("200 hello from the node");
    expect(lastHeaders.host).toBe(host);
    expect(lastHeaders["x-internal-key"]).toBeUndefined();
  });

  const visit = (path: string, protocols: string[]) =>
    new Promise<{ ws: WebSocket; got: Buffer[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gw.port}${path}`, protocols, { headers: { host } });
      const got: Buffer[] = [];
      ws.on("message", (d: Buffer) => got.push(d));
      ws.once("open", () => resolve({ ws, got }));
      ws.once("unexpected-response", (_q, res) => reject(new Error(`refused ${res.statusCode}`)));
      ws.once("error", reject);
    });

  it("WebSocket passthrough to the app's WebSocket", async () => {
    const { ws, got } = await visit("/socket", ["chat.v1"]);
    expect(ws.protocol).toBe("chat.v1");
    ws.send("ping through");
    for (let i = 0; i < 200 && got.length < 2; i++) await sleep(10);
    expect(got.map((b) => b.toString())).toEqual(["welcome", "ping through"]);
    ws.close();
  });

  it("SSH: bearer subprotocol → API check → raw stream to the node's sshd (echo)", async () => {
    const { ws, got } = await visit("/_cld/ssh", [`bearer.${TOKEN}`, "cloudana-tcp.v1"]);
    expect(ws.protocol).toBe("cloudana-tcp.v1");
    ws.send(Buffer.from("SSH-2.0-OpenSSH_9\r\n"));
    for (let i = 0; i < 200 && !got.some((b) => b.length > 0 && b[0] !== 0x7b); i++) await sleep(10);
    const bytes = Buffer.concat(got.filter((b) => b[0] !== 0x7b)); // drop {"t":"ack"} text messages
    expect(bytes.toString()).toBe("SSH-2.0-OpenSSH_9\r\n");
    ws.close();
  });
});
