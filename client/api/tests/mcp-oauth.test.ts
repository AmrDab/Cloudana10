/**
 * OAuth sign-in for MCP clients (docs/MCP.md "Sign in with OAuth"): discovery, dynamic client registration, authorize,
 * console consent (wallet session), token (authorization_code + refresh_token), revoke. The access token is an API key.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { setupV1Db } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { generateToken } from "../src/middleware/auth.js";
import { usdToUcld } from "../src/services/deployment-spec.js";
import { resetEnv } from "../src/config/env.js";
import { getD1 } from "../src/lib/storage.js";
import { creditUcld } from "../src/services/balance.service.js";
import { keyCapRefusal, keyMonthToDateUcld } from "../src/services/spend-caps.service.js";

// Races: `afterMint` runs right after createApiKey stored a key, before the caller (a refresh) goes on.
const race = vi.hoisted(() => ({ afterMint: null as null | (() => Promise<void>) }));
vi.mock("../src/services/api-keys.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/services/api-keys.service.js")>();
  return {
    ...real,
    createApiKey: async (...args: Parameters<typeof real.createApiKey>) => {
      const r = await real.createApiKey(...args);
      const hook = race.afterMint;
      race.afterMint = null;
      if (hook) await hook();
      return r;
    },
  };
});

let app: ReturnType<typeof buildApp>;
let seq = 0;
let walletSeq = 0;

const ORIGIN = "http://localhost";
const REDIRECT = "https://client.example/callback";

const http = (path: string, init: RequestInit = {}) => {
  const h = new Headers(init.headers);
  if (!h.has("cf-connecting-ip")) h.set("cf-connecting-ip", `198.51.100.${++seq % 250}`);
  return app.request(path, { ...init, headers: h });
};
const jsonReq = (method: string, path: string, body: unknown, token?: string) =>
  http(path, { method, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
const form = (path: string, fields: Record<string, string>) =>
  http(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const wallet = async () => {
  const addr = "0x" + (++walletSeq).toString(16).padStart(40, "d");
  return { addr, jwt: await generateToken(addr) };
};

async function register(body: Record<string, unknown> = {}) {
  const res = await jsonReq("POST", "/oauth/register", { client_name: "Test client", redirect_uris: [REDIRECT], ...body });
  return { res, body: (await res.json()) as Record<string, unknown> };
}
async function client(): Promise<string> {
  const r = await register();
  expect(r.res.status).toBe(201);
  return r.body.client_id as string;
}

const authorizeUrl = (params: Record<string, string>) => `/oauth/authorize?${new URLSearchParams(params).toString()}`;
function validAuthorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return authorizeUrl({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-" + randomBytes(6).toString("hex"),
    resource: `${ORIGIN}/mcp`,
    scope: "read deployments jobs",
    ...extra,
  });
}

/** register → authorize → consent → the code the client's redirect receives. */
async function consentedCode(jwt: string, opts: { cap?: number | null; scope?: string } = {}) {
  const clientId = await client();
  const { verifier, challenge } = pkce();
  const auth = await http(validAuthorize(clientId, challenge, opts.scope ? { scope: opts.scope } : {}));
  expect(auth.status).toBe(302);
  const consentUrl = new URL(auth.headers.get("location")!);
  const request = consentUrl.searchParams.get("request")!;
  const body: Record<string, unknown> = { request, allow: true };
  if (opts.cap !== undefined) body.monthlyCapUsd = opts.cap;
  const consent = await jsonReq("POST", "/v1/oauth/consent", body, jwt);
  expect(consent.status).toBe(200);
  const back = new URL(((await consent.json()) as { redirect: string }).redirect);
  return { clientId, verifier, code: back.searchParams.get("code")!, back };
}
async function exchange(clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) {
  const res = await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource: `${ORIGIN}/mcp`, ...extra });
  return { res, body: (await res.json()) as Record<string, unknown> };
}
const refresh = async (clientId: string, token: string) => {
  const res = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: clientId, resource: `${ORIGIN}/mcp` });
  return { res, body: (await res.json()) as Record<string, unknown> };
};
const toolsList = (token: string) =>
  http("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
async function keys(jwt: string) {
  const r = await http("/v1/keys", { headers: { Authorization: `Bearer ${jwt}` } });
  expect(r.status).toBe(200);
  return ((await r.json()) as { keys: Array<{ id: string; name: string; prefix: string; scopes: string[]; monthlyCapUcld: number | null; revokedAt: number | null; expiresAt: number | null }> }).keys;
}

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  app = buildApp({ runtime: "node" });
});

describe("discovery", () => {
  it("serves protected-resource metadata (RFC 9728) at both paths", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await http(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], scopes_supported: ["read", "jobs", "deployments"] });
    }
  });

  it("serves authorization-server metadata (RFC 8414)", async () => {
    const res = await http("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("allows browser clients (CORS) on discovery, register and token", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/oauth/register", "/oauth/token"]) {
      const pre = await http(path, { method: "OPTIONS", headers: { Origin: "http://localhost:6274", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
      expect(pre.status, path).toBeLessThan(300);
      expect(pre.headers.get("access-control-allow-origin"), path).toBe("*");
    }
    expect((await http("/.well-known/oauth-protected-resource", { headers: { Origin: "https://inspector.example" } })).headers.get("access-control-allow-origin")).toBe("*");
  });

  it("the /mcp 401 names the resource metadata; PUBLIC_API_URL overrides the origin", async () => {
    const res = await toolsList("");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer realm="cloudana", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await toolsList("cld_sk_" + randomBytes(24).toString("base64url"));
    expect(bad.headers.get("www-authenticate")).toMatch(/resource_metadata="[^"]+", error="invalid_token"$/);

    process.env.PUBLIC_API_URL = "https://api.example.test";
    resetEnv();
    try {
      expect((await toolsList("")).headers.get("www-authenticate")).toContain('resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/mcp"');
      expect(await (await http("/.well-known/oauth-protected-resource")).json()).toMatchObject({ resource: "https://api.example.test/mcp" });
    } finally {
      delete process.env.PUBLIC_API_URL;
      resetEnv();
    }
  });
});

describe("dynamic client registration", () => {
  it("registers a public client; a confidential auth method is replaced by none", async () => {
    const r = await register({ client_name: "  Spaced  ", redirect_uris: [REDIRECT, "http://localhost:33418/cb", "http://127.0.0.1:9/x"], token_endpoint_auth_method: "client_secret_post" });
    expect(r.res.status).toBe(201);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toMatchObject({ client_name: "Spaced", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    expect(typeof r.body.client_id).toBe("string");
    expect(r.body.client_secret).toBeUndefined();
  });

  it("refuses bad redirect URIs and metadata", async () => {
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ redirect_uris: [] }, "invalid_redirect_uri"],
      [{ redirect_uris: undefined }, "invalid_redirect_uri"],
      [{ redirect_uris: ["http://client.example/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://client.example/cb#frag"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["javascript:alert(1)"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["/relative"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://user:pw@client.example/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://client.example/" + "a".repeat(2050)] }, "invalid_redirect_uri"],
      [{ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://client.example/${i}`) }, "invalid_redirect_uri"],
      [{ client_name: "x".repeat(101) }, "invalid_client_metadata"],
      [{ client_name: "evil‮ppa" }, "invalid_client_metadata"],
      [{ client_name: 42 }, "invalid_client_metadata"],
      [{ grant_types: ["client_credentials"] }, "invalid_client_metadata"],
    ];
    for (const [body, error] of bad) {
      const r = await register(body);
      expect(r.res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(r.body.error).toBe(error);
    }
    const notJson = await http("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(notJson.status).toBe(400);
  });
});

describe("authorize refusals", () => {
  it("an unknown client or redirect_uri gets a plain error page, never a redirect", async () => {
    const clientId = await client();
    const { challenge } = pkce();
    for (const url of [
      validAuthorize(crypto.randomUUID(), challenge),
      validAuthorize(clientId, challenge, { redirect_uri: "https://evil.example/callback" }),
      validAuthorize(clientId, challenge, { redirect_uri: REDIRECT + "/extra" }),
      authorizeUrl({ response_type: "code", client_id: clientId, code_challenge: challenge, code_challenge_method: "S256" }),
      validAuthorize(clientId, challenge) + "&redirect_uri=" + encodeURIComponent(REDIRECT),
    ]) {
      const res = await http(url);
      expect(res.status, url).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    }
  });

  it("missing or plain PKCE, a wrong resource, a bad scope or response_type go back to the client as errors", async () => {
    const clientId = await client();
    const { challenge } = pkce();
    const cases: Array<[Record<string, string>, string]> = [
      [{ code_challenge_method: "" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ resource: `${ORIGIN}/v1` }, "invalid_target"],
      [{ scope: "read admin" }, "invalid_scope"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ];
    for (const [extra, error] of cases) {
      const res = await http(validAuthorize(clientId, challenge, { ...extra, state: "keep-me" }));
      expect(res.status, JSON.stringify(extra)).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(loc.origin + loc.pathname).toBe(REDIRECT);
      expect(loc.searchParams.get("error"), JSON.stringify(extra)).toBe(error);
      expect(loc.searchParams.get("state")).toBe("keep-me");
      expect(loc.searchParams.get("iss")).toBe(ORIGIN);
    }
  });

  it("a valid request goes to the console's consent page with only an opaque id; a missing resource is allowed", async () => {
    const clientId = await client();
    const { challenge } = pkce();
    for (const url of [validAuthorize(clientId, challenge), validAuthorize(clientId, challenge, { resource: `${ORIGIN.toUpperCase()}/mcp/` })]) {
      const res = await http(url);
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(loc.origin + loc.pathname).toBe("https://app.cloudana.io/control/oauth/consent");
      expect([...loc.searchParams.keys()]).toEqual(["request"]);
    }
    const noResource = authorizeUrl({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" });
    expect((await http(noResource)).status).toBe(302);
  });
});

describe("consent", () => {
  it("shows the request to a wallet session; an API key can reach neither consent route", async () => {
    const { jwt } = await wallet();
    const clientId = await client();
    const { challenge } = pkce();
    const request = new URL((await http(validAuthorize(clientId, challenge, { scope: "read" }))).headers.get("location")!).searchParams.get("request")!;

    const shown = await http(`/v1/oauth/requests/${request}`, { headers: { Authorization: `Bearer ${jwt}` } });
    expect(shown.status).toBe(200);
    expect((await shown.json()).request).toMatchObject({ clientId, clientName: "Test client", redirectUri: REDIRECT, redirectHost: "client.example", scopes: ["read"] });

    const minted = await jsonReq("POST", "/v1/keys", { name: "k", scopes: ["read", "jobs", "deployments"] }, jwt);
    const key = (await minted.json()).key.token as string;
    expect((await http(`/v1/oauth/requests/${request}`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(403);
    expect((await jsonReq("POST", "/v1/oauth/consent", { request, allow: true }, key)).status).toBe(403);
    expect((await jsonReq("POST", "/v1/oauth/consent", { request, allow: true })).status).toBe(401);
    // Still pending: the key's attempt used nothing up.
    expect((await http(`/v1/oauth/requests/${request}`, { headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
  });

  it("deny sends access_denied with the state, and uses the request up", async () => {
    const { jwt } = await wallet();
    const clientId = await client();
    const { challenge } = pkce();
    const request = new URL((await http(validAuthorize(clientId, challenge, { state: "s1" }))).headers.get("location")!).searchParams.get("request")!;
    const res = await jsonReq("POST", "/v1/oauth/consent", { request, allow: false }, jwt);
    expect(res.status).toBe(200);
    const back = new URL((await res.json()).redirect);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
    expect(back.searchParams.get("code")).toBeNull();
    expect((await jsonReq("POST", "/v1/oauth/consent", { request, allow: true }, jwt)).status).toBe(404);
  });

  it("a full account is refused without using the request up", async () => {
    const { jwt } = await wallet();
    for (let i = 0; i < 20; i++) expect((await jsonReq("POST", "/v1/keys", { name: `k${i}`, scopes: ["read"] }, jwt)).status).toBe(201);
    const clientId = await client();
    const { challenge } = pkce();
    const request = new URL((await http(validAuthorize(clientId, challenge))).headers.get("location")!).searchParams.get("request")!;
    const full = await jsonReq("POST", "/v1/oauth/consent", { request, allow: true }, jwt);
    expect(full.status).toBe(409);
    expect((await full.json()).error.message).toMatch(/Revoke one/);
    const one = (await keys(jwt))[0];
    await http(`/v1/keys/${one.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${jwt}` } });
    expect((await jsonReq("POST", "/v1/oauth/consent", { request, allow: true }, jwt)).status).toBe(200);
  });
});

describe("full flow", () => {
  it("register → authorize → consent → token → /mcp → refresh (old key revoked) → revoke", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code, back } = await consentedCode(jwt, { cap: 5 });
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("state")).toMatch(/^st-/);

    const t = await exchange(clientId, code, verifier);
    expect(t.res.status).toBe(200);
    expect(t.res.headers.get("cache-control")).toBe("no-store");
    expect(t.body).toMatchObject({ token_type: "Bearer", expires_in: 86_400, scope: "read jobs deployments" });
    const access = t.body.access_token as string;
    const refreshToken = t.body.refresh_token as string;
    expect(access.startsWith("cld_sk_")).toBe(true);

    const listed = await toolsList(access);
    expect(listed.status).toBe(200);
    expect(((await listed.json()).result.tools as unknown[]).length).toBeGreaterThan(3);

    // The access token is an API key on the Keys page, with the consented cap, scopes and a one-day expiry.
    const [k1] = (await keys(jwt)).filter((k) => !k.revokedAt);
    expect(k1).toMatchObject({ name: "OAuth: Test client", scopes: ["read", "jobs", "deployments"], monthlyCapUcld: usdToUcld(5) });
    expect(k1.expiresAt! - Date.now()).toBeGreaterThan(86_000_000);
    expect(access.slice(7, 15)).toBe(k1.prefix);

    const r = await refresh(clientId, refreshToken);
    expect(r.res.status).toBe(200);
    const access2 = r.body.access_token as string;
    const refresh2 = r.body.refresh_token as string;
    expect(access2).not.toBe(access);
    expect(refresh2).not.toBe(refreshToken);
    expect((await toolsList(access)).status).toBe(401);
    expect((await toolsList(access2)).status).toBe(200);
    const live = (await keys(jwt)).filter((k) => !k.revokedAt);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ name: "OAuth: Test client", monthlyCapUcld: usdToUcld(5) });

    const revoked = await form("/oauth/revoke", { token: refresh2, client_id: clientId });
    expect(revoked.status).toBe(200);
    expect((await toolsList(access2)).status).toBe(401);
    expect((await refresh(clientId, refresh2)).body.error).toBe("invalid_grant");
    expect((await keys(jwt)).filter((k) => !k.revokedAt)).toHaveLength(0);
  });

  it("revoking with the access token ends the grant; unknown tokens and plain API keys are ignored with 200", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const t = await exchange(clientId, code, verifier);
    expect((await form("/oauth/revoke", { token: t.body.access_token as string })).status).toBe(200);
    expect((await toolsList(t.body.access_token as string)).status).toBe(401);
    expect((await refresh(clientId, t.body.refresh_token as string)).body.error).toBe("invalid_grant");

    const plain = (await (await jsonReq("POST", "/v1/keys", { name: "plain", scopes: ["read"] }, jwt)).json()).key.token as string;
    expect((await form("/oauth/revoke", { token: plain })).status).toBe(200);
    expect((await toolsList(plain)).status).toBe(200);
    expect((await form("/oauth/revoke", { token: "cld_rt_" + randomBytes(32).toString("base64url") })).status).toBe(200);
  });

  it("the default cap is $10; null means no cap", async () => {
    const { jwt } = await wallet();
    const a = await consentedCode(jwt);
    await exchange(a.clientId, a.code, a.verifier);
    const b = await consentedCode(jwt, { cap: null, scope: "read" });
    await exchange(b.clientId, b.code, b.verifier);
    const caps = (await keys(jwt)).map((k) => [k.scopes.join(" "), k.monthlyCapUcld]);
    expect(caps).toContainEqual(["read jobs deployments", usdToUcld(10)]);
    expect(caps).toContainEqual(["read", null]);
  });

  it("a reused code is refused and revokes what the first redemption issued", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const first = await exchange(clientId, code, verifier);
    expect(first.res.status).toBe(200);
    const again = await exchange(clientId, code, verifier);
    expect(again.res.status).toBe(400);
    expect(again.body.error).toBe("invalid_grant");
    expect((await toolsList(first.body.access_token as string)).status).toBe(401);
    expect((await refresh(clientId, first.body.refresh_token as string)).body.error).toBe("invalid_grant");
  });

  it("a wrong verifier, client or redirect_uri is refused (and uses the code up)", async () => {
    const { jwt } = await wallet();
    const a = await consentedCode(jwt);
    const wrong = await exchange(a.clientId, a.code, pkce().verifier);
    expect(wrong.body).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(a.clientId, a.code, a.verifier)).body.error).toBe("invalid_grant");

    const b = await consentedCode(jwt);
    expect((await exchange(crypto.randomUUID(), b.code, b.verifier)).body.error).toBe("invalid_grant");
    const c = await consentedCode(jwt);
    expect((await exchange(c.clientId, c.code, c.verifier, { redirect_uri: "https://client.example/other" })).body.error).toBe("invalid_grant");
    const d = await consentedCode(jwt);
    expect((await exchange(d.clientId, d.code, d.verifier, { resource: "https://other.example/mcp" })).body.error).toBe("invalid_target");
    expect((await keys(jwt)).filter((k) => !k.revokedAt)).toHaveLength(0);
  });

  it("a reused refresh token revokes the connection", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const t = await exchange(clientId, code, verifier);
    const r = await refresh(clientId, t.body.refresh_token as string);
    expect(r.res.status).toBe(200);
    const replay = await refresh(clientId, t.body.refresh_token as string);
    expect(replay.body.error).toBe("invalid_grant");
    expect((await toolsList(r.body.access_token as string)).status).toBe(401);
    expect((await refresh(clientId, r.body.refresh_token as string)).body.error).toBe("invalid_grant");
  });

  it("revoking the key on the Keys page ends the connection: the refresh is refused", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const t = await exchange(clientId, code, verifier);
    const [k] = await keys(jwt);
    expect((await http(`/v1/keys/${k.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
    expect((await refresh(clientId, t.body.refresh_token as string)).body.error).toBe("invalid_grant");
    expect((await keys(jwt)).filter((x) => !x.revokedAt)).toHaveLength(0);
  });

  it("a refresh keeps the spend identity: key 1's spend still counts to key 2's cap", async () => {
    const { addr, jwt } = await wallet();
    await creditUcld(addr, 100_000_000);
    const { clientId, verifier, code } = await consentedCode(jwt, { cap: 10 });
    const t = await exchange(clientId, code, verifier);
    const [k1] = await keys(jwt);
    // Key 1 created a deployment that was billed this month and holds the running hour.
    const dep = crypto.randomUUID();
    await getD1()
      .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at, created_by_key) VALUES (?, ?, 'x', 'container', '{}', 50, 'stopped', 700, ?, ?)")
      .bind(dep, addr, Date.now(), k1.id)
      .run();
    await getD1()
      .prepare("INSERT INTO deployment_bills (id, deployment_id, owner, fee_ucld, billed_at) VALUES (?, ?, ?, 300, ?)")
      .bind(crypto.randomUUID(), dep, addr, Date.now())
      .run();
    expect(await keyMonthToDateUcld(k1.id)).toBe(1000);

    const r = await refresh(clientId, t.body.refresh_token as string);
    expect(r.res.status).toBe(200);
    const k2 = (await keys(jwt)).find((k) => !k.revokedAt)!;
    expect(k2.id).not.toBe(k1.id);
    expect(await keyMonthToDateUcld(k2.id)).toBe(1000);
    const listed = await (await http("/v1/keys", { headers: { Authorization: `Bearer ${jwt}` } })).json();
    expect(listed.keys.find((k: { id: string }) => k.id === k2.id).monthToDateUcld).toBe(1000);

    // Cap the connection at exactly what key 1 spent: key 2 can add nothing, through the API as through the check.
    expect((await jsonReq("PUT", `/v1/keys/${k2.id}/cap`, { monthlyCapUcld: 1000 }, jwt)).status).toBe(200);
    expect(await keyCapRefusal(k2.id, 1, Date.now(), false)).toMatch(/API key spend cap reached/);
    const create = await jsonReq("POST", "/v1/deployments", { name: "web", kind: "container", spec: { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024 } }, r.body.access_token as string);
    expect(create.status).toBe(422);
    expect((await create.json()).error.message).toMatch(/API key spend cap reached/);
    // And the deployment key 1 created counts as key 2's own: the cap, not "created by another key", decides a start.
    const start = await jsonReq("POST", `/v1/deployments/${dep}/start`, {}, r.body.access_token as string);
    expect((await start.json()).error?.message ?? "").not.toMatch(/only deployments it created/);
  });

  it("a cap changed on the Keys page survives the next refresh", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt, { cap: 10 });
    const t = await exchange(clientId, code, verifier);
    const [k1] = await keys(jwt);
    expect((await jsonReq("PUT", `/v1/keys/${k1.id}/cap`, { monthlyCapUsd: 3 }, jwt)).status).toBe(200);
    const r = await refresh(clientId, t.body.refresh_token as string);
    const k2 = (await keys(jwt)).find((k) => !k.revokedAt)!;
    expect(k2.monthlyCapUcld).toBe(usdToUcld(3));
    // Removing it on the new key carries over too.
    expect((await http(`/v1/keys/${k2.id}/cap`, { method: "DELETE", headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
    await refresh(clientId, r.body.refresh_token as string);
    expect((await keys(jwt)).find((k) => !k.revokedAt)!.monthlyCapUcld).toBeNull();
  });

  it("a revoke landing while a refresh runs leaves no live key", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const t = await exchange(clientId, code, verifier);
    race.afterMint = async () => {
      expect((await form("/oauth/revoke", { token: t.body.access_token as string })).status).toBe(200);
    };
    const r = await refresh(clientId, t.body.refresh_token as string);
    expect(r.body.error).toBe("invalid_grant");
    expect((await keys(jwt)).filter((k) => !k.revokedAt)).toHaveLength(0);
  });

  it("the owner revoking the old key while a refresh runs ends the connection, new key included", async () => {
    const { jwt } = await wallet();
    const { clientId, verifier, code } = await consentedCode(jwt);
    const t = await exchange(clientId, code, verifier);
    const [k1] = await keys(jwt);
    race.afterMint = async () => {
      expect((await http(`/v1/keys/${k1.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(200);
    };
    const r = await refresh(clientId, t.body.refresh_token as string);
    expect(r.body.error).toBe("invalid_grant");
    expect((await keys(jwt)).filter((k) => !k.revokedAt)).toHaveLength(0);
    expect((await refresh(clientId, t.body.refresh_token as string)).body.error).toBe("invalid_grant");
  });

  it("the token endpoint wants a form body and a known grant type", async () => {
    const json = await http("/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code" }) });
    expect(json.status).toBe(400);
    expect((await json.json()).error).toBe("invalid_request");
    expect((await (await form("/oauth/token", { grant_type: "client_credentials" })).json()).error).toBe("unsupported_grant_type");
    expect((await (await form("/oauth/token", { grant_type: "authorization_code" })).json()).error).toBe("invalid_request");
    const secret = await form("/oauth/token", { grant_type: "authorization_code", client_secret: randomBytes(8).toString("hex") });
    expect(secret.status).toBe(401);
    expect((await secret.json()).error).toBe("invalid_client");
  });
});
