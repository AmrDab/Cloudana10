/**
 * Budgets for API keys and spend alerts (docs/SPEND_CAPS.md "API key caps", "Webhooks").
 *
 *   api_keys.monthly_cap_ucld  — the key's own monthly hosting cap (null: none); set and changed by the wallet only
 *   api_keys.deployment_id     — the key works only on this deployment's routes (null: any)
 *   deployments.created_by_key — the API key that created it (null: a wallet session); its spend counts to that key
 *   account_webhooks           — one spend webhook per owner, with the secret its deliveries are signed with
 *   webhook_events             — the outbox: each event once (once_key per cap and month), delivered by the cron
 *
 * Idempotent: the ALTERs run the way lib/schema.ts runs BALANCE_COLUMNS (tolerate "duplicate column"), the rest is
 * CREATE … IF NOT EXISTS. Mirrored in client/api/schema.sql.
 */
export const AGENT_BUDGET_MIGRATIONS: string[] = [
  "ALTER TABLE api_keys ADD COLUMN monthly_cap_ucld INTEGER",
  "ALTER TABLE api_keys ADD COLUMN deployment_id TEXT",
  "ALTER TABLE deployments ADD COLUMN created_by_key TEXT",
  "CREATE INDEX IF NOT EXISTS idx_deployments_created_by_key ON deployments(created_by_key) WHERE created_by_key IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS account_webhooks (owner TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  `CREATE TABLE IF NOT EXISTS webhook_events (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, type TEXT NOT NULL, once_key TEXT UNIQUE, data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, done_at INTEGER)`,
  "CREATE INDEX IF NOT EXISTS idx_webhook_events_due ON webhook_events(created_at) WHERE done_at IS NULL",
];
