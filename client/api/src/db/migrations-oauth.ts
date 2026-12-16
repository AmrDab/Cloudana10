/**
 * OAuth for MCP clients (docs/MCP.md "Sign in with OAuth", services/oauth.service.ts).
 *
 *   oauth_clients   — dynamically registered public clients (RFC 7591); unused ones are swept after 30 days
 *   oauth_requests  — authorization requests waiting for the owner's consent in the console (10 minutes)
 *   oauth_codes     — authorization codes, sha256 only; single use, 5 minutes; grant_id = what a redemption issued
 *   oauth_grants    — one consented connection: its scopes, the API key it currently holds (the access token) and the
 *                     sha256 of its current and previous refresh token (rotation and reuse detection)
 *   api_keys.grant_id — the grant that minted the key (null: a key made on the Keys page). Every key of one grant shares
 *                     one spend identity: its cap counts the spend of all of them (spend-caps.service), so a refresh
 *                     (a new key) never starts the month again, and a cap change applies to all of them.
 *
 * Idempotent: CREATE … IF NOT EXISTS, and the ALTER tolerates "duplicate column" (lib/schema.ts); mirrored in
 * client/api/schema.sql.
 */
export const OAUTH_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS oauth_requests (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT, code_challenge TEXT NOT NULL,
    scopes TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS idx_oauth_requests_expires ON oauth_requests(expires_at)",
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
    scopes TEXT NOT NULL, monthly_cap_ucld INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, grant_id TEXT)`,
  "CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at)",
  `CREATE TABLE IF NOT EXISTS oauth_grants (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner TEXT NOT NULL, scopes TEXT NOT NULL,
    key_id TEXT, refresh_hash TEXT NOT NULL UNIQUE, prev_refresh_hash TEXT, refresh_expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, refreshed_at INTEGER, revoked_at INTEGER)`,
  "CREATE INDEX IF NOT EXISTS idx_oauth_grants_prev ON oauth_grants(prev_refresh_hash) WHERE prev_refresh_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_oauth_grants_key ON oauth_grants(key_id)",
  "CREATE INDEX IF NOT EXISTS idx_oauth_grants_client ON oauth_grants(client_id)",
  "ALTER TABLE api_keys ADD COLUMN grant_id TEXT",
  "CREATE INDEX IF NOT EXISTS idx_api_keys_grant ON api_keys(grant_id) WHERE grant_id IS NOT NULL",
];
