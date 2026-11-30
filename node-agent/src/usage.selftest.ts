// Usage report selftest: docker stats parsing (units, garbage, cld-* filter, cap), fail-soft collection with a fake
// docker and statfs. Needs neither Docker nor a network.
import type { Exec } from "./hardening.ts";
import { collectUsage, parseDockerStats } from "./usage.ts";

let passed = 0;
function check(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`✗ usage selftest failed: ${msg}`);
    process.exit(1);
  }
  passed++;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const A = "0b6f3c1e-8d2a-4c55-9f10-6a7b8c9d0e1f";
const B = "1c7a4d2f-9e3b-4d66-8a21-7b8c9d0e1f2a";

async function main() {
  // ── Parsing ──────────────────────────────────────────────────────────────────────────────────────────
  const out = [
    `cld-${A}|12.34%|612MiB / 2GiB`,
    `cld-${B}|0.00%|512KiB / 1GiB`,
    `cloudana-node|3.10%|80MiB / 15.5GiB`, // the agent itself: not a deployment
    `cld-not-a-uuid|1.00%|1MiB / 1GiB`, // not one of ours
    `cld-${A}x|1.00%|1MiB / 1GiB`,
    `cld-${B}|--|-- / --`, // starting: no numbers yet
    `cld-${A}|abc%|1MiB / 1GiB`,
    `cld-${A}|1.5%|12parsecs / 1GiB`,
    "garbage line",
    "",
  ].join("\n");
  const parsed = parseDockerStats(out);
  check(same(parsed, [{ id: A, cpuPct: 12.3, memMb: 612 }, { id: B, cpuPct: 0, memMb: 0.5 }]), `cld-* only, garbage skipped (got ${JSON.stringify(parsed)})`);
  check(same(parseDockerStats(`cld-${A}|250.5%|1.5GiB / 4GiB`), [{ id: A, cpuPct: 250.5, memMb: 1536 }]), "GiB, multi-core CPU %");
  check(same(parseDockerStats(`cld-${A}|1%|100MB / 1GB`), [{ id: A, cpuPct: 1, memMb: 95.4 }]), "decimal MB");
  check(same(parseDockerStats(`cld-${A}|1%|2048B / 1GB`), [{ id: A, cpuPct: 1, memMb: 0 }]), "bytes");
  check(same(parseDockerStats(`cld-${A}|1%|1.5kB / 1GB`), [{ id: A, cpuPct: 1, memMb: 0 }]), "kB");
  check(same(parseDockerStats(`  cld-${A}|7.25%|1GB / 2GB  \r`), [{ id: A, cpuPct: 7.3, memMb: 953.7 }]), "whitespace and CRLF");
  const many = Array.from({ length: 40 }, (_, i) => `cld-${A.slice(0, -2)}${String(i).padStart(2, "0")}|1%|1MiB / 1GiB`).join("\n");
  check(parseDockerStats(many).length === 32, "capped at the 32 the API accepts");
  check(same(parseDockerStats(""), []), "empty output");

  // ── Collection ───────────────────────────────────────────────────────────────────────────────────────
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "info") return "/srv/docker\n";
    if (args[0] === "stats") return `cld-${A}|5.00%|100MiB / 1GiB`;
    throw new Error("unexpected");
  };
  const statfs = (p: string) => {
    if (p !== "/srv/docker") throw new Error(`statfs of ${p}`);
    return { blocks: 100 * 1024 ** 2, bfree: 25 * 1024 ** 2, bsize: 1024 }; // 100 GiB, 75 used
  };
  const u = await collectUsage(exec, { deployments: true, statfs });
  check(typeof u.load1 === "number" && u.load1 >= 0, "load1");
  check(typeof u.threads === "number" && u.threads > 0, "threads");
  check(typeof u.memTotalMb === "number" && typeof u.memUsedMb === "number" && u.memUsedMb <= u.memTotalMb, "memory");
  check(u.diskTotalGb === 100 && u.diskUsedGb === 75, `disk under the Docker root (got ${u.diskUsedGb}/${u.diskTotalGb})`);
  check(same(u.deployments, [{ id: A, cpuPct: 5, memMb: 100 }]), "deployments");
  check(calls.filter((c) => c[1] === "stats").length === 1, "one docker stats call");
  check(same(calls.find((c) => c[1] === "stats"), ["docker", "stats", "--no-stream", "--format", "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}"]), "docker stats argv");

  const noContainers = await collectUsage(exec, { statfs });
  check(noContainers.deployments === undefined && noContainers.diskTotalGb === 100, "no deployments part on a node without containers");

  // Docker gone: the default root, then statfs fails too → only what node:os gives.
  const seen: string[] = [];
  const broken: Exec = async () => {
    throw new Error("Cannot connect to the Docker daemon");
  };
  const down = await collectUsage(broken, {
    deployments: true,
    statfs: (p) => {
      seen.push(p);
      throw new Error("ENOENT");
    },
  });
  check(same(seen, ["/var/lib/docker"]), "default Docker root when docker info fails");
  check(down.deployments === undefined && down.diskTotalGb === undefined && down.diskUsedGb === undefined, "failed parts omitted");
  check(typeof down.load1 === "number" && typeof down.memTotalMb === "number", "the rest still reported");
  check(JSON.stringify(down).length < 200, "small report");

  console.log(`✓ usage selftest: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(`✗ usage selftest crashed: ${(err as Error).message}`);
  process.exit(1);
});
