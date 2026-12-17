import os from "node:os";
import { readFileSync } from "node:fs";
import type { PrivateKeyAccount } from "viem";
import { fileURLToPath } from "node:url";
import { loadOrCreateKey, loadOrCreatePrivateKey } from "./key.ts";
import { detectHardware, benchmarkMmacPerSec, type Manifest } from "./hardware.ts";
import { signRequest, sha256hex, learnClockOffset, clockOffset, serverNow } from "./signing.ts";
import { solveAssignedJob } from "../../pouw/src/index.ts";
import { publicKeyOf } from "../../shared/sealed.ts";
import { dockerAvailable, anyImageOptIn, SANDBOX_RESOLV_PATH, writeSandboxResolvConf } from "./container.ts";
import { hardeningSelfCheck, realExec, runscAvailable } from "./hardening.ts";
import { collectUsage, type Usage } from "./usage.ts";
import { EGRESS_CAPABILITY, EgressLog, validQuery, type EgressQuery } from "./egress-log.ts";
import { DEFAULT_VOLUME_DIR, EncryptedVolumes, encryptedVolumesSelfCheck, realExecIn } from "./volumes.ts";
import { STORAGE_CAPABILITY, StorageRole, storageQuotaGb, type StorageOp } from "./storage.ts";
import { OPS_DEP, OpsServer } from "./ops.ts";
import { dockerLogs } from "./container.ts";
import { detectPublicIp } from "./public-ip.ts";
import { DeploymentManager, type DeploymentCommand, type ReportOutcome } from "./deployments.ts";
import { workTypes as capabilities } from "./workstation.ts";
import { DEFAULT_INSTRUCTION_SIGNER, NonceLru, parseSigners, verifyInstruction } from "./instructions.ts";
import { AllUnreachable, ApiPool, parseApiList } from "./api-pool.ts";
import { RELAY_CAPABILITY, RelayClient, STREAMS_CAPABILITY } from "./relay.ts";
import { CHALLENGE_TYPES, assignmentInput, runChallengeJob } from "./work.ts";
import { AUTO_UPDATE_CAPABILITY, AutoUpdater } from "./auto-update.ts";

interface Args {
  /** Comma-separated, in order of preference (api-pool.ts). */
  api: string;
  name: string;
  site: string;
  publicHost: string;
  ports: [number, number];
}

/** GET /v1/network (for `endpoints`, api-pool.ts) is read at boot and this often. */
const ENDPOINTS_MS = 15 * 60_000;
/** Heartbeat period (spec: 15 s; the API counts a node online for NODE_ACTIVE_SECONDS = 45 s). */
const HEARTBEAT_MS = 15_000;
/** The usage report (usage.ts) shells out to Docker: collected at most this often, and sent once per collection. */
const USAGE_MS = 60_000;

/** This agent's version, from package.json (../package.json next to src/ — the Dockerfile copies it next to dist/ too). */
export function agentVersion(): string {
  try {
    const v = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    return typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v) ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parsePorts(s: string): [number, number] {
  const m = /^(\d+)-(\d+)$/.exec(s.trim());
  const lo = m ? Number(m[1]) : NaN;
  const hi = m ? Number(m[2]) : NaN;
  if (!(lo >= 1 && hi <= 65535 && lo <= hi)) throw new Error(`invalid port range ${JSON.stringify(s)} (want e.g. 42000-42100)`);
  return [lo, hi];
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        opts[key] = next;
        i++;
      } else {
        opts[key] = "true";
      }
    }
  }
  return {
    api: opts.api ?? process.env.CLOUDANA_API ?? "https://api.cloudana.io",
    name: opts.name ?? "default",
    site: opts.site ?? process.env.CLOUDANA_SITE ?? "https://cloudana.io",
    publicHost: opts["public-host"] ?? process.env.CLOUDANA_PUBLIC_HOST ?? "127.0.0.1",
    ports: parsePorts(opts.ports ?? process.env.CLOUDANA_PORTS ?? "42000-42100"),
  };
}

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** API is unreachable at the network level (down, wrong port, etc). */
class Unreachable extends Error {}
/** Unrecoverable — the agent should stop (e.g. bad signature). */
class Fatal extends Error {}

const { api: apiArg, name, site, publicHost: publicHostArg, ports } = parseArgs();
/** Datacenter fleet token: binds this node to the fleet owner's wallet on announce, no bind link. */
const fleetToken = process.env.CLOUDANA_FLEET_TOKEN?.trim() || undefined;
const allowContainers = /^(1|true|yes)$/i.test(process.env.CLOUDANA_ALLOW_CONTAINERS ?? "");
/** CLOUDANA_ENCRYPTED_VOLUMES=1: try LUKS volumes (root, cryptsetup, e2fsprogs; CLOUDANA_VOLUME_DIR, default /var/lib/cloudana/volumes). */
const encryptedVolumesOptIn = /^(1|true|yes)$/i.test(process.env.CLOUDANA_ENCRYPTED_VOLUMES ?? "");
/** Run images outside the curated list (announced as `any-image`; GPU endpoints need it). */
const anyImage = anyImageOptIn();
/** Comma-separated: an instruction signed by any of them is valid (lets a key rotation pin old and new side by side). */
const instructionSigners = parseSigners(process.env.CLOUDANA_INSTRUCTION_SIGNER?.trim() || DEFAULT_INSTRUCTION_SIGNER);
/** Storage role (docs/V4_STORAGE_PHASE1_CONTRACT.md): CLOUDANA_STORAGE_GB=<n> holds up to n GB of encrypted copies. */
const storageGb = storageQuotaGb();
const VERSION = agentVersion();

let apiUrls: string[] = [];
try {
  apiUrls = parseApiList(apiArg);
} catch (err) {
  log(`fatal: ${(err as Error).message}`);
  process.exit(1);
}
const api = new ApiPool(apiUrls, { log });
// parseSigners refuses the zero address (what an unset/garbage key recovers to in some paths): never a valid pin.
if (!instructionSigners) {
  log("fatal: no instruction signer pinned — set CLOUDANA_INSTRUCTION_SIGNER to the address shown by GET /v1/nodes/instruction-key (comma-separated for several)");
  process.exit(1);
}
const signerList = instructionSigners.join(", ");

/** Signed GET of `path` (fresh signature per URL tried); null when no URL answered. */
async function signedGet(account: PrivateKeyAccount, path: string): Promise<Response | null> {
  try {
    const { res } = await api.fetch(path, async () => ({ method: "GET", headers: { ...(await signRequest(account, "GET", path, "")) }, signal: AbortSignal.timeout(60_000) }), 90_000);
    return res;
  } catch {
    return null;
  }
}

/** Learn the API's published endpoints (GET /v1/network `endpoints`); only from a configured URL (ApiPool.learn). */
async function refreshEndpoints(): Promise<void> {
  try {
    const { res, base } = await api.fetch("/v1/network", () => ({ method: "GET", signal: AbortSignal.timeout(30_000) }));
    if (!res.ok) return;
    const json: any = await res.json();
    if (json?.endpoints !== undefined) api.learn(base, json.endpoints);
  } catch {}
}

async function request(account: PrivateKeyAccount, method: "POST", path: string, body: unknown, retry = true): Promise<any> {
  const bodyStr = body === undefined ? "{}" : JSON.stringify(body);

  let res: Response;
  let base: string;
  try {
    // Signed once per URL tried (api-pool.ts): every attempt carries its own timestamp and single-use nonce.
    ({ res, base } = await api.fetch(path, async () => ({
      method,
      headers: { ...(await signRequest(account, method, path, bodyStr)), "content-type": "application/json" },
      body: bodyStr,
      // Without it a request on a dead connection hangs ~5 min (undici's headers timeout): no heartbeats, node offline.
      signal: AbortSignal.timeout(30_000),
    })));
  } catch (err) {
    if (err instanceof AllUnreachable) throw new Unreachable();
    throw err;
  }

  let json: any = null;
  try {
    json = await res.json();
  } catch {}

  if (res.status === 401) {
    const message = json?.error?.message ?? "unauthorized — bad signature";
    // A stale timestamp (clock skew, or the machine slept between signing and sending) is not fatal:
    // learn the server's clock from its Date header and sign again. Only a bad signature is fatal.
    if (/timestamp/i.test(message)) {
      const before = clockOffset();
      const offset = learnClockOffset(res.headers.get("date"));
      if (retry) {
        if (offset !== before) log(`clock skew: using server time (offset ${Math.round(offset / 1000)} s)`);
        return request(account, method, path, body, false);
      }
      throw new Error(`${message} (clock offset ${Math.round(offset / 1000)} s) — will retry`);
    }
    if (/replay|nonce/i.test(message)) throw new Error(message); // transient: a retried request reused its nonce
    // Only the first configured API can end the agent: a fallback that refuses us may be a stale or foreign server.
    if (!api.isPrimary(base)) throw new Error(`${base}: ${message}`);
    throw new Fatal(message);
  }
  if (!res.ok || !json || json.status !== "success") {
    // status + code let the relay client tell "this API runs no relay" (404 / 503 not_configured) from a failure.
    throw Object.assign(new Error(json?.error?.message ?? `HTTP ${res.status}`), { status: res.status, code: json?.error?.code });
  }
  return json;
}

async function main() {
  const account = loadOrCreateKey(name);
  const privateKey = loadOrCreatePrivateKey(name);
  log(`cloudana node agent ${VERSION} · node address: ${account.address} · api ${apiUrls.join(", ")}`);
  log(`instruction signer${instructionSigners!.length > 1 ? "s" : ""} pinned: ${signerList}`);

  let publicHost = publicHostArg;
  if (publicHost === "auto") {
    const ip = await detectPublicIp();
    publicHost = ip ?? "127.0.0.1";
    log(ip ? `public host (auto): ${ip}` : "public host (auto): lookup failed, using 127.0.0.1");
  }

  // Containers only when the operator opted in AND the hardening self-check passes (tenant network + egress rules).
  const hasDocker = await dockerAvailable();
  let containersReady = false;
  if (allowContainers) {
    if (!hasDocker) log("containers: CLOUDANA_ALLOW_CONTAINERS is set but Docker does not answer — not announcing `container`");
    else {
      const check = await hardeningSelfCheck();
      for (const n of check.notes) log(`hardening: ${n}`);
      if (check.ok) containersReady = true;
      else log(`containers refused: ${check.reason}`);
    }
  } else if (hasDocker) {
    log("containers: Docker found but CLOUDANA_ALLOW_CONTAINERS is not set — this node does compute + static hosting only");
  }
  // gVisor (docs/TRUST_TIERS.md §5): with runsc registered, every non-GPU tenant container runs under it → `sandbox`.
  const runsc = containersReady && (await runscAvailable());
  const sandbox = runsc && writeSandboxResolvConf();
  if (runsc && !sandbox) log(`sandbox refused: cannot write ${SANDBOX_RESOLV_PATH} (gVisor containers' DNS) — \`sandbox\` not announced`);
  else if (containersReady) log(sandbox ? "sandbox: gVisor (runsc) found — non-GPU containers run under it" : "sandbox: gVisor (runsc) not registered with Docker — containers use the default runtime, `sandbox` not announced");
  // Encrypted workstation volumes (docs/WORKSTATIONS.md §11.3): opt-in, then a real LUKS round trip → `encrypted-volumes`.
  let volumes: EncryptedVolumes | undefined;
  if (encryptedVolumesOptIn && containersReady) {
    const v = new EncryptedVolumes(process.env.CLOUDANA_VOLUME_DIR?.trim() || DEFAULT_VOLUME_DIR, realExecIn, log);
    const check = await encryptedVolumesSelfCheck(v, process.getuid?.() === 0);
    if (check.ok) volumes = v;
    log(check.ok ? `encrypted volumes: LUKS round trip passed in ${v.dir}` : `encrypted volumes refused: ${check.reason}`);
  } else if (encryptedVolumesOptIn) log("CLOUDANA_ENCRYPTED_VOLUMES is set but containers are off — ignored");
  // Per-tenant egress log (egress-log.ts): tenant connection metadata from conntrack, kept on this node → `egress-log`.
  let egress: EgressLog | null = null;
  if (containersReady) {
    const e = new EgressLog({
      dir: fileURLToPath(new URL("../.data/egress/", import.meta.url)),
      exec: realExec,
      log,
      // Called only after start(), below, once `deployments` exists.
      running: (id) => deployments.knows(id),
    });
    const check = await e.available();
    if (check.ok) egress = e;
    else log(`egress log off: ${check.reason} — \`${EGRESS_CAPABILITY}\` not announced`);
  }
  // Automatic updates (auto-update.ts): only in the container image under the cloudana-node unit, which mounts the tag file.
  const updater = new AutoUpdater({
    version: VERSION,
    enabled: /^(1|true|yes)$/i.test(process.env.CLOUDANA_AUTO_UPDATE ?? ""),
    tagFile: process.env.CLOUDANA_IMAGE_TAG_FILE?.trim() || null,
    stateFile: fileURLToPath(new URL("../.data/auto-update.json", import.meta.url)),
    log,
  });
  if (process.env.CLOUDANA_AUTO_UPDATE !== undefined) log(updater.capable() ? "auto-update: on (signed offers from the API)" : `auto-update: off — ${updater.reason()}`);
  const manifest: Manifest = detectHardware(); // gpus come from nvidia-smi (3 s timeout; [] without it)
  const workTypes = [
    ...capabilities(containersReady, manifest.gpus, anyImage, sandbox, !!volumes),
    ...(storageGb > 0 ? [STORAGE_CAPABILITY] : []),
    ...(egress ? [EGRESS_CAPABILITY] : []),
    ...(updater.capable() ? [AUTO_UPDATE_CAPABILITY] : []),
  ];
  if (anyImage && !containersReady) log("CLOUDANA_ANY_IMAGE is set but containers are off — ignored");
  log(`capabilities: ${workTypes.join(", ")} · serving on ${publicHost}:${ports[0]}-${ports[1]}`);

  const deployments: DeploymentManager = new DeploymentManager({
    dataDir: fileURLToPath(new URL("../.data/", import.meta.url)),
    publicHost,
    ports,
    privateKey,
    containersReady,
    sandbox,
    volumes,
    gpuCount: workTypes.includes("gpu") ? manifest.gpus.length : 0,
    gpus: workTypes.includes("gpu") ? manifest.gpus : [],
    // Only starts read it, and they come from heartbeats, after `relay` below exists.
    relay: () => relay.mode() === "relay",
    log,
    // true = delivered; false = API unreachable, retry next heartbeat; { rejected } = refused for good.
    report: async (id, body): Promise<ReportOutcome> => {
      try {
        await request(account, "POST", `/v1/nodes/deployments/${encodeURIComponent(id)}/status`, body);
        return true;
      } catch (err) {
        if (err instanceof Unreachable) return false;
        if (err instanceof Fatal) throw err;
        log(`deployment ${id}: status ${body.status} rejected: ${(err as Error).message}`);
        return { rejected: (err as Error).message };
      }
    },
  });
  await deployments.resume();
  if (egress) {
    egress.start();
    log("egress log: recording tenant connections (time, deployment, protocol, destination, port; 30 days, ≤ 200 MB)");
  }
  // Workstation volumes past their keep period: on boot, then hourly.
  if (hasDocker) {
    const housekeep = () => deployments.housekeep().catch((err) => log(`volume housekeeping: ${(err as Error).message}`));
    await housekeep();
    setInterval(housekeep, 60 * 60_000).unref();
  }

  const gpuStr = manifest.gpus.length ? `, GPUs: ${manifest.gpus.map((g) => g.name).join(", ")}` : "";
  log(`hardware: ${manifest.cpuThreads} threads, ${manifest.ramGB} GB RAM, ${manifest.os}${gpuStr}`);

  const mmacPerSec = benchmarkMmacPerSec();
  log(`benchmark: ${mmacPerSec.toFixed(1)} MMAC/s`);

  const deviceId = ("0x" + sha256hex(account.address + os.hostname())) as `0x${string}`;
  const seenNonces = new NonceLru();

  let bound = false;
  let lastBindUrl = "";
  let jobsDone = 0;
  let earnedUcld = 0;
  let lastUnreachableLog = 0;
  let lastIgnoredLog = 0;
  let upgradeWarned = false;

  function noteUnreachable() {
    const now = Date.now();
    if (now - lastUnreachableLog >= 30_000) {
      log("waiting for API…");
      lastUnreachableLog = now;
    }
  }

  // SIGTERM too: in a container the agent is PID 1, where an unhandled SIGTERM is ignored.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      log(`session totals: ${jobsDone} job(s), ${(earnedUcld / 1e6).toFixed(6)} CLD earned`);
      process.exit(0);
    });
  }

  /** withRelay: announce the "relay" capability (the API keeps it only when it runs a relay). */
  async function announce(withRelay: boolean): Promise<void> {
    const res = await request(account, "POST", "/v1/nodes/announce", {
      manifest,
      benchmarkMmacPerSec: mmacPerSec,
      // relay-streams: SSH and WebSockets through the relay (byte streams); meaningful only next to "relay".
      workTypes: withRelay ? [...workTypes, RELAY_CAPABILITY, STREAMS_CAPABILITY] : workTypes,
      pubkey: publicKeyOf(privateKey),
      publicHost,
      agentVersion: VERSION,
      ...(fleetToken && { fleetToken }),
      ...(storageGb > 0 && { storageGb }),
    });
    const wasBound = bound;
    bound = !!res.bound;
    if (bound && !wasBound && res.fleetId) {
      log(`Joined fleet ${res.fleetId} — earnings go to ${res.payout}`);
    } else if (!bound) {
      const url = `${site}/control/provide?node=${account.address}&code=${res.bindCode}`;
      if (url === lastBindUrl) return; // print the link once, not on every re-announce
      lastBindUrl = url;
      const line = `Bind this node to your wallet: ${url}`;
      const border = "─".repeat(line.length + 2);
      log(`┌${border}┐`);
      log(`│ ${line} │`);
      log(`└${border}┘`);
    } else if (!wasBound) {
      log(`bound — payout wallet: ${res.payout}`);
    }
  }

  // Holds encrypted copies and answers checks (only with CLOUDANA_STORAGE_GB; needs the relay to be checked).
  const storage: StorageRole | null =
    storageGb > 0
      ? new StorageRole({
          dir: process.env.CLOUDANA_STORAGE_DIR?.trim() || fileURLToPath(new URL("../.data/storage/", import.meta.url)),
          quotaGb: storageGb,
          download: async (copy) => {
            try {
              const res = await signedGet(account, `/v1/nodes/storage/copies/${copy}`);
              if (!res) return null;
              if (res.status === 409 || res.status === 404) return new Uint8Array(); // refused: reported as failed (size mismatch)
              return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
            } catch {
              return null;
            }
          },
          report: async (copies) => {
            try {
              await request(account, "POST", "/v1/nodes/storage/report", { copies });
              return true;
            } catch (err) {
              if (err instanceof Fatal) throw err;
              return false;
            }
          },
          log,
        })
      : null;
  if (storage) {
    await storage.start();
    log(`storage: holding up to ${storageGb} GB of encrypted copies (${(storage.used() / 1024 ** 3).toFixed(2)} GB now)`);
  }

  // The owner's live log requests arrive through the relay as dep "agent" (ops.ts): read from Docker when asked,
  // only for deployments this agent runs, never stored.
  const ops = new OpsServer({ logs: dockerLogs, serves: (id) => deployments.knows(id) });
  await ops.start();

  // Serves this node's deployments through the relay socket; re-announces on a mode change (relay.ts).
  const relay: RelayClient = new RelayClient({
    request: (path, body) => request(account, "POST", path, body),
    announce,
    // dep "storage" is a check of the copies this node holds, dep "agent" the agent's own surface (both served
    // in-process); everything else is a deployment.
    target: (id) => (id === "storage" ? storage?.target() ?? null : id === OPS_DEP ? ops.target() : deployments.localTarget(id)),
    // Byte streams reach only a port the deployment declared (never the reserved deps: they are not deployments).
    streamTarget: (id, port) => deployments.streamPort(id, port),
    // Relay URLs the API published in GET /v1/network, tried after the ticket's own.
    extraUrls: () => api.learnedRelays(),
    log,
  });

  /** A signed egress query from the API: search this node's log and post the matches (node-signed). */
  const egressAnswering = new Set<string>();
  async function answerEgress(q: EgressQuery): Promise<void> {
    if (!egress || egressAnswering.has(q.id)) return; // the API re-sends a query until it is answered
    egressAnswering.add(q.id);
    try {
      const { matches, truncated } = await egress.search(q);
      await request(account, "POST", "/v1/nodes/egress-result", { id: q.id, matches, truncated });
      log(`egress query ${q.id}: ${matches.length}${truncated ? "+" : ""} connection(s) reported`);
    } catch (err) {
      log(`egress query ${q.id}: ${(err as Error).message}`);
    } finally {
      egressAnswering.delete(q.id);
    }
  }

  async function handleAssignment(a: any): Promise<void> {
    if (a.workType in CHALLENGE_TYPES) return handleChallengeJob(a);
    log(`job ${a.jobId} n=${a.n}`);
    const start = performance.now();
    const { certificate, result } = solveAssignedJob(a.sigma, a.matrixA, a.matrixB, a.n, account.address, deviceId);
    const elapsedSec = (performance.now() - start) / 1000;
    try {
      const res = await request(account, "POST", "/v1/work/submit", { jobId: a.jobId, certificate, result });
      const laneA = res.earned?.laneAUcld ?? 0;
      const laneB = res.earned?.laneBUcld ?? 0;
      const total = laneA + laneB;
      jobsDone++;
      earnedUcld += total;
      log(`✓ verified · earned ${laneA} + ${laneB} µCLD (≈ ${(total / 1e6).toFixed(6)} CLD) [${elapsedSec.toFixed(2)}s]`);
    } catch (err) {
      if (err instanceof Fatal) throw err;
      log(`✗ job ${a.jobId} failed: ${(err as Error).message}`);
    }
  }

  /** int8-mlp, int8-model (B-26): commit to every segment, then answer the segments the API draws (work.ts). */
  async function handleChallengeJob(a: any): Promise<void> {
    const start = performance.now();
    try {
      // A failed fetch is retried on the next heartbeat (the assignment is re-sent until the commitment is stored).
      const input: any = await assignmentInput(a, async (p) => {
        const res = await signedGet(account, p);
        if (!res) throw new Error("input fetch: API unreachable");
        if (!res.ok) throw new Error(`input fetch: HTTP ${res.status}`);
        return res.text();
      });
      log(`job ${a.jobId} ${a.workType} b=${input?.b} d=${input?.d} h=${input?.h}${input?.blocks ? ` L=${input.blocks.length}` : ""}`);
      const { laneAUcld, laneBUcld } = await runChallengeJob({ ...a, input }, (path, body) => request(account, "POST", path, body), {
        // A lost response (the API unreachable, or a 5xx) is retried; a refusal (4xx) or a bad signature (Fatal) is not.
        retryable: (err) => err instanceof Unreachable || ((err as { status?: number }).status ?? 0) >= 500,
        now: serverNow,
      });
      const total = laneAUcld + laneBUcld;
      jobsDone++;
      earnedUcld += total;
      log(`✓ verified (segments opened) · earned ${laneAUcld} + ${laneBUcld} µCLD (≈ ${(total / 1e6).toFixed(6)} CLD) [${((performance.now() - start) / 1000).toFixed(2)}s]`);
    } catch (err) {
      if (err instanceof Fatal) throw err;
      log(`✗ job ${a.jobId} failed: ${(err as Error).message}`);
    }
  }

  // Register once, retrying through outages.
  while (true) {
    try {
      await announce(relay.mode() === "relay");
      break;
    } catch (err) {
      if (err instanceof Fatal) {
        log(`fatal: ${err.message}`);
        process.exit(1);
      }
      if (err instanceof Unreachable) noteUnreachable();
      else log(`announce failed: ${(err as Error).message}`);
      await sleep(HEARTBEAT_MS);
    }
  }
  // Learn the API's published endpoints now and then (in memory only); never blocks the boot.
  void refreshEndpoints();
  setInterval(() => void refreshEndpoints(), ENDPOINTS_MS).unref();
  // The first ticket request settles relay vs legacy mode (re-announcing if needed) before any deployment starts.
  await relay.start();

  // Usage for the owner's dashboard, collected in the background so docker stats never delays a beat; the next
  // heartbeat carries it once. Only nodes that run containers report per-deployment numbers.
  let usage: Usage | null = null;
  let usageCollectedAt = 0;
  const collectUsageSoon = () => {
    if (Date.now() - usageCollectedAt < USAGE_MS) return;
    usageCollectedAt = Date.now();
    void collectUsage(realExec, { deployments: containersReady }).then((u) => {
      if (Object.keys(u).length > 0) usage = u;
    });
  };
  collectUsageSoon();

  // Heartbeat loop. Re-announce occasionally while unbound to pick up the bind.
  let ticksSinceAnnounce = 0;
  while (true) {
    await sleep(HEARTBEAT_MS);
    try {
      const report = usage as Usage | null; // set by collectUsageSoon's callback, which narrowing does not see
      usage = null;
      collectUsageSoon();
      const res = await request(account, "POST", "/v1/nodes/heartbeat", { agentVersion: VERSION, relay: relay.connected(), ...(report && { usage: report }) });
      // Unbound from the console while running: announce again to get (and print) a fresh bind link.
      if (res.bound === false && bound) {
        bound = false;
        log("this node was unbound from its wallet — re-announcing for a new bind link");
        await announce(relay.mode() === "relay");
      }
      if (res.upgradeRequired && !upgradeWarned) {
        upgradeWarned = true;
        log(`⚠ this agent (${VERSION}) is below the network minimum ${res.minAgentVersion}: no work until it is upgraded`);
      }
      // Only instructions signed by the pinned key, fresh and unseen, are acted on. Everything else is ignored.
      // Freshness is judged against the learned server clock, like our own request timestamps.
      // A storage node's body carries a third signed key, an egress query a fourth (only while one is pending), an
      // `auto-update` node an agentUpdate (only while it runs an older agent); others are exactly { assignment, deployments }.
      const body = {
        assignment: res.assignment ?? null,
        deployments: Array.isArray(res.deployments) ? res.deployments : [],
        ...(Array.isArray(res.storage) ? { storage: res.storage as StorageOp[] } : {}),
        ...(Array.isArray(res.egress) ? { egress: res.egress as unknown[] } : {}),
        ...(res.agentUpdate && typeof res.agentUpdate === "object" ? { agentUpdate: res.agentUpdate as unknown } : {}),
      };
      const verdict = await verifyInstruction(res, account.address, body, instructionSigners!, seenNonces, serverNow());
      if (!verdict.ok) {
        if (body.assignment || body.deployments.length) {
          const now = Date.now();
          if (now - lastIgnoredLog >= 60_000) {
            lastIgnoredLog = now;
            log(`ignoring heartbeat instructions: ${verdict.reason} (signer ${signerList})`);
          }
        }
      } else {
        // Deployment commands run in the background so slow image pulls never stall heartbeats.
        for (const cmd of body.deployments as DeploymentCommand[]) void deployments.handle(cmd);
        if (storage && body.storage?.length) void storage.handle(body.storage);
        for (const q of body.egress ?? []) if (validQuery(q)) void answerEgress(q);
        updater.offer(body.agentUpdate);
        if (body.assignment) await handleAssignment(body.assignment);
      }
      void deployments.flush();
      // A safe point: no job runs here (assignments are awaited above); deployment commands and egress answers must be done.
      updater.maybeExit(deployments.idle() && egressAnswering.size === 0);

      ticksSinceAnnounce++;
      if (!bound && ticksSinceAnnounce >= 5) {
        ticksSinceAnnounce = 0;
        await announce(relay.mode() === "relay");
      }
    } catch (err) {
      if (err instanceof Fatal) {
        log(`fatal: ${err.message}`);
        process.exit(1);
      }
      if (err instanceof Unreachable) noteUnreachable();
      else log(`heartbeat error: ${(err as Error).message}`);
    }
  }
}

main().catch((err) => {
  log(`fatal: ${(err as Error).message}`);
  process.exit(1);
});
