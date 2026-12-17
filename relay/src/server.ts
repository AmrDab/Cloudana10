// cloudana-relay on Node (self-hosted, no Cloudflare): the same contract as src/index.ts + src/node.ts
// (docs/V4_RELAY_CONTRACT.md), one process holding every node's socket. Reuses the pure protocol core (hub.ts,
// stream.ts, bridge.ts) unchanged; only the glue differs:
//   public   GET /connect?ticket=…  (WebSocket) ticket checked as the Worker does, nonce single use (SQLite), newest
//                                   socket per node wins, "ping" → "pong"
//            GET /health
//   internal /proxy /stream /status /kick with the x-relay-* headers the Durable Object takes, plus
//            `x-internal-key: <INTERNAL_API_KEY>` (401 without it). On RELAY_INTERNAL_PORT when set, else on the public
//            port (still key-protected).
// Run: `npm run start:node` (tsx). Never imported by the Worker (no cloudflare:workers here).
import http from "node:http";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable, type Duplex } from "node:stream";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  PING,
  PING_INTERVAL_MS,
  PONG,
  PORT_CLASSES,
  TCP_SUBPROTOCOL,
  TRAFFIC_CLASSES,
  type PortClass,
  type TrafficClass,
} from "../../shared/relay-protocol.js";
import { TICKET_TTL_MS, verifyTicket } from "../../shared/relay-ticket.js";
import { log as defaultLog, safeEqual, writeRawResponse, writeResponse } from "../../shared/node-http.js";
import { StreamHub, relayError } from "./hub.js";
import { RawBridge, WsBridge, WS_MESSAGE_MAX, type Peer } from "./bridge.js";

/** A node socket with no message (the agent pings every 30 s) for this long is dropped; the agent reconnects. */
export const NODE_IDLE_MS = 3 * PING_INTERVAL_MS;
/** Largest message a node may send (frames are ≤ 64 KiB + 4, control messages ≤ 64 KiB). */
const NODE_MAX_PAYLOAD = 1024 * 1024;
const INTERNAL_PATHS = new Set(["/proxy", "/stream", "/status", "/kick"]);
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DEP = /^[A-Za-z0-9_-]{1,64}$/;
/** Never passed on to a node or an app. */
const INTERNAL_KEY_HEADER = "x-internal-key";
/**
 * Bytes queued toward one visitor socket before it counts as not reading: past this the stream is closed (1013).
 * WebSocket passthrough acks app bytes once handed to the socket (bridge.ts), so the socket's own buffer is the bound.
 */
export const VISITOR_BUFFER_MAX = 4 * 1024 * 1024;
const WS_KEY = /^[+/0-9A-Za-z]{22}==$/;

// ── Single-use ticket nonces ────────────────────────────────────────────────────────────────────────────────

/** Ticket nonces already used, kept in SQLite until their ticket would have expired anyway (survives restarts). */
export class NonceStore {
  private db: DatabaseSync;
  private insert: StatementSync;
  private purgeStmt: StatementSync;
  private lastPurge = 0;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS used_nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL) STRICT;");
    this.insert = this.db.prepare("INSERT OR IGNORE INTO used_nonces (nonce, exp) VALUES (?, ?)");
    this.purgeStmt = this.db.prepare("DELETE FROM used_nonces WHERE exp < ?");
  }

  /** true the first time `nonce` is seen; false on a replay. */
  use(nonce: string, exp: number, now = Date.now()): boolean {
    if (now - this.lastPurge > TICKET_TTL_MS) this.purge(now);
    return Number(this.insert.run(nonce, exp).changes) === 1;
  }

  purge(now = Date.now()): void {
    this.lastPurge = now;
    this.purgeStmt.run(now);
  }

  close(): void {
    this.db.close();
  }
}

// ── The server ──────────────────────────────────────────────────────────────────────────────────────────────

export interface RelayServerOptions {
  /** RELAY_TICKET_SECRET: same value as the API's (≥ 32 chars). */
  ticketSecret: string;
  /** INTERNAL_API_KEY: the API and the gateway send it as x-internal-key. */
  internalKey: string;
  /** SQLite file for used nonces (":memory:" in tests). */
  dbPath: string;
  /** Public port (0: any free port). */
  port: number;
  /** Separate port for the internal surface; undefined → the public port serves it too (still key-protected). */
  internalPort?: number;
  host?: string;
  idleMs?: number;
  log?: typeof defaultLog;
}

export interface RelayServer {
  port: number;
  /** Equal to `port` when the internal surface shares it. */
  internalPort: number;
  /** Nodes with an open socket. */
  connected(): number;
  close(): Promise<void>;
}

interface NodeConn {
  ws: WebSocket;
  hub: StreamHub;
  since: number;
  lastSeen: number;
}

type Surface = "public" | "internal" | "both";

const toBytes = (d: RawData): Uint8Array =>
  Array.isArray(d) ? new Uint8Array(Buffer.concat(d)) : d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);

/** Request headers as pairs, minus the internal key (it must never reach a node or an app). */
function headerPairs(req: http.IncomingMessage): [string, string][] {
  const out: [string, string][] = [];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i].toLowerCase() !== INTERNAL_KEY_HEADER) out.push([raw[i], raw[i + 1]]);
  return out;
}

const header = (req: http.IncomingMessage, name: string): string | null => {
  const v = req.headers[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v[0] : null;
};

const isWsUpgrade = (req: http.IncomingMessage) => header(req, "upgrade")?.toLowerCase() === "websocket";
const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

/** A visitor socket as the bridges use it; a visitor that stops reading gets 1013 and its stream is closed. */
function peerOf(ws: WebSocket, st: { close(): void }): Peer {
  return {
    send: (d) => {
      if (ws.bufferedAmount > VISITOR_BUFFER_MAX) {
        st.close();
        ws.close(1013, "client not reading");
        throw new Error("visitor buffer full");
      }
      ws.send(d);
    },
    close: (code, reason) => ws.close(code, reason),
  };
}

export async function startRelayServer(opts: RelayServerOptions): Promise<RelayServer> {
  const log = opts.log ?? defaultLog;
  const idleMs = opts.idleMs ?? NODE_IDLE_MS;
  const nonces = new NonceStore(opts.dbPath);
  const conns = new Map<string, NodeConn>();
  /** Subprotocol to accept per client upgrade (ws asks handleProtocols during handleUpgrade). */
  const chosen = new WeakMap<http.IncomingMessage, string | null>();
  const nodeWss = new WebSocketServer({ noServer: true, maxPayload: NODE_MAX_PAYLOAD, perMessageDeflate: false });
  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MESSAGE_MAX,
    perMessageDeflate: false,
    handleProtocols: (_offered, req) => chosen.get(req) ?? false,
  });

  const keyOk = (req: http.IncomingMessage) => safeEqual(header(req, INTERNAL_KEY_HEADER), opts.internalKey);
  const nodeOf = (req: http.IncomingMessage) => {
    const n = (header(req, "x-relay-node") ?? "").toLowerCase();
    return ADDRESS.test(n) ? n : null;
  };

  // ── Node sockets ─────────────────────────────────────────────────────────────────────────────────────

  function register(node: string, ws: WebSocket) {
    const old = conns.get(node);
    if (old) drop(node, old, 4000, "replaced");
    const now = Date.now();
    const conn: NodeConn = {
      ws,
      since: now,
      lastSeen: now,
      hub: new StreamHub((m) => {
        // The hub expects send to throw once the socket is gone (ws would queue silently).
        if (ws.readyState !== WebSocket.OPEN) throw new Error("socket closed");
        ws.send(m);
      }),
    };
    conns.set(node, conn);
    log("info", "node connected", { node, replaced: !!old, nodes: conns.size });
    ws.on("message", (data, isBinary) => {
      conn.lastSeen = Date.now();
      if (!isBinary && data.toString() === PING) return void ws.send(PONG);
      // Only the newest socket speaks for the node; a replaced one's late frames are dropped.
      if (conns.get(node) !== conn) return;
      try {
        conn.hub.onMessage(isBinary ? toBytes(data) : data.toString());
      } catch (err) {
        // A frame the hub cannot take is a protocol violation: never let it reach the process, drop this node only.
        log("warn", "node protocol error, dropping", { node, error: (err as Error).message });
        drop(node, conn, 1002, "protocol error");
      }
    });
    ws.on("close", (code) => {
      if (conns.get(node) !== conn) return;
      conns.delete(node);
      conn.hub.onClose();
      log("info", "node disconnected", { node, code, nodes: conns.size });
    });
    ws.on("error", (err) => log("warn", "node socket error", { node, error: err.message }));
  }

  /** Close a node's socket: its open streams fail at once. */
  function drop(node: string, conn: NodeConn, code: number, reason: string) {
    if (conns.get(node) === conn) conns.delete(node);
    conn.hub.onClose();
    try {
      conn.ws.close(code, reason);
    } catch {
      conn.ws.terminate();
    }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [node, conn] of conns) {
      if (now - conn.lastSeen > idleMs) {
        log("warn", "node idle, dropping", { node, idleMs: now - conn.lastSeen });
        conns.delete(node);
        conn.hub.onClose();
        conn.ws.terminate();
      }
    }
  }, Math.min(15_000, idleMs)).unref();

  async function acceptNode(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    if (!opts.ticketSecret) return writeRawResponse(socket, text(503, "relay not configured"));
    const claims = await verifyTicket(opts.ticketSecret, url.searchParams.get("ticket") ?? "").catch(() => null);
    if (!claims) return writeRawResponse(socket, text(401, "bad or expired ticket"));
    if (!nonces.use(claims.nonce, claims.expiresAt)) {
      log("warn", "ticket replay refused", { node: claims.node });
      return writeRawResponse(socket, text(401, "ticket already used"));
    }
    nodeWss.handleUpgrade(req, socket, head, (ws) => register(claims.node, ws));
  }

  // ── Internal surface ─────────────────────────────────────────────────────────────────────────────────

  /** Gateway / API → node: the Durable Object's /proxy, header for header. */
  async function proxy(req: http.IncomingMessage, res: http.ServerResponse, node: string) {
    const conn = conns.get(node);
    if (!conn) return writeResponse(res, relayError("offline"));
    const dep = header(req, "x-relay-dep") ?? "";
    const named = header(req, "x-relay-class") as TrafficClass | null;
    const cls: TrafficClass = named && TRAFFIC_CLASSES.includes(named) ? named : "endpoint";
    const path = header(req, "x-relay-path") ?? "/";
    if (!DEP.test(dep) || !path.startsWith("/")) return writeResponse(res, relayError("bad_request"));
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const method = req.method ?? "GET";
    const response = await conn.hub.proxy({
      dep,
      cls,
      probe: header(req, "x-relay-probe") === "1",
      method,
      path,
      headers: headerPairs(req),
      body: method === "GET" || method === "HEAD" ? null : (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>),
      signal: abort.signal,
    });
    await writeResponse(res, response, method);
  }

  /** Gateway → node byte stream (the Durable Object's /stream): 101 once the node (and, for ws, the app) accepted. */
  async function stream(req: http.IncomingMessage, socket: Duplex, head: Buffer, node: string) {
    const conn = conns.get(node);
    if (!conn) return writeRawResponse(socket, relayError("offline"));
    const dep = header(req, "x-relay-dep") ?? "";
    const port = header(req, "x-relay-port") as PortClass | null;
    const mode = header(req, "x-relay-mode");
    const path = header(req, "x-relay-path") ?? "/";
    if (!DEP.test(dep) || !port || !PORT_CLASSES.includes(port) || (mode !== "raw" && mode !== "ws")) {
      return writeRawResponse(socket, relayError("bad_request"));
    }
    // A handshake ws would refuse must be refused before a stream exists on the node.
    if (req.method !== "GET" || !WS_KEY.test(header(req, "sec-websocket-key") ?? "") || header(req, "sec-websocket-version") !== "13") {
      return writeRawResponse(socket, relayError("bad_request"));
    }
    const st = conn.hub.openStream(dep, port);
    // The gateway went away while the node was connecting: drop the stream.
    const early = () => st.close();
    socket.once("close", early);
    const err = await st.opened;
    if (err) return writeRawResponse(socket, relayError(err));
    if (socket.destroyed) return st.close();

    if (mode === "raw") {
      const offered = (header(req, "sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
      chosen.set(req, offered.includes(TCP_SUBPROTOCOL) ? TCP_SUBPROTOCOL : null);
      // `early` stays until the callback: if ws refuses the handshake it never calls back, and the socket's close
      // must still free the stream.
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        socket.off("close", early);
        const bridge = new RawBridge(st, peerOf(ws, st));
        ws.on("message", (d, isBinary) => bridge.message(isBinary ? toBytes(d) : d.toString()));
        ws.on("close", () => bridge.closed());
        ws.on("error", () => bridge.closed());
      });
      return;
    }

    const bridge = new WsBridge(st);
    const hs = await bridge.handshake({ path, host: header(req, "x-forwarded-host"), headers: headerPairs(req) });
    if (hs.status !== 101) {
      const status = hs.status >= 200 && hs.status <= 599 ? hs.status : 502;
      return writeRawResponse(socket, new Response(null, { status, headers: { "x-relay-app-status": String(hs.status) } }));
    }
    if (socket.destroyed) return st.close();
    chosen.set(req, "protocol" in hs ? hs.protocol : null);
    clientWss.handleUpgrade(req, socket, head, (ws) => {
      socket.off("close", early);
      bridge.attach(peerOf(ws, st));
      ws.on("message", (d, isBinary) => bridge.message(isBinary ? toBytes(d) : d.toString()));
      ws.on("close", (code, reason) => bridge.closed(code, reason.toString()));
      ws.on("error", () => bridge.closed(1011, "error"));
    });
  }

  // ── Routing ──────────────────────────────────────────────────────────────────────────────────────────

  const internalOn = (s: Surface) => s !== "public";
  const publicOn = (s: Surface) => s !== "internal";

  async function onRequest(surface: Surface, req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://relay");
    if (url.pathname === "/health") return writeResponse(res, text(200, "ok"));
    if (url.pathname === "/connect" && publicOn(surface)) return writeResponse(res, text(426, "expected websocket"));
    if (!INTERNAL_PATHS.has(url.pathname) || !internalOn(surface)) return writeResponse(res, text(404, "not found"));
    if (!keyOk(req)) return writeResponse(res, text(401, "unauthorized"));
    const node = nodeOf(req);
    if (!node) return writeResponse(res, relayError("bad_request"));
    switch (url.pathname) {
      case "/proxy":
        return proxy(req, res, node);
      case "/stream":
        return writeResponse(res, text(426, "expected websocket"));
      case "/status": {
        const conn = conns.get(node);
        return writeResponse(res, Response.json({ connected: !!conn, since: conn?.since ?? null }));
      }
      case "/kick": {
        const conn = conns.get(node);
        if (conn) {
          drop(node, conn, 4001, "kicked");
          log("info", "node kicked", { node });
        }
        return writeResponse(res, Response.json({ ok: true }));
      }
    }
  }

  async function onUpgrade(surface: Surface, req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", "http://relay");
    if (!isWsUpgrade(req)) return writeRawResponse(socket, text(426, "expected websocket"));
    if (url.pathname === "/connect" && publicOn(surface)) return acceptNode(req, socket, head, url);
    if (url.pathname === "/stream" && internalOn(surface)) {
      if (!keyOk(req)) return writeRawResponse(socket, text(401, "unauthorized"));
      const node = nodeOf(req);
      if (!node) return writeRawResponse(socket, relayError("bad_request"));
      return stream(req, socket, head, node);
    }
    return writeRawResponse(socket, text(404, "not found"));
  }

  const serve = (surface: Surface) => {
    const server = http.createServer((req, res) => {
      onRequest(surface, req, res).catch((err) => {
        log("error", "request failed", { path: req.url?.split("?")[0], error: (err as Error).message });
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
    });
    server.on("upgrade", (req, socket, head) => {
      onUpgrade(surface, req, socket, head).catch((err) => {
        log("error", "upgrade failed", { path: req.url?.split("?")[0], error: (err as Error).message });
        socket.destroy();
      });
    });
    return server;
  };

  const listen = (server: http.Server, port: number) =>
    new Promise<number>((ok, fail) => {
      server.once("error", fail);
      server.listen(port, opts.host ?? "0.0.0.0", () => ok((server.address() as { port: number }).port));
    });

  const split = opts.internalPort !== undefined;
  const publicServer = serve(split ? "public" : "both");
  const internalServer = split ? serve("internal") : null;
  const port = await listen(publicServer, opts.port);
  const internalPort = internalServer ? await listen(internalServer, opts.internalPort!) : port;
  log("info", "relay listening", { port, internalPort });

  return {
    port,
    internalPort,
    connected: () => conns.size,
    async close() {
      clearInterval(sweep);
      for (const [node, conn] of [...conns]) drop(node, conn, 1001, "going away");
      for (const ws of [...nodeWss.clients, ...clientWss.clients]) ws.terminate();
      const stop = (s: http.Server) =>
        new Promise<void>((r) => {
          s.close(() => r());
          s.closeAllConnections();
        });
      await Promise.all([stop(publicServer), ...(internalServer ? [stop(internalServer)] : [])]);
      nodeWss.close();
      clientWss.close();
      nonces.close();
      log("info", "relay stopped");
    },
  };
}

// ── Entry point (`npm run start:node`) ─────────────────────────────────────────────────────────────────────

async function main() {
  const env = process.env;
  const fail = (msg: string) => {
    defaultLog("error", msg);
    process.exit(1);
  };
  if (!env.RELAY_TICKET_SECRET || env.RELAY_TICKET_SECRET.length < 32) fail("RELAY_TICKET_SECRET (≥ 32 chars) is required");
  if (!env.INTERNAL_API_KEY) fail("INTERNAL_API_KEY is required");
  const server = await startRelayServer({
    ticketSecret: env.RELAY_TICKET_SECRET!,
    internalKey: env.INTERNAL_API_KEY!,
    dbPath: env.RELAY_DB_PATH ?? "./data/relay.sqlite",
    port: Number(env.RELAY_PORT ?? 8788),
    internalPort: env.RELAY_INTERNAL_PORT ? Number(env.RELAY_INTERNAL_PORT) : undefined,
    host: env.RELAY_HOST ?? "0.0.0.0",
  });
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    defaultLog("info", "shutting down", { signal });
    // Nodes get 1001 and reconnect (with backoff) once we are back.
    setTimeout(() => process.exit(0), 10_000).unref();
    server.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  // Logged, not fatal: exiting would drop every node's socket for one bad event.
  process.on("uncaughtException", (err) => defaultLog("error", "uncaught exception", { error: err.message, stack: err.stack }));
  process.on("unhandledRejection", (reason) => defaultLog("error", "unhandled rejection", { error: String((reason as Error)?.message ?? reason) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    defaultLog("error", "relay failed to start", { error: (err as Error).message });
    process.exit(1);
  });
}
