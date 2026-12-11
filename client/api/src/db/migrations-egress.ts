/**
 * Egress queries (docs/ABUSE.md §1): an admin asks a node which tenant deployment connected where; the node's answer
 * (matches_json, ≤ 500 connection records) is stored here. Rows older than 30 days are deleted when a new query is made.
 * Idempotent (CREATE … IF NOT EXISTS); mirrored in client/api/schema.sql.
 */
export const EGRESS_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS egress_queries (
    id TEXT PRIMARY KEY, node TEXT NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, dst TEXT, dport INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, answered_at INTEGER, matches_json TEXT, truncated INTEGER NOT NULL DEFAULT 0)`,
  "CREATE INDEX IF NOT EXISTS idx_egress_queries_pending ON egress_queries(node, expires_at) WHERE answered_at IS NULL",
];
