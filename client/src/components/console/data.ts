// Console data hooks — thin react-query wrappers over the v1 API (@/lib/cld).
// Every hook passes its own queryFn: the app-wide QueryClient's default fetcher targets the legacy API.
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError, getSession, subscribeSession, type Session } from "@/lib/cld";

export function useSession(): Session | null {
  // getSession() parses sessionStorage each call; cache by raw string so the snapshot is stable.
  return useSyncExternalStore(subscribeSession, sessionSnapshot, () => null);
}
let lastRaw: string | null = null;
let lastSession: Session | null = null;
function sessionSnapshot() {
  const raw = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem("cld.session");
  if (raw !== lastRaw) {
    lastRaw = raw;
    lastSession = getSession();
  }
  return lastSession;
}

/** A route that isn't deployed yet (404) or an unreachable API — shown as the designed "unavailable" state. */
export const isUnavailable = (e: unknown) =>
  e instanceof ApiError && (e.code === "offline" || e.code === "not_found" || e.status === 404);

const poll = (ms: number) => ({ refetchInterval: ms, refetchIntervalInBackground: false, staleTime: 0, retry: false as const });

export type Account = { address: string; balanceUcld: number; heldUcld: number };
export function useAccount() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "account", s?.address],
    queryFn: () => api<Account>("/account", { auth: true }),
    enabled: !!s,
    ...poll(10_000),
  });
}

export type JobSummary = {
  id: string;
  workType: string;
  n: number;
  priceUcld: number;
  public: boolean;
  status: "queued" | "assigned" | "done" | "failed";
  node: string | null;
  createdAt: number;
  assignedAt: number | null;
  completedAt: number | null;
};
export type Certificate = {
  z: string | null;
  sigma: string | null;
  node: string | null;
  seedSource: string | null;
  drawSeed: string | null;
  eligibleHash: string | null;
  clusterOk: boolean | null;
};
export type JobDetail = JobSummary & { result?: number[]; certificate: Certificate | null };

export function useJobs() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "jobs", s?.address],
    queryFn: () => api<{ jobs: JobSummary[] }>("/jobs", { auth: true }).then((r) => r.jobs),
    enabled: !!s,
    ...poll(3_000),
  });
}

export type Charge = { kind: "hosting" | "job"; id: string; name: string; amountUcld: number; at: string };
/** The newest 50 charges: hosting bills and job fees. */
export function useCharges() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "charges", s?.address],
    queryFn: () => api<{ charges: Charge[] }>("/account/charges", { auth: true }).then((r) => r.charges),
    enabled: !!s,
    ...poll(30_000),
  });
}

export function useJob(id: string | null, status?: string) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "job", id, status],
    queryFn: () => api<{ job: JobDetail }>(`/jobs/${id}`, { auth: true }).then((r) => r.job),
    enabled: !!s && !!id,
    retry: false,
    staleTime: status === "done" ? Infinity : 0,
  });
}

export type RecentJob = { id: string; n: number; workType: string; node: string | null; z: string | null; priceUcld: number; finishedAt: number };
export function useRecent() {
  return useQuery({
    queryKey: ["cld", "recent"],
    queryFn: () => api<{ jobs: RecentJob[] }>("/network/recent").then((r) => r.jobs),
    ...poll(15_000),
  });
}

export type MyNode = {
  address: string;
  lastSeen: number | null;
  online: boolean;
  /** active · draining (no new work, by the owner) · suspended (by Cloudana; only support lifts it). */
  state: "active" | "draining" | "suspended";
  stateReason: string | null;
  boundAt: number | null;
  manifest: { cpuThreads: number; ramGB: number; gpus: { name: string; vramGB: number }[]; os: string; benchmarkMmacPerSec?: number } | null;
  /** Verified weight (MMAC/s); manifest.benchmarkMmacPerSec is self-reported. */
  throughputMmacPerSec: number;
  workTypes: string[];
  fleetId: string | null;
  jobsDone: number;
  jobsFailed: number;
  earnedUcld: number;
  // Provider dashboard (API ≥ 2026-11-30; read defensively while an older API is deployed).
  deploymentsRunning?: number;
  /** Share (0..1) of expected heartbeats; null without data. */
  uptime?: { h24: number | null; d7: number | null; d30: number | null };
  /** Last usage report (agents ≥ 1.13.0), every part optional. */
  usage?: NodeUsage | null;
  usageAt?: number | null;
  agentVersion?: string | null;
};
export type NodeUsage = {
  load1?: number;
  threads?: number;
  memUsedMb?: number;
  memTotalMb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  deployments?: { id: string; cpuPct: number; memMb: number }[];
};
/** GET /nodes/mine/{address}/stats: hours (hour = floor(ms / 3 600 000), 240 beats = a whole hour online). */
export type NodeStats = {
  hours: { hour: number; beats: number }[];
  events: { at: number; level: string; message: string }[];
  deployments: {
    id: string;
    kind: "machine" | "workstation" | "endpoint" | "container" | "static";
    cpu: number;
    memMb: number;
    startedAt: number | null;
    usage: { cpuPct: number; memMb: number } | null;
    earningUcldPerHour: number;
  }[];
  earnings: { pendingUcld: number; closedUcld: number; postedUcld: number; settledUcld: number };
};
const NODE_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export function useNodeStats(address: string | null) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "node-stats", address],
    // The address can come from the URL (/provide/nodes/:address): only a well-formed one ever reaches the API path.
    queryFn: () => api<NodeStats>(`/nodes/mine/${encodeURIComponent(address!)}/stats`, { auth: true }),
    enabled: !!s && !!address && NODE_ADDRESS.test(address),
    ...poll(15_000),
  });
}
export function useMyNodes() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "nodes-mine", s?.address],
    queryFn: () => api<{ nodes: MyNode[] }>("/nodes/mine", { auth: true }).then((r) => r.nodes),
    enabled: !!s,
    ...poll(10_000),
  });
}

export type Fleet = {
  id: string;
  name: string | null;
  floorUcldPerMmac: number | null;
  nodes: number;
  nodesOnline: number;
  jobsDone: number;
  createdAt: number;
  revokedAt: number | null;
  /** Verified by Cloudana (docs/TRUST_TIERS.md): its nodes take trust "verified" deployments. Absent on an older API. */
  verified?: boolean;
};
export function useFleets() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "fleets", s?.address],
    queryFn: () => api<{ fleets: Fleet[] }>("/fleets", { auth: true }).then((r) => r.fleets),
    enabled: !!s,
    ...poll(15_000),
  });
}

export type LedgerEntry = {
  id: string;
  jobId: string;
  epoch: number;
  lane: "A" | "B" | "treasury" | "verify";
  workType: string;
  /** A protocol job (the orchestrator's own work for an idle node): its amount is a share of the epoch budget, set at close. */
  protocol?: boolean;
  amountUcld: number;
  vestsAt: number;
  /** When a held entry leaves its 24 h check window; null when it is not held. */
  releasesAt: number | null;
  status: string; // pending → posted → settled (or clawed)
  createdAt: number;
};
export type Ledger = {
  address: string;
  pending: { A: number; B: number; treasury: number };
  /** Part of pending A/B still in its check window (clawed if a sampled re-execution of work paid to this wallet fails). */
  held: { A: number; B: number };
  vesting: { B: number };
  settled: { A: number; B: number };
  clawed: { A: number; B: number };
  credits: number;
  /** One matrix job in this many has its transcript re-executed (1 = every job). */
  verifySampleK: number;
  /** How long a job's provider pay stays clawable after it verifies (0 = no hold). */
  payHoldSeconds: number;
  /** A node's first this-many matrix jobs are all re-executed (0 = none). */
  verifyWarmupJobs?: number;
  /** Protocol jobs verified but not yet closed; their subsidy share is set when the epoch closes. */
  protocolPending?: number;
  entries: LedgerEntry[];
};
export function useLedger(address?: string | null) {
  return useQuery({
    queryKey: ["cld", "ledger", address],
    queryFn: () => api<Ledger>(`/ledger/${address}`),
    enabled: !!address,
    ...poll(10_000),
  });
}

// ── Templates & deployments (docs/V3_CONTRACT.md §3–§4) ─────────────────────

export type Template = {
  id: string;
  name: string;
  summary: string;
  readme: string;
  logoUrl: string | null;
  /** Akash-style SDL; container defaults (image, resources, ports) are read from it. */
  deploy: string;
  githubUrl?: string;
  config?: { logoUrl?: string; [k: string]: unknown };
  /** Set by the API for curated Cloudana starters; inferred client-side when absent. */
  kind?: "static" | "container";
  curated?: boolean;
  category?: string;
  // Structured defaults (curated templates); imported ones only have the SDL above.
  image?: string | null;
  command?: string[];
  ports?: number[];
  cpu?: number;
  memMb?: number;
  storageMb?: number;
  env?: Record<string, string>;
  /** Variable names the template expects as secrets (values entered by the user, sealed to the node). */
  secretEnv?: string[];
  /** Variable names the user must fill in (a serving template's model: Cloudana ships none). */
  requiredEnv?: string[];
  /** The health path the node waits for before the container counts as running. */
  health?: { path: string; startupGraceSec?: number };
  files?: { path: string; contentBase64: string }[];
};
export type TemplateCategory = { title: string; description?: string; templates: Template[] };

export function useTemplates() {
  return useQuery({
    queryKey: ["cld", "templates"],
    queryFn: () => api<{ data: TemplateCategory[] }>("/templates").then((r) => r.data ?? []),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useTemplate(id: string | null) {
  return useQuery({
    queryKey: ["cld", "template", id],
    queryFn: () => api<{ data: Template }>(`/templates/${encodeURIComponent(id!)}`).then((r) => r.data),
    enabled: !!id,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export type DeploymentStatus = "queued" | "assigned" | "running" | "unreachable" | "stopped" | "failed";
export type Deployment = {
  id: string;
  templateId: string | null;
  name: string;
  kind: "static" | "container" | "endpoint";
  status: DeploymentStatus;
  statusReason: string | null;
  /** True while the start waits for sealed secrets (re-queued to another node: they must be sealed again). Endpoints: while any replica waits. */
  awaitingSecrets: boolean;
  node: string | null;
  endpoint: string | null;
  priceUcldPerHour: number;
  createdAt: number;
  assignedAt: number | null;
  startedAt: number | null;
  stoppedAt: number | null;
  lastProbeAt: number | null;
  probeOk: boolean | null;
  spec: unknown;
  /** spec.placement: only nodes of this fleet (B-9), and/or only nodes in this region (docs/REGIONS.md), run it. */
  placement?: { fleetId?: string; region?: string };
  /** Containers, workstations and endpoints: the lowest host tier it runs on (docs/TRUST_TIERS.md). */
  trust?: TrustTier;
  /** Once on a node: that node's fleet (null = a node in no fleet), shown beside the node before secrets are sealed. */
  nodeFleet?: NodeFleet | null;
};
/** docs/TRUST_TIERS.md §3: verified = fleets Cloudana identity-checked; community = sandboxed nodes (opens later). */
export type TrustTier = "community" | "verified";
/** A node's fleet as a deployment's owner sees it: its id and name, never its owner. */
/** A node's fleet: `id` is null when the fleet is neither yours nor the one you pinned to (its owner's to share). */
export type NodeFleet = { id: string | null; name: string | null };
export type DeploymentEvent = { id?: string; at: number; level: string; message: string };
export type DeploymentDetail = { deployment: Deployment; events: DeploymentEvent[]; nodePubkey?: string };

export const isTerminal = (s: DeploymentStatus) => s === "stopped" || s === "failed";

export function useDeployments() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "deployments", s?.address],
    queryFn: () => api<{ deployments: Deployment[] }>("/deployments", { auth: true }).then((r) => r.deployments ?? []),
    enabled: !!s,
    ...poll(15_000),
    // 5 s while anything is still moving, 15 s once everything is stopped or failed.
    refetchInterval: (q) => (q.state.data?.some((d) => !isTerminal(d.status)) ? 5_000 : 15_000),
  });
}

export function useDeployment(id: string | null, ms: number | false = 5_000) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "deployment", id],
    queryFn: () => api<DeploymentDetail>(`/deployments/${id}`, { auth: true }),
    enabled: !!s && !!id,
    staleTime: 0,
    retry: false,
    refetchInterval: ms,
    refetchIntervalInBackground: false,
  });
}

// ── Workstations (docs/WORKSTATIONS.md §1, §4) ──────────────────────────────

/** The GPU tier a request names (lib/prices.ts); older deployments may still carry any / consumer / datacenter. */
export type GpuClass = "standard" | "large" | "h100" | "any" | "consumer" | "datacenter";
export type WorkstationTier = "on-demand" | "interruptible";
export type WorkstationSpec = {
  image: string;
  command?: string[];
  env?: Record<string, string>;
  ports: { container: number; protocol?: "tcp" }[];
  cpu: number;
  memMb: number;
  storageMb: number;
  gpu?: { count: number; minVramGb?: number; class?: GpuClass };
  tier: WorkstationTier;
  maxHours: number;
  access: { web?: { port: number; path?: string }; ssh?: { publicKey: string; user?: string } };
  /** encrypted: LUKS on the node, key sealed to it (machines always; docs/WORKSTATIONS.md §11). */
  volume?: { sizeGb: number; keepDays: number; encrypted?: boolean };
  workdir?: string;
  sshPort?: number;
  placement?: { fleetId?: string; region?: string };
  trust?: TrustTier;
};

/** A curated environment template (`kind: "workstation"`, §6). */
export type WorkstationTemplate = Omit<Template, "kind"> & {
  kind: "workstation";
  gpu?: { count: number; minVramGb?: number; class?: GpuClass };
  access?: { web?: { port: number; path?: string }; ssh?: boolean | { port?: number } };
  workdir?: string;
  sshPort?: number;
  tokenEnv?: string;
};
export const isWorkstationTemplate = (t: { kind?: string }) => t.kind === "workstation";

export type Workstation = Omit<Deployment, "kind" | "spec"> & {
  kind: "workstation";
  spec: WorkstationSpec;
  /** Stopped (or failed) with its volume kept on its node: until when it can be started again there (ms); null otherwise. */
  resumableUntil?: number | null;
};
export type WorkstationDetail = {
  deployment: Workstation;
  events: DeploymentEvent[];
  nodePubkey?: string;
  connect?: { web?: string; ssh?: string };
  hoursUsed?: number;
  hoursLeft?: number;
  gpu?: { count: number; names: string[] };
};

/** `GET /network` additions; absent until the API reports them. */
export type WorkstationCapacity = { gpusOnline?: number; workstationsRunning?: number };

/** Your workstations — the same request and cache entry as useDeployments, filtered to kind "workstation". */
export function useWorkstations() {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "deployments", s?.address],
    queryFn: () => api<{ deployments: Deployment[] }>("/deployments", { auth: true }).then((r) => r.deployments ?? []),
    select: (all) => (all as unknown as (Deployment | Workstation)[]).filter((d): d is Workstation => d.kind === "workstation"),
    enabled: !!s,
    ...poll(15_000),
    refetchInterval: (q) => (q.state.data?.some((d) => !isTerminal(d.status)) ? 5_000 : 15_000),
  });
}

export function useWorkstation(id: string | null, ms: number | false = 5_000) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "deployment", id],
    queryFn: () => api<WorkstationDetail>(`/deployments/${id}`, { auth: true }),
    enabled: !!s && !!id,
    staleTime: 0,
    retry: false,
    refetchInterval: ms,
    refetchIntervalInBackground: false,
  });
}

/** `PATCH /deployments/{id} { maxHours }` — extend a running or assigned workstation (1–720 h). */
export const extendWorkstation = (id: string, maxHours: number) =>
  api(`/deployments/${id}`, { method: "PATCH", auth: true, body: { maxHours } });

/** `POST /deployments/{id}/start` — start a stopped workstation again on its node, with its kept volume (first hour held). */
export const startWorkstationAgain = (id: string) => api(`/deployments/${id}/start`, { method: "POST", auth: true });

/** `DELETE /deployments/{id}?purge=1` — on a stopped workstation, erase its kept volume now (it can no longer start again). */
export const purgeWorkstationVolume = (id: string) => api(`/deployments/${id}?purge=1`, { method: "DELETE", auth: true });

// ── GPU endpoints (docs/V4_ENDPOINTS_CONTRACT.md) ───────────────────────────
export type EndpointSpec = {
  image: string;
  command?: string[];
  envKeys?: string[];
  port: number;
  cpu: number;
  memMb: number;
  storageMb: number;
  gpu?: { count: number; minVramGb?: number; class?: GpuClass };
  health?: { path?: string; startupGraceSec?: number };
  replicas: number;
  auth: "public" | "key";
  placement?: { fleetId?: string; region?: string };
  trust?: TrustTier;
};
export type Replica = {
  id: string;
  status: DeploymentStatus;
  statusReason: string | null;
  node: string | null;
  startedAt: number | null;
  probeOk: boolean | null;
  /** True while this replica waits for its sealed secrets. */
  awaitingSecrets: boolean;
  /** Detail only, once a node with a key holds it: seal this replica's secrets to it. */
  nodePubkey?: string;
  /** Detail only: the node's log tail from this replica's last failure. */
  logs?: string;
  /** Once on a node: that node's fleet (null = a node in no fleet). */
  nodeFleet?: NodeFleet | null;
};
export type Endpoint = Omit<Deployment, "kind" | "spec"> & {
  kind: "endpoint";
  url: string | null;
  spec: EndpointSpec;
  replicas: Replica[];
  auth: "public" | "key";
};
export type EndpointDetail = { deployment: Endpoint; events: DeploymentEvent[] };
export const isEndpoint = (d: { kind: string }): d is Endpoint => d.kind === "endpoint";

export function useEndpoint(id: string | null, ms: number | false = 5_000) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "deployment", id],
    queryFn: () => api<EndpointDetail>(`/deployments/${id}`, { auth: true }),
    enabled: !!s && !!id,
    staleTime: 0,
    retry: false,
    refetchInterval: ms,
    refetchIntervalInBackground: false,
  });
}

export type EndpointKey = { id: string; name: string; prefix: string; createdAt: number; revokedAt: number | null };
export function useEndpointKeys(id: string | null) {
  const s = useSession();
  return useQuery({
    queryKey: ["cld", "endpoint-keys", id],
    queryFn: () => api<{ keys: EndpointKey[] }>(`/deployments/${id}/keys`, { auth: true }).then((r) => r.keys ?? []),
    enabled: !!s && !!id,
    staleTime: 10_000,
    retry: false,
  });
}
