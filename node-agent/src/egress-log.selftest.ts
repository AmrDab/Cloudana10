// Egress log selftest: conntrack event parsing (odd and garbage lines), tenant IP → deployment mapping (refresh on
// a new IP, a reused IP, a non-deployment container), day files with retention and the size cap, query search by
// window / destination / port, and fail-soft without conntrack. Needs neither Docker, conntrack nor a network.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Exec } from "./hardening.ts";
import { CONNTRACK_ARGS, EgressLog, MAX_MATCHES, dayKey, inSubnet, parseConntrackEvent, parseTenantNetwork, validQuery, type LineStream } from "./egress-log.ts";

let passed = 0;
function check(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`✗ egress-log selftest failed: ${msg}`);
    process.exit(1);
  }
  passed++;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const A = "0b6f3c1e-8d2a-4c55-9f10-6a7b8c9d0e1f";
const B = "1c7a4d2f-9e3b-4d66-8a21-7b8c9d0e1f2a";
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-10T14:00:00Z");

const ev = (src: string, dst: string, dport: number, proto = "tcp", ts = "1765375200.123456") =>
  `[${ts}]\t    [NEW] ${proto}      6 120 SYN_SENT src=${src} dst=${dst} sport=43210 dport=${dport} [UNREPLIED] src=${dst} dst=10.0.0.4 sport=${dport} dport=43210`;

function fakeDocker(state: { out: string; calls: number }, conntrack = true): Exec {
  return async (cmd, args) => {
    if (cmd === "conntrack") {
      if (!conntrack) throw new Error("spawn conntrack ENOENT");
      return "42";
    }
    if (cmd === "docker" && args[0] === "network" && args[1] === "inspect") {
      state.calls++;
      return state.out;
    }
    throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  };
}

async function main() {
  // ── Parsing ──────────────────────────────────────────────────────────────────────────────────────────
  const tcp = parseConntrackEvent(ev("172.18.0.5", "93.184.216.34", 443));
  check(same(tcp, { t: 1765375200123, proto: "tcp", src: "172.18.0.5", dst: "93.184.216.34", dport: 443 }), `tcp line (got ${JSON.stringify(tcp)})`);
  const udp = parseConntrackEvent("[1765375201.5]\t[NEW] udp      17 30 src=172.18.0.6 dst=8.8.8.8 sport=5353 dport=53 [UNREPLIED] src=8.8.8.8 dst=10.0.0.4 sport=53 dport=5353");
  check(same(udp, { t: 1765375201500, proto: "udp", src: "172.18.0.6", dst: "8.8.8.8", dport: 53 }), "udp line");
  const icmp = parseConntrackEvent("[1765375202.000001]\t[NEW] icmp     1 30 src=172.18.0.5 dst=1.1.1.1 type=8 code=0 id=7 [UNREPLIED] src=1.1.1.1 dst=10.0.0.4 type=0 code=0 id=7");
  check(same(icmp, { t: 1765375202000, proto: "icmp", src: "172.18.0.5", dst: "1.1.1.1", dport: 0 }), "icmp: no port → 0");
  check(parseConntrackEvent("    [NEW] tcp      6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80 [UNREPLIED] src=1.2.3.4 dst=172.18.0.5 sport=80 dport=1")?.t === null, "no timestamp → t null");
  check(parseConntrackEvent("[1765375200.1] [NEW] ipv4     2 tcp      6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80 [UNREPLIED] src=1.2.3.4 dst=10.0.0.4 sport=80 dport=1")?.proto === "tcp", "-o extended prefix");
  check(parseConntrackEvent("[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80 [UNREPLIED] src=1.2.3.4 dst=10.0.0.4 sport=80 dport=99")?.dport === 80, "original direction, not the reply");
  check(parseConntrackEvent(`[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 dst=2001:DB8::1 sport=1 dport=443`)?.dst === "2001:db8::1", "IPv6 destination lowercased");
  check(parseConntrackEvent("[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80 zone=1 mark=0")?.dst === "1.2.3.4", "extra keys tolerated");
  for (const garbage of [
    "",
    "garbage line",
    "conntrack v1.4.7 (conntrack-tools): 12 flow events have been shown.",
    "[1765375200.1] [UPDATE] tcp 6 60 SYN_RECV src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80",
    "[1765375200.1] [DESTROY] tcp 6 src=172.18.0.5 dst=1.2.3.4 sport=1 dport=80",
    "[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=not-an-ip dst=1.2.3.4 sport=1 dport=80",
    "[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 sport=1 dport=80",
    "[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=99999",
    "[1765375200.1] [NEW] tcp 6 120 SYN_SENT src=172.18.0.5 dst=1.2.3.4 sport=1 dport=8a",
    "[1765375200.1] [NEW] T\"CP 6 src=172.18.0.5 dst=1.2.3.4",
    "[NEW]",
    "WARNING: We have hit ENOBUFS! We are losing events.",
  ]) {
    check(parseConntrackEvent(garbage) === null, `garbage ignored: ${JSON.stringify(garbage)}`);
  }

  check(inSubnet("172.18.0.5", "172.18.0.0/16") && inSubnet("172.18.255.255", "172.18.0.0/16"), "in subnet");
  check(!inSubnet("172.19.0.5", "172.18.0.0/16") && !inSubnet("10.0.0.4", "172.18.0.0/16"), "outside the subnet");
  check(!inSubnet("2001:db8::1", "172.18.0.0/16") && !inSubnet("172.18.0.5", "garbage") && !inSubnet("172.18.0.5", "172.18.0.0/40"), "IPv6 / bad CIDR never match");
  check(inSubnet("8.8.8.8", "0.0.0.0/0") && inSubnet("1.2.3.4", "1.2.3.4/32") && !inSubnet("1.2.3.5", "1.2.3.4/32"), "/0 and /32");

  const net = parseTenantNetwork(`172.18.0.0/16 |cld-${A} 172.18.0.5/16;cld-${B.toUpperCase()} 172.18.0.6/16;cloudana-node 172.18.0.9/16;cld-nope 172.18.0.7/16;cld-${A} garbage;`);
  check(same(net.subnets, ["172.18.0.0/16"]), "subnets");
  check(same([...net.ips], [["172.18.0.5", A], ["172.18.0.6", B]]), `cld-<uuid> containers only (got ${JSON.stringify([...net.ips])})`);
  check(parseTenantNetwork("").subnets.length === 0 && parseTenantNetwork("|").ips.size === 0, "empty inspect output");

  check(validQuery({ id: A, from: 1, to: 2 }) && validQuery({ id: A, from: 1, to: 2, dst: "1.2.3.4", dport: 443 }), "valid query");
  check(validQuery({ id: A, from: 1, to: 2, dst: null, dport: null }), "null filters");
  check(!validQuery({ id: A, from: 2, to: 1 }) && !validQuery({ id: "x", from: 1, to: 2 }) && !validQuery(null), "window / id");
  check(!validQuery({ id: A, from: 1, to: 2, dst: "evil; rm" }) && !validQuery({ id: A, from: 1, to: 2, dport: 70000 }), "dst / dport");

  // ── Attribution and writing ──────────────────────────────────────────────────────────────────────────
  const dir = mkdtempSync(path.join(tmpdir(), "cld-egress-"));
  let now = T0;
  const docker = { out: `172.18.0.0/16 |cld-${A} 172.18.0.5/16;`, calls: 0 };
  const running = new Set([A, B]);
  const logs: string[] = [];
  const lines: ((l: string) => void)[] = [];
  const streamArgs: string[][] = [];
  const stream: LineStream = (cmd, args, onLine, signal) => {
    streamArgs.push([cmd, ...args]);
    lines.push(onLine);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
  };
  const log = new EgressLog({ dir, exec: fakeDocker(docker), stream, log: (m) => logs.push(m), running: (id) => running.has(id), now: () => now, flushMs: 3_600_000 });
  check(same(await log.available(), { ok: true }), "available with conntrack and the tenant network");
  check(docker.calls === 1, "the map is read once at the check");
  log.start();
  check(same(streamArgs, [["conntrack", ...CONNTRACK_ARGS]]), "follows conntrack -E -e NEW -o timestamp");
  const feed = lines[0];
  const at = (ms: number) => `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}000`;

  now = T0 + 1000;
  feed(ev("172.18.0.5", "93.184.216.34", 443, "tcp", at(now)));
  feed(ev("10.0.0.4", "93.184.216.34", 443, "tcp", at(now))); // the host itself: not a tenant
  feed(ev("172.17.0.2", "93.184.216.34", 443, "tcp", at(now))); // another Docker network
  await log.settled();
  check(docker.calls === 1, "a known IP within the minute is not looked up again");

  // A new container (B) joins after the map was read: its first connection reads the map again.
  docker.out = `172.18.0.0/16 |cld-${A} 172.18.0.5/16;cld-${B} 172.18.0.6/16;`;
  now = T0 + 2000;
  feed(ev("172.18.0.6", "198.51.100.7", 25, "tcp", at(now)));
  feed(ev("172.18.0.6", "198.51.100.7", 80, "tcp", at(now)));
  await log.settled();
  check(docker.calls === 2, `one lookup for a batch with a new IP (got ${docker.calls})`);

  // A stops and the IP goes to a new deployment C: the cached A no longer runs here → looked up again.
  const C = "2d8b5e3a-0f4c-4e77-9b32-8c9d0e1f2a3b";
  running.delete(A);
  running.add(C);
  docker.out = `172.18.0.0/16 |cld-${C} 172.18.0.5/16;cld-${B} 172.18.0.6/16;`;
  now = T0 + 3000;
  feed(ev("172.18.0.5", "203.0.113.9", 22, "tcp", at(now)));
  // A container on the tenant network that is not a deployment: recorded with dep null, after one lookup.
  feed(ev("172.18.0.99", "203.0.113.9", 53, "udp", at(now)));
  await log.settled();
  check(docker.calls === 3, `a reused IP is looked up again (got ${docker.calls})`);

  // After a minute even a running deployment's IP is read again.
  now = T0 + 3000 + 61_000;
  feed(ev("172.18.0.6", "192.0.2.1", 443, "tcp", at(now)));
  await log.settled();
  check(docker.calls === 4, "the map expires after a minute");

  // Docker gone: the last map stands (no crash).
  const broken = new EgressLog({ dir: mkdtempSync(path.join(tmpdir(), "cld-egress-")), exec: async (cmd) => { if (cmd === "conntrack") return "1"; throw new Error("docker down"); }, stream, log: () => {}, now: () => now });
  check(!(await broken.available()).ok, "no tenant network → not available");

  await log.flush();
  const today = path.join(dir, `${dayKey(T0)}.jsonl`);
  const written = readFileSync(today, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check(
    same(written, [
      { t: T0 + 1000, dep: A, proto: "tcp", dst: "93.184.216.34", dport: 443 },
      { t: T0 + 2000, dep: B, proto: "tcp", dst: "198.51.100.7", dport: 25 },
      { t: T0 + 2000, dep: B, proto: "tcp", dst: "198.51.100.7", dport: 80 },
      { t: T0 + 3000, dep: C, proto: "tcp", dst: "203.0.113.9", dport: 22 },
      { t: T0 + 3000, dep: null, proto: "udp", dst: "203.0.113.9", dport: 53 },
      { t: T0 + 64_000, dep: B, proto: "tcp", dst: "192.0.2.1", dport: 443 },
    ]),
    `records (got ${JSON.stringify(written)})`,
  );
  check(written.every((r) => Object.keys(r).join() === "t,dep,proto,dst,dport"), "exactly t, dep, proto, dst, dport — nothing else");

  // ── Search ───────────────────────────────────────────────────────────────────────────────────────────
  const q = (o: Record<string, unknown>) => log.search({ id: A, from: T0, to: T0 + DAY, ...o });
  check((await q({})).matches.length === 6, "whole window");
  check(same((await q({ dst: "198.51.100.7" })).matches.map((m) => m.dport), [25, 80]), "by destination");
  check(same((await q({ dst: "198.51.100.7", dport: 25 })).matches.map((m) => m.dep), [B]), "by destination and port");
  check(same((await q({ dport: 22 })).matches.map((m) => m.dep), [C]), "by port");
  check((await log.search({ id: A, from: T0 + 1500, to: T0 + 2500 })).matches.length === 2, "by window");
  check((await q({ dst: "8.8.8.8" })).matches.length === 0, "no match");
  check((await log.search({ id: A, from: T0 - 5 * DAY, to: T0 - 4 * DAY })).matches.length === 0, "days without a file");
  // Buffered records are flushed before a search.
  now = T0 + 70_000;
  feed(ev("172.18.0.6", "192.0.2.2", 8080, "tcp", at(now)));
  check(same((await q({ dst: "192.0.2.2" })).matches.map((m) => m.dport), [8080]), "an unflushed record is found");
  // A cut line (crash mid-write) is skipped.
  writeFileSync(today, readFileSync(today, "utf8") + '{"t":12');
  check((await q({})).matches.length === 7, "a cut line is skipped");

  // Cap at MAX_MATCHES, oldest first, truncated flagged; across midnight.
  const many = mkdtempSync(path.join(tmpdir(), "cld-egress-"));
  const day1 = Array.from({ length: 400 }, (_, i) => JSON.stringify({ t: T0 + i, dep: A, proto: "tcp", dst: "1.2.3.4", dport: 443 })).join("\n");
  const day2 = Array.from({ length: 400 }, (_, i) => JSON.stringify({ t: T0 + DAY + i, dep: B, proto: "tcp", dst: "1.2.3.4", dport: 443 })).join("\n");
  writeFileSync(path.join(many, `${dayKey(T0)}.jsonl`), `${day1}\n`);
  writeFileSync(path.join(many, `${dayKey(T0 + DAY)}.jsonl`), `${day2}\n`);
  const reader = new EgressLog({ dir: many, exec: fakeDocker(docker), stream, log: () => {}, now: () => T0 + DAY });
  const capped = await reader.search({ id: A, from: T0, to: T0 + 2 * DAY, dst: "1.2.3.4" });
  check(capped.matches.length === MAX_MATCHES && capped.truncated, "capped at 500, truncated");
  check(capped.matches[0].t === T0 && capped.matches[499].t === T0 + DAY + 99, "oldest first across two days");
  const whole = await reader.search({ id: A, from: T0 + DAY, to: T0 + 2 * DAY });
  check(whole.matches.length === 400 && !whole.truncated, "not truncated when it fits");

  // ── Retention and the size cap ───────────────────────────────────────────────────────────────────────
  const rot = mkdtempSync(path.join(tmpdir(), "cld-egress-"));
  const old = (days: number) => path.join(rot, `${dayKey(T0 - days * DAY)}.jsonl`);
  writeFileSync(old(31), "x\n");
  writeFileSync(old(30), "x\n");
  writeFileSync(old(2), "y".repeat(600) + "\n");
  writeFileSync(old(1), "z".repeat(300) + "\n");
  writeFileSync(path.join(rot, "notes.txt"), "not ours");
  let rnow = T0;
  const rlogs: string[] = [];
  const rlog = new EgressLog({ dir: rot, exec: fakeDocker(docker), stream, log: (m) => rlogs.push(m), now: () => rnow, capBytes: 1200, flushMs: 3_600_000 });
  await rlog.available();
  rlog.start();
  const files = () => readdirSync(rot).sort();
  check(!files().includes(path.basename(old(31))) && files().includes(path.basename(old(30))), "older than 30 days deleted; 30 days kept");
  check(files().includes("notes.txt"), "other files untouched");
  const feedR = lines[lines.length - 1];
  const big = (i: number) => ev("172.18.0.5", `203.0.113.${i}`, 443, "tcp", at(rnow));
  // ~150 bytes a record: 4 records fit beside the 900 bytes of old days only when the oldest go.
  for (let i = 0; i < 4; i++) feedR(big(i));
  await rlog.flush();
  check(!files().includes(path.basename(old(2))), "the oldest day goes first to make room");
  check(files().includes(path.basename(old(1))), "a newer day stays while it fits");
  const todayR = path.join(rot, `${dayKey(T0)}.jsonl`);
  const total = () => files().filter((f) => f.endsWith(".jsonl")).reduce((n, f) => n + statSync(path.join(rot, f)).size, 0);
  check(total() <= 1200, `under the cap (${total()})`);
  for (let i = 0; i < 12; i++) feedR(big(i));
  await rlog.flush();
  check(!files().includes(path.basename(old(1))) && !files().includes(path.basename(old(30))), "every older day goes before today's lines are dropped");
  check(total() <= 1200, `still under the cap (${total()})`);
  check(rlogs.filter((m) => /cap/.test(m)).length === 1, "today alone at the cap: logged once");
  const linesToday = readFileSync(todayR, "utf8").trim().split("\n").length;
  for (let i = 0; i < 8; i++) feedR(big(i));
  await rlog.flush();
  check(readFileSync(todayR, "utf8").trim().split("\n").length === linesToday, "lines over the cap are dropped");
  check(rlogs.filter((m) => /cap/.test(m)).length === 1, "…and not logged again the same day");
  // The next day: yesterday is pruned only after 30 days; a new file starts.
  rnow = T0 + DAY;
  feedR(big(1));
  await rlog.flush();
  check(files().includes(`${dayKey(T0 + DAY)}.jsonl`), "a new day file");
  await rlog.stop();

  // ── Fail-soft ────────────────────────────────────────────────────────────────────────────────────────
  const none = new EgressLog({ dir: mkdtempSync(path.join(tmpdir(), "cld-egress-")), exec: fakeDocker(docker, false), stream, log: () => {}, now: () => now });
  const verdict = await none.available();
  check(!verdict.ok && /conntrack/.test(verdict.reason), "no conntrack → not available, with the reason");
  // A conntrack stream that fails is restarted, logged, and never throws.
  let runs = 0;
  const failing = new EgressLog({
    dir: mkdtempSync(path.join(tmpdir(), "cld-egress-")),
    exec: fakeDocker(docker),
    stream: async () => {
      runs++;
      throw new Error("Operation not permitted");
    },
    log: (m) => logs.push(m),
    now: () => now,
  });
  await failing.available();
  failing.start();
  await new Promise((r) => setTimeout(r, 20));
  check(runs === 1 && logs.some((m) => /conntrack Operation not permitted — restarting in 5 s/.test(m)), "a failed stream is logged and retried later");
  await failing.stop();
  await log.stop();

  for (const d of [dir, many, rot]) rmSync(d, { recursive: true, force: true });
  console.log(`✓ egress-log selftest: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(`✗ egress-log selftest crashed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
