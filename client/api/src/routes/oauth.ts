/**
 * OAuth for MCP clients (docs/MCP.md "Sign in with OAuth"; logic in services/oauth.service.ts). Outside /v1: these follow
 * the OAuth wire formats (RFC 8414, 9728, 7591, 7009, OAuth 2.1), not the API envelope.
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]  — the MCP resource and its authorization server
 *   GET  /.well-known/oauth-authorization-server     — endpoints and what they support
 *   POST /oauth/register                             — dynamic client registration (public clients)
 *   GET  /oauth/authorize                            — checks the request, then 302 to the console's consent page
 *   POST /oauth/token                                — authorization_code and refresh_token grants (form-encoded)
 *   POST /oauth/revoke                               — revoke an access or refresh token
 *
 * The consent itself is POST /v1/oauth/consent (routes/v1/oauth.ts), wallet session only. CORS is the app-wide policy
 * (any origin, no cookies), so browser clients can discover, register and redeem. Rate limits: middleware/security.ts.
 */
import type { Context, Hono } from "hono";
import {
  apiOrigin,
  authorize,
  authorizationServerMetadata,
  protectedResourceMetadata,
  redeemCode,
  refreshGrant,
  registerClient,
  revokeToken,
} from "../services/oauth.service.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHono = Hono<any, any, any>;

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(c: Context, error: string, description: string, status: 400 | 401 = 400) {
  return c.json({ error, error_description: description }, status, NO_STORE);
}

/** The form fields of an application/x-www-form-urlencoded body (one value each), or null for any other body. */
async function formFields(c: Context): Promise<Record<string, string> | null> {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(await c.req.text())) {
    if (k in out) return null; // a parameter given twice
    out[k] = v;
  }
  return out;
}

export function mountOAuth(app: AnyHono): void {
  const discovery = { "Cache-Control": "public, max-age=300" };
  const resourceDoc = (c: Context) => c.json(protectedResourceMetadata(apiOrigin(c.req.url)), 200, discovery);
  app.get("/.well-known/oauth-protected-resource", resourceDoc);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceDoc);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(authorizationServerMetadata(apiOrigin(c.req.url)), 200, discovery));

  app.post("/oauth/register", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return oauthError(c, "invalid_client_metadata", "the body must be JSON");
    }
    const r = await registerClient(body);
    if (!r.ok) return oauthError(c, r.error, r.description);
    return c.json(
      {
        client_id: r.client.id,
        client_id_issued_at: Math.floor(r.client.createdAt / 1000),
        client_name: r.client.name,
        redirect_uris: r.client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
      NO_STORE,
    );
  });

  app.get("/oauth/authorize", async (c) => {
    const params: Record<string, string[]> = {};
    for (const [k, v] of new URL(c.req.url).searchParams) (params[k] ??= []).push(v);
    const r = await authorize(params, apiOrigin(c.req.url));
    if (r.kind === "page") {
      // Never redirect when the client or redirect_uri is not trusted: an open redirect otherwise. Plain text, no markup.
      return c.body(`Cloudana could not start this sign-in.\n\n${r.message}\n\nReturn to the app you came from and connect again.\n`, 400, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        ...NO_STORE,
      });
    }
    return c.redirect(r.redirect, 302);
  });

  app.post("/oauth/token", async (c) => {
    const f = await formFields(c);
    if (!f) return oauthError(c, "invalid_request", "send the parameters once each, as application/x-www-form-urlencoded");
    if (f.client_secret !== undefined) return oauthError(c, "invalid_client", "public clients only: no client_secret", 401);
    const origin = apiOrigin(c.req.url);
    const r =
      f.grant_type === "authorization_code" ? await redeemCode(f, origin)
      : f.grant_type === "refresh_token" ? await refreshGrant(f, origin)
      : null;
    if (!r) return oauthError(c, "unsupported_grant_type", 'grant_type must be "authorization_code" or "refresh_token"');
    if (!r.ok) return oauthError(c, r.error, r.description);
    return c.json(r.body, 200, NO_STORE);
  });

  app.post("/oauth/revoke", async (c) => {
    const f = await formFields(c);
    if (!f || !f.token) return oauthError(c, "invalid_request", "token is required, as application/x-www-form-urlencoded");
    await revokeToken(f.token, f.client_id);
    return c.body(null, 200, NO_STORE);
  });
}
