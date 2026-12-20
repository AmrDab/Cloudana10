/**
 * v1 work-pipeline tables (docs/BUILD_SPEC_V1.md §4), created at runtime so an
 * existing D1 / SQLite database picks them up without a manual migration.
 * The same statements are appended to schema.sql for fresh databases.
 *
 * ensureSchema() runs once per isolate (the promise is cached on success) and is
 * idempotent: CREATE … IF NOT EXISTS, and ALTERs that tolerate "duplicate column". A fingerprint of every statement is
 * kept in schema_meta('schema_hash'): an isolate that finds it current runs one SELECT instead of ~120 sequential
 * statements (the cold start stalled requests 5–20 s, 2026-12-08).
 */
import { getD1 } from "./storage.js";
import { getEnv, isMainnet, MAINNET_CHAIN_ID } from "../config/env.js";
import { log } from "./logger.js";
import { HOSTING_MIGRATIONS } from "../db/migrations-hosting.js";
import { NODE_SECURITY_MIGRATIONS } from "../db/migrations-node-security.js";
import { EGRESS_MIGRATIONS } from "../db/migrations-egress.js";
import { AGENT_BUDGET_MIGRATIONS } from "../db/migrations-agent-budgets.js";
import { OAUTH_MIGRATIONS } from "../db/migrations-oauth.js";

export const V1_TABLES = [
  `CREATE TABLE IF NOT EXISTS nodes (
    address TEXT PRIMARY KEY, payout TEXT, manifest_json TEXT, work_types TEXT,
    throughput_mmac_s REAL DEFAULT 1, jobs_done INTEGER DEFAULT 0, jobs_failed INTEGER DEFAULT 0,
    announced_at INTEGER, bound_at INTEGER, last_seen INTEGER)`,
  `CREATE TABLE IF NOT EXISTS work_jobs (
    id TEXT PRIMARY KEY, owner TEXT, work_type TEXT, n INTEGER, a_json TEXT, b_json TEXT,
    price_ucld INTEGER, public INTEGER DEFAULT 1, status TEXT, node TEXT, sigma TEXT,
    seed_source TEXT, draw_seed TEXT, eligible_hash TEXT, cluster_ok INTEGER,
    assigned_at INTEGER, expires_at INTEGER, result_json TEXT, cert_z TEXT,
    created_at INTEGER, completed_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_work_jobs_status ON work_jobs(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_work_jobs_owner ON work_jobs(owner, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_work_jobs_node ON work_jobs(node, status)`,
  `CREATE INDEX IF NOT EXISTS idx_work_jobs_completed ON work_jobs(status, completed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS reward_entries (
    id TEXT PRIMARY KEY, job_id TEXT, epoch INTEGER, address TEXT, lane TEXT, work_type TEXT,
    amount_ucld INTEGER, vests_at INTEGER, status TEXT, created_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_reward_entries_address ON reward_entries(address, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_reward_entries_epoch ON reward_entries(epoch, status)`,
  // The claw on a failed sampled check (jobs.service submitWork) and epochJobs look entries up by job.
  `CREATE INDEX IF NOT EXISTS idx_reward_entries_job ON reward_entries(job_id)`,
  // Which failed sampled checks (work_jobs.id) cover which clawed entry. An entry stays clawed while any claw covers it,
  // so reversing one claw (POST /v1/admin/claws/{jobId}/reverse) never restores pay another still holds back; entries
  // clawed another way (an operator's claw after a veto) have no row and are never restored.
  `CREATE TABLE IF NOT EXISTS reward_claws (entry_id TEXT NOT NULL, job_id TEXT NOT NULL, PRIMARY KEY (entry_id, job_id))`,
  `CREATE INDEX IF NOT EXISTS idx_reward_claws_job ON reward_claws(job_id)`,
  `CREATE TABLE IF NOT EXISTS epochs (
    id INTEGER PRIMARY KEY, closed_at INTEGER, fees_burned_ucld INTEGER, mint_a_ucld INTEGER,
    mint_b_ucld INTEGER, leaves_json TEXT, root TEXT, tx_hash TEXT, status TEXT)`,
  `CREATE TABLE IF NOT EXISTS verify_tasks (
    id TEXT PRIMARY KEY, job_id TEXT, n INTEGER, a_json TEXT, b_json TEXT, c_json TEXT,
    planted INTEGER, expected TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS verify_verdicts (
    id TEXT PRIMARY KEY, task_id TEXT, session TEXT, address TEXT, verdict TEXT,
    correct INTEGER, created_at INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_verify_verdicts_once ON verify_verdicts(task_id, session)`,
  `CREATE TABLE IF NOT EXISTS waitlist (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('use','provide','verify','datacenter','partner')),
    name TEXT, company TEXT, country TEXT, interests TEXT, details TEXT,
    newsletter INTEGER NOT NULL DEFAULT 0, ref_code TEXT UNIQUE NOT NULL,
    referred_by TEXT, source TEXT, created_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_waitlist_referred_by ON waitlist(referred_by)`,
  // Datacenter fleets: a node announcing with a fleet token binds to the owner's payout.
  // Only sha256(token) is stored; the token itself is shown once at creation.
  `CREATE TABLE IF NOT EXISTS fleets (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT, token_hash TEXT UNIQUE NOT NULL,
    floor_ucld_per_mmac INTEGER, created_at INTEGER, revoked_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_fleets_owner ON fleets(owner, created_at)`,
  // V3 hosting (docs/V3_CONTRACT.md §2). held_ucld = µCLD currently held for the running hour;
  // stop_acked_at = when the node confirmed a stop (NULL while a stop is still owed to the node).
  `CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, template_id TEXT, name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('static','container')),
    spec_json TEXT NOT NULL, sealed_env TEXT, price_ucld_per_hour INTEGER NOT NULL,
    status TEXT NOT NULL, status_reason TEXT, node TEXT, endpoint TEXT,
    assigned_at INTEGER, started_at INTEGER, stopped_at INTEGER,
    last_billed_at INTEGER, last_probe_at INTEGER, probe_fail INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL, held_ucld INTEGER NOT NULL DEFAULT 0, stop_acked_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_owner ON deployments(owner, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_node ON deployments(node, status)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status, created_at)`,
  `CREATE TABLE IF NOT EXISTS deployment_events (
    id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, at INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_events ON deployment_events(deployment_id, at DESC)`,
  // One row per hosting charge; reward_entries.job_id = deployment_bills.id, so epoch close can burn the fee.
  `CREATE TABLE IF NOT EXISTS deployment_bills (
    id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, owner TEXT NOT NULL, node TEXT, provider TEXT,
    fee_ucld INTEGER NOT NULL, billed_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_bills_dep ON deployment_bills(deployment_id, billed_at DESC)`,
  // A node that went offline and lost its deployments to the queue is owed a "stop" for each, until it confirms.
  `CREATE TABLE IF NOT EXISTS deployment_stale_nodes (
    deployment_id TEXT NOT NULL, node TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (deployment_id, node))`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_stale_nodes_node ON deployment_stale_nodes(node)`,
  // Guards one-off data migrations (key 'epoch_seconds' = the EPOCH_SECONDS reward_entries.epoch was computed with).
  `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Price controller state (docs/IMPL_SPEC_2026-10.md): one row, id = 1.
  `CREATE TABLE IF NOT EXISTS price_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), price_nusd_per_tmac INTEGER NOT NULL, ema_nusd_per_tmac REAL NOT NULL,
    stepped_at INTEGER, quote_price INTEGER, quote_expires_at INTEGER)`,
  // Testnet credit caps (routes/v1/dev.ts): one row per wallet / IP bucket / ASN-day, claimed with an atomic upsert
  // (KV is eventually consistent, so concurrent claims all passed a check-then-set there).
  `CREATE TABLE IF NOT EXISTS testnet_claims (key TEXT PRIMARY KEY, at INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 1)`,
  // Testnet invite list (scripts/testnet-invites.mjs): lowercase wallets that skip the per-IP and per-ASN credit caps.
  `CREATE TABLE IF NOT EXISTS testnet_invites (wallet TEXT PRIMARY KEY, note TEXT, added_at INTEGER NOT NULL)`,
  // Node request nonces (middleware/node-auth.ts): INSERT … ON CONFLICT DO NOTHING makes the replay check atomic.
  `CREATE TABLE IF NOT EXISTS node_nonces (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_node_nonces_expires ON node_nonces(expires_at)`,
  `CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at)`,
  `CREATE TABLE IF NOT EXISTS login_nonces (key TEXT PRIMARY KEY, message TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_login_nonces_expires ON login_nonces(expires_at)`,
  // GPU endpoint keys (docs/V4_ENDPOINTS_CONTRACT.md): the key itself is shown once; only its sha256 is kept.
  `CREATE TABLE IF NOT EXISTS endpoint_keys (
    id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL,
    created_at INTEGER NOT NULL, revoked_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_endpoint_keys_dep ON endpoint_keys(deployment_id, created_at)`,
  // Developer API keys (ENGINEERING_BACKLOG B-7): sha256 of the token, JSON scopes, optional expiry, revocation time.
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, expires_at INTEGER, revoked_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner, created_at DESC)`,
  // Report a problem (docs/V4_VERIFIED_SERVICES.md §5): one row per report; ≤ REPORTS_PER_DAY per owner per UTC day.
  `CREATE TABLE IF NOT EXISTS deployment_reports (
    id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL,
    probe_ok INTEGER, forgiven_ucld INTEGER NOT NULL DEFAULT 0, note TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_reports_owner ON deployment_reports(owner, at)`,
  // Storage phase 1 (docs/V4_STORAGE_PHASE1_CONTRACT.md §B): objects (job artifacts), provider copies, node-day checks.
  `CREATE TABLE IF NOT EXISTS storage_objects (
    id TEXT PRIMARY KEY, size INTEGER NOT NULL, leaves INTEGER NOT NULL, created_at INTEGER NOT NULL, next_attempt_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_storage_objects_due ON storage_objects(next_attempt_at) WHERE next_attempt_at IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS storage_copies (
    id TEXT PRIMARY KEY, object_id TEXT NOT NULL, copy_idx INTEGER NOT NULL, node TEXT NOT NULL, nonce TEXT NOT NULL,
    root TEXT NOT NULL, state TEXT NOT NULL, fetches INTEGER NOT NULL DEFAULT 0, assigned_at INTEGER NOT NULL,
    held_at INTEGER, checked_at INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_copies_live ON storage_copies(object_id, copy_idx) WHERE state <> 'dropping'`,
  `CREATE INDEX IF NOT EXISTS idx_storage_copies_node ON storage_copies(node, state)`,
  `CREATE INDEX IF NOT EXISTS idx_storage_copies_object ON storage_copies(object_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_storage_copies_pending ON storage_copies(assigned_at) WHERE state = 'pending'`,
  `CREATE INDEX IF NOT EXISTS idx_storage_copies_suspect ON storage_copies(checked_at) WHERE state = 'suspect'`,
  `CREATE INDEX IF NOT EXISTS idx_storage_objects_created ON storage_objects(created_at)`,
  `CREATE TABLE IF NOT EXISTS storage_checks (
    node TEXT NOT NULL, day INTEGER NOT NULL, samples INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (node, day))`,
  // The artifacts cron reads only jobs it hasn't moved yet.
  `CREATE INDEX IF NOT EXISTS idx_work_jobs_unmoved ON work_jobs(completed_at) WHERE status = 'done' AND artifact IS NULL`,
  // Abuse switch (docs/TRUST_TIERS.md §4): a suspended wallet creates no deployments; an admin lifts it (row deleted).
  `CREATE TABLE IF NOT EXISTS account_suspensions (address TEXT PRIMARY KEY, suspended_at INTEGER NOT NULL, reason TEXT NOT NULL)`,
  // Encrypted workstation volumes (docs/WORKSTATIONS.md §11.3): the volume key, sealed to the node that holds the volume.
  `CREATE TABLE IF NOT EXISTS deployment_volume_keys (
    deployment_id TEXT NOT NULL, node TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (deployment_id, node))`,
  // Provider dashboard: heartbeats per node-hour (hour = floor(ms / 3_600_000)) for uptime, and the node's own events
  // (agent started / upgraded, capabilities changed, back online). Pruned by the duties cron (node-stats.service.ts).
  `CREATE TABLE IF NOT EXISTS node_uptime (address TEXT NOT NULL, hour INTEGER NOT NULL, beats INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (address, hour))`,
  `CREATE TABLE IF NOT EXISTS node_events (id TEXT PRIMARY KEY, address TEXT NOT NULL, at INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_node_events ON node_events(address, at)`,
  // Spend caps (docs/SPEND_CAPS.md): one monthly hosting cap per owner in µCLD; month-to-date spend is summed from
  // deployment_bills by owner since the start of the UTC month.
  `CREATE TABLE IF NOT EXISTS spend_caps (owner TEXT PRIMARY KEY, monthly_cap_ucld INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_bills_owner ON deployment_bills(owner, billed_at)`,
  // Idempotency keys (docs/AGENT_API.md, middleware/idempotency.ts): one row per (owner, Idempotency-Key) for 24 h.
  // status NULL = in flight since created_at; otherwise the stored answer (status + body) a retry replays.
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    owner TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, status INTEGER, body TEXT,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (owner, key))`,
  `CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires ON idempotency_keys(expires_at)`,
  // Mainnet refunds of unspent escrow (owner decision M0.4, refunds.service.ts): requested (credits already debited; one
  // open row per address and epoch) → posted (in a closed epoch's leaf) → settled; a vetoed epoch's go back to
  // requested; an operator may cancel a requested one (credits back). Testnet never writes here.
  `CREATE TABLE IF NOT EXISTS escrow_refunds (
    id TEXT PRIMARY KEY, address TEXT NOT NULL, amount_ucld INTEGER NOT NULL, epoch INTEGER NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, last_request_id TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_escrow_refunds_address ON escrow_refunds(address, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_escrow_refunds_epoch ON escrow_refunds(epoch, status)`,
];

const BALANCE_COLUMNS = [
  "ALTER TABLE balances ADD COLUMN balance_ucld INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE balances ADD COLUMN held_ucld INTEGER NOT NULL DEFAULT 0",
  // One-time bind code: only the node operator sees it (printed by the agent), so
  // knowing a node's address is not enough to claim its payouts.
  "ALTER TABLE nodes ADD COLUMN bind_code TEXT",
  // Set when a node joined through a fleet token (datacenter onboarding).
  "ALTER TABLE nodes ADD COLUMN fleet_id TEXT",
  // Uncompressed secp256k1 public key of the node's identity key (sealed secrets, V3 §6).
  "ALTER TABLE nodes ADD COLUMN pubkey TEXT",
  // Workstations (docs/WORKSTATIONS.md): stored as kind 'container' (the kind CHECK cannot be altered
  // in place) with workstation = 1; ssh_endpoint = "host:port" reported by the node.
  "ALTER TABLE deployments ADD COLUMN workstation INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE deployments ADD COLUMN ssh_endpoint TEXT",
  // Workstation web token the node could not put in the URL (code-server password); owner-only.
  "ALTER TABLE deployments ADD COLUMN web_token TEXT",
  // 1 = the owner asked to delete the workstation's volume too: the node gets action "purge" until it confirms
  // (stop_acked_at). It stays 1 after: the volume is gone, so the workstation cannot be started again.
  "ALTER TABLE deployments ADD COLUMN purge_pending INTEGER NOT NULL DEFAULT 0",
  // Settlement v2: the treasury is posted as an amount, not a leaf; settled_at feeds /network lastSettledEpochAt.
  "ALTER TABLE epochs ADD COLUMN treasury_ucld INTEGER",
  "ALTER TABLE epochs ADD COLUMN settled_at INTEGER",
  // Verification failures per job: after MAX_JOB_ATTEMPTS the job fails and its hold is released.
  "ALTER TABLE work_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
  // Relay (docs/V4_RELAY_CONTRACT.md): last heartbeat with an open relay socket; deployments served through it.
  "ALTER TABLE nodes ADD COLUMN relay_at INTEGER",
  "ALTER TABLE deployments ADD COLUMN relayed INTEGER NOT NULL DEFAULT 0",
  // GPU endpoints (docs/V4_ENDPOINTS_CONTRACT.md): a parent row (replicas > 0, never on a node) and its replica
  // rows (parent_id), each an ordinary relayed container. last_logs = the node's `docker logs` tail on failure.
  "ALTER TABLE deployments ADD COLUMN parent_id TEXT",
  "ALTER TABLE deployments ADD COLUMN replicas INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE deployments ADD COLUMN last_logs TEXT",
  // Last passing probe: an outage (from here on) is not charged; the time served before it is.
  "ALTER TABLE deployments ADD COLUMN last_ok_at INTEGER",
  // Job artifacts (docs/V4_STORAGE_PHASE1_CONTRACT.md §A): R2 key once a finished job's matrices left D1.
  "ALTER TABLE work_jobs ADD COLUMN artifact TEXT",
  // Inconclusive probes in a row: the third counts as a failure (docs/V4_STORAGE_PHASE1_CONTRACT.md review #2).
  "ALTER TABLE deployments ADD COLUMN probe_inconclusive INTEGER NOT NULL DEFAULT 0",
  // Start timeouts so far (deployment-duties G4): after DEPLOY_START_ATTEMPTS the deployment fails and its hold is released.
  "ALTER TABLE deployments ADD COLUMN start_attempts INTEGER NOT NULL DEFAULT 0",
  // Endpoint replicas re-queued for never being sealed (counted apart from start timeouts).
  "ALTER TABLE deployments ADD COLUMN seal_timeouts INTEGER NOT NULL DEFAULT 0",
  // The eligible set a job's draw ran over (sorted Candidate[] JSON), published at GET /v1/draws/{id} for replay.
  "ALTER TABLE work_jobs ADD COLUMN eligible_json TEXT",
  // Set in the same transaction that captures the fee and writes the rewards (jobs.service submitWork).
  "ALTER TABLE work_jobs ADD COLUMN fee_captured_at INTEGER",
  // Sampled transcript re-execution (ENGINEERING_BACKLOG B-6): NULL = not sampled, 'passed', 'failed' or 'reversed'.
  "ALTER TABLE work_jobs ADD COLUMN sample_check TEXT",
  // The root the guardian vetoed: closeEpochs parks the epoch while a close would rebuild it (owner decision D3).
  "ALTER TABLE epochs ADD COLUMN vetoed_root TEXT",
  // Protocol work (owner decision D1): a job the orchestrator issued to an idle node (owner 'protocol', price 0). Its
  // lane-B entry carries the verified units; the amount is set at close from what is left of the epoch's budget.
  "ALTER TABLE work_jobs ADD COLUMN protocol INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE reward_entries ADD COLUMN units INTEGER",
  // When a heartbeat handed the assignment to the node: the node's throughput sample (the draw weight) is measured from
  // here to the submit, so the wait for the next heartbeat is not counted as compute.
  "ALTER TABLE work_jobs ADD COLUMN delivered_at INTEGER",
  // Storage phase 1 (docs/V4_STORAGE_PHASE1_CONTRACT.md §B): quota, network identity, check schedule and standing.
  "ALTER TABLE nodes ADD COLUMN storage_quota_mb INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE nodes ADD COLUMN net_prefix TEXT",
  "ALTER TABLE nodes ADD COLUMN asn INTEGER",
  "ALTER TABLE nodes ADD COLUMN storage_next_check_at INTEGER",
  "ALTER TABLE nodes ADD COLUMN storage_cooldown_until INTEGER",
  "ALTER TABLE nodes ADD COLUMN storage_backoff_until INTEGER",
  "ALTER TABLE nodes ADD COLUMN storage_strikes INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE nodes ADD COLUMN storage_passed_days INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE nodes ADD COLUMN storage_open_day INTEGER",
  "ALTER TABLE nodes ADD COLUMN storage_inconclusive INTEGER NOT NULL DEFAULT 0",
  // Node state model (ENGINEERING_BACKLOG B-8): active | draining (owner: no new work) | suspended (admin: no work,
  // live deployments re-queued, no relay ticket).
  "ALTER TABLE nodes ADD COLUMN state TEXT NOT NULL DEFAULT 'active'",
  "ALTER TABLE nodes ADD COLUMN state_reason TEXT",
  "ALTER TABLE nodes ADD COLUMN state_at INTEGER",
  // Challenge-mode work (ENGINEERING_BACKLOG B-26): a non-matmul job's input, the node's commitment, the segments drawn
  // after it was stored and the answer deadline (NULL for matmul).
  "ALTER TABLE work_jobs ADD COLUMN input_json TEXT",
  "ALTER TABLE work_jobs ADD COLUMN commitment_json TEXT",
  "ALTER TABLE work_jobs ADD COLUMN challenge_json TEXT",
  "ALTER TABLE work_jobs ADD COLUMN challenge_expires_at INTEGER",
  // The node's payout wallet when its commitment was stored: a failed challenge claws this wallet whatever the node's
  // binding says by then (unbinding mid-challenge must not evade the claw).
  "ALTER TABLE work_jobs ADD COLUMN commit_payout TEXT",
  // Challenge-mode inputs in the artifact store (B-26 follow-up): the key (input_json is then NULL) and sha256 of the JSON.
  "ALTER TABLE work_jobs ADD COLUMN input_ref TEXT",
  "ALTER TABLE work_jobs ADD COLUMN input_hash TEXT",
  // Trust tiers (docs/TRUST_TIERS.md §3 rule 3): set by an admin; only verified fleets take trust "verified" deployments.
  "ALTER TABLE fleets ADD COLUMN verified_at INTEGER",
  // Provider dashboard: the node's last usage report (load, memory, disk, per-deployment CPU/memory; heartbeat `usage`).
  "ALTER TABLE nodes ADD COLUMN usage_json TEXT",
  "ALTER TABLE nodes ADD COLUMN usage_at INTEGER",
  // Resume (docs/WORKSTATIONS.md §11.4): the node that holds a workstation's volume, set when it is started again there
  // (the owner's POST /deployments/{id}/start, or reopening an encrypted volume after the node restarted). While set,
  // no re-queue moves it to another node: if it cannot start on this one it goes back to stopped.
  "ALTER TABLE deployments ADD COLUMN volume_node TEXT",
  // Regions (docs/REGIONS.md): the node's region as Cloudflare places its requests, and an admin-set region per fleet
  // that wins for all of its nodes. spec.placement.region runs only where they match.
  "ALTER TABLE nodes ADD COLUMN region TEXT",
  "ALTER TABLE fleets ADD COLUMN region_override TEXT",
  // Provider heartbeat: when the duties cron saw the node stop beating (a "went offline" event); the next beat clears it.
  "ALTER TABLE nodes ADD COLUMN offline_at INTEGER",
  // Kept volumes are billed while stopped (owner decision 2026-12-14, docs/PRICES_USD.md): billed up to here (null: from stopped_at).
  "ALTER TABLE deployments ADD COLUMN volume_billed_at INTEGER",
  // Labels (docs/AGENT_API.md): the owner's key/value tags as a JSON object; NULL = none.
  "ALTER TABLE deployments ADD COLUMN labels_json TEXT",
  // Queue deadline (QUEUE_DEADLINE_SECONDS): when a deployment last started waiting for a node (NULL: created_at).
  "ALTER TABLE deployments ADD COLUMN queued_at INTEGER",
];

// escrow_refunds made before last_request_id existed (dev and test databases of the first M3 commit): the column, then
// its index. On a fresh database the ALTER is a tolerated "duplicate column".
const REFUND_MIGRATIONS = [
  "ALTER TABLE escrow_refunds ADD COLUMN last_request_id TEXT",
  "CREATE INDEX IF NOT EXISTS idx_escrow_refunds_request ON escrow_refunds(last_request_id)",
];

// One-time move of the legacy REAL balance into integer µCLD. Zeroing `balance`
// in the same statement makes it run at most once per row.
const MIGRATE_BALANCES =
  "UPDATE balances SET balance_ucld = CAST(ROUND(balance * 1000000) AS INTEGER), balance = 0 " +
  "WHERE balance_ucld = 0 AND balance > 0";

let ready: Promise<void> | null = null;
/** guardNetwork has passed once in this isolate (schemaGate: until then a mainnet API serves nothing). */
let networkVerified = false;

/** FNV-1a over every schema statement: changes whenever a table, column or migration is added. */
function fingerprint(statements: string[]): string {
  let h = 0x811c9dc5;
  for (const ch of statements.join("\n")) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${statements.length}-${h.toString(16)}`;
}
export const SCHEMA_HASH = fingerprint([...V1_TABLES, ...BALANCE_COLUMNS, ...NODE_SECURITY_MIGRATIONS, ...HOSTING_MIGRATIONS, ...EGRESS_MIGRATIONS, ...AGENT_BUDGET_MIGRATIONS, ...OAUTH_MIGRATIONS, ...REFUND_MIGRATIONS, MIGRATE_BALANCES]);

async function run(): Promise<void> {
  const db = getD1();
  // Up to date: only the two env-dependent migrations (one SELECT each when nothing changed).
  const current = await db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_hash'").first<{ value: string }>().catch(() => null);
  if (current?.value === SCHEMA_HASH) {
    await guardNetwork(db);
    await migrateEpochs(db);
    await migratePriceUnit(db);
    return;
  }
  // Before any DDL or data migration: a mainnet API must never touch (or settle) a testnet database.
  const stamp = await checkNetwork(db);
  for (const sql of V1_TABLES) await db.prepare(sql).run();
  if (stamp) await stampMainnet(db);
  networkVerified = true;
  for (const sql of [...BALANCE_COLUMNS, ...NODE_SECURITY_MIGRATIONS, ...HOSTING_MIGRATIONS, ...EGRESS_MIGRATIONS, ...AGENT_BUDGET_MIGRATIONS, ...OAUTH_MIGRATIONS, ...REFUND_MIGRATIONS]) {
    try {
      await db.prepare(sql).run();
    } catch (err) {
      if (!/duplicate column/i.test(String(err instanceof Error ? err.message : err))) throw err;
    }
  }
  await db.prepare(MIGRATE_BALANCES).run();
  await migrateEpochs(db);
  await migratePriceUnit(db);
  await db
    .prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(SCHEMA_HASH)
    .run();
}

/** The database belongs to the other network (guardNetwork). Never transient: requests get 503, the cron runs nothing. */
export class NetworkMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkMismatch";
  }
}

/**
 * Testnet balances are not carried over to mainnet (tasks/todo.md M3): mainnet runs on a fresh D1 database. A mainnet
 * API stamps an empty database schema_meta('chain_id') = 8453 on its first request and refuses (every request fails,
 * nothing is written) one that already holds balances, rewards, epochs, jobs, nodes or deployments without that stamp,
 * so testnet credits can never be spent, refunded or posted on mainnet. A testnet API refuses a mainnet-stamped
 * database. Refusals throw NetworkMismatch: schemaGate() turns it into 503s for requests and a skipped cron tick. On testnet this is one SELECT and writes nothing. Exported for its test; ensureSchema() is the caller.
 */
export async function guardNetwork(db = getD1()): Promise<void> {
  if (await checkNetwork(db)) await stampMainnet(db);
  networkVerified = true;
}

/**
 * The read-only half of guardNetwork, safe before any table exists: throws NetworkMismatch, or returns true when a
 * mainnet API must stamp this (empty, unstamped) database.
 */
async function checkNetwork(db: D1Database): Promise<boolean> {
  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
  const has = new Set((tables.results ?? []).map((t) => t.name));
  const stamp = has.has("schema_meta")
    ? (await db.prepare("SELECT value FROM schema_meta WHERE key = 'chain_id'").first<{ value: string }>())?.value
    : undefined;
  if (!isMainnet()) {
    if (stamp === String(MAINNET_CHAIN_ID)) throw new NetworkMismatch("this database belongs to Base mainnet (chain 8453); the API is configured for testnet");
    return false;
  }
  if (stamp === String(MAINNET_CHAIN_ID)) return false;
  if (stamp !== undefined) throw new NetworkMismatch(`this database is stamped for chain ${stamp}; mainnet needs a fresh D1 database`);
  const present = ["balances", "reward_entries", "epochs", "work_jobs", "nodes", "deployments"].filter((t) => has.has(t));
  if (present.length) {
    const used = await db.prepare(`SELECT ${present.map((t) => `EXISTS (SELECT 1 FROM ${t})`).join(" OR ")} AS used`).first<{ used: number }>();
    if (used?.used) {
      throw new NetworkMismatch("mainnet needs a fresh D1 database: this one holds testnet data (balances, rewards, epochs, jobs, nodes or deployments)");
    }
  }
  return true;
}

async function stampMainnet(db: D1Database): Promise<void> {
  await db.prepare("INSERT INTO schema_meta (key, value) VALUES ('chain_id', ?) ON CONFLICT(key) DO NOTHING").bind(String(MAINNET_CHAIN_ID)).run();
  log.api.info("[schema] fresh database stamped for Base mainnet (chain 8453)");
}

/**
 * Prices moved from nano-CLD to nano-dollars per tera-MAC (docs/TOKENOMICS_USD_PRICING.md). A database made before
 * that has price_state in nCLD: its columns are renamed and its values converted at USD_PER_CLD, and an open quote is
 * dropped, in one transaction. schema_meta('price_unit') makes it run once; a fresh database only records the unit.
 */
export async function migratePriceUnit(db = getD1()): Promise<void> {
  const meta = await db.prepare("SELECT value FROM schema_meta WHERE key = 'price_unit'").first<{ value: string }>();
  if (meta?.value === "nusd") return;
  const cols = await db.prepare("SELECT name FROM pragma_table_info('price_state')").all<{ name: string }>();
  const legacy = (cols.results ?? []).some((c) => c.name === "price_ncld_per_tmac");
  const rate = getEnv().USD_PER_CLD;
  const stmts = legacy
    ? [
        db.prepare("ALTER TABLE price_state RENAME COLUMN price_ncld_per_tmac TO price_nusd_per_tmac"),
        db.prepare("ALTER TABLE price_state RENAME COLUMN ema_ncld_per_tmac TO ema_nusd_per_tmac"),
        db
          .prepare(
            "UPDATE price_state SET price_nusd_per_tmac = MAX(1, CAST(ROUND(price_nusd_per_tmac * ?) AS INTEGER)), " +
              "ema_nusd_per_tmac = ema_nusd_per_tmac * ?, quote_price = NULL, quote_expires_at = NULL",
          )
          .bind(rate, rate),
      ]
    : [];
  stmts.push(db.prepare("INSERT INTO schema_meta (key, value) VALUES ('price_unit', 'nusd') ON CONFLICT(key) DO UPDATE SET value = excluded.value"));
  await db.batch(stmts);
}

/**
 * reward_entries.epoch is floor(created_at / (EPOCH_SECONDS × 1000)). When EPOCH_SECONDS changes
 * (120 s → 3600 s on testnet) — or on the first run of a database that predates schema_meta — the
 * unsettled settlement rows were made under the old split, budget and contract, which the v2
 * Settlement would reject (treasury < 3%, epochs before genesis): pending A/B/treasury entries and
 * closed/posted epochs (with their posted entries) are voided as 'clawed'. Verifier points are only
 * re-bucketed. schema_meta('epoch_seconds') makes this a no-op until the setting changes again.
 * Exported for its test; ensureSchema() is the caller.
 */
export async function migrateEpochs(db = getD1()): Promise<void> {
  const epochSeconds = String(getEnv().EPOCH_SECONDS);
  const meta = await db.prepare("SELECT value FROM schema_meta WHERE key = 'epoch_seconds'").first<{ value: string }>();
  if (meta?.value === epochSeconds) return;
  const r = await db
    .prepare("UPDATE reward_entries SET epoch = CAST(created_at / ? AS INTEGER) WHERE status = 'pending' AND lane = 'verify'")
    .bind(Number(epochSeconds) * 1000)
    .run();
  const voided = await db
    .prepare(
      "UPDATE reward_entries SET status = 'clawed' WHERE lane IN ('A','B','treasury') AND (status = 'pending' OR " +
        "(status = 'posted' AND epoch IN (SELECT id FROM epochs WHERE status IN ('closed','posted'))))",
    )
    .run();
  await db.prepare("UPDATE epochs SET status = 'void' WHERE status IN ('closed','posted')").run();
  // Claw coverage refers to entries on the old epoch scale (just voided): a later reverse must not resurrect them.
  await db.prepare("DELETE FROM reward_claws").run().catch(() => undefined);
  await db
    .prepare("INSERT INTO schema_meta (key, value) VALUES ('epoch_seconds', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(epochSeconds)
    .run();
  log.api.warn(
    `[schema] EPOCH_SECONDS ${meta?.value ?? "unset"} → ${epochSeconds}: re-bucketed ${r.meta?.changes ?? 0} verifier entries, voided ${voided.meta?.changes ?? 0} unsettled settlement entries`,
  );
}

/**
 * ensureSchema for request and cron entry points. "mismatch": the database belongs to the other network. "unverified":
 * a mainnet API whose ensureSchema failed before guardNetwork ever passed in this isolate (it cannot tell which
 * network the database is), so it fails closed. Either way the caller serves nothing and runs no job. Any other
 * failure is treated as transient, as before: logged by ensureSchema, retried on the next call, and the caller goes on
 * (testnet behaves exactly as it always has).
 */
export async function schemaGate(): Promise<"ok" | "mismatch" | "unverified"> {
  try {
    await ensureSchema();
    return "ok";
  } catch (err) {
    if (err instanceof NetworkMismatch) return "mismatch";
    return isMainnet() && !networkVerified ? "unverified" : "ok";
  }
}

/** Create/upgrade the v1 tables once per isolate. Retries on the next call if it failed. */
export function ensureSchema(): Promise<void> {
  if (!ready) {
    ready = run().catch((err) => {
      ready = null;
      log.api.error("[schema] ensureSchema failed:", err);
      throw err;
    });
  }
  return ready;
}
