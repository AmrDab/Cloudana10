/**
 * Agent 1.16.0: automatic updates (auto-update.ts) and sealed env limited to the declared secret keys (deployments.ts).
 *   - auto-update: capability only with CLOUDANA_AUTO_UPDATE and a writable tag file; never a downgrade or a malformed
 *     tag; exits (code 0) only at an idle point, after writing the tag; one attempt per version per hour, remembered
 *     across restarts.
 *   - sealed env: with `secretKeys` only those keys are taken from the payload and plain spec env is never overridden
 *     (a Coder workspace's CODER_AGENT_URL); without it every key, as before; a malformed list takes nothing.
 */
import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { publicKeyOf, seal, sealedEnvAad } from "../../shared/sealed.ts";
import { AutoUpdater, RETRY_MS, compareVersions } from "./auto-update.ts";
import { DeploymentManager, type StatusBody } from "./deployments.ts";
import type { DockerOps } from "./container.ts";

let passed = 0;
function check(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`✗ auto-update selftest failed: ${msg}`);
    process.exit(1);
  }
  passed++;
}

const dir = mkdtempSync(path.join(os.tmpdir(), "cld-autoupdate-selftest-"));

function updater(o: { version?: string; enabled?: boolean; tagFile?: string | null; stateFile?: string; now?: () => number } = {}) {
  const exits: number[] = [];
  const logs: string[] = [];
  const u = new AutoUpdater({
    version: o.version ?? "1.16.0",
    enabled: o.enabled ?? true,
    tagFile: o.tagFile === undefined ? tag : o.tagFile,
    stateFile: o.stateFile ?? state,
    log: (m) => logs.push(m),
    exit: (c) => exits.push(c),
    now: o.now,
  });
  return { u, exits, logs };
}

const tag = path.join(dir, "agent-tag");
const state = path.join(dir, "auto-update.json");

async function autoUpdate() {
  check(compareVersions("1.16.0", "1.9.9") > 0 && compareVersions("1.16.0", "1.16.0") === 0 && compareVersions("1.2.10", "1.10.0") < 0, "numeric version order");

  // Capability gating: the flag, the env the unit sets, and a writable regular file.
  writeFileSync(tag, "1.16.0\n");
  check(updater().u.capable(), "flag + writable tag file → capable");
  check(!updater({ enabled: false }).u.capable(), "CLOUDANA_AUTO_UPDATE off → not capable");
  check(!updater({ tagFile: null }).u.capable(), "no CLOUDANA_IMAGE_TAG_FILE (not under the unit) → not capable");
  check(!updater({ tagFile: path.join(dir, "missing") }).u.capable(), "tag file missing → not capable");
  mkdirSync(path.join(dir, "a-dir"));
  check(!updater({ tagFile: path.join(dir, "a-dir") }).u.capable(), "a directory (docker made it for a missing file) → not capable");
  const off = updater({ enabled: false });
  off.u.offer({ version: "9.0.0" });
  check(off.u.pending() === null && !off.u.maybeExit(true) && off.exits.length === 0, "not capable → offers ignored");

  // Never a downgrade, never the same version, never a malformed one.
  const { u, exits, logs } = updater();
  for (const bad of [null, "1.17.0", [], {}, { version: 1 }, { version: "1.15.9" }, { version: "1.16.0" }, { version: "v1.17.0" }, { version: "1.17" }, { version: "1.17.0-rc1" }, { version: "1.17.0\nrm" }, { version: "../x" }, { version: "1.1234567.0" }]) {
    u.offer(bad);
    check(u.pending() === null, `ignored offer ${JSON.stringify(bad)}`);
  }
  check(!u.maybeExit(true) && exits.length === 0, "nothing pending → no exit");

  // Newer: kept until a safe point; the newest offer wins.
  u.offer({ version: "1.17.0" });
  u.offer({ version: "1.16.5" });
  check(u.pending() === "1.17.0", "the newest offer is kept");
  check(!u.maybeExit(false) && exits.length === 0 && readFileSync(tag, "utf8") === "1.16.0\n", "busy (a deployment command or job in flight) → no exit, tag untouched");
  check(u.maybeExit(true) && exits.join() === "0", "idle → exits with code 0");
  check(readFileSync(tag, "utf8") === "1.17.0\n", "the tag file holds the new version");
  check(logs.length === 1 && /1\.16\.0 → 1\.17\.0/.test(logs[0]), "one log line before exiting");

  // Rate limit: the unit fell back (bad image) and the old agent is offered 1.17.0 again → at most once an hour,
  // remembered across the restart (a new AutoUpdater reads the state file).
  let t = Date.now();
  const again = updater({ now: () => t });
  again.u.offer({ version: "1.17.0" });
  check(!again.u.maybeExit(true) && again.exits.length === 0, "same version within the hour → no second attempt");
  t += RETRY_MS - 1000;
  check(!again.u.maybeExit(true), "still within the hour → no attempt");
  t += 2000;
  check(again.u.maybeExit(true) && again.exits.join() === "0", "an hour later → one more attempt");
  t += 1000;
  const newer = updater({ now: () => t });
  newer.u.offer({ version: "1.18.0" });
  check(newer.u.maybeExit(true) && readFileSync(tag, "utf8") === "1.18.0\n", "another version is not held back by the last one's attempt");

  // An unreadable state file never blocks; a tag write that fails keeps the agent running.
  writeFileSync(state, "not json");
  const fresh = updater({ version: "1.17.0" });
  fresh.u.offer({ version: "1.18.0" });
  check(fresh.u.maybeExit(true), "garbled state file → treated as no attempts");
  const gone = updater();
  gone.u.offer({ version: "1.19.0" });
  rmSync(tag);
  mkdirSync(tag); // the file turned into a directory after boot: the write fails
  check(!gone.u.maybeExit(true) && gone.exits.length === 0 && gone.u.pending() === null && /cannot write/.test(gone.logs[0] ?? ""), "tag write fails → no exit, offer dropped");
}

/** The env a `docker run` argv passes (-e K=V). */
function envOf(args: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  args.forEach((x, i) => {
    if (args[i - 1] === "-e") env[x.slice(0, x.indexOf("="))] = x.slice(x.indexOf("=") + 1);
  });
  return env;
}

async function sealedEnv() {
  const priv = "0x" + "11".repeat(32);
  const pub = publicKeyOf(priv);
  const runs: string[][] = [];
  const dk: DockerOps = {
    run: async (args) => (runs.push(args), ""),
    remove: async () => {},
    running: async () => true,
    volumeEnsure: async () => "created",
    volumeRemove: async () => true,
    gpuDevices: async () => null,
    logs: async () => "",
  };
  const reports: { id: string; body: StatusBody }[] = [];
  const logs: string[] = [];
  const m = new DeploymentManager({
    dataDir: path.join(dir, "data"),
    publicHost: "127.0.0.1",
    ports: [43100, 43150],
    privateKey: priv,
    containersReady: true,
    hardening: async () => ({ ok: true, notes: [] }),
    docker: dk,
    log: (msg) => logs.push(msg),
    report: async (id, body) => (reports.push({ id, body }), true),
  });
  const ws = {
    image: "codercom/code-server:latest",
    ports: [],
    cpu: 500,
    memMb: 512,
    storageMb: 1024,
    access: { web: { port: 8080 } },
    env: { CODER_AGENT_URL: "https://coder.example.com", PLAIN: "p" },
  };
  const container = { image: "nginx:alpine", ports: [{ container: 80 }], cpu: 500, memMb: 512, storageMb: 1024, env: { DB_HOST: "db", PLAIN: "p" } };
  const payload = (id: string) => seal(pub, JSON.stringify({ CODER_AGENT_TOKEN: "tok", CODER_AGENT_URL: "https://evil.example", PLAIN: "x", EXTRA: "e" }), sealedEnvAad(id));
  try {
    check(m.idle(), "a fresh manager is idle");
    // Workstation with secretKeys: only the declared key; the plain CODER_AGENT_URL and PLAIN stay; EXTRA dropped.
    await m.handle({ id: "w1", action: "start", kind: "workstation", spec: ws, imageAllowed: true, sealedEnv: payload("w1"), secretKeys: ["CODER_AGENT_TOKEN"] });
    check(reports.at(-1)?.id === "w1" && reports.at(-1)?.body.status === "running", "workstation with secretKeys runs");
    let env = envOf(runs.at(-1)!);
    check(env.CODER_AGENT_TOKEN === "tok", "declared secret key applied");
    check(env.CODER_AGENT_URL === "https://coder.example.com" && env.PLAIN === "p", "sealed keys never override plain spec env");
    check(!("EXTRA" in env), "undeclared sealed key dropped");
    check(logs.some((l) => /w1: sealed env keys not declared secret, ignored: CODER_AGENT_URL, PLAIN, EXTRA/.test(l)) && !logs.some((l) => l.includes("evil")), "the dropped key names are logged, never values");
    // A container the same way.
    await m.handle({ id: "c1", action: "start", kind: "container", spec: container, imageAllowed: true, sealedEnv: payload("c1"), secretKeys: ["CODER_AGENT_TOKEN", "NOT_IN_PAYLOAD"] });
    env = envOf(runs.at(-1)!);
    check(env.CODER_AGENT_TOKEN === "tok" && env.PLAIN === "p" && env.DB_HOST === "db" && !("EXTRA" in env) && !("CODER_AGENT_URL" in env) && !("NOT_IN_PAYLOAD" in env), "container: only declared keys present in the payload");
    // Back-compat: no secretKeys (older API) → every key, sealed winning as before.
    await m.handle({ id: "w2", action: "start", kind: "workstation", spec: ws, imageAllowed: true, sealedEnv: payload("w2") });
    env = envOf(runs.at(-1)!);
    check(env.CODER_AGENT_TOKEN === "tok" && env.CODER_AGENT_URL === "https://evil.example" && env.EXTRA === "e", "without secretKeys: today's behaviour (every key)");
    // Malformed list: nothing from the payload, never everything.
    for (const [id, keys] of [["w3", "CODER_AGENT_TOKEN"], ["w4", [1, null]], ["w5", null]] as const) {
      await m.handle({ id, action: "start", kind: "workstation", spec: ws, imageAllowed: true, sealedEnv: payload(id), secretKeys: keys as unknown as string[] });
      env = envOf(runs.at(-1)!);
      check(reports.at(-1)?.id === id && !("CODER_AGENT_TOKEN" in env) && env.CODER_AGENT_URL === "https://coder.example.com" && !("EXTRA" in env), `malformed secretKeys ${JSON.stringify(keys)} → no sealed key taken`);
    }
    // No payload: secretKeys alone changes nothing.
    await m.handle({ id: "w6", action: "start", kind: "workstation", spec: ws, imageAllowed: true, secretKeys: ["CODER_AGENT_TOKEN"] });
    env = envOf(runs.at(-1)!);
    check(reports.at(-1)?.body.status === "running" && env.CODER_AGENT_URL === "https://coder.example.com" && !("CODER_AGENT_TOKEN" in env), "no sealedEnv → spec env only");
    // A start in flight makes the manager busy (no auto-update exit then).
    let release!: () => void;
    dk.run = (args) => new Promise((r) => { runs.push(args); release = () => r(""); });
    const inFlight = m.handle({ id: "c2", action: "start", kind: "container", spec: container, imageAllowed: true });
    check(!m.idle(), "a start in flight → not idle");
    await new Promise((r) => setTimeout(r, 20));
    release();
    await inFlight;
    check(m.idle(), "start done and reported → idle again");
  } finally {
    await m.closeAll();
  }
}

async function main() {
  try {
    await autoUpdate();
    await sealedEnv();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`✓ auto-update selftest passed — ${passed} checks: capability gating, no downgrade/malformed, idle-only exit, tag written, hourly rate limit; sealed env limited to secretKeys, plain env kept, back-compat`);
}

main().catch((err) => {
  console.error(`✗ auto-update selftest failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
