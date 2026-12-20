/**
 * Validated runtime configuration — the one place that reads process.env.
 *
 * Parsed lazily on first use: on the Cloudflare Worker, bindings are copied
 * into process.env per request by worker.ts, so nothing here may run at import
 * time. The parsed result is cached; tests call resetEnv() between cases.
 *
 * Rules: anything with a safe default gets one here so services stop inventing
 * their own; anything secret or deployment-specific is optional and the
 * consuming service decides how to degrade when it is absent (and says so in
 * its response — never silently).
 */
import { z } from "zod";
import { log } from "../lib/logger.js";

const flag = (def: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => (v === undefined ? def : v === "true" || v === "1"));

const int = (def: number) => z.coerce.number().int().default(def);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x address");
const hex32 = z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/, "expected a 32-byte hex key");
/** A comma list of URLs with one of `protocols` ("https:", "wss:", …); empty or unset → undefined. */
const urlList = (protocols: string[]) =>
  z
    .string()
    .optional()
    .transform((raw, ctx) => {
      const list = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      for (const u of list) {
        let protocol: string | null = null;
        try {
          protocol = new URL(u).protocol;
        } catch {
          /* not a URL */
        }
        if (!protocol || !protocols.includes(protocol)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${u}: expected a ${protocols.join(" or ")} URL` });
          return z.NEVER;
        }
      }
      return list.length ? list : undefined;
    });

export const envSchema = z.object({
  // ── Runtime ──────────────────────────────────────────────────────────────
  PORT: int(7002),
  APP_URL: z.string().url().default("http://localhost:3000"),
  CLOUDANA_DB_PATH: z.string().default("./data/cloudana.sqlite"),
  /**
   * OAuth for MCP clients (docs/MCP.md): the API's public origin, the issuer and the base of the MCP resource. Unset: the
   * origin of the request (api.cloudana.io, a preview URL, localhost). Set it when a proxy changes the scheme or host.
   */
  PUBLIC_API_URL: z.string().url().optional(),
  /** The console's base URL (its /control root): /oauth/authorize sends the owner to {CONSOLE_URL}/oauth/consent. */
  CONSOLE_URL: z.string().url().default("https://app.cloudana.io/control"),

  // ── Auth / internal ──────────────────────────────────────────────────────
  JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),
  /** Set during a secret rotation: tokens signed with it keep verifying until they expire. */
  JWT_SECRET_PREVIOUS: z.string().min(1).optional(),
  // Unix seconds after which JWT_SECRET_PREVIOUS is ignored (set it to rotation time + JWT_TTL_SECONDS). Without it the
  // previous secret is not accepted at all: a leaked old secret must not mint sessions indefinitely.
  JWT_SECRET_PREVIOUS_UNTIL: z.coerce.number().int().positive().optional(),
  /** Wallet session lifetime (POST /v1/auth/logout ends one earlier). */
  JWT_TTL_SECONDS: int(86_400),
  /** How long an isolate trusts an API-key lookup; a revocation elsewhere lands within this. */
  API_KEY_CACHE_SECONDS: int(30),
  INTERNAL_API_KEY: z.string().min(16).optional(),

  // ── Chain (read-only; the API Worker holds no chain key) ──────────────────
  /** "base" (or CHAIN_ID 8453) switches on mainnet mode: see MAINNET_OVERRIDES below. */
  CHAIN_NETWORK: z.enum(["baseSepolia", "base"]).default("baseSepolia"),
  CHAIN_ID: z.coerce.number().int().optional(),
  /**
   * Mainnet only: the settlement's genesisTimestamp (unix seconds). Lets the API compute the subsidy allowance from the
   * schedule when the chain's allowance(epoch) cannot be read (chain-allowance.service.ts).
   */
  GENESIS_TIMESTAMP: z.coerce.number().int().positive().optional(),
  /** Generic read-only RPC fallback (config/contracts.ts getRpcUrl); CHAIN_RPC_URL below takes precedence. */
  RPC_URL: z.string().url().optional(),

  // ── Node runtime (src/index.ts) ──────────────────────────────────────────
  /** Run the Worker's cron duties on a 60 s timer (dead-node requeue, start timeouts, assignment, price, deposits). */
  NODE_CRON_ENABLED: flag(true),
  /** Job artifacts on disk under this directory (lib/artifacts.ts fsArtifacts); unset → matrices stay in SQLite. */
  ARTIFACTS_DIR: z.string().min(1).optional(),
  /**
   * The Node relay's internal origin (e.g. http://relay:8788): probes and status go to {RELAY_INTERNAL_URL}/proxy|/status|/kick
   * with the x-relay-* headers and X-Internal-Key (lib/relay.ts relayOverHttp). Needs INTERNAL_API_KEY. Unset → no relay.
   */
  RELAY_INTERNAL_URL: z.string().url().optional(),
  /**
   * Offline GeoIP for node region/ASN where requests carry no request.cf: one MMDB file or a comma list (e.g. DB-IP Lite
   * city + ASN, or MaxMind GeoLite2 City + ASN; lib/geoip.ts). Unset → region and ASN stay as stored.
   */
  GEOIP_DB_PATH: z.string().min(1).optional(),
  /** Public API and relay endpoints, in order of preference (comma lists): GET /v1/network endpoints, the relay ticket's urls. */
  API_URLS: urlList(["https:", "http:"]),
  RELAY_URLS: urlList(["wss:", "ws:"]),

  // ── v1 work pipeline (docs/BUILD_SPEC_V1.md) ────────────────────────────
  /** Enables POST /v1/dev/credits. Never set in production. */
  DEV_MODE: flag(false),
  /** Public testnet: /v1/dev/credits gives 10 test CLD once per wallet per day. Never on a value-bearing deployment. */
  TESTNET_CREDITS: flag(false),
  /** Testnet 3600 / 3600; mainnet 86400 / 604800 (docs/IMPL_SPEC_2026-10.md). */
  EPOCH_SECONDS: int(3600),
  VEST_B_SECONDS: int(3600),
  SUBSIDY_RHO: z.coerce.number().min(0).max(1).default(0.04), // capped at RHO_MAX (ledger.service.ts)
  CLUSTER_N_MIN: int(3),
  CLUSTER_S_CAP: z.coerce.number().min(0).max(1).default(0.5),
  // Prices are quoted in US dollars and settled in CLD (docs/TOKENOMICS_USD_PRICING.md, docs/PRICES_USD.md).
  /** The reference rate: US dollars per CLD. Testnet: a fixed $0.10; after listing a TWAP replaces it (behind a flag). */
  USD_PER_CLD: z.coerce.number().positive().default(0.1),
  /** Initial/reset price in nano-dollars per tera-MAC (≈ $2.02 per H100-hour); the hourly controller moves it from here. */
  PRICE_NUSD_PER_TMAC: int(1400),
  /** Flat part of every job fee, US dollars. */
  BASE_FEE_USD: z.coerce.number().min(0).default(0.0001),
  PRICE_CONTROLLER: z.enum(["on", "off"]).default("on"),
  /** Lane-B subsidy per epoch: 80 % of the chain allowance for a 1 h epoch at 1M supply, 8 %/yr. */
  EPOCH_SUBSIDY_BUDGET_UCLD: int(7_300_000),
  /**
   * Protocol work (owner decision D1, 2026-10-28): with the queue empty, the orchestrator issues its own matmul jobs to
   * idle nodes; what is left of the epoch's lane-B budget after paid jobs' subsidies is minted to them pro rata by
   * verified units (jobs.service issueProtocolWork, ledger.service fitProtocolB). Switch on with the contract deploy.
   */
  PROTOCOL_WORK: z.enum(["on", "off"]).default("off"),
  /** Most of an epoch's lane-B budget protocol work may take (owner 2026-12-17: half); the unused rest is never minted. */
  PROTOCOL_B_MAX_SHARE: z.coerce.number().min(0).max(1).default(0.5),
  /**
   * Community hosting (docs/TRUST_TIERS.md §3 rule 5, an owner decision): while off, a container, workstation or endpoint
   * with trust "community" is refused at create. Switch on only once gVisor, the egress policy, relay-only access and
   * encrypted volumes are live and tested.
   */
  COMMUNITY_HOSTING: z.enum(["on", "off"]).default("off"),
  NODE_ACTIVE_SECONDS: int(45),
  ASSIGNMENT_TTL_SECONDS: int(60),
  // Sampled verification (ENGINEERING_BACKLOG B-6): Freivalds on every matmul job; the full transcript is re-executed
  // on a random 1 in VERIFY_SAMPLE_K (1 = every job). A job's provider pay is booked into the epoch after the one
  // PAY_HOLD_SECONDS ahead, so it stays clawable for at least PAY_HOLD_SECONDS, by a failed sampled check of any node
  // paying the same wallet (0 = no hold; else at least EPOCH_SECONDS).
  VERIFY_SAMPLE_K: int(10),
  // A node's first VERIFY_WARMUP_JOBS verified jobs are re-executed every time (owner decision D4, 2026-10-28): a
  // throw-away identity that cheats and leaves is caught on its first lazy job. 0 = no warm-up.
  VERIFY_WARMUP_JOBS: int(10),
  // Challenge-mode work (ENGINEERING_BACKLOG B-26): seconds a node has to answer the segments drawn after its commitment;
  // a late or missing answer is a failed check (claw + suspension).
  CHALLENGE_TTL_SECONDS: int(30),
  PAY_HOLD_SECONDS: int(86_400),
  /** Source of the assignment seed (latest block hash). Unset → local fallback seed. */
  CHAIN_RPC_URL: z.string().url().optional(),
  /** v2 CloudanaSettlement on Base Sepolia; the Deposited watcher is inactive while unset. */
  SETTLEMENT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  DEPOSIT_WATCHER_START_BLOCK: z.coerce.number().int().nonnegative().optional(),
  /** Blocks behind the chain head the deposit watcher stays, so a reorged Deposited log is never credited. */
  DEPOSIT_CONFIRMATIONS: int(10),
  /**
   * Node runtime only: a trusted proxy (Caddy) fronts the API and sets X-Forwarded-For; the client IP is its last entry (the
   * address the proxy saw) and a client-sent CF-Connecting-IP is ignored. Off: the socket address is used. The Worker always
   * trusts CF-Connecting-IP (Cloudflare sets it).
   */
  TRUST_PROXY: flag(false),
  /** Card payments (Stripe) are off unless explicitly enabled. */
  STRIPE_ENABLED: flag(false),
  /** Public hosting gateway domain: https://{deploymentId}.{SITES_DOMAIN}. */
  SITES_DOMAIN: z.string().default("sites.cloudana.io"),
  /** Node instructions: signer key (Worker secret, not a chain key), minimum agent, extra image regexes. */
  INSTRUCTION_SIGNING_KEY: z.string().optional(),
  // Relay (docs/V4_RELAY_CONTRACT.md): HMAC secret shared with cloudana-relay (≥ 32 chars; unset → no relay, nodes
  // stay in legacy direct mode), the URL nodes open, and how fresh a node's `relay: true` heartbeat must be.
  RELAY_TICKET_SECRET: z.string().min(32).optional(),
  RELAY_URL: z.string().default("wss://relay.cloudana.io/connect"),
  RELAY_FRESH_SECONDS: int(45),
  MIN_AGENT_VERSION: z.string().default("1.3.0"),
  /** Agent release offered (signed) to `auto-update` nodes on an older one (instruction-signing.service.ts); unset: none. */
  RECOMMENDED_AGENT_VERSION: z.string().optional(),
  // Storage phase 1 (docs/V4_STORAGE_PHASE1_CONTRACT.md): key-encryption key (Worker secret, base64 of 32 bytes; unset
  // → no provider copies, artifacts stay R2-only; DEV_MODE uses a fixed dev key), copies per object, copy retention.
  STORAGE_KEK: z.string().optional(),
  /** During a KEK rotation: the previous key, still tried when opening values (POST /v1/admin/rekey moves them to STORAGE_KEK). */
  STORAGE_KEK_OLD: z.string().optional(),
  STORAGE_COPIES: int(2),
  STORAGE_RETENTION_DAYS: int(30),
  IMAGE_ALLOWLIST: z.string().optional(),

  // ── Hourly prices in US dollars (docs/PRICES_USD.md); converted to µCLD at USD_PER_CLD when a deployment is created.
  PRICE_HOSTING_USD_PER_HOUR: z.coerce.number().min(0).default(0.0014),
  PRICE_CPU_USD_PER_HOUR: z.coerce.number().min(0).default(0.007),
  PRICE_MEM_USD_PER_GB_HOUR: z.coerce.number().min(0).default(0.002),
  PRICE_STORAGE_USD_PER_GB_HOUR: z.coerce.number().min(0).default(0.00005),
  PRICE_VOLUME_USD_PER_GB_HOUR: z.coerce.number().min(0).default(0.0001),
  /** Per GPU per hour, by tier (shared/gpu-tier.ts). */
  PRICE_GPU_STANDARD_USD_PER_HOUR: z.coerce.number().min(0).default(0.3),
  PRICE_GPU_LARGE_USD_PER_HOUR: z.coerce.number().min(0).default(1.2),
  PRICE_GPU_H100_USD_PER_HOUR: z.coerce.number().min(0).default(2),
  /** Fraction taken off an interruptible workstation's price. */
  INTERRUPTIBLE_DISCOUNT: z.coerce.number().min(0).max(1).default(0.5),
  /** Seconds between uptime probes of one deployment. */
  DEPLOY_PROBE_SECONDS: int(60),
  /** Consecutive failed probes before a deployment is marked unreachable (billing pauses). */
  DEPLOY_PROBE_FAILS: int(3),
  /**
   * Seconds a container, workstation or endpoint replica may stay `assigned` (start sent, no running/failed report)
   * before it is taken back from that node and re-queued; covers a long image pull plus the health grace.
   */
  DEPLOY_START_TIMEOUT_SECONDS: int(3600),
  /** The same for static sites, which start in seconds. */
  DEPLOY_START_TIMEOUT_STATIC_SECONDS: int(600),
  /** Start timeouts (each on a different node) before a deployment is failed and its hold released. */
  DEPLOY_START_ATTEMPTS: int(3),
  /** An assigned container whose owner never seals its secrets is failed (hold released, node slot freed) after this long. */
  DEPLOY_SECRETS_TIMEOUT_SECONDS: int(86_400),
  /**
   * A work job, or a deployment waiting for a node, still queued after this long fails and its hold is released: no
   * node could take it (a spec larger than any node, refused by every node that tried).
   */
  QUEUE_DEADLINE_SECONDS: int(86_400),

  // ── Payments ─────────────────────────────────────────────────────────────
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  // ── Storage / IPFS ───────────────────────────────────────────────────────
  PINATA_JWT: z.string().optional(),
  PINATA_GATEWAY: z.string().url().default("https://gateway.pinata.cloud/ipfs/"),
  IPFS_GATEWAY: z.string().url().default("https://gateway.pinata.cloud"),
});

export type Env = z.infer<typeof envSchema>;

export const TESTNET_CHAIN_ID = 84532;
export const MAINNET_CHAIN_ID = 8453;
/** Mainnet agents beat every 30 s (testnet agents: 15 s); a node counts as online for three beats. */
export const MAINNET_HEARTBEAT_SECONDS = 30;

/**
 * Mainnet mode (Base, chain 8453; docs/MAINNET_CONTRACTS.md, tasks/todo.md M3). These values are forced, whatever the
 * environment says: epochs and the vest must match the contract's immutables, and nothing that mints credits without
 * an on-chain deposit may run on a value-bearing deployment (test credits, DEV_MODE's relaxations, card top-ups).
 */
export const MAINNET_OVERRIDES = {
  TESTNET_CREDITS: false,
  DEV_MODE: false,
  STRIPE_ENABLED: false,
  EPOCH_SECONDS: 86_400,
  VEST_B_SECONDS: 604_800,
  CLUSTER_N_MIN: 5,
  CLUSTER_S_CAP: 0.34,
  NODE_ACTIVE_SECONDS: 3 * MAINNET_HEARTBEAT_SECONDS,
  RELAY_FRESH_SECONDS: 3 * MAINNET_HEARTBEAT_SECONDS,
} as const satisfies Partial<Env>;

let cached: Env | null = null;

/** True on a mainnet deployment (CHAIN_ID 8453 / CHAIN_NETWORK "base"). */
export function isMainnet(env: Env = getEnv()): boolean {
  return env.CHAIN_ID === MAINNET_CHAIN_ID;
}

/** Parsed, validated configuration. Throws a readable error listing every bad variable. */
export function getEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  const data = parsed.data;
  if (data.CHAIN_ID === MAINNET_CHAIN_ID || data.CHAIN_NETWORK === "base") {
    // Both must say mainnet when both are set: a half-switched deployment is refused rather than guessed.
    if (data.CHAIN_ID !== undefined && data.CHAIN_ID !== MAINNET_CHAIN_ID) {
      throw new Error(`Invalid environment configuration:\n  CHAIN_ID: ${data.CHAIN_ID} does not match CHAIN_NETWORK "base" (8453)`);
    }
    if (process.env.CHAIN_NETWORK && data.CHAIN_NETWORK !== "base") {
      throw new Error(`Invalid environment configuration:\n  CHAIN_NETWORK: "${data.CHAIN_NETWORK}" does not match CHAIN_ID 8453 (expected "base")`);
    }
    for (const [key, value] of Object.entries(MAINNET_OVERRIDES)) {
      if (process.env[key] !== undefined && data[key as keyof typeof MAINNET_OVERRIDES] !== value) {
        log.config.warn(`mainnet: ${key}=${process.env[key]} is ignored; mainnet uses ${value}`);
      }
    }
    Object.assign(data, MAINNET_OVERRIDES, { CHAIN_ID: MAINNET_CHAIN_ID, CHAIN_NETWORK: "base" });
  }
  // A hold shorter than one epoch could book a job into the open epoch, where the claw (epochs after the current one)
  // never reaches it.
  const { PAY_HOLD_SECONDS: hold, EPOCH_SECONDS: epoch } = parsed.data;
  if (hold < 0 || (hold > 0 && hold < epoch)) {
    throw new Error(`Invalid environment configuration:\n  PAY_HOLD_SECONDS: must be 0 or at least EPOCH_SECONDS (${epoch}), got ${hold}`);
  }
  if (parsed.data.JWT_SECRET.length < 32) {
    log.config.warn("JWT_SECRET is shorter than 32 characters — rotate to a longer random value");
  }
  cached = parsed.data;
  return cached;
}

/** Forget the cached parse (tests, or after process.env changes). */
export function resetEnv(): void {
  cached = null;
}
