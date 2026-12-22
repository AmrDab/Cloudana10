// The Cloudana service surface — one list for the homepage and the console.
// Status is the truth today (docs/V3_CONTRACT.md §8, docs/UNIVERSAL_POUW.md §4). Change it here only.
import type { LucideIcon } from "lucide-react";
import {
  Bot, Brain, Cable, Container, Cpu, Database, Globe, HardDrive, KeyRound, Layers, LayoutTemplate, ListOrdered,
  Lock, MonitorPlay, Network, Radio, Route, Server, ShieldAlert, ShieldCheck, Waypoints, Zap,
} from "lucide-react";

export type ServiceStatus = "live" | "early" | "planned";

/** The core ids — the waitlist form's interest chips. */
export type CoreServiceId =
  | "compute" | "ai-inference" | "storage" | "containers" | "hosting" | "bandwidth" | "confidential-vm" | "databases" | "verify";

/** Every catalog id. The waitlist API accepts all of them as interests. */
export type CatalogId =
  | CoreServiceId
  | "cdn" | "dns" | "tls" | "ddos" | "waf" | "edge-functions" | "object-storage" | "kv-queues" | "tunnels"
  | "zero-trust" | "website-builder" | "ai-gateway" | "agent-desktops" | "workstations";
export type ServiceId = CatalogId;

export type ServiceGroup = "compute" | "hosting" | "storage" | "security" | "coming";

export type Service = {
  id: CatalogId;
  /** @deprecated every id is a valid waitlist interest now; kept so older call sites compile. */
  interest?: CatalogId;
  name: string;
  line: string;
  icon: LucideIcon;
  status: ServiceStatus;
  group: ServiceGroup;
  /** How it is checked — proven (compute) / possession proven (storage) / probed / planned. */
  proof: string;
  /** Whether verified units earn the capped subsidy (fees always pay). */
  subsidy: boolean;
};

export const GROUPS: { id: ServiceGroup; label: string }[] = [
  { id: "compute", label: "Compute" },
  { id: "hosting", label: "Hosting & delivery" },
  { id: "storage", label: "Storage & data" },
  { id: "security", label: "Security & access" },
  { id: "coming", label: "Coming up" },
];

/** The full catalog, in group order. */
export const CATALOG: Service[] = [
  // Compute
  { id: "compute", group: "compute", name: "GPU / CPU compute", line: "Verified matrix jobs on assigned hardware.", icon: Cpu, status: "live",
    proof: "Proven. Matrix jobs: answer checked (Freivalds) on every job, transcript re-executed on a random 1 in 10 (every job for a new node's first 10). int8 MLP jobs: steps drawn after the node commits, checked exactly. Pay held 24 h.", subsidy: true },
  { id: "ai-inference", group: "compute", name: "AI inference", line: "Your own model server on assigned GPUs.", icon: Brain, status: "early",
    proof: "Probed: health checked through the relay; the model itself is not verified. Spot-checked inference is planned. Fees only.", subsidy: false },
  { id: "containers", group: "compute", name: "Containers", line: "Docker images on assigned nodes.", icon: Container, status: "early",
    proof: "Health probed through the relay; fees only.", subsidy: false },
  // Built (docs/WORKSTATIONS.md); stays early until a Docker + GPU node runs one end to end.
  { id: "workstations", interest: "compute", group: "compute", name: "GPU workstations & rentals", line: "Jupyter, VS Code or a desktop on an assigned GPU.", icon: MonitorPlay, status: "early",
    proof: "Rented time, uptime probed; no subsidy.", subsidy: false },
  { id: "edge-functions", interest: "compute", group: "compute", name: "Edge functions", line: "Small handlers run near your users.", icon: Zap, status: "planned",
    proof: "Responses probed for content hash and latency.", subsidy: false },

  // Hosting & delivery
  // Live: the gateway serves https://<id>.cloudana.run (2026-10-18) and public nodes (the R440 in us-east; the home node in us-west) serve sites through the relay.
  { id: "hosting", group: "hosting", name: "Static hosting", line: "Sites served by nodes through the relay, content-hash probed every minute.", icon: Globe, status: "live",
    proof: "Content-hash probed by the orchestrator every minute through the relay; served at https://<id>.cloudana.run.", subsidy: false },
  { id: "cdn", interest: "hosting", group: "hosting", name: "Full CDN", line: "Cached copies of everything close to every reader (static sites already are).", icon: Network, status: "planned",
    proof: "Random probes from many residential verifiers check hash and latency.", subsidy: false },
  { id: "dns", interest: "hosting", group: "hosting", name: "DNS", line: "Authoritative answers from many nodes.", icon: Waypoints, status: "planned",
    proof: "Answers probed from many vantage points.", subsidy: false },
  { id: "tls", interest: "hosting", group: "hosting", name: "TLS certificates", line: "Issued and renewed for every endpoint.", icon: KeyRound, status: "planned",
    proof: "Certificate validity probed on each endpoint.", subsidy: false },
  { id: "tunnels", interest: "hosting", group: "hosting", name: "Tunnels", line: "Reach home nodes behind NAT.", icon: Cable, status: "planned",
    proof: "Reachability probed through the tunnel.", subsidy: false },
  { id: "bandwidth", group: "hosting", name: "Bandwidth", line: "Paid by signed receipts.", icon: Radio, status: "planned",
    proof: "Payer-signed receipts; fees only.", subsidy: false },

  // Storage & data
  { id: "storage", group: "storage", name: "Storage", line: "Data held by nodes, challenged at random.", icon: HardDrive, status: "early",
    proof: "Possession proven: nodes hold encrypted copies of job results and answer Merkle challenges on random 64 KiB pieces (retrievable, not proof of replication). Your own files: not open yet.", subsidy: false },
  { id: "object-storage", interest: "storage", group: "storage", name: "Object storage", line: "Buckets on Cloudana storage.", icon: Layers, status: "planned",
    proof: "Same chunk challenges as storage, plus retrieval probes.", subsidy: false },
  { id: "kv-queues", interest: "storage", group: "storage", name: "KV & queues", line: "Small state and messages for apps.", icon: ListOrdered, status: "planned",
    proof: "Availability probes only — fees, no subsidy.", subsidy: false },
  { id: "databases", group: "storage", name: "Databases & apps", line: "Stateful services, uptime-probed.", icon: Database, status: "planned",
    proof: "Availability probes only — fees, no subsidy.", subsidy: false },

  // Security & access
  { id: "ddos", interest: "hosting", group: "security", name: "DDoS shielding", line: "Absorb floods across many edges.", icon: ShieldAlert, status: "planned",
    proof: "Measured by probes during load; fees only.", subsidy: false },
  { id: "waf", interest: "hosting", group: "security", name: "WAF", line: "Filter bad requests before your app.", icon: ShieldCheck, status: "planned",
    proof: "Rule hits measured and logged; fees only.", subsidy: false },
  { id: "zero-trust", interest: "confidential-vm", group: "security", name: "Zero-trust access", line: "Wallet-signed access to private apps.", icon: Route, status: "planned",
    proof: "Access decisions signed and logged; fees only.", subsidy: false },
  { id: "confidential-vm", group: "security", name: "Confidential VMs", line: "Attested machines for private data.", icon: Lock, status: "planned",
    proof: "TEE attestation — customer assurance, attested not proven.", subsidy: false },

  // Coming up
  { id: "website-builder", interest: "hosting", group: "coming", name: "Website builder", line: "Build and publish without a terminal.", icon: LayoutTemplate, status: "planned",
    proof: "Publishes to static hosting; probed the same way.", subsidy: false },
  { id: "ai-gateway", interest: "ai-inference", group: "coming", name: "AI gateway", line: "One endpoint in front of many models.", icon: Server, status: "planned",
    proof: "Routes to inference; checked as inference is.", subsidy: false },
  { id: "agent-desktops", interest: "confidential-vm", group: "coming", name: "Remote desktops for agents", line: "Attested desktops your agents can drive.", icon: Bot, status: "planned",
    proof: "TEE attestation where hardware allows.", subsidy: false },
];

const isWaitlistId = (s: Service): s is Service & { id: ServiceId } => !s.interest;

/**
 * The services whose id is itself a waitlist interest (one per interest). Used by the waitlist form,
 * marquee, console overview and Run picker — the full list is CATALOG.
 */
export const SERVICES = CATALOG.filter(isWaitlistId);

/** The waitlist interest a service's "Request early access" sends. */
export const interestOf = (s: Service): ServiceId => s.id;

/**
 * Where a service can be used today: its Run tab, early access or not. A service without an entry does not exist yet,
 * and its "Request early access" opens the waitlist.
 */
export const RUN_LINK: Partial<Record<CatalogId, { href: string; label: string; tab: string }>> = {
  compute: { href: "/run", label: "Run a job", tab: "Compute" },
  hosting: { href: "/run?tab=deploy", label: "Deploy a site", tab: "Deploy" },
  "ai-inference": { href: "/run?tab=endpoints", label: "Create an endpoint", tab: "Endpoints" },
  containers: { href: "/run?tab=deploy", label: "Deploy a container", tab: "Deploy" },
  workstations: { href: "/run?tab=workstations", label: "Rent a workstation", tab: "Workstations" },
};

export const STATUS_LABEL: Record<ServiceStatus, string> = {
  live: "Live · testnet",
  early: "Early access",
  planned: "Planned",
};
