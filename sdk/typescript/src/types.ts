/**
 * Request and response bodies of the Cloudana API, written from the route schemas in client/api/src/routes/v1 and
 * checked against the OpenAPI document the API serves at GET /v1/doc. Response types omit the envelope's
 * `status: "success"`: the client strips it.
 *
 * Money is in µCLD (1 CLD = 1,000,000 µCLD) unless a field says Usd. Times are Unix milliseconds.
 */

// ─── Account ───────────────────────────────────────────────────────────────────

export interface Account {
  address: string;
  /** Spendable credits, µCLD. */
  balanceUcld: number;
  /** Reserved for running deployments and queued jobs, µCLD. */
  heldUcld: number;
}

export interface SpendCap {
  /** Null when no cap is set. */
  monthlyCapUcld: number | null;
  /** Hosting charged since 00:00 UTC on the 1st, plus held now. */
  monthToDateUcld: number;
  monthStartedAt: number;
  updatedAt: number | null;
}

export interface Charge {
  kind: "hosting" | "job";
  /** The bill id (hosting) or the job id (job). */
  id: string;
  deploymentId?: string;
  jobId?: string;
  /** The deployment's name, or the job's work type. */
  name: string;
  amountUcld: number;
  /** When it was charged (ISO 8601). */
  at: string;
  /** The API key that created the deployment; null for a wallet session or a job. */
  apiKeyId: string | null;
}

export interface ChargeList {
  /** Newest first. */
  charges: Charge[];
  pagination: { total: number; limit: number; offset: number; hasMore: boolean };
}

// ─── Network ───────────────────────────────────────────────────────────────────

export interface NetworkRegion {
  id: string;
  label: string;
  nodesOnline: number;
  threadsFree?: number;
  memFreeMb?: number;
}

export interface Network {
  nodesOnline: number;
  nodesBound: number;
  jobsQueued: number;
  jobsDone: number;
  certificates: number;
  mintedUcld: number;
  burnedUcld: number;
  verifiersToday: number;
  epoch: number;
  priceNcldPerTmac: number;
  priceExpiresAt: number;
  baseFeeUcld: number;
  priceNusdPerTmac: number;
  baseFeeUsd: number;
  /** Reference rate the prices convert at (testnet: a fixed 0.1). */
  usdPerCld: number;
  /** Hourly price table in US dollars. */
  prices: {
    hostingUsdPerHour: number;
    cpuUsdPerHour: number;
    memUsdPerGbHour: number;
    storageUsdPerGbHour: number;
    volumeUsdPerGbHour: number;
    gpuUsdPerHour: { standard: number; large: number; h100: number };
    interruptibleDiscount: number;
  };
  lastSettledEpochAt: number | null;
  deploymentsRunning: number;
  gpusOnline: number;
  workstationsRunning: number;
  /** Regions with at least one bound node; an id is what spec.placement.region takes. */
  regions: NetworkRegion[];
  signature: { signer: string; signedAt: number; sig: string } | null;
}

// ─── Templates ─────────────────────────────────────────────────────────────────

export interface Template {
  id: string;
  name: string;
  path: string;
  readme: string;
  summary: string;
  logoUrl: string | null;
  deploy: string;
  guide?: string;
  githubUrl: string;
  persistentStorageEnabled: boolean;
  config: { ssh?: boolean; logoUrl?: string };
  kind?: "static" | "container" | "workstation";
  category?: string;
  curated?: boolean;
  image?: string | null;
  command?: string[];
  ports?: number[];
  cpu?: number;
  memMb?: number;
  storageMb?: number;
  secretEnv?: string[];
  env?: Record<string, string>;
  requiredEnv?: string[];
  health?: { path: string; startupGraceSec?: number };
  files?: Array<{ path: string; contentBase64: string }>;
  gpu?: { count: number; minVramGb?: number; class?: GpuClass };
  access?: { web?: { port: number; path?: string }; ssh: boolean };
  workdir?: string;
  sshPort?: number;
  tokenEnv?: string;
  tokenQuery?: string;
}

export interface TemplateCategory {
  title: string;
  description?: string;
  templates: Template[];
}

export interface TemplateList {
  data: TemplateCategory[];
}

// ─── Deployment specs (client/api/src/services/deployment-spec.ts) ────────────────

export type DeploymentKind = "static" | "container" | "workstation" | "endpoint";
export type GpuClass = "standard" | "large" | "h100";
export type RegionId =
  | "us-east"
  | "us-central"
  | "us-west"
  | "ca"
  | "eu-west"
  | "eu-central"
  | "uk"
  | "asia-east"
  | "asia-south"
  | "oceania"
  | "sa"
  | "africa"
  | "other";

export interface StaticSpec {
  /** index.html is required; 1–1,000 files, at most 2 MB decoded. */
  files: Array<{ path: string; contentBase64: string }>;
}

export interface ContainerSpec {
  /** A curated image, or a public image with an explicit tag or digest. */
  image: string;
  /** 1–8 ports; the first is served at https://<id>.cloudana.run. */
  ports: Array<{ container: number; protocol?: "tcp"; name?: string }>;
  /** Millicores, 100–64,000 (1000 = 1 vCPU). */
  cpu: number;
  /** 64–262,144. */
  memMb: number;
  /** The container's writable disk, 64–1,048,576. */
  storageMb: number;
  command?: string[];
  /** Stored by the API and sent to the node in plain text: use sealed secrets for secrets. */
  env?: Record<string, string>;
  /** Numeric "uid" or "uid:gid"; root is refused. */
  user?: string;
  health?: { path?: string; startupGraceSec?: number };
  gpu?: { count: number; class?: GpuClass; minVramGb?: number };
  volume?: { sizeGb: number; keepDays: number; encrypted?: boolean };
  workdir?: string;
  placement?: { fleetId?: string; region?: RegionId };
  trust?: "verified" | "community";
  expectsSecrets?: boolean;
}

export interface EndpointSpec extends Omit<ContainerSpec, "ports" | "volume" | "workdir"> {
  port: number;
  /** 1–8, default 1. */
  replicas?: number;
  /** Default "key": callers need a visitor key (deployments.createEndpointKey). */
  auth?: "key" | "public";
}

export interface WorkstationSpec extends ContainerSpec {
  tier: "on-demand" | "interruptible";
  /** 1–720: it stops itself after this many hours of running. */
  maxHours: number;
  access: { web?: { port: number; path?: string }; ssh?: { publicKey: string; user?: string } };
  sshPort?: number;
  tokenEnv?: string;
  tokenQuery?: string;
}

export type DeploymentSpec = StaticSpec | ContainerSpec | EndpointSpec | WorkstationSpec;

/** The body of POST /v1/deployments and POST /v1/quote. */
export type CreateDeploymentBody = {
  /** 1–80 characters. */
  name: string;
  templateId?: string;
  /** At most 16 key/value tags. */
  labels?: Record<string, string>;
} & (
  | { kind: "static"; spec: StaticSpec }
  | { kind: "container"; spec: ContainerSpec }
  | { kind: "endpoint"; spec: EndpointSpec }
  | { kind: "workstation"; spec: WorkstationSpec }
);

// ─── Deployments ───────────────────────────────────────────────────────────────

export type DeploymentStatus = "queued" | "assigned" | "running" | "unreachable" | "stopped" | "failed";

export interface NodeFleet {
  id: string | null;
  name: string | null;
}

export interface Replica {
  id: string;
  status: DeploymentStatus;
  statusReason: string | null;
  node: string | null;
  startedAt: number | null;
  probeOk: boolean | null;
  awaitingSecrets: boolean;
  nodePubkey?: string;
  logs?: string;
  nodeFleet?: NodeFleet | null;
}

export interface Deployment {
  id: string;
  templateId: string | null;
  name: string;
  kind: DeploymentKind;
  status: DeploymentStatus;
  statusReason: string | null;
  awaitingSecrets: boolean;
  node: string | null;
  endpoint: string | null;
  /** https://<id>.cloudana.run; null for workstations and endpoint replicas. */
  url: string | null;
  priceUcldPerHour: number;
  createdAt: number;
  assignedAt: number | null;
  startedAt: number | null;
  stoppedAt: number | null;
  lastProbeAt: number | null;
  probeOk: boolean | null;
  spec: Record<string, unknown>;
  tier?: "on-demand" | "interruptible";
  maxHours?: number;
  hoursUsed?: number;
  hoursLeft?: number;
  connect?: { web?: string; ssh?: string; webToken?: string };
  gpu?: { count: number; names: string[] } | null;
  portUrls?: Record<string, string>;
  resumableUntil?: number | null;
  parentId?: string;
  replicas?: Replica[];
  auth?: "public" | "key";
  logs?: string;
  placement?: { fleetId?: string; region?: string };
  trust?: "community" | "verified";
  nodeFleet?: NodeFleet | null;
  labels: Record<string, string>;
}

export interface DeploymentEvent {
  at: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface DeploymentDetail {
  deployment: Deployment;
  /** The newest 50. */
  events: DeploymentEvent[];
  nodePubkey?: string;
}

export interface DeploymentList {
  deployments: Deployment[];
}

export interface CapCheck {
  allowed: boolean;
  monthlyCapUcld: number | null;
  monthToDateUcld: number;
}

export interface Quote {
  /** For all replicas. */
  pricePerHourUcld: number;
  pricePerHourUsd: number;
  /** What the create holds now: the first hour. */
  holdUcld: number;
  balanceUcld: number;
  /** A live node could take it right now; false only means it would queue. */
  capacityNow: boolean;
  spendCap: CapCheck;
  /** The calling API key's own cap; null for a wallet session. */
  keyCap: CapCheck | null;
}

export interface CreatedDeployment {
  id: string;
  priceUcldPerHour: number;
  priceUsdPerHour: number;
  usdPerCld: number;
  deploymentStatus: "queued";
}

/** What an idempotent create or start adds to the API's answer. */
export interface IdempotentResult {
  /** The Idempotency-Key sent: reuse it to retry the same request safely. */
  idempotencyKey: string;
  /** True when the API replayed an earlier answer for this key (nothing was created or held again). */
  idempotentReplayed: boolean;
}

export type WaitTarget = "running" | "stopped" | "deleted";

export interface WaitResult {
  reached: boolean;
  outcome: "reached" | "terminal" | "timeout";
  deployment: Deployment;
}

export interface DeploymentLogs {
  id: string;
  node: string | null;
  tail: number;
  source: "node" | "last_failure";
  logs: string;
  truncated: boolean;
}

export interface StoppedDeployment {
  deploymentStatus: "stopped";
}

export interface StartedDeployment {
  deploymentStatus: "assigned";
}

export interface Labels {
  labels: Record<string, string>;
}

export interface EndpointKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface CreatedEndpointKey {
  /** `key.key` is the visitor key (cld_ek_…), shown once. */
  key: EndpointKey & { key: string };
}

// ─── Jobs ──────────────────────────────────────────────────────────────────────

interface Int8Block {
  W1: number[];
  b1: number[];
  W2: number[];
  b2: number[];
  m1: number;
  s1: number;
  m2: number;
  s2: number;
  lut?: number[];
}

/** The body of POST /v1/jobs. */
export type CreateJobBody = { public?: boolean; maxPriceUcld?: number } & (
  | { workType: "matmul"; n: number; matrixA: number[]; matrixB: number[] }
  | { workType: "int8-mlp"; input: { b: number; d: number; h: number; X: number[] } & Int8Block }
  | { workType: "int8-model"; input: { b: number; d: number; h: number; X: number[]; blocks: Int8Block[] } }
);

export interface CreatedJob {
  jobId: string;
  priceUcld: number;
  balanceUcld: number;
}

export interface Job {
  id: string;
  workType: string;
  n: number;
  priceUcld: number;
  public: boolean;
  /** queued → assigned → done | failed */
  status: string;
  node: string | null;
  createdAt: number;
  assignedAt: number | null;
  completedAt: number | null;
  /** The owner's result, once done. */
  result?: number[];
  certificate: {
    z: string | null;
    sigma: string | null;
    node: string | null;
    seedSource: string | null;
    drawSeed: string | null;
    eligibleHash: string | null;
    clusterOk: boolean | null;
  } | null;
}

export interface JobDetail {
  job: Job;
}
