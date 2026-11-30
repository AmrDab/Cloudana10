/**
 * Usage report for the owner's dashboard (heartbeat `usage`, at most once a minute): this machine's load, memory and
 * the disk under Docker's root, plus CPU and memory per deployment container (`cld-<id>`) as `docker stats` sees them
 * from outside. Nothing from inside a tenant's container is read. Every part is optional: whatever fails is left out,
 * and collectUsage never throws.
 */
import os from "node:os";
import { statfsSync } from "node:fs";
import type { Exec } from "./hardening.ts";

export interface Usage {
  load1?: number;
  threads?: number;
  memUsedMb?: number;
  memTotalMb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  deployments?: { id: string; cpuPct: number; memMb: number }[];
}

export interface UsageOpts {
  /** Per-deployment CPU / memory from `docker stats` (nodes that run containers). */
  deployments?: boolean;
  statfs?: (path: string) => { blocks: number; bfree: number; bsize: number };
}

/** What the API accepts per report (routes/v1/nodes.ts UsageSchema); a longer list would get the whole report refused. */
const MAX_DEPLOYMENTS = 32;
const DEFAULT_DOCKER_ROOT = "/var/lib/docker";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNITS: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** "612MiB" → bytes; null for anything else. */
function bytes(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(s.trim());
  const unit = m ? UNITS[m[2]] : undefined;
  return m && unit ? Number(m[1]) * unit : null;
}

/**
 * Lines of `docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}"` → this agent's deployments
 * (containers named cld-<uuid>, prefix stripped). Lines that do not parse are skipped.
 */
export function parseDockerStats(out: string): NonNullable<Usage["deployments"]> {
  const list: NonNullable<Usage["deployments"]> = [];
  for (const line of out.split("\n")) {
    const [name, cpu, mem] = line.trim().split("|");
    const id = name?.startsWith("cld-") ? name.slice(4) : "";
    const cpuPct = /^\d+(\.\d+)?%$/.test(cpu?.trim() ?? "") ? Number(cpu.trim().slice(0, -1)) : NaN;
    const used = mem ? bytes(mem.split("/")[0]) : null;
    if (!ID.test(id) || !Number.isFinite(cpuPct) || used === null) continue;
    list.push({ id, cpuPct: round(cpuPct, 1), memMb: round(used / MB, 1) });
  }
  return list.slice(0, MAX_DEPLOYMENTS);
}

export async function collectUsage(exec: Exec, opts: UsageOpts = {}): Promise<Usage> {
  const usage: Usage = {};
  try {
    usage.load1 = round(os.loadavg()[0], 2);
    usage.threads = os.cpus().length;
    usage.memTotalMb = Math.round(os.totalmem() / MB);
    usage.memUsedMb = Math.round((os.totalmem() - os.freemem()) / MB);
  } catch {
    // left out
  }
  try {
    // A containerized agent has the host's Docker root mounted read-only at the same path.
    const root = (await exec("docker", ["info", "--format", "{{.DockerRootDir}}"], 5_000).catch(() => "")).trim() || DEFAULT_DOCKER_ROOT;
    const fs = (opts.statfs ?? statfsSync)(root);
    usage.diskTotalGb = round((fs.blocks * fs.bsize) / GB, 1);
    usage.diskUsedGb = round(((fs.blocks - fs.bfree) * fs.bsize) / GB, 1);
  } catch {
    // left out
  }
  if (opts.deployments) {
    try {
      usage.deployments = parseDockerStats(await exec("docker", ["stats", "--no-stream", "--format", "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}"], 15_000));
    } catch {
      // left out
    }
  }
  return usage;
}
