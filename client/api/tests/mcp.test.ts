/**
 * Remote MCP server (docs/MCP.md): POST /mcp, stateless JSON-RPC over HTTP, tools that call the API with the caller's
 * own credential.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { setupV1Db } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { generateToken } from "../src/middleware/auth.js";
import { creditUcld, getBalanceUcld } from "../src/services/balance.service.js";
import { badApiPath } from "../src/mcp/tools.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;
let walletSeq = 0;
let rpcId = 0;

const http = (path: string, init: RequestInit = {}) => {
  const h = new Headers(init.headers);
  if (!h.has("cf-connecting-ip")) h.set("cf-connecting-ip", `203.0.113.${++seq % 250}`);
  return app.request(path, { ...init, headers: h });
};
const send = (token: string, method: string, path: string, body?: unknown) =>
  http(path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
const post = (token: string | null, message: unknown, headers: Record<string, string> = {}) =>
  http("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });
async function rpc(token: string, method: string, params?: unknown) {
  const res = await post(token, { jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined && { params }) });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/application\/json/);
  return res.json() as Promise<{ jsonrpc: string; id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }>;
}
type ToolResult = { content: Array<{ type: string; text: string }>; structuredContent: Record<string, unknown>; isError?: boolean };
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const r = await rpc(token, "tools/call", { name, arguments: args });
  expect(r.error).toBeUndefined();
  const result = r.result as unknown as ToolResult;
  expect(result.content[0].type).toBe("text");
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return result;
}
async function user(credits = 100_000_000) {
  const addr = "0x" + (++walletSeq).toString(16).padStart(40, "c");
  if (credits) await creditUcld(addr, credits);
  return { addr, jwt: await generateToken(addr) };
}
async function mint(jwt: string, scopes: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const r = await send(jwt, "POST", "/v1/keys", { name: "mcp", scopes, ...extra });
  expect(r.status).toBe(201);
  return (await r.json()).key.token;
}
const CONTAINER = { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 };
const count = async (q: string, ...binds: unknown[]) => (await getD1().prepare(q).bind(...binds).first<{ n: number }>())!.n;

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", NODE_ACTIVE_SECONDS: "60" });
  app = buildApp({ runtime: "node" });
});

describe("MCP transport", () => {
  it("initialize answers the client's version when supported, else the latest, with tools capability and instructions", async () => {
    const { jwt } = await user(0);
    for (const [asked, answered] of [
      ["2025-06-18", "2025-06-18"],
      ["2025-03-26", "2025-03-26"],
      ["2024-11-05", "2025-06-18"],
      ["2099-01-01", "2025-06-18"],
    ]) {
      const r = await rpc(jwt, "initialize", { protocolVersion: asked, capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(r.jsonrpc).toBe("2.0");
      expect(r.result).toMatchObject({ protocolVersion: answered, capabilities: { tools: {} }, serverInfo: { name: "cloudana" } });
      expect(typeof r.result!.instructions).toBe("string");
      expect(typeof (r.result!.serverInfo as { version?: unknown }).version).toBe("string");
    }
    expect((await rpc(jwt, "initialize", {})).error?.code).toBe(-32602);
  });

  it("no session: no Mcp-Session-Id header; ping answers {}", async () => {
    const { jwt } = await user(0);
    const res = await post(jwt, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(res.headers.get("mcp-session-id")).toBeNull();
    expect((await rpc(jwt, "ping")).result).toEqual({});
  });

  it("notifications and client responses get 202 with no body", async () => {
    const { jwt } = await user(0);
    const n = await post(jwt, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(n.status).toBe(202);
    expect(await n.text()).toBe("");
    expect((await post(jwt, { jsonrpc: "2.0", id: 7, result: {} })).status).toBe(202);
  });

  it("unknown method -32601, parse error -32700, invalid request -32600, batches refused", async () => {
    const { jwt } = await user(0);
    expect((await rpc(jwt, "resources/list")).error?.code).toBe(-32601);
    const parse = await post(jwt, "{not json");
    expect(parse.status).toBe(400);
    expect((await parse.json()).error.code).toBe(-32700);
    expect((await (await post(jwt, { id: 1, method: "ping" })).json()).error.code).toBe(-32600);
    expect((await (await post(jwt, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).json()).error.code).toBe(-32600);
    expect((await rpc(jwt, "tools/call", { arguments: {} })).error?.code).toBe(-32602);
    expect((await rpc(jwt, "tools/call", { name: "no_such_tool" })).error?.code).toBe(-32602);
  });

  it("401 with WWW-Authenticate and a JSON-RPC body without a credential or with a bad one", async () => {
    const none = await post(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
    const body = await none.json();
    expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32001 } });
    const bad = await post("cld_sk_" + "x".repeat(32), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toMatch(/invalid_token/);
    expect((await post("not-a-jwt", { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("refuses foreign Origins with 403, allows claude.ai, cloudana.io subdomains and localhost", async () => {
    const { jwt } = await user(0);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    for (const origin of ["https://evil.example", "http://claude.ai", "https://cloudana.io.evil.example", "https://evilcloudana.io", "null"]) {
      const res = await post(jwt, ping, { Origin: origin });
      expect(res.status, origin).toBe(403);
    }
    for (const origin of ["https://claude.ai", "https://app.cloudana.io", "http://localhost:6274", "http://127.0.0.1:3000"]) {
      expect((await post(jwt, ping, { Origin: origin })).status, origin).toBe(200);
    }
  });

  it("GET and DELETE are 405; an unsupported MCP-Protocol-Version header is 400", async () => {
    const { jwt } = await user(0);
    for (const method of ["GET", "DELETE"]) {
      const res = await http("/mcp", { method, headers: { Authorization: `Bearer ${jwt}` } });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect((await post(jwt, { jsonrpc: "2.0", id: 1, method: "ping" }, { "Mcp-Protocol-Version": "1999-01-01" })).status).toBe(400);
    expect((await post(jwt, { jsonrpc: "2.0", id: 1, method: "ping" }, { "Mcp-Protocol-Version": "2025-06-18" })).status).toBe(200);
  });

  it("CORS preflight allows the MCP headers", async () => {
    const res = await http("/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version" },
    });
    expect(res.status).toBe(204);
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    for (const h of ["authorization", "content-type", "mcp-protocol-version"]) expect(allowed).toContain(h);
  });
});

describe("tools/list", () => {
  it("every tool has a name, description, object inputSchema and all four annotations", async () => {
    const { jwt } = await user(0);
    const tools = (await rpc(jwt, "tools/list")).result!.tools as Array<Record<string, any>>;
    const names = tools.map((t) => t.name);
    for (const n of [
      "get_account", "get_network", "list_templates", "quote_deployment", "create_deployment", "get_deployment", "list_deployments",
      "wait_for_deployment", "get_logs", "stop_deployment", "start_deployment", "set_labels", "create_endpoint_key", "search_api", "call_api",
    ]) {
      expect(names).toContain(n);
    }
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z][a-z_]*$/);
      expect(t.description.length).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe("object");
      for (const h of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof t.annotations[h], `${t.name}.${h}`).toBe("boolean");
      expect(t.run).toBeUndefined();
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.get_account.annotations.readOnlyHint).toBe(true);
    expect(byName.stop_deployment.annotations.destructiveHint).toBe(true);
    expect(byName.create_deployment.annotations.readOnlyHint).toBe(false);
  });
});

describe("tools/call", () => {
  it("get_account: balance, held and the spend cap", async () => {
    const u = await user(5_000_000);
    const key = await mint(u.jwt, ["read"]);
    const r = await tool(key, "get_account");
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ account: { balanceUcld: 5_000_000, heldUcld: 0 }, spendCap: { monthlyCapUcld: null, monthToDateUcld: 0 } });
    expect(r.structuredContent.account).not.toHaveProperty("status");
  });

  it("quote_deployment prices the create body and holds nothing; a bad spec is the API's own error", async () => {
    const u = await user();
    const key = await mint(u.jwt, ["read"]);
    const q = await tool(key, "quote_deployment", { name: "web", kind: "container", spec: CONTAINER });
    expect(q.isError).toBeUndefined();
    expect(q.structuredContent).toMatchObject({ balanceUcld: 100_000_000, spendCap: { allowed: true } });
    expect(q.structuredContent.holdUcld).toBeGreaterThan(0);
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(0);
    const bad = await tool(key, "quote_deployment", { name: "web", kind: "container", spec: { image: "nginx:alpine" } });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ httpStatus: 400, error: { code: "validation_failed" } });
    // The tool's own input check runs first.
    const missing = await tool(key, "quote_deployment", { name: "web", kind: "container" });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.structuredContent)).toMatch(/spec: required/);
  });

  it("create_deployment: two identical calls without an idempotencyKey create ONE deployment", async () => {
    const u = await user();
    const key = await mint(u.jwt, ["read", "deployments"]);
    const args = { name: "web", kind: "container", spec: CONTAINER, labels: { env: "test" } };
    const first = await tool(key, "create_deployment", args);
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent).toMatchObject({ deploymentStatus: "queued" });
    const id = first.structuredContent.id as string;
    // Same arguments, keys in another order: the same request.
    const again = await tool(key, "create_deployment", { spec: { storageMb: 1024, memMb: 512, cpu: 500, ports: [{ container: 80 }], image: "nginx:alpine" }, labels: { env: "test" }, kind: "container", name: "web" });
    expect(again.structuredContent).toMatchObject({ id, idempotentReplayed: true });
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(1);
    expect((await getBalanceUcld(u.addr)).heldUcld).toBe(first.structuredContent.priceUcldPerHour);
    // A new key on purpose: a second deployment.
    const second = await tool(key, "create_deployment", { ...args, idempotencyKey: "second-one" });
    expect(second.structuredContent.id).not.toBe(id);
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(2);
  });

  it("create_deployment without the deployments scope: isError with the API's 403", async () => {
    const u = await user();
    const key = await mint(u.jwt, ["read"]);
    const r = await tool(key, "create_deployment", { name: "web", kind: "container", spec: CONTAINER });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ httpStatus: 403, error: { code: "forbidden" } });
    expect(r.content[0].text).toContain('lacks the \\"deployments\\" scope');
    expect(await count("SELECT COUNT(*) AS n FROM deployments WHERE owner = ?", u.addr)).toBe(0);
  });

  it("get_deployment, list_deployments by label, set_labels, wait_for_deployment, stop_deployment", async () => {
    const u = await user();
    const key = await mint(u.jwt, ["read", "deployments"]);
    const id = (await tool(key, "create_deployment", { name: "a", kind: "container", spec: CONTAINER, labels: { env: "prod" } })).structuredContent.id as string;
    await tool(key, "create_deployment", { name: "b", kind: "container", spec: CONTAINER });

    const got = await tool(key, "get_deployment", { id });
    expect(got.structuredContent).toMatchObject({ deployment: { id, name: "a", status: "queued", labels: { env: "prod" } } });
    expect(Array.isArray(got.structuredContent.events)).toBe(true);

    const list = await tool(key, "list_deployments", { labels: { env: "prod" } });
    expect(list.structuredContent).toMatchObject({ total: 1, deployments: [{ id }] });
    expect((await tool(key, "list_deployments", { limit: 1 })).structuredContent).toMatchObject({ total: 2, truncated: true });

    expect((await tool(key, "set_labels", { id, labels: { env: "dev" } })).structuredContent).toEqual({ labels: { env: "dev" } });

    const waited = await tool(key, "wait_for_deployment", { id, timeout: 1 });
    expect(waited.structuredContent).toMatchObject({ reached: false, outcome: "timeout", deployment: { id } });

    const stopped = await tool(key, "stop_deployment", { id });
    expect(stopped.structuredContent).toEqual({ deploymentStatus: "stopped" });
    expect((await tool(key, "get_deployment", { id })).structuredContent).toMatchObject({ deployment: { status: "stopped" } });
    expect((await tool(key, "wait_for_deployment", { id, for: "stopped", timeout: 1 })).structuredContent).toMatchObject({ reached: true });

    // Another account's deployment is the API's 404.
    const other = await user(0);
    const nf = await tool(await mint(other.jwt, ["read", "deployments"]), "get_deployment", { id });
    expect(nf.structuredContent).toMatchObject({ httpStatus: 404 });
    // A malformed id never reaches a path.
    expect((await tool(key, "get_deployment", { id: "../account" })).isError).toBe(true);
  });

  it("search_api finds the quote route for \"price\" with its request schema", async () => {
    const { jwt } = await user(0);
    const r = await tool(jwt, "search_api", { query: "price" });
    const ops = r.structuredContent.operations as Array<{ method: string; path: string; requestBody?: unknown }>;
    const quote = ops.find((o) => o.path === "/v1/quote");
    expect(quote).toBeDefined();
    expect(quote!.method).toBe("POST");
    expect(quote!.requestBody).toBeDefined();
    expect(r.content[0].text.length).toBeLessThan(60_000);
  });
});

describe("call_api", () => {
  it("rejects paths outside /v1/, with .. or . segments, encoded characters or a query in the path", async () => {
    for (const p of ["/admin", "/v1/../x", "/v1/deployments/../keys", "/v1/%2e%2e/keys", "/v1/deployments%2Fx", "/v1/a%2fb", "/v1/a\\b", "/v1//x", "/v1/./account", "/v1/account?x=1", "https://evil.example/v1/", "//evil.example/v1/"]) {
      expect(badApiPath(p), p).not.toBeNull();
    }
    expect(badApiPath("/v1/deployments/0b6f3c3e-0000-4000-8000-000000000000/keys")).toBeNull();
    const { jwt } = await user(0);
    for (const path of ["/v1/../x", "/admin", "/v1/a%2Fb"]) {
      const r = await tool(jwt, "call_api", { method: "GET", path });
      expect(r.isError, path).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: { code: "invalid_input" } });
    }
  });

  it("GET with query; a key lacking the scope gets isError with the API's 403 text", async () => {
    const u = await user(2_000_000);
    const readKey = await mint(u.jwt, ["read"]);
    const acct = await tool(readKey, "call_api", { method: "GET", path: "/v1/account" });
    expect(acct.structuredContent).toMatchObject({ httpStatus: 200, body: { status: "success", balanceUcld: 2_000_000 } });
    const r = await tool(readKey, "call_api", { method: "POST", path: "/v1/deployments", body: { name: "x", kind: "container", spec: CONTAINER } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ httpStatus: 403, error: { code: "forbidden", message: 'This API key lacks the "deployments" scope' } });
    // A wallet-only route stays wallet-only.
    const keys = await tool(readKey, "call_api", { method: "GET", path: "/v1/keys" });
    expect(keys.structuredContent).toMatchObject({ httpStatus: 403, error: { message: "This endpoint needs a wallet session, not an API key" } });
  });

  it("a deployment-limited key cannot escape through call_api or the tools", async () => {
    const u = await user();
    const full = await mint(u.jwt, ["read", "deployments"]);
    const mine = (await tool(full, "create_deployment", { name: "one", kind: "container", spec: CONTAINER })).structuredContent.id as string;
    const otherId = (await tool(full, "create_deployment", { name: "two", kind: "container", spec: CONTAINER })).structuredContent.id as string;
    const limited = await mint(u.jwt, ["read", "deployments"], { deploymentId: mine });

    expect((await tool(limited, "call_api", { method: "GET", path: `/v1/deployments/${mine}` })).structuredContent).toMatchObject({ httpStatus: 200 });
    for (const path of [`/v1/deployments/${otherId}`, "/v1/deployments", "/v1/account", `/v1/deployments/${mine}/../${otherId}`]) {
      const r = await tool(limited, "call_api", { method: "GET", path });
      expect(r.isError, path).toBe(true);
    }
    const del = await tool(limited, "call_api", { method: "DELETE", path: `/v1/deployments/${otherId}` });
    expect(del.structuredContent).toMatchObject({ httpStatus: 403 });
    expect((await tool(limited, "stop_deployment", { id: otherId })).structuredContent).toMatchObject({ httpStatus: 403 });
    expect((await tool(limited, "list_deployments")).structuredContent).toMatchObject({ httpStatus: 403 });
    expect((await tool(full, "get_deployment", { id: otherId })).structuredContent).toMatchObject({ deployment: { status: "queued" } });
  });

  it("internal calls keep the caller's IP for rate limiting and never forward X-Internal-Key", async () => {
    const u = await user();
    const key = await mint(u.jwt, ["read", "deployments"]);
    // The gateway route needs X-Internal-Key: sending one to /mcp does not lend it to the internal request.
    const id = (await tool(key, "create_deployment", { name: "r", kind: "container", spec: CONTAINER })).structuredContent.id as string;
    const res = await post(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call_api", arguments: { method: "GET", path: `/v1/deployments/${id}/route` } } }, { "X-Internal-Key": crypto.randomUUID() });
    const r = (await res.json()).result as ToolResult;
    expect(r.isError).toBe(true);
    expect([401, 403, 503]).toContain(r.structuredContent.httpStatus);

    // The internal request counts in the caller's own per-IP bucket: exhaust deployments-write for one IP with direct
    // calls, then the same IP through MCP is limited too, and another IP through MCP is not.
    const ip = "198.18.0.77";
    const site = (n: string) => ({ name: n, kind: "static", spec: { files: [{ path: "index.html", contentBase64: btoa(n) }] } });
    let direct = 0;
    for (; direct < 100; direct++) {
      const res = await http("/v1/deployments", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(site(`d-${direct}`)) });
      if (res.status === 429) break;
      expect(res.status).toBe(201);
    }
    expect(direct).toBeLessThan(100);
    const viaMcp = (ipHeader: string, name: string) =>
      post(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_deployment", arguments: site(name) } }, { "cf-connecting-ip": ipHeader }).then(async (res) => (await res.json()).result as ToolResult);
    expect((await viaMcp(ip, "m-same")).structuredContent).toMatchObject({ httpStatus: 429, retryAfterSec: 60 });
    expect((await viaMcp("198.18.0.78", "m-other")).isError).toBeUndefined();
  });
});
