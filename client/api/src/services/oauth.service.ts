/**
 * OAuth 2.1 for MCP clients (docs/MCP.md "Sign in with OAuth"; MCP authorization spec 2025-06-18).
 *
 * The API is both the protected resource (POST /mcp) and its authorization server. Public clients only (PKCE S256,
 * no client secrets), registered dynamically (RFC 7591). The owner consents in the console with their wallet session
 * (routes/v1/oauth.ts); the console only ever sees an opaque request id, never the raw authorization parameters.
 *
 * The access token IS a Cloudana API key (api-keys.service createApiKey) with the consented scopes and monthly cap and a
 * one-day expiry, so every existing check (scopes, caps, revocation on the Keys page, rate limits, idempotency) applies
 * unchanged. A grant holds one key at a time: a refresh mints a new key and revokes the previous one, and refresh tokens
 * rotate. Codes and refresh tokens are stored as sha256 only. A reused code or refresh token revokes what it issued.
 * Revoking the key on the Keys page ends the connection: the next refresh is refused.
 */
import { createHash, randomBytes } from "node:crypto";
import { getD1 } from "../lib/storage.js";
import { getEnv } from "../config/env.js";
import { safeEqual } from "../lib/safe-equal.js";
import { normalizeAddress } from "../lib/eth.js";
import { API_KEY_PREFIX, MAX_KEYS_PER_ACCOUNT, SCOPES, apiKeyIdByToken, createApiKey, revokeApiKey, type Scope } from "./api-keys.service.js";

export const REQUEST_TTL_MS = 10 * 60_000;
export const CODE_TTL_MS = 5 * 60_000;
/** Access tokens (API keys) live a day; the client refreshes. */
export const ACCESS_TOKEN_DAYS = 1;
/** Refresh tokens: 90 days from their last use. */
export const REFRESH_TTL_MS = 90 * 86_400_000;
/** Registered clients with no live grant are swept this long after their last use. */
export const CLIENT_IDLE_MS = 30 * 86_400_000;
export const MAX_REDIRECT_URIS = 10;
export const DEFAULT_MONTHLY_CAP_USD = 10;
const REFRESH_PREFIX = "cld_rt_";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

// ── Origins ─────────────────────────────────────────────────────────────────

/** The API's public origin: PUBLIC_API_URL, else the request's own origin (production, previews and localhost alike). */
export function apiOrigin(requestUrl: string): string {
  const configured = getEnv().PUBLIC_API_URL;
  return new URL(configured ?? requestUrl).origin;
}
export const mcpResource = (origin: string) => `${origin}/mcp`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource/mcp`;

/** RFC 8707 `resource`: the MCP server's canonical URI (scheme and host compared case-insensitively, no trailing slash). */
export function isMcpResource(resource: string, origin: string): boolean {
  let u: URL;
  try {
    u = new URL(resource);
  } catch {
    return false;
  }
  if (u.hash || resource.includes("#") || u.search || u.username || u.password) return false;
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}` === mcpResource(origin);
}

/** The documents served at /.well-known/… (RFC 9728, RFC 8414). */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Cloudana",
    resource_documentation: "https://cloudana.io/llms-full.txt",
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES],
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://cloudana.io/llms-full.txt",
  };
}

// ── Clients (RFC 7591) ──────────────────────────────────────────────────────

/** Why a redirect URI cannot be registered, or null: https, or http on a loopback host (any port); no fragment. */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== "string" || uri.length === 0) return "each redirect URI must be a non-empty string";
  if (uri.length > 2048) return "a redirect URI is at most 2048 characters";
  if (uri.includes("#")) return "a redirect URI must not contain a fragment";
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return `not an absolute URL: ${uri.slice(0, 100)}`;
  }
  if (u.username || u.password) return "a redirect URI must not contain credentials";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
  return `a redirect URI must use https, or http on localhost / 127.0.0.1: ${uri.slice(0, 100)}`;
}

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
}

export type RegisterResult = { ok: true; client: OAuthClient } | { ok: false; error: "invalid_client_metadata" | "invalid_redirect_uri"; description: string };

/** RFC 7591 registration of a public client. Confidential auth methods are replaced by "none" (RFC 7591 §3.2.1). */
export async function registerClient(body: unknown, now = Date.now()): Promise<RegisterResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_client_metadata", description: "the body must be a JSON object" };
  const b = body as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris must be a non-empty array" };
  if (uris.length > MAX_REDIRECT_URIS) return { ok: false, error: "invalid_redirect_uri", description: `at most ${MAX_REDIRECT_URIS} redirect_uris` };
  for (const u of uris) {
    const problem = redirectUriProblem(u);
    if (problem) return { ok: false, error: "invalid_redirect_uri", description: problem };
  }
  let name = "Unnamed client";
  if (b.client_name !== undefined) {
    if (typeof b.client_name !== "string") return { ok: false, error: "invalid_client_metadata", description: "client_name must be a string" };
    const trimmed = b.client_name.trim();
    if (trimmed.length > 100) return { ok: false, error: "invalid_client_metadata", description: "client_name is at most 100 characters" };
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/.test(trimmed)) {
      return { ok: false, error: "invalid_client_metadata", description: "client_name must not contain control or direction characters" };
    }
    if (trimmed) name = trimmed;
  }
  if (b.grant_types !== undefined && !(Array.isArray(b.grant_types) && b.grant_types.includes("authorization_code"))) {
    return { ok: false, error: "invalid_client_metadata", description: 'grant_types must include "authorization_code"' };
  }
  if (b.response_types !== undefined && !(Array.isArray(b.response_types) && b.response_types.includes("code"))) {
    return { ok: false, error: "invalid_client_metadata", description: 'response_types must include "code"' };
  }
  const client: OAuthClient = { id: crypto.randomUUID(), name, redirectUris: [...new Set(uris as string[])], createdAt: now };
  const db = getD1();
  await db.batch([
    // Housekeeping rides on registration (rare, rate limited): clients nobody used for 30 days and holding no live grant,
    // and grants that ended more than 30 days ago.
    db
      .prepare("DELETE FROM oauth_grants WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR refresh_expires_at < ?")
      .bind(now - CLIENT_IDLE_MS, now - CLIENT_IDLE_MS),
    db
      .prepare(
        "DELETE FROM oauth_clients WHERE COALESCE(last_used_at, created_at) < ? AND id NOT IN (SELECT client_id FROM oauth_grants WHERE revoked_at IS NULL)",
      )
      .bind(now - CLIENT_IDLE_MS),
    db
      .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
      .bind(client.id, client.name, JSON.stringify(client.redirectUris), now),
  ]);
  return { ok: true, client };
}

export async function getClient(id: string): Promise<OAuthClient | null> {
  if (!id || id.length > 100) return null;
  const row = await getD1()
    .prepare("SELECT id, name, redirect_uris, created_at FROM oauth_clients WHERE id = ?")
    .bind(id)
    .first<{ id: string; name: string; redirect_uris: string; created_at: number }>();
  return row ? { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[], createdAt: row.created_at } : null;
}

// ── Authorization requests ─────────────────────────────────────────────────

/** "read jobs" → scopes; absent or empty → all of them; null when one is unknown. */
export function parseScopes(scope: string | undefined): Scope[] | null {
  const words = (scope ?? "").split(" ").filter(Boolean);
  if (words.length === 0) return [...SCOPES];
  if (!words.every((w) => (SCOPES as readonly string[]).includes(w))) return null;
  return SCOPES.filter((s) => words.includes(s));
}

/** `uri` with these query parameters set (undefined ones left out). */
export function withParams(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

export type AuthorizeOutcome =
  /** Not safe to redirect: show the error page. */
  | { kind: "page"; message: string }
  /** Send the owner to the console's consent page. */
  | { kind: "consent"; redirect: string };

/** GET /oauth/authorize. `params` holds every query parameter's values (a parameter given twice is refused). */
export async function authorize(params: Record<string, string[]>, origin: string, now = Date.now()): Promise<AuthorizeOutcome> {
  for (const [k, v] of Object.entries(params)) if (v.length > 1) return { kind: "page", message: `The parameter ${k.slice(0, 40)} is given more than once.` };
  const p = (k: string) => params[k]?.[0];
  const clientId = p("client_id");
  const client = clientId ? await getClient(clientId) : null;
  if (!client) return { kind: "page", message: "Unknown client_id. The app must register first (POST /oauth/register)." };
  const redirectUri = p("redirect_uri");
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { kind: "page", message: "redirect_uri is missing or is not one this client registered." };
  }
  const state = p("state");
  // Errors before consent show the error page, never a redirect: anyone can register a client with any redirect_uri,
  // so redirecting here would make /oauth/authorize an open redirect (RFC 9700 §4.11.2). Only the owner's Allow/Deny redirects.
  const back = (error: string, description: string): AuthorizeOutcome => ({ kind: "page", message: `${error}: ${description}` });
  if (state !== undefined && state.length > 2048) return back("invalid_request", "state is at most 2048 characters");
  if (p("response_type") !== "code") return back("unsupported_response_type", 'response_type must be "code"');
  if (p("code_challenge_method") !== "S256") return back("invalid_request", "PKCE is required: send code_challenge with code_challenge_method=S256");
  const challenge = p("code_challenge");
  if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back("invalid_request", "code_challenge must be the base64url SHA-256 of the code_verifier (43 characters)");
  const resource = p("resource");
  if (resource !== undefined && !isMcpResource(resource, origin)) return back("invalid_target", `resource must be ${mcpResource(origin)}`);
  const scopes = parseScopes(p("scope"));
  if (!scopes) return back("invalid_scope", `scope must be a space-separated subset of: ${SCOPES.join(" ")}`);

  const id = randomToken();
  const db = getD1();
  await db.batch([
    db.prepare("DELETE FROM oauth_requests WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO oauth_requests (id, client_id, redirect_uri, state, code_challenge, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, client.id, redirectUri, state ?? null, challenge, JSON.stringify(scopes), now, now + REQUEST_TTL_MS),
    db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").bind(now, client.id),
  ]);
  return { kind: "consent", redirect: withParams(`${getEnv().CONSOLE_URL.replace(/\/+$/, "")}/oauth/consent`, { request: id }) };
}

export interface PendingRequest {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  scopes: Scope[];
  expiresAt: number;
}

interface RequestRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  scopes: string;
  expires_at: number;
}

/** What the consent page shows; null when the request is unknown, used or expired. */
export async function getPendingRequest(id: string, now = Date.now()): Promise<PendingRequest | null> {
  const row = await getD1()
    .prepare(
      "SELECT r.id, r.client_id, r.redirect_uri, r.scopes, r.expires_at, c.name FROM oauth_requests r JOIN oauth_clients c ON c.id = r.client_id WHERE r.id = ? AND r.expires_at > ?",
    )
    .bind(id, now)
    .first<RequestRow & { name: string }>();
  if (!row) return null;
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: row.name,
    redirectUri: row.redirect_uri,
    redirectHost: new URL(row.redirect_uri).host,
    scopes: JSON.parse(row.scopes) as Scope[],
    expiresAt: row.expires_at,
  };
}

export type ConsentResult = { ok: true; redirect: string } | { ok: false; code: "not_found" | "conflict"; message: string };

/**
 * The owner's answer (wallet session only). Allow: a single-use code for this owner, with the consented cap (µCLD, or
 * null for none). Deny: error=access_denied. Either way the request is used up — except when the account already holds
 * the most keys it may, which is refused without using it, so the owner can revoke one and try again.
 */
export async function decideRequest(owner: string, id: string, allow: boolean, monthlyCapUcld: number | null, origin: string, now = Date.now()): Promise<ConsentResult> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const gone: ConsentResult = { ok: false, code: "not_found", message: "This request expired or was already answered. Start again from the app." };
  if (allow) {
    const live = await db
      .prepare("SELECT COUNT(*) AS n FROM api_keys WHERE owner = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
      .bind(who, now)
      .first<{ n: number }>();
    if ((live?.n ?? 0) >= MAX_KEYS_PER_ACCOUNT) {
      return { ok: false, code: "conflict", message: `This account already has ${MAX_KEYS_PER_ACCOUNT} live API keys, the most it may hold. Revoke one on the Keys page, then allow again.` };
    }
  }
  const row = await db.prepare("DELETE FROM oauth_requests WHERE id = ? AND expires_at > ? RETURNING *").bind(id, now).first<RequestRow>();
  if (!row) return gone;
  const state = row.state ?? undefined;
  if (!allow) {
    return { ok: true, redirect: withParams(row.redirect_uri, { error: "access_denied", error_description: "The owner declined", state, iss: origin }) };
  }
  const code = randomToken();
  await db.batch([
    // Used codes stay a day, so a replay within it still revokes what the first redemption issued.
    db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(now - 86_400_000),
    db
      .prepare(
        "INSERT INTO oauth_codes (hash, client_id, owner, redirect_uri, code_challenge, scopes, monthly_cap_ucld, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(sha256(code), row.client_id, who, row.redirect_uri, row.code_challenge, row.scopes, monthlyCapUcld, now, now + CODE_TTL_MS),
  ]);
  return { ok: true, redirect: withParams(row.redirect_uri, { code, state, iss: origin }) };
}

// ── Tokens ──────────────────────────────────────────────────────────────────

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}
export type TokenResult = { ok: true; body: TokenResponse } | { ok: false; error: "invalid_request" | "invalid_grant" | "invalid_scope" | "invalid_target"; description: string };

const invalidGrant = (description: string): TokenResult => ({ ok: false, error: "invalid_grant", description });

interface GrantRow {
  id: string;
  client_id: string;
  owner: string;
  scopes: string;
  key_id: string | null;
  refresh_hash: string;
  refresh_expires_at: number;
  revoked_at: number | null;
}

/** RFC 7636 S256: base64url(sha256(verifier)) equals the challenge, compared in constant time. */
export async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return safeEqual(createHash("sha256").update(verifier).digest("base64url"), challenge);
}

async function clientName(clientId: string): Promise<string> {
  return (await getClient(clientId))?.name ?? "app";
}

/**
 * End a grant: its refresh token stops working and its current key is revoked. The key is read in the same statement
 * that ends the grant, so a refresh that swapped the key a moment earlier cannot leave its new key live.
 */
async function revokeGrant(grant: Pick<GrantRow, "id" | "owner">, now = Date.now()): Promise<void> {
  const ended = await getD1()
    .prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING key_id")
    .bind(now, grant.id)
    .first<{ key_id: string | null }>();
  if (ended?.key_id) await revokeApiKey(grant.owner, ended.key_id, now);
}

/** An API key for the grant (grantId: every key of a grant is one spend identity, spend-caps.service). */
async function mintKey(grant: { id: string; owner: string; scopes: Scope[]; cap: number | null; clientId: string }, now: number, replacesKeyId?: string) {
  const name = `OAuth: ${await clientName(grant.clientId)}`.slice(0, 60);
  return createApiKey(grant.owner, name, grant.scopes, ACCESS_TOKEN_DAYS, now, {
    grantId: grant.id,
    ...(grant.cap !== null && { monthlyCapUcld: grant.cap }),
    ...(replacesKeyId && { replacesKeyId }),
  });
}

const tokenBody = (key: string, refresh: string, scopes: Scope[]): TokenResponse => ({
  access_token: key,
  token_type: "Bearer",
  expires_in: ACCESS_TOKEN_DAYS * 86_400,
  refresh_token: refresh,
  scope: scopes.join(" "),
});

/** grant_type=authorization_code. The code is claimed before it is checked: any attempt uses it up. */
export async function redeemCode(f: Record<string, string | undefined>, origin: string, now = Date.now()): Promise<TokenResult> {
  const { code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri, resource } = f;
  if (!code || !verifier || !clientId || !redirectUri) return { ok: false, error: "invalid_request", description: "code, code_verifier, client_id and redirect_uri are required" };
  if (resource !== undefined && !isMcpResource(resource, origin)) return { ok: false, error: "invalid_target", description: `resource must be ${mcpResource(origin)}` };
  const db = getD1();
  const hash = sha256(code);
  const row = await db
    .prepare("UPDATE oauth_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL RETURNING *")
    .bind(now, hash)
    .first<{ client_id: string; owner: string; redirect_uri: string; code_challenge: string; scopes: string; monthly_cap_ucld: number | null; expires_at: number }>();
  if (!row) {
    // Used before: whatever that redemption issued is revoked (RFC 9700 §4.2.1 / OAuth 2.1 §4.1.3).
    const used = await db.prepare("SELECT grant_id FROM oauth_codes WHERE hash = ?").bind(hash).first<{ grant_id: string | null }>();
    if (used?.grant_id) {
      const grant = await db.prepare("SELECT id, owner, key_id FROM oauth_grants WHERE id = ?").bind(used.grant_id).first<GrantRow>();
      if (grant) await revokeGrant(grant, now);
    }
    return invalidGrant(used ? "this code was already used; what it issued is revoked" : "unknown code");
  }
  if (row.expires_at <= now) return invalidGrant("the code expired");
  if (!(await safeEqual(row.client_id, clientId))) return invalidGrant("the code was issued to another client");
  if (row.redirect_uri !== redirectUri) return invalidGrant("redirect_uri does not match the authorization request");
  if (!(await pkceMatches(verifier, row.code_challenge))) return invalidGrant("code_verifier does not match the code_challenge");

  const scopes = JSON.parse(row.scopes) as Scope[];
  const grantId = crypto.randomUUID();
  const minted = await mintKey({ id: grantId, owner: row.owner, scopes, cap: row.monthly_cap_ucld, clientId }, now);
  if (!minted.ok) return invalidGrant(minted.message);
  const refresh = REFRESH_PREFIX + randomToken();
  await db.batch([
    db
      .prepare("INSERT INTO oauth_grants (id, client_id, owner, scopes, key_id, refresh_hash, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(grantId, clientId, row.owner, row.scopes, minted.key.id, sha256(refresh), now + REFRESH_TTL_MS, now),
    db.prepare("UPDATE oauth_codes SET grant_id = ? WHERE hash = ?").bind(grantId, hash),
    db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").bind(now, clientId),
  ]);
  return { ok: true, body: tokenBody(minted.key.token, refresh, scopes) };
}

/**
 * grant_type=refresh_token: a new key (the previous one is revoked) and a new refresh token. The new key takes the
 * current key's cap (the owner may have changed it on the Keys page) and the grant's spend identity, so its cap keeps
 * counting what the earlier keys spent this month.
 */
export async function refreshGrant(f: Record<string, string | undefined>, origin: string, now = Date.now()): Promise<TokenResult> {
  const { refresh_token: token, client_id: clientId, resource, scope } = f;
  if (!token || !clientId) return { ok: false, error: "invalid_request", description: "refresh_token and client_id are required" };
  if (resource !== undefined && !isMcpResource(resource, origin)) return { ok: false, error: "invalid_target", description: `resource must be ${mcpResource(origin)}` };
  const db = getD1();
  const hash = sha256(token);
  const grant = await db.prepare("SELECT * FROM oauth_grants WHERE refresh_hash = ?").bind(hash).first<GrantRow>();
  if (!grant) {
    // A rotated-out refresh token presented again: it leaked, or a client misbehaves. End the grant.
    const reused = await db.prepare("SELECT * FROM oauth_grants WHERE prev_refresh_hash = ?").bind(hash).first<GrantRow>();
    if (reused) await revokeGrant(reused, now);
    return invalidGrant(reused ? "this refresh token was already used; the connection is revoked" : "unknown refresh token");
  }
  if (grant.revoked_at !== null) return invalidGrant("the connection was revoked");
  if (!(await safeEqual(grant.client_id, clientId))) return invalidGrant("the refresh token was issued to another client");
  if (grant.refresh_expires_at <= now) return invalidGrant("the refresh token expired; connect again");
  const scopes = JSON.parse(grant.scopes) as Scope[];
  if (scope !== undefined) {
    const asked = parseScopes(scope);
    if (!asked || !asked.every((s) => scopes.includes(s))) return { ok: false, error: "invalid_scope", description: "scope may not exceed what was granted" };
  }
  // The owner revoked the current key on the Keys page: that ends the connection.
  const oldKeyId = grant.key_id;
  const current = oldKeyId
    ? await db.prepare("SELECT revoked_at, monthly_cap_ucld FROM api_keys WHERE id = ?").bind(oldKeyId).first<{ revoked_at: number | null; monthly_cap_ucld: number | null }>()
    : null;
  if (!oldKeyId || !current || current.revoked_at !== null) {
    await revokeGrant(grant, now);
    return invalidGrant("the key of this connection was revoked; connect again");
  }
  const refresh = REFRESH_PREFIX + randomToken();
  const claimed = await db
    .prepare(
      "UPDATE oauth_grants SET refresh_hash = ?, prev_refresh_hash = ?, refresh_expires_at = ?, refreshed_at = ? WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL",
    )
    .bind(sha256(refresh), hash, now + REFRESH_TTL_MS, now, grant.id, hash)
    .run();
  if ((claimed.meta?.changes ?? 0) === 0) return invalidGrant("this refresh token was just used");
  const minted = await mintKey({ id: grant.id, owner: grant.owner, scopes, cap: current.monthly_cap_ucld ?? null, clientId }, now, oldKeyId);
  if (!minted.ok) {
    // The client never sees the new refresh token: end the grant rather than leave it half rotated.
    await revokeGrant(grant, now);
    return invalidGrant(minted.message);
  }
  // Hand the new key to the grant only if nothing ended it meanwhile (a revoke, a replayed code or refresh token).
  const swapped = await db
    .prepare("UPDATE oauth_grants SET key_id = ? WHERE id = ? AND revoked_at IS NULL AND refresh_hash = ? AND key_id = ?")
    .bind(minted.key.id, grant.id, sha256(refresh), oldKeyId)
    .run();
  if ((swapped.meta?.changes ?? 0) === 0) {
    await revokeApiKey(grant.owner, minted.key.id, now);
    return invalidGrant("the connection was revoked");
  }
  // False: the owner revoked the old key on the Keys page while this ran. That ends the connection, new key included.
  if (!(await revokeApiKey(grant.owner, oldKeyId, now))) {
    await revokeGrant(grant, now);
    return invalidGrant("the key of this connection was revoked; connect again");
  }
  return { ok: true, body: tokenBody(minted.key.token, refresh, scopes) };
}

/**
 * RFC 7009: revoke an access token (an OAuth-issued key) or a refresh token, ending its grant. Unknown tokens, keys not
 * issued through OAuth, and tokens of another client (when client_id is given) are ignored: the answer is 200 either way.
 */
export async function revokeToken(token: string, clientId: string | undefined, now = Date.now()): Promise<void> {
  if (!token || token.length > 256) return;
  const db = getD1();
  let grant: GrantRow | null = null;
  if (token.startsWith(API_KEY_PREFIX)) {
    // Through the key's grant_id, not oauth_grants.key_id: a key a refresh just replaced still finds its grant.
    const keyId = await apiKeyIdByToken(token);
    if (keyId) grant = await db.prepare("SELECT g.* FROM oauth_grants g JOIN api_keys k ON k.grant_id = g.id WHERE k.id = ?").bind(keyId).first<GrantRow>();
  } else {
    grant = await db.prepare("SELECT * FROM oauth_grants WHERE refresh_hash = ?").bind(sha256(token)).first<GrantRow>();
  }
  if (!grant) return;
  if (clientId !== undefined && !(await safeEqual(grant.client_id, clientId))) return;
  await revokeGrant(grant, now);
}
