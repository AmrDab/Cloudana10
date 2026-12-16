/**
 * Remote MCP server (Model Context Protocol, docs/MCP.md) at POST /mcp.
 *
 * Streamable HTTP, stateless: each POST carries one JSON-RPC message and gets one application/json answer. No SSE, no
 * sessions (no Mcp-Session-Id); notifications and responses get 202 without a body; GET and DELETE are 405.
 *
 * Every request needs `Authorization: Bearer <API key or wallet session>`; an OAuth client gets its API key through
 * routes/oauth.ts, which the 401's `resource_metadata` points it to. Tools call this same app with that header
 * (`apiCaller`), so the API's own checks decide what a caller may do; this module checks nothing beyond "is the
 * credential valid at all". The internal request carries only the caller's credential, its client-IP headers (the
 * rate limiter keys on them, so each client keeps its own buckets) and the Cloudflare `cf` object: never an internal
 * key or any other header of the outer request, so it reaches only what a direct HTTP call could.
 *
 * Cloudana runs no model behind this: it is plumbing for the caller's own agent.
 */
import type { Context, Handler } from "hono";
import { API_KEY_PREFIX, KeyStoreUnavailable, authenticateApiKey } from "../services/api-keys.service.js";
import { RevocationUnavailable, verifyBearer } from "../middleware/auth.js";
import { apiOrigin, resourceMetadataUrl } from "../services/oauth.service.js";
import { callTool, listTools, toolByName, type ApiCaller } from "./tools.js";

/** Newest first: an unknown client version is answered with the first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"] as const;

const INSTRUCTIONS =
  "Cloudana hosts what you deploy (static sites, containers, endpoints, Linux machines) on an open network of nodes, billed by the hour " +
  "in CLD credits (1 CLD = 1,000,000 µCLD). The tools act on the account of the credential this connection was set up with. " +
  "Typical flow: get_account, quote_deployment, create_deployment, wait_for_deployment, then give the user the url. Stop what is no " +
  "longer needed with stop_deployment. Prefer the named tools; for anything else use search_api, then call_api. Cloudana does not run " +
  "or provide a model: it only runs the images and files you send. Full guide: https://cloudana.io/llms-full.txt";

type Id = string | number | null;

interface AppLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch: (req: Request, env?: any, ctx?: any) => Response | Promise<Response>;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function rpcError(id: Id, code: number, message: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function rpcResult(id: Id, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: JSON_HEADERS });
}

/** Absent (non-browser clients), claude.ai, cloudana.io and its subdomains over https, and localhost on any port. */
export function originAllowed(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false; // a path, credentials or other junk after the origin
  const host = url.hostname;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) return url.protocol === "http:" || url.protocol === "https:";
  if (url.protocol !== "https:") return false;
  return host === "claude.ai" || host === "cloudana.io" || host.endsWith(".cloudana.io");
}

/** The credential is valid (any scope), or the answer to send instead. Scopes are checked by each internal call. */
async function authenticate(authorization: string | undefined, origin: string): Promise<Response | null> {
  // RFC 9728 §5.1: resource_metadata points OAuth clients at the authorization server (docs/MCP.md "Sign in with OAuth").
  const challenge = `Bearer realm="cloudana", resource_metadata="${resourceMetadataUrl(origin)}"`;
  const unauthorized = (message: string, invalid: boolean) =>
    rpcError(null, -32001, message, 401, { "WWW-Authenticate": invalid ? `${challenge}, error="invalid_token"` : challenge });
  if (!authorization?.startsWith("Bearer ") || !authorization.slice(7).trim()) {
    return unauthorized("Authorization: Bearer <Cloudana API key cld_sk_…> is required, or sign in with OAuth (docs/MCP.md)", false);
  }
  const token = authorization.slice(7).trim();
  try {
    const valid = token.startsWith(API_KEY_PREFIX) ? (await authenticateApiKey(token)) !== null : (await verifyBearer(token)) !== null;
    return valid ? null : unauthorized("Unknown, expired or revoked credential", true);
  } catch (err) {
    if (err instanceof KeyStoreUnavailable || err instanceof RevocationUnavailable) {
      return rpcError(null, -32002, "The credential store cannot be read right now; retry in a few seconds (the credential was not refused)", 503, { "Retry-After": "5" });
    }
    throw err;
  }
}

/** Calls into the same app as the caller (see the header comment for what the internal request carries). */
function apiCaller(app: AppLike, c: Context, authorization: string): ApiCaller {
  const outer = c.req.raw as Request & { cf?: unknown };
  const origin = new URL(c.req.url).origin;
  const forwarded: Record<string, string> = {};
  for (const h of ["cf-connecting-ip", "x-forwarded-for", "user-agent"]) {
    const v = c.req.header(h);
    if (v) forwarded[h] = v;
  }
  let exec: unknown;
  try {
    exec = c.executionCtx;
  } catch {
    exec = undefined; // Node: no ExecutionContext
  }
  return async (method, path, opts = {}) => {
    const url = new URL(path, origin);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      for (const x of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(x));
    }
    const headers = new Headers(forwarded);
    headers.set("Accept", "application/json");
    if (!opts.anonymous) headers.set("Authorization", authorization);
    if (opts.idempotencyKey !== undefined) headers.set("Idempotency-Key", opts.idempotencyKey);
    let body: string | undefined;
    if (opts.body !== undefined) {
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
      headers.set("Content-Type", "application/json");
    }
    const init: RequestInit & { cf?: unknown } = { method, headers, body, signal: outer.signal };
    // The Worker reads request.cf (trustedClientIp): keep the caller's.
    if (outer.cf !== undefined) init.cf = outer.cf;
    const req = new Request(url, init) as Request & { cf?: unknown };
    if (outer.cf !== undefined && req.cf === undefined) {
      try {
        Object.defineProperty(req, "cf", { value: outer.cf });
      } catch {
        /* the runtime does not allow it: the request goes without */
      }
    }
    const res = await app.fetch(req, c.env, exec);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const bodyObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { text: text.slice(0, 2000) };
    return { status: res.status, body: bodyObj, headers: res.headers };
  };
}

/** The /mcp handler. `app` is the app being built, called back for every tool; `version` is reported as serverInfo.version. */
export function mcpHandler(app: AppLike, version: string): Handler {
  return async (c) => {
    if (!originAllowed(c.req.header("Origin"))) return rpcError(null, -32003, "Origin not allowed", 403);
    if (c.req.method !== "POST") {
      return rpcError(null, -32000, "Method not allowed: this server is stateless; send each JSON-RPC message as a POST", 405, { Allow: "POST" });
    }
    const protocol = c.req.header("Mcp-Protocol-Version");
    if (protocol !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(protocol)) {
      return rpcError(null, -32600, `Unsupported MCP-Protocol-Version ${protocol.slice(0, 40)}; supported: ${MCP_PROTOCOL_VERSIONS.join(", ")}`, 400);
    }
    const authorization = c.req.header("Authorization");
    const refused = await authenticate(authorization, apiOrigin(c.req.url));
    if (refused) return refused;

    let msg: unknown;
    try {
      msg = JSON.parse(await c.req.text());
    } catch {
      return rpcError(null, -32700, "Parse error: the body is not JSON", 400);
    }
    if (Array.isArray(msg)) return rpcError(null, -32600, "Batches are not supported: send one JSON-RPC message per request", 400);
    if (!msg || typeof msg !== "object" || (msg as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
      return rpcError(null, -32600, "Invalid Request: expected a JSON-RPC 2.0 object", 400);
    }
    const m = msg as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if (m.method === undefined) {
      // A client's response to a server request (this server sends none): accepted, nothing to answer.
      if ("result" in m || "error" in m) return c.body(null, 202);
      return rpcError(null, -32600, "Invalid Request: no method", 400);
    }
    if (typeof m.method !== "string") return rpcError(null, -32600, "Invalid Request: method must be a string", 400);
    if (m.id === undefined) return c.body(null, 202); // a notification (notifications/initialized, cancelled, …)
    if (typeof m.id !== "string" && typeof m.id !== "number") return rpcError(null, -32600, "Invalid Request: id must be a string or number", 400);
    const id = m.id;
    if (m.params !== undefined && (typeof m.params !== "object" || m.params === null || Array.isArray(m.params))) {
      return rpcError(id, -32602, "Invalid params: params must be an object");
    }
    const params = (m.params ?? {}) as Record<string, unknown>;

    switch (m.method) {
      case "initialize": {
        if (typeof params.protocolVersion !== "string") return rpcError(id, -32602, "Invalid params: protocolVersion is required");
        const asked = params.protocolVersion;
        return rpcResult(id, {
          protocolVersion: (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "cloudana", title: "Cloudana", version },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: listTools() });
      case "tools/call": {
        if (typeof params.name !== "string") return rpcError(id, -32602, "Invalid params: name is required");
        const tool = toolByName.get(params.name);
        if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name.slice(0, 80)}`);
        const args = params.arguments ?? {};
        if (typeof args !== "object" || args === null || Array.isArray(args)) return rpcError(id, -32602, "Invalid params: arguments must be an object");
        return rpcResult(id, await callTool(tool, args as Record<string, unknown>, apiCaller(app, c, authorization!)));
      }
      default:
        return rpcError(id, -32601, `Method not found: ${m.method.slice(0, 80)}`);
    }
  };
}
