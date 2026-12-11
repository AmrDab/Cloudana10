/**
 * Per-tenant egress log (docs/ABUSE.md §1, docs/TRUST_TIERS.md §4): the metadata of every new outbound connection a
 * tenant container opens, so an abuse report about this node's IP address can be traced to one deployment.
 *
 * Source: `conntrack -E -e NEW` — the host's connection tracking (the agent runs with --network host and privileges),
 * kept to connections whose source is in the cld-tenant subnet(s). The source IP is mapped to the deployment through
 * `docker network inspect cld-tenant` (container cld-<id> → IPv4): the map is read again when it is older than the
 * connection and the IP is unknown, the cached deployment no longer runs here (Docker reuses IPs) or a minute passed.
 *
 * One JSON line per connection: { t (ms), dep (deployment id; null for a container that is not a deployment), proto,
 * dst, dport (0 without ports, e.g. icmp) }. Never payloads, byte counts, the tenant's identity or inbound traffic.
 * Connections the egress rules drop (private ranges, mail ports) never leave the node and are not recorded.
 *
 * Files: <dir>/YYYY-MM-DD.jsonl (UTC days), kept RETENTION_DAYS, all together ≤ capBytes: the oldest day is deleted
 * first; when today's file alone reaches the cap, new lines are dropped (logged once a day). The log is read only to
 * answer a signed query from the API (search()) and never sent unasked.
 *
 * Fail-soft: without a usable conntrack (or tenant network) available() says why, the agent keeps running and does
 * not announce `egress-log`; a conntrack stream that ends is restarted with a backoff.
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync, appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Exec } from "./hardening.ts";
import { TENANT_NETWORK } from "./container.ts";

export const EGRESS_CAPABILITY = "egress-log";
export const RETENTION_DAYS = 30;
export const DEFAULT_CAP_BYTES = 200 * 1024 ** 2;
/** Matches per answer (the API accepts at most this many). */
export const MAX_MATCHES = 500;
/** conntrack event stream: new connections only, with a timestamp, and a large netlink buffer for bursts. */
export const CONNTRACK_ARGS = ["-E", "-e", "NEW", "-o", "timestamp", "-b", "8388608"];
/** `docker network inspect` output: "<subnet> [<subnet> ]|<name> <ipv4/len>;…". */
const NETWORK_FORMAT = "{{range .IPAM.Config}}{{.Subnet}} {{end}}|{{range .Containers}}{{.Name}} {{.IPv4Address}};{{end}}";
const MAP_TTL_MS = 60_000;
/** Events waiting for attribution; beyond this (a flood faster than Docker answers) they are dropped. */
const MAX_QUEUE = 50_000;
const DAY_MS = 86_400_000;
const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTO = /^[a-z][a-z0-9-]{0,15}$/;

export interface EgressRecord {
  t: number;
  dep: string | null;
  proto: string;
  dst: string;
  dport: number;
}

/** A query from the API (signed heartbeat key `egress`): connections in [from, to], optionally to dst / dport. */
export interface EgressQuery {
  id: string;
  from: number;
  to: number;
  dst?: string;
  dport?: number;
}

export interface ConntrackEvent {
  /** ms, from conntrack's timestamp; null when the line had none. */
  t: number | null;
  proto: string;
  src: string;
  dst: string;
  dport: number;
}

/** Runs cmd and calls onLine per stdout line; settles when the process ends (rejects on a failure). */
export type LineStream = (cmd: string, args: string[], onLine: (line: string) => void, signal: AbortSignal) => Promise<void>;

export const realLineStream: LineStream = (cmd, args, onLine, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], signal, windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-1000)));
    createInterface({ input: child.stdout }).on("line", onLine);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim().split("\n").pop() || `${cmd} exited with ${code}`))));
  });

/**
 * One line of `conntrack -E -o timestamp`, e.g.
 *   [1765375200.123456]	    [NEW] tcp      6 120 SYN_SENT src=172.18.0.5 dst=93.184.216.34 sport=43210 dport=443 [UNREPLIED] src=…
 * → the original direction (the first src/dst/dport). null for anything else.
 */
export function parseConntrackEvent(line: string): ConntrackEvent | null {
  const m = /^\s*(?:\[(\d{1,12})\.(\d{1,9})\]\s*)?\[NEW\]\s+(.*)$/.exec(line);
  if (!m) return null;
  const tokens = m[3].trim().split(/\s+/);
  const i = tokens[0] === "ipv4" || tokens[0] === "ipv6" ? 2 : 0; // `-o extended` prefixes "ipv4 2"
  const proto = tokens[i]?.toLowerCase();
  if (!proto || !PROTO.test(proto)) return null;
  const tuple: Record<string, string> = {};
  for (const tok of tokens.slice(i + 1)) {
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    const key = tok.slice(0, eq);
    if (key === "src" && tuple.src !== undefined) break; // the reply direction starts
    tuple[key] ??= tok.slice(eq + 1);
  }
  const { src, dst, dport } = tuple;
  if (!src || !dst || !isIP(src) || !isIP(dst)) return null;
  let port = 0;
  if (dport !== undefined) {
    if (!/^\d{1,5}$/.test(dport) || Number(dport) > 65535) return null;
    port = Number(dport);
  }
  const t = m[1] ? Number(m[1]) * 1000 + Math.floor(Number(`0.${m[2]}`) * 1000) : null;
  return { t, proto, src, dst: dst.toLowerCase(), dport: port };
}

function ipv4(s: string): number | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

/** Whether IPv4 `ip` is inside `cidr` (a.b.c.d/n). */
export function inSubnet(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split("/");
  const a = ipv4(ip);
  const b = ipv4(base ?? "");
  const n = Number(bits);
  if (a === null || b === null || !Number.isInteger(n) || n < 0 || n > 32) return false;
  const size = 2 ** (32 - n);
  return Math.floor(a / size) === Math.floor(b / size);
}

/** NETWORK_FORMAT output → the subnets and container IPv4 → deployment id (cld-<uuid> containers only). */
export function parseTenantNetwork(out: string): { subnets: string[]; ips: Map<string, string> } {
  const [subnetPart = "", containerPart = ""] = out.split("|");
  const subnets = subnetPart.split(/\s+/).filter((s) => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(s));
  const ips = new Map<string, string>();
  for (const entry of containerPart.split(";")) {
    const [name = "", cidr = ""] = entry.trim().split(/\s+/);
    const id = name.startsWith("cld-") ? name.slice(4).toLowerCase() : "";
    const ip = cidr.split("/")[0];
    if (UUID.test(id) && ipv4(ip) !== null) ips.set(ip, id);
  }
  return { subnets, ips };
}

/** UTC day of a timestamp: the file it goes to. */
export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayIndex = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);

/** A signed query's shape, checked before it is searched. */
export function validQuery(q: unknown): q is EgressQuery {
  const o = q as Partial<EgressQuery> | null;
  return (
    !!o &&
    typeof o.id === "string" && /^[0-9a-f-]{36}$/i.test(o.id) &&
    Number.isFinite(o.from) && Number.isFinite(o.to) && (o.from as number) <= (o.to as number) &&
    (o.dst === undefined || o.dst === null || (typeof o.dst === "string" && isIP(o.dst) !== 0)) &&
    (o.dport === undefined || o.dport === null || (Number.isInteger(o.dport) && (o.dport as number) >= 0 && (o.dport as number) <= 65535))
  );
}

export interface EgressLogOpts {
  dir: string;
  exec: Exec;
  stream?: LineStream;
  log: (msg: string) => void;
  /** Whether a deployment still runs (or starts) on this agent: a cached IP of one that stopped is looked up again. */
  running?: (dep: string) => boolean;
  now?: () => number;
  capBytes?: number;
  flushMs?: number;
}

export class EgressLog {
  private subnets: string[] = [];
  private ips = new Map<string, string>();
  /** When the map was last read (the read's start): a connection seen before it was mapped by that read. */
  private mappedAt = -Infinity;
  private queue: (ConntrackEvent & { seenAt: number })[] = [];
  private draining: Promise<void> | null = null;
  private buffer: EgressRecord[] = [];
  private sizes = new Map<string, number>();
  private prunedDay = "";
  private fullDay = "";
  private timer: NodeJS.Timeout | undefined;
  private abort = new AbortController();
  private readonly now: () => number;
  private readonly cap: number;

  constructor(private o: EgressLogOpts) {
    this.now = o.now ?? Date.now;
    this.cap = o.capBytes ?? DEFAULT_CAP_BYTES;
  }

  /** conntrack answers (root / CAP_NET_ADMIN) and the tenant network has an IPv4 subnet. */
  async available(): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.o.exec("conntrack", ["-C"], 5_000);
    } catch (err) {
      return { ok: false, reason: `conntrack: ${(err as Error).message}` };
    }
    try {
      await this.refresh();
    } catch (err) {
      return { ok: false, reason: `tenant network: ${(err as Error).message}` };
    }
    if (this.subnets.length === 0) return { ok: false, reason: `network ${TENANT_NETWORK} has no IPv4 subnet` };
    return { ok: true };
  }

  /** Start recording: prune old files, follow conntrack (restarted when it ends), flush once a second. */
  start(): void {
    mkdirSync(this.o.dir, { recursive: true });
    for (const name of readdirSync(this.o.dir)) if (FILE.test(name)) this.sizes.set(name, statSync(path.join(this.o.dir, name)).size);
    this.prune();
    this.timer = setInterval(() => void this.flush().catch((err) => this.o.log(`egress log: write failed: ${(err as Error).message}`)), this.o.flushMs ?? 1_000);
    this.timer.unref?.();
    void this.follow();
  }

  /** Stop following and flush what is buffered (tests / shutdown). */
  async stop(): Promise<void> {
    this.abort.abort();
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  private async follow(): Promise<void> {
    const stream = this.o.stream ?? realLineStream;
    let failures = 0;
    while (!this.abort.signal.aborted) {
      const started = this.now();
      let why = "ended";
      try {
        await stream("conntrack", CONNTRACK_ARGS, (line) => this.onLine(line), this.abort.signal);
      } catch (err) {
        why = (err as Error).message;
      }
      if (this.abort.signal.aborted) return;
      failures = this.now() - started > 60_000 ? 1 : failures + 1;
      const delay = Math.min(5_000 * 2 ** (failures - 1), 300_000);
      this.o.log(`egress log: conntrack ${why} — restarting in ${Math.round(delay / 1000)} s`);
      await new Promise((r) => setTimeout(r, delay).unref?.());
    }
  }

  /** One conntrack line: kept when its source is a tenant container, then attributed in order. */
  onLine(line: string): void {
    const ev = parseConntrackEvent(line);
    if (!ev || !this.subnets.some((s) => inSubnet(ev.src, s))) return;
    if (this.queue.length >= MAX_QUEUE) return;
    this.queue.push({ ...ev, seenAt: this.now() });
    this.kick();
  }

  private kick(): void {
    if (this.draining) return;
    this.draining = this.drain()
      .catch((err) => this.o.log(`egress log: ${(err as Error).message}`))
      .finally(() => {
        this.draining = null;
        if (this.queue.length) this.kick();
      });
  }

  /** Resolves once every line handed to onLine so far is in the write buffer. */
  async settled(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      for (const ev of this.queue.splice(0)) {
        const dep = await this.depOf(ev.src, ev.seenAt);
        this.buffer.push({ t: ev.t ?? ev.seenAt, dep, proto: ev.proto, dst: ev.dst, dport: ev.dport });
      }
    }
  }

  private async refresh(): Promise<void> {
    const at = this.now();
    const net = parseTenantNetwork(await this.o.exec("docker", ["network", "inspect", TENANT_NETWORK, "--format", NETWORK_FORMAT], 10_000));
    this.subnets = net.subnets;
    this.ips = net.ips;
    this.mappedAt = at;
  }

  /** The deployment behind a tenant IP for a connection seen at `seen`. */
  private async depOf(ip: string, seen: number): Promise<string | null> {
    const cached = this.ips.get(ip);
    // A map read once the connection was seen already knew its container (or that the IP had none).
    const current = this.mappedAt >= seen;
    if (cached !== undefined && (current || (this.now() - this.mappedAt < MAP_TTL_MS && (this.o.running?.(cached) ?? true)))) return cached;
    if (!current) {
      try {
        await this.refresh();
      } catch {
        // Docker did not answer: the last map stands.
      }
    }
    return this.ips.get(ip) ?? null;
  }

  /** Append the buffered records to their day files (prune on a new day; enforce the size cap). */
  async flush(): Promise<void> {
    await this.settled();
    if (dayKey(this.now()) !== this.prunedDay) this.prune();
    if (this.buffer.length === 0) return;
    const byDay = new Map<string, string[]>();
    for (const r of this.buffer.splice(0)) {
      const day = dayKey(r.t);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day)!.push(JSON.stringify(r));
    }
    for (const [day, lines] of byDay) {
      const data = `${lines.join("\n")}\n`;
      const bytes = Buffer.byteLength(data);
      const name = `${day}.jsonl`;
      if (!this.makeRoom(name, bytes)) {
        if (this.fullDay !== day) {
          this.fullDay = day;
          this.o.log(`egress log: ${day} alone reached the ${Math.round(this.cap / 1024 ** 2)} MB cap — new lines are dropped until the next day`);
        }
        continue;
      }
      appendFileSync(path.join(this.o.dir, name), data);
      this.sizes.set(name, (this.sizes.get(name) ?? 0) + bytes);
    }
  }

  private total(): number {
    let n = 0;
    for (const s of this.sizes.values()) n += s;
    return n;
  }

  /** Delete the oldest other days until `bytes` more fit under the cap; false when they cannot. */
  private makeRoom(keep: string, bytes: number): boolean {
    while (this.total() + bytes > this.cap) {
      const oldest = [...this.sizes.keys()].filter((n) => n !== keep).sort()[0];
      if (!oldest) return false;
      this.remove(oldest);
    }
    return true;
  }

  private remove(name: string): void {
    try {
      unlinkSync(path.join(this.o.dir, name));
    } catch {
      // already gone
    }
    this.sizes.delete(name);
  }

  /** Delete day files older than RETENTION_DAYS. */
  private prune(): void {
    const today = dayKey(this.now());
    this.prunedDay = today;
    for (const name of [...this.sizes.keys()]) {
      const day = FILE.exec(name)?.[1];
      if (day && dayIndex(today) - dayIndex(day) > RETENTION_DAYS) this.remove(name);
    }
  }

  /** Records in [from, to] (ms), optionally to one destination IP and/or port, oldest first; at most MAX_MATCHES. */
  async search(q: EgressQuery): Promise<{ matches: EgressRecord[]; truncated: boolean }> {
    await this.flush();
    const dst = q.dst ? q.dst.toLowerCase() : null;
    const dport = q.dport ?? null;
    const matches: EgressRecord[] = [];
    let truncated = false;
    const first = dayIndex(dayKey(q.from));
    const last = Math.min(dayIndex(dayKey(q.to)), first + RETENTION_DAYS + 1);
    for (let d = first; d <= last && !truncated; d++) {
      const file = path.join(this.o.dir, `${dayKey(d * DAY_MS)}.jsonl`);
      if (!existsSync(file)) continue;
      const input = createReadStream(file, "utf8");
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          let r: EgressRecord;
          try {
            r = JSON.parse(line);
          } catch {
            continue; // a line cut by a crash
          }
          if (!(r.t >= q.from && r.t <= q.to) || (dst !== null && r.dst !== dst) || (dport !== null && r.dport !== dport)) continue;
          if (matches.length === MAX_MATCHES) {
            truncated = true;
            break;
          }
          matches.push({ t: r.t, dep: r.dep ?? null, proto: r.proto, dst: r.dst, dport: r.dport });
        }
      } finally {
        lines.close();
        input.destroy();
      }
    }
    matches.sort((a, b) => a.t - b.t);
    return { matches, truncated };
  }
}
