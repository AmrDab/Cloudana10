// The Node relay (src/server.ts): ticket checks, single-use nonces in SQLite, newest socket wins, the key-protected
// internal surface, ping/pong. A scripted fake node speaks the wire protocol; test/server.agent.test.ts runs the real
// agent client against the same server.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { issueTicket } from "../../shared/relay-ticket.js";
import { encodeData, parseHubMessage } from "../../shared/relay-protocol.js";
import { startRelayServer, NonceStore, type RelayServer, type RelayServerOptions } from "../src/server.js";

const SECRET = randomBytes(24).toString("hex");
const KEY = randomBytes(16).toString("hex");
const NODE = "0x" + "ab".repeat(20);
const quiet = () => {};

const servers: RelayServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(over: Partial<RelayServerOptions> = {}) {
  const s = await startRelayServer({ ticketSecret: SECRET, internalKey: KEY, dbPath: ":memory:", port: 0, host: "127.0.0.1", log: quiet, ...over });
  servers.push(s);
  return s;
}

/** Open a node socket; resolves with the socket once open, or the HTTP status it was refused with. */
function connect(port: number, ticket: string): Promise<{ ws: WebSocket } | { status: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connect?ticket=${encodeURIComponent(ticket)}`);
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      res.resume();
    });
    ws.once("error", () => {});
  });
}

const opened = (r: { ws: WebSocket } | { status: number }) => {
  if (!("ws" in r)) throw new Error(`refused with ${r.status}`);
  return r.ws;
};

const internal = (port: number, path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { "x-relay-node": NODE, ...headers } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("tickets", () => {
  it("accepts a valid ticket and refuses bad, expired, missing and replayed ones", async () => {
    const s = await start();
    const { ticket } = await issueTicket(SECRET, NODE);
    const ws = opened(await connect(s.port, ticket));
    expect(s.connected()).toBe(1);
    ws.close();

    // Replay of the same ticket: single use.
    expect(await connect(s.port, ticket)).toEqual({ status: 401 });
    // Signed with another secret.
    const other = await issueTicket(randomBytes(24).toString("hex"), NODE);
    expect(await connect(s.port, other.ticket)).toEqual({ status: 401 });
    // Expired.
    const old = await issueTicket(SECRET, NODE, Date.now() - 120_000);
    expect(await connect(s.port, old.ticket)).toEqual({ status: 401 });
    // Missing / garbage.
    expect(await connect(s.port, "")).toEqual({ status: 401 });
    expect(await connect(s.port, "a.b.c.d")).toEqual({ status: 401 });
  });

  it("remembers used nonces across a restart (SQLite file)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
    dirs.push(dir);
    const dbPath = join(dir, "relay.sqlite");
    const { ticket } = await issueTicket(SECRET, NODE);
    const first = await start({ dbPath });
    opened(await connect(first.port, ticket)).close();
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const second = await start({ dbPath });
    expect(await connect(second.port, ticket)).toEqual({ status: 401 });
  });

  it("purges nonces once their ticket expired", () => {
    const store = new NonceStore(":memory:");
    expect(store.use("n1", 1_000, 0)).toBe(true);
    expect(store.use("n1", 1_000, 1)).toBe(false);
    store.purge(2_000);
    expect(store.use("n1", 3_000, 2_001)).toBe(true);
    store.close();
  });

  it("a plain GET /connect is 426; /health is public", async () => {
    const s = await start();
    expect((await fetch(`http://127.0.0.1:${s.port}/connect`)).status).toBe(426);
    const h = await fetch(`http://127.0.0.1:${s.port}/health`);
    expect([h.status, await h.text()]).toEqual([200, "ok"]);
  });
});

describe("node sockets", () => {
  it("answers ping with pong", async () => {
    const s = await start();
    const ws = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const got = new Promise<string>((r) => ws.once("message", (d) => r(d.toString())));
    ws.send("ping");
    expect(await got).toBe("pong");
    ws.close();
  });

  it("newest socket wins: the old one is closed with 4000 and requests go to the new one", async () => {
    const s = await start();
    const a = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const aClosed = new Promise<number>((r) => a.once("close", (code) => r(code)));
    await sleep(5);
    const b = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    expect(await aClosed).toBe(4000);
    expect(s.connected()).toBe(1);

    // Fake node on b: answer every req with 200 "from b".
    b.on("message", (d, bin) => {
      if (bin) return;
      const m = parseHubMessage(d.toString());
      if (m?.t === "req") {
        b.send(JSON.stringify({ t: "res", s: m.s, status: 200, h: [["content-type", "text/plain"]] }));
        b.send(encodeData(m.s, new TextEncoder().encode("from b")));
        b.send(JSON.stringify({ t: "end", s: m.s }));
      }
    });
    const res = await internal(s.port, "/proxy", { "x-internal-key": KEY, "x-relay-dep": "dep-1", "x-relay-path": "/" });
    expect([res.status, await res.text()]).toEqual([200, "from b"]);
    const status = (await (await internal(s.port, "/status", { "x-internal-key": KEY })).json()) as { connected: boolean; since: number };
    expect(status.connected).toBe(true);
    expect(typeof status.since).toBe("number");
    b.close();
  });

  it("kick closes the node's socket with 4001; status then says disconnected; proxy says offline", async () => {
    const s = await start();
    const ws = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    const kick = await internal(s.port, "/kick", { "x-internal-key": KEY }, { method: "POST" });
    expect(await kick.json()).toEqual({ ok: true });
    expect(await closed).toBe(4001);
    expect(await (await internal(s.port, "/status", { "x-internal-key": KEY })).json()).toEqual({ connected: false, since: null });
    const res = await internal(s.port, "/proxy", { "x-internal-key": KEY, "x-relay-dep": "dep-1" });
    expect([res.status, res.headers.get("x-relay-error")]).toEqual([503, "offline"]);
  });

  it("drops a node socket that sent nothing for the idle window", async () => {
    const s = await start({ idleMs: 150 });
    const ws = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const closed = new Promise<void>((r) => ws.once("close", () => r()));
    await closed;
    expect(s.connected()).toBe(0);
  });
});

describe("internal surface", () => {
  it("401 without or with a wrong x-internal-key, on every internal route", async () => {
    const s = await start();
    for (const path of ["/proxy", "/status", "/kick", "/stream"]) {
      expect((await internal(s.port, path)).status, path).toBe(401);
      expect((await internal(s.port, path, { "x-internal-key": KEY + "x" })).status, path).toBe(401);
    }
    // The upgrade path too.
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/stream`, { headers: { "x-relay-node": NODE, "x-relay-dep": "d", "x-relay-port": "ssh", "x-relay-mode": "raw" } });
      ws.once("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0));
      ws.once("error", () => {});
    });
    expect(status).toBe(401);
  });

  it("400 for a missing node; 400 for a bad dep", async () => {
    const s = await start();
    expect((await fetch(`http://127.0.0.1:${s.port}/status`, { headers: { "x-internal-key": KEY } })).status).toBe(400);
    opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const res = await internal(s.port, "/proxy", { "x-internal-key": KEY, "x-relay-dep": "bad dep" });
    expect([res.status, res.headers.get("x-relay-error")]).toEqual([400, "bad_request"]);
  });

  it("on RELAY_INTERNAL_PORT the internal routes leave the public port", async () => {
    const s = await start({ internalPort: 0 });
    expect(s.internalPort).not.toBe(s.port);
    expect((await internal(s.port, "/status", { "x-internal-key": KEY })).status).toBe(404);
    expect((await internal(s.internalPort, "/status", { "x-internal-key": KEY })).status).toBe(200);
    expect((await internal(s.internalPort, "/status")).status).toBe(401);
    // Nodes connect on the public port only.
    expect(await connect(s.internalPort, (await issueTicket(SECRET, NODE)).ticket)).toEqual({ status: 404 });
    opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    expect((await fetch(`http://127.0.0.1:${s.internalPort}/health`)).status).toBe(200);
  });

  it("a node's 1xx status is refused as upstream; the server and the node's socket stay up", async () => {
    const s = await start();
    const ws = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    ws.on("message", (d, bin) => {
      const m = bin ? null : parseHubMessage(d.toString());
      if (m?.t === "req") ws.send(JSON.stringify({ t: "res", s: m.s, status: 100, h: [] }));
    });
    const res = await internal(s.port, "/proxy", { "x-internal-key": KEY, "x-relay-dep": "dep-1" });
    expect([res.status, res.headers.get("x-relay-error")]).toEqual([502, "upstream"]);
    expect(s.connected()).toBe(1);
    expect((await fetch(`http://127.0.0.1:${s.port}/health`)).status).toBe(200);
  });

  it("refuses a bad WebSocket handshake on /stream before any stream reaches the node", async () => {
    const s = await start();
    const ws = opened(await connect(s.port, (await issueTicket(SECRET, NODE)).ticket));
    const frames: string[] = [];
    ws.on("message", (d, bin) => void (bin || frames.push(d.toString())));
    const raw = (method: string, key: string, version: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1", port: s.port, path: "/stream", method,
          headers: {
            connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": version,
            "x-internal-key": KEY, "x-relay-node": NODE, "x-relay-dep": "dep-1", "x-relay-port": "ssh", "x-relay-mode": "raw",
          },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("upgrade", (_res, sock) => {
          sock.destroy();
          resolve(101);
        });
        req.on("error", reject);
        req.end();
      });
    const good = randomBytes(16).toString("base64");
    expect(await raw("GET", "not-a-key", "13")).toBe(400);
    expect(await raw("GET", good, "8")).toBe(400);
    expect(await raw("POST", good, "13")).toBe(400);
    await sleep(50);
    expect(frames.filter((f) => f.includes('"open"'))).toEqual([]);
  });
});
