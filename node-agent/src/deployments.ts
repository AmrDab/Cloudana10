import http from "node:http";
import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open, sealedEnvAad, volumeKeyAad } from "../../shared/sealed.ts";
import { findFreePort, serveSite, writeSite, type StaticSpec } from "./hosting.ts";
import { dockerRunArgs, imageAllowed, realDocker, type ContainerSpec, type DockerOps, type VolumeMount } from "./container.ts";
import { preStartCheck, type HardeningResult } from "./hardening.ts";
import type { GpuInfo } from "./hardware.ts";
import { isVolumeKey, type EncryptedVolumes } from "./volumes.ts";
import {
  dueVolumes,
  gpuCountOf,
  isMachineImage,
  keepDaysOf,
  keepUntil,
  newWebToken,
  pickGpus,
  validateWorkstation,
  workstationEnv,
  workstationReport,
  workstationRunArgs,
  workdirOf,
  type KeptVolume,
  type WorkstationPorts,
  type WorkstationSpec,
} from "./workstation.ts";

export type Kind = "static" | "container" | "workstation";

/** Days a stopped deployment's volume is kept: a workstation always has one; a container only with spec.volume (else undefined: no volume). */
export const volumeKeepDays = (kind: Kind, spec: unknown): number | undefined =>
  kind === "workstation" || (kind === "container" && (spec as ContainerSpec | undefined)?.volume) ? keepDaysOf(spec) : undefined;

export interface DeploymentCommand {
  id: string;
  action: "start" | "stop" | "purge"; // purge: workstation only — remove container and volume now
  kind: Kind;
  spec: unknown;
  sealedEnv?: string;
  /** API: the image is on the curated list. Containers/workstations without it (or a CLOUDANA_IMAGE_ALLOWLIST match) are refused. */
  imageAllowed?: boolean;
  /** API: serve this deployment through the relay (decided at placement). Absent (older API): this node's relay mode. */
  relayed?: boolean;
  /** Workstation with volume.encrypted: its volume key, sealed to this node with volumeKeyAad(id) (volumes.ts). */
  volumeKey?: string;
  /**
   * The env keys the template declares secret (agents ≥ 1.16.0; workstation starts with sealedEnv): only these are taken
   * from the opened payload, so a sealed key cannot override plain spec env (e.g. a Coder workspace's CODER_AGENT_URL).
   * Absent: every key in the payload, as before.
   */
  secretKeys?: string[];
}

/** Prefix of the `failed` message when this node cannot serve a deployment at all (the API re-queues it elsewhere). */
export const NODE_CANNOT_SERVE = "node cannot serve:";
/** Prefix of the `failed` message for an encrypted volume found closed after a restart (the API re-sends the start with its key). */
export const VOLUME_LOCKED = "volume locked:";

/** Body of POST /v1/nodes/deployments/{id}/status. */
export interface StatusBody {
  status: "running" | "failed" | "stopped";
  endpoint?: string; // direct (legacy) deployments only: http://<public host>:<port>
  webPath?: string; // relayed workstation: path + query of its web URL ("/lab?token=…", "/"); starts with "/"
  sshEndpoint?: string; // workstation with ssh access: "host:port"
  webToken?: string; // workstation whose app cannot take its token in the URL (e.g. code-server's PASSWORD)
  message?: string;
  logs?: string; // failed: the container's log tail (docs/V4_ENDPOINTS_CONTRACT.md)
}

/** One entry of .data/deployments.json. */
export interface DeploymentRecord {
  id: string;
  kind: Kind;
  port: number | null; // host port HTTP is served on: the site, the first container port, a workstation's web port (null: none)
  ports?: number[]; // every host port it holds (absent on records written by agents < 1.1.0: then [port])
  portNames?: (string | null)[]; // container: the spec's port names, index for index with ports (1.20.0, named ports)
  /** Served through the relay: listens / is published on 127.0.0.1 and reports no endpoint. Fixed at start. */
  relayed?: boolean;
  specHash: string; // sha256 hex of JSON.stringify(spec)
  startedAt: number; // ms epoch
  keepDays?: number; // workstation: days to keep the volume after stop
  gpus?: number[]; // workstation / GPU container: GPU device indices handed to it
  report?: StatusBody; // workstation: the running report (endpoint with token, sshEndpoint), re-sent on resume
  sshPort?: number; // workstation with ssh access: the host port of its sshd (relay byte streams reach it; agents ≥ 1.11.0)
}

/**
 * Sends a status report. true = delivered; false = API unreachable, retry later; { rejected } = the API refused it
 * for good (a rejected `running` makes the manager tear the deployment down and report it as unservable).
 */
export type ReportOutcome = boolean | { rejected: string };
export type Reporter = (id: string, body: StatusBody) => Promise<ReportOutcome>;

export interface ManagerOptions {
  dataDir: string;
  publicHost: string;
  ports: [number, number];
  privateKey: string;
  gpuCount?: number; // GPUs nvidia-smi reported (0 or absent: no gpu capability)
  /** The node's GPUs in device order (nvidia-smi); when given, a request's minVramGb picks only GPUs that have it. */
  gpus?: GpuInfo[];
  /** Operator opted in AND the boot hardening self-check passed. Absent/false: container and workstation starts are refused. */
  containersReady?: boolean;
  docker?: DockerOps; // default: the real docker CLI (selftests inject a fake)
  /**
   * This node announced `sandbox` (gVisor registered at boot): containers and workstations without GPUs run with
   * --runtime=runsc, and their starts are refused if the runtime is gone (never a silent downgrade).
   */
  sandbox?: boolean;
  /**
   * This node announced `encrypted-volumes` (boot self-check passed): workstation volumes with `encrypted` are LUKS
   * volumes from here. Absent: such starts are refused as unservable, never run on a plain volume.
   */
  volumes?: EncryptedVolumes;
  /**
   * Re-checks the egress rules and tenant network before each container start (default: the real iptables/docker);
   * `runsc`: this start must run under gVisor, so the runtime must still be registered.
   */
  hardening?: (opts: { runsc: boolean }) => Promise<HardeningResult>;
  /**
   * Whether new deployments are served through the relay (the API kept this node's "relay" capability): listeners
   * bind 127.0.0.1 and `running` reports carry no endpoint. Absent/false: legacy direct serving on the public host.
   * Read once per start; a running deployment keeps the mode it started with, across agent restarts too.
   */
  relay?: () => boolean;
  /** GET `url` answers 2xx/3xx (health waits; default: a real request to 127.0.0.1). */
  probe?: (url: string) => Promise<boolean>;
  /** Between health polls (default 3 s; selftests shorten it). */
  healthPollMs?: number;
  /** A container without a health path reports running once its first port answers, or after this long (default 60 s). */
  portWaitMs?: number;
  report: Reporter;
  log: (msg: string) => void;
}

/** A start failure that carries the container's log tail. */
class StartError extends Error {
  constructor(message: string, readonly logs: string) {
    super(message);
  }
}

/** GET url → 2xx/3xx with the whole head within `deadlineMs` (a hard limit, not an idle one: a dribbling port cannot stall it). */
export function httpOk(url: string, deadlineMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      clearTimeout(timer);
      res.resume();
      resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 400);
    });
    const timer = setTimeout(() => req.destroy(new Error("deadline")), deadlineMs);
    req.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** A stop/purge arrived while the deployment was still starting. */
class StopRequested extends Error {}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export class DeploymentManager {
  private records = new Map<string, DeploymentRecord>();
  private servers = new Map<string, http.Server>();
  private busy = new Set<string>();
  /** Ids whose stop/purge arrived while a start was still waiting for health: the wait gives up and reports stopped. */
  private cancel = new Set<string>();
  private pending = new Map<string, StatusBody>();
  private flushing = false;
  private readonly file: string;
  private readonly volumesFile: string;
  private kept = new Map<string, KeptVolume>();
  /** GPU indices per deployment id (workstations, GPU containers): reserved synchronously at start, released on stop/purge/failure. */
  private gpuAlloc = new Map<string, number[]>();
  private readonly dk: DockerOps;

  constructor(private o: ManagerOptions) {
    mkdirSync(o.dataDir, { recursive: true });
    this.file = path.join(o.dataDir, "deployments.json");
    this.volumesFile = path.join(o.dataDir, "volumes.json");
    this.dk = o.docker ?? realDocker;
    if (existsSync(this.volumesFile)) {
      try {
        for (const v of JSON.parse(readFileSync(this.volumesFile, "utf8")) as KeptVolume[]) this.kept.set(v.id, v);
      } catch (err) {
        o.log(`volumes.json unreadable, ignoring: ${(err as Error).message}`);
      }
    }
  }

  private siteDir(id: string) {
    return path.join(this.o.dataDir, "sites", id);
  }

  private endpoint(port: number | null, relayed?: boolean) {
    return port === null || relayed ? undefined : `http://${this.o.publicHost}:${port}`;
  }

  /**
   * Where the relay forwards a request for `dep`: the deployment's local HTTP port and kind; null when not served here.
   * `dep` may be `<id>--<name>` (named ports, A4): the host port of the container port so named, only when relayed.
   */
  localTarget(dep: string): { port: number; kind: Kind } | null {
    const named = this.namedPort(dep);
    if (named !== undefined) return named;
    const r = this.records.get(dep);
    return r && r.port !== null ? { port: r.port, kind: r.kind } : null;
  }

  /** `<id>--<name>`: the named port's target (null: no such deployment or name here); undefined: `dep` names no port. */
  private namedPort(dep: string): { port: number; kind: Kind } | null | undefined {
    const i = dep.indexOf("--");
    if (i < 0) return undefined;
    const r = this.records.get(dep.slice(0, i));
    const at = r?.portNames?.indexOf(dep.slice(i + 2)) ?? -1;
    const port = r && r.relayed && at >= 0 ? r.ports?.[at] : undefined;
    return port !== undefined ? { port, kind: r!.kind } : null;
  }

  /**
   * Where a relay byte stream for `id` may connect (docs/V4_RELAY_CONTRACT.md "Byte streams"): only a port the
   * deployment declared, and only when it is relayed. `ssh` = a workstation's sshd; `web` = a container's first port or
   * a workstation's web port. "refused": it runs here but has no such port; null: not here.
   */
  streamPort(id: string, cls: "ssh" | "web"): number | "refused" | null {
    // A named port's WebSockets (`<id>--<name>`, class web): that port, nothing else.
    const named = this.namedPort(id);
    if (named !== undefined) return named === null ? null : cls === "web" ? named.port : "refused";
    const r = this.records.get(id);
    if (!r) return null;
    if (!r.relayed || r.kind === "static") return "refused";
    if (cls === "ssh") return r.kind === "workstation" && r.sshPort !== undefined ? r.sshPort : "refused";
    return r.port !== null ? r.port : "refused";
  }

  /** Whether this agent runs, or is starting, the deployment (the ops server answers logs only for these). */
  knows(id: string): boolean {
    return this.records.has(id) || this.busy.has(id);
  }

  /** No start/stop/purge in flight and no status report waiting: a safe point to restart the agent (auto-update.ts). */
  idle(): boolean {
    return this.busy.size === 0 && this.pending.size === 0;
  }

  private save() {
    writeFileSync(this.file, JSON.stringify([...this.records.values()], null, 2));
  }

  private saveVolumes() {
    writeFileSync(this.volumesFile, JSON.stringify([...this.kept.values()], null, 2));
  }

  /** GPU indices currently handed out, by workstation id (tests / inspection). */
  allocatedGpus(): Record<string, number[]> {
    return Object.fromEntries(this.gpuAlloc);
  }

  /** Volumes kept after stop, waiting for keepUntil (tests / inspection). */
  keptVolumes(): KeptVolume[] {
    return [...this.kept.values()];
  }

  /** Every host port held by a known deployment (all ports of multi-port containers, not just the first). */
  private takenPorts() {
    return new Set([...this.records.values()].flatMap((r) => r.ports ?? (r.port === null ? [] : [r.port])));
  }

  /** Queue a report and try to deliver it now; undelivered reports retry on flush(). */
  private async send(id: string, body: StatusBody) {
    this.pending.set(id, body);
    await this.flush();
  }

  /** Retry undelivered status reports (call once per heartbeat). */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.flushOnce();
    } finally {
      this.flushing = false;
    }
  }

  private async flushOnce(): Promise<void> {
    for (const [id, body] of [...this.pending]) {
      if (this.pending.get(id) !== body) continue;
      let outcome: ReportOutcome = false;
      try {
        outcome = await this.o.report(id, body);
      } catch (err) {
        this.o.log(`deployment ${id}: status report error: ${(err as Error).message}`);
      }
      if (outcome === false) continue;
      if (this.pending.get(id) === body) this.pending.delete(id);
      if (typeof outcome === "object" && body.status === "running") await this.refuse(id, outcome.rejected);
    }
  }

  /**
   * The API refused our `running` report (e.g. the endpoint host is not the one we announced): keeping the
   * deployment up would leave it stuck in "assigned" forever. Tear it down and report it as unservable so the
   * API can place it on another node.
   */
  private async refuse(id: string, why: string) {
    // Usually reached from the start() that just reported, so this id is still marked busy: no extra guard here.
    const rec = this.records.get(id);
    if (!rec) return;
    this.o.log(`deployment ${id}: running report rejected (${why}) — releasing it`);
    this.records.delete(id);
    this.save();
    await this.cleanup(id, rec.kind, rec.keepDays);
    this.pending.set(id, { status: "failed", message: `${NODE_CANNOT_SERVE} ${why}`.slice(0, 500) });
  }

  /** Re-serve persisted static sites and re-check containers after a restart. */
  async resume(): Promise<void> {
    if (!existsSync(this.file)) return;
    let saved: DeploymentRecord[] = [];
    try {
      saved = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (err) {
      this.o.log(`deployments.json unreadable, ignoring: ${(err as Error).message}`);
    }
    for (const r of saved) this.records.set(r.id, r);
    for (const r of saved) {
      try {
        if (r.kind === "static") {
          let port = r.port ?? 0;
          let server: http.Server;
          const host = r.relayed ? "127.0.0.1" : undefined;
          try {
            server = await serveSite(this.siteDir(r.id), port, host);
          } catch {
            const taken = this.takenPorts();
            port = await findFreePort(this.o.ports, taken);
            server = await serveSite(this.siteDir(r.id), port, host);
          }
          this.servers.set(r.id, server);
          this.records.set(r.id, { ...r, port, ports: [port] });
          this.o.log(`deployment ${r.id}: resumed static site on :${port}`);
          await this.send(r.id, { status: "running", endpoint: this.endpoint(port, r.relayed) });
        } else if (this.o.volumes?.has(r.id) && !this.o.volumes.isOpen(r.id)) {
          await this.volumeLocked(r);
        } else if (await this.dk.running(r.id)) {
          this.o.log(`deployment ${r.id}: container still running`);
          if (r.kind === "workstation" || r.gpus?.length) {
            // Docker is the truth for which GPUs the container holds; the saved record may be stale.
            const actual = (await this.dk.gpuDevices(r.id)) ?? r.gpus ?? [];
            this.gpuAlloc.set(r.id, actual);
            this.records.set(r.id, { ...r, gpus: actual });
          }
          await this.send(r.id, r.report ?? { status: "running", endpoint: this.endpoint(r.port, r.relayed) });
        } else {
          throw new Error("container not running after agent restart");
        }
      } catch (err) {
        this.o.log(`deployment ${r.id}: resume failed: ${(err as Error).message}`);
        this.records.delete(r.id);
        await this.cleanup(r.id, r.kind, r.keepDays);
        await this.send(r.id, { status: "failed", message: (err as Error).message });
      }
    }
    this.save();
  }

  /**
   * An encrypted workstation whose volume is closed after a restart (a reboot: the kernel forgot the key, and this node
   * never stores one). Its container must not run on the empty mount point, so it goes; the volume file stays, kept (at
   * least a day, whatever keepDays says: the workstation was not stopped) so housekeeping does not erase it first. The
   * API answers `volume locked:` by re-sending the start with the sealed key, which reopens the volume.
   */
  private async volumeLocked(r: DeploymentRecord) {
    this.records.delete(r.id);
    await this.dk.remove(r.id);
    this.kept.set(r.id, { id: r.id, keepUntil: keepUntil(Date.now(), Math.max(1, r.keepDays ?? keepDaysOf(undefined))) });
    this.saveVolumes();
    this.o.log(`deployment ${r.id}: encrypted volume locked after a restart — waiting for its key`);
    await this.send(r.id, { status: "failed", message: `${VOLUME_LOCKED} node restarted` });
  }

  /** Handle one heartbeat command. Never throws; one command per id at a time. */
  async handle(cmd: DeploymentCommand): Promise<void> {
    const id = String(cmd?.id ?? "");
    if (!ID.test(id)) {
      this.o.log(`ignoring deployment command with invalid id ${JSON.stringify(cmd?.id)}`);
      return;
    }
    if (this.busy.has(id)) {
      // Still working on the previous command for this id. A stop/purge while a start waits for health cancels it.
      if (cmd.action !== "start") this.cancel.add(id);
      return;
    }
    this.busy.add(id);
    try {
      if (cmd.action === "stop") await this.stop(id, cmd.kind, cmd.spec);
      else if (cmd.action === "purge") await this.purge(id);
      else if (cmd.action === "start") await this.start(cmd);
      else this.o.log(`deployment ${id}: unknown action ${JSON.stringify(cmd.action)}`);
    } catch (err) {
      if (err instanceof StopRequested) {
        this.o.log(`deployment ${id}: stopped while starting`);
        await this.send(id, { status: "stopped" });
        return;
      }
      const message = (err as Error).message;
      this.o.log(`deployment ${id}: ${cmd.action} failed: ${message}`);
      await this.send(id, { status: "failed", message, ...(err instanceof StartError && err.logs && { logs: err.logs }) });
    } finally {
      this.busy.delete(id);
      this.cancel.delete(id);
    }
  }

  private async start(cmd: DeploymentCommand) {
    const { id, kind } = cmd;
    const existing = this.records.get(id);
    if (existing) {
      // Idempotent: already running — just re-report.
      await this.send(id, existing.report ?? { status: "running", endpoint: this.endpoint(existing.port, existing.relayed) });
      return;
    }
    // The API decided at placement (workstations are relayed only on nodes with relay-streams); older APIs don't say.
    const relayed = typeof cmd.relayed === "boolean" ? cmd.relayed : this.o.relay?.() === true;
    const specHash = createHash("sha256").update(JSON.stringify(cmd.spec)).digest("hex");
    let ports: number[];
    let extra: Pick<DeploymentRecord, "keepDays" | "report" | "gpus" | "sshPort"> = {};
    // A kept volume started again (a resume, or a reopen after a restart): out of the kept list while the start uses it,
    // so housekeeping can never erase it; if the start fails, it goes back as it was (never erased by a failed start).
    const kept = kind !== "static" ? this.kept.get(id) : undefined;
    if (kept) {
      this.kept.delete(id);
      this.saveVolumes();
    }
    try {
      if (kind === "container" || kind === "workstation") {
        // Not opted in / hardening failed at boot: the API should not have sent this; hand it back for re-placement.
        if (!this.o.containersReady) throw new Error(`${NODE_CANNOT_SERVE} this node does not run containers`);
        const image = (cmd.spec as ContainerSpec | undefined)?.image;
        if (typeof image !== "string" || !imageAllowed(image, cmd.imageAllowed)) {
          throw new Error("image is not on the curated list (set CLOUDANA_IMAGE_ALLOWLIST to allow it on this node)");
        }
        // Rules can be flushed and networks recreated while the agent runs: verify again right before each start.
        const runsc = this.o.sandbox === true && gpuCountOf(cmd.spec) === 0;
        const h = await (this.o.hardening ?? ((o) => preStartCheck(undefined, o)))({ runsc });
        if (!h.ok) throw new Error(`${NODE_CANNOT_SERVE} hardening check failed: ${h.reason}`);
      }
      if (kind === "static") ports = [await this.startStatic(id, cmd.spec as StaticSpec, relayed)];
      else if (kind === "container") ({ ports, ...extra } = await this.startContainer(id, cmd.spec as ContainerSpec, cmd.sealedEnv, relayed, cmd.secretKeys, cmd.volumeKey));
      else if (kind === "workstation") ({ ports, ...extra } = await this.startWorkstation(id, cmd.spec as WorkstationSpec, cmd.sealedEnv, relayed, cmd.volumeKey, cmd.secretKeys));
      else throw new Error(`unknown kind ${JSON.stringify(kind)}`);
    } catch (err) {
      await this.cleanup(id, kind, volumeKeepDays(kind, cmd.spec), kept);
      throw err;
    }
    // The port HTTP is served on (what the relay forwards to): a workstation's web port (none when SSH-only), else the first.
    const port = (kind === "workstation" && !(cmd.spec as WorkstationSpec).access.web ? undefined : ports[0]) ?? null;
    const names = kind === "container" ? ((cmd.spec as ContainerSpec).ports ?? []).map((p) => (typeof p.name === "string" ? p.name : null)) : [];
    this.records.set(id, { id, kind, port, ports, specHash, startedAt: Date.now(), ...extra, ...(relayed && { relayed }), ...(names.some(Boolean) && { portNames: names }) });
    this.save();
    this.o.log(`deployment ${id}: ${kind} running${ports.length === 0 ? "" : ` on :${ports.join(",")}`}${relayed ? " (relayed)" : ""}`);
    await this.send(id, extra.report ?? { status: "running", endpoint: this.endpoint(port, relayed) });
  }

  private async startStatic(id: string, spec: StaticSpec, relayed: boolean): Promise<number> {
    writeSite(this.siteDir(id), spec);
    const port = await findFreePort(this.o.ports, this.takenPorts());
    this.servers.set(id, await serveSite(this.siteDir(id), port, relayed ? "127.0.0.1" : undefined));
    return port;
  }

  private async startContainer(
    id: string,
    spec: ContainerSpec,
    sealedEnv: string | undefined,
    relayed: boolean,
    secretKeys?: unknown,
    volumeKey?: string,
  ): Promise<{ ports: number[]; gpus?: number[]; keepDays?: number }> {
    if (!spec || !Array.isArray(spec.ports)) throw new Error("container spec has no ports array");
    const encrypted = spec.volume?.encrypted === true;
    if (encrypted && !this.o.volumes) throw new Error(`${NODE_CANNOT_SERVE} this node has no encrypted volumes`);
    const mount: VolumeMount | undefined = spec.volume
      ? { target: workdirOf(spec as WorkstationSpec), ...(encrypted && { source: this.o.volumes!.dataDir(id) }) }
      : undefined;
    // Reserve GPUs before the first await so concurrent starts cannot pick the same device (as workstations do).
    const used = new Set([...this.gpuAlloc.values()].flat());
    const gpus = pickGpus(gpuCountOf(spec), this.o.gpus ?? this.o.gpuCount ?? 0, used, spec.gpu?.minVramGb, spec.gpu?.class);
    if (gpus.length) this.gpuAlloc.set(id, gpus);
    const env: Record<string, string> = { ...(spec.env ?? {}), ...this.openSealed(id, sealedEnv, secretKeys) };
    const taken = this.takenPorts();
    const hostPorts: number[] = [];
    for (let i = 0; i < spec.ports.length; i++) {
      const p = await findFreePort(this.o.ports, taken);
      taken.add(p);
      hostPorts.push(p);
    }
    dockerRunArgs(id, spec, env, hostPorts, relayed, gpus, this.o.sandbox === true, [], mount); // validates before touching Docker
    const volumes = this.dk.imageVolumes ? await this.dk.imageVolumes(spec.image) : [];
    const args = dockerRunArgs(id, spec, env, hostPorts, relayed, gpus, this.o.sandbox === true, volumes, mount);
    await this.dk.remove(id); // a stale container with this name would make `docker run` fail; nothing may hold the volume while it is (re)opened
    if (encrypted) {
      await this.o.volumes!.prepare(id, spec.volume!.sizeGb * 1024, this.openVolumeKey(id, volumeKey));
      this.o.log(`deployment ${id}: encrypted volume cld-${id} open`);
    } else if (spec.volume) {
      this.o.log(`deployment ${id}: volume cld-${id} ${await this.dk.volumeEnsure(id)}`);
    }
    await this.dk.run(args);
    if (gpus.length) this.o.log(`deployment ${id}: GPU device(s) ${gpus.join(",")}`);
    if (spec.health) await this.waitHealthy(id, hostPorts[0], spec.health);
    else if (hostPorts.length) await this.waitPort(id, hostPorts[0]);
    return { ports: hostPorts, ...(gpus.length && { gpus }), ...(spec.volume && { keepDays: keepDaysOf(spec) }) };
  }

  /**
   * GPU endpoints: `running` (and billing) starts only once the app answers on its health path. Until then the
   * container may still be pulling weights; if it exits, or the grace runs out, the start fails with its log tail.
   */
  private async waitHealthy(id: string, port: number, health: NonNullable<ContainerSpec["health"]>): Promise<void> {
    const path = typeof health.path === "string" && health.path.startsWith("/") ? health.path : "/";
    const grace = Number.isFinite(health.startupGraceSec) && health.startupGraceSec! > 0 ? health.startupGraceSec! : 600;
    const probe = this.o.probe ?? httpOk;
    const deadline = Date.now() + grace * 1000;
    const url = `http://127.0.0.1:${port}${path}`;
    for (;;) {
      if (this.cancel.has(id)) throw new StopRequested();
      if (await probe(url)) return;
      if (!(await this.dk.running(id))) throw new StartError("container exited before it became healthy", await this.dk.logs(id));
      if (Date.now() >= deadline) throw new StartError(`not healthy after ${grace} s (GET ${path} never answered 2xx)`, await this.dk.logs(id));
      await new Promise((r) => setTimeout(r, this.o.healthPollMs ?? 3000));
    }
  }

  /**
   * A container without a health path: `running` waits (bounded) until its first port answers on 127.0.0.1, so the URL
   * serves when the owner is told it runs. On timeout it reports running anyway, as before, and logs it.
   */
  private async waitPort(id: string, port: number): Promise<void> {
    if (!this.dk.portAnswers) return;
    const waitMs = this.o.portWaitMs ?? 60_000;
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (this.cancel.has(id)) throw new StopRequested();
      if (await this.dk.portAnswers(port)) return;
      if (Date.now() >= deadline) {
        this.o.log(`deployment ${id}: port ${port} did not answer within ${Math.round(waitMs / 1000)} s; reporting running anyway`);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /**
   * Secrets are opened under the aad of the deployment that is about to start (shared/sealed.ts v2): a payload sealed
   * for another deployment — however it got onto this id's instruction — fails its tag and nothing is injected.
   * With `secretKeys` (signed, from the template) only those keys are taken: any other key in the payload is dropped,
   * so it can never override plain spec env. Without it (older API, or no declared secrets) every key, as before.
   */
  private openSealed(id: string, sealedEnv?: string, secretKeys?: unknown): Record<string, string> {
    if (!sealedEnv) return {};
    let secret: unknown;
    try {
      secret = JSON.parse(open(this.o.privateKey, sealedEnv, sealedEnvAad(id)));
    } catch (err) {
      const why = /unbound|not a sealed|bound to a deployment/.test((err as Error).message) ? (err as Error).message : "wrong node key, wrong deployment or tampered";
      throw new Error(`could not open sealed env (${why})`);
    }
    if (!secret || typeof secret !== "object" || Array.isArray(secret)) throw new Error("sealed env is not an object");
    if (secretKeys === undefined) return secret as Record<string, string>;
    // Malformed (not a list of names): nothing is taken, never everything.
    const allowed = new Set(Array.isArray(secretKeys) ? secretKeys.filter((k): k is string => typeof k === "string") : []);
    const kept = Object.entries(secret).filter(([k]) => allowed.has(k));
    const dropped = Object.keys(secret).filter((k) => !allowed.has(k));
    if (dropped.length) this.o.log(`deployment ${id}: sealed env keys not declared secret, ignored: ${dropped.join(", ")}`);
    return Object.fromEntries(kept) as Record<string, string>;
  }

  /**
   * The volume key of an encrypted workstation volume, opened under the aad of the deployment about to start: a key
   * sealed for another deployment fails its tag. Never logged, never written; cryptsetup gets it on stdin.
   */
  private openVolumeKey(id: string, sealed: string | undefined): string {
    if (!sealed) throw new Error("the start carries no volume key for its encrypted volume");
    let key: string;
    try {
      key = open(this.o.privateKey, sealed, volumeKeyAad(id));
    } catch {
      throw new Error("could not open the volume key (wrong node key, wrong deployment or tampered)");
    }
    if (!isVolumeKey(key)) throw new Error("the volume key is not 64 hex characters");
    return key;
  }

  /**
   * Volume first (reused when it exists), then `docker run`. Tokens and keys never reach the log. An encrypted volume
   * is opened (made on first use) once the old container is gone, and bind-mounted instead of the Docker volume.
   */
  private async startWorkstation(
    id: string,
    spec: WorkstationSpec,
    sealedEnv: string | undefined,
    relayed: boolean,
    volumeKey?: string,
    secretKeys?: unknown,
  ): Promise<{ ports: number[]; keepDays: number; report: StatusBody; gpus: number[]; sshPort?: number }> {
    validateWorkstation(spec);
    const encrypted = spec.volume?.encrypted === true;
    const volumes = this.o.volumes;
    if (encrypted && !volumes) throw new Error(`${NODE_CANNOT_SERVE} this node has no encrypted volumes`);
    // A machine gets root inside gVisor (workstation.ts machineArgs): nowhere else, and never with a GPU.
    if (isMachineImage(spec.image) && (this.o.sandbox !== true || gpuCountOf(spec) > 0)) {
      throw new Error(`${NODE_CANNOT_SERVE} machines run only under gVisor (this node has no sandbox)`);
    }
    // …and are reached only through the relay: their sshd is never published on the provider's public IP.
    if (isMachineImage(spec.image) && !relayed) throw new Error(`${NODE_CANNOT_SERVE} machines are reached only through the relay (relayed SSH)`);
    // Reserve GPUs before the first await so concurrent starts cannot pick the same device.
    const used = new Set([...this.gpuAlloc.values()].flat());
    const gpus = pickGpus(gpuCountOf(spec), this.o.gpus ?? this.o.gpuCount ?? 0, used, spec.gpu?.minVramGb, spec.gpu?.class);
    this.gpuAlloc.set(id, gpus);
    const token = spec.tokenEnv && spec.access.web ? newWebToken() : undefined;
    const env = workstationEnv(spec, this.openSealed(id, sealedEnv, secretKeys), token);
    const taken = this.takenPorts();
    const ports: WorkstationPorts = {};
    for (const k of ["web", "ssh"] as const) {
      if (!spec.access[k]) continue;
      const p = await findFreePort(this.o.ports, taken);
      taken.add(p);
      ports[k] = p;
    }
    const source = encrypted ? volumes!.dataDir(id) : undefined;
    const args = workstationRunArgs(id, spec, env, ports, gpus, relayed, this.o.sandbox === true, source); // validates before touching Docker
    if (encrypted) {
      const key = this.openVolumeKey(id, volumeKey);
      await this.dk.remove(id); // nothing may hold the volume while it is (re)opened
      await volumes!.prepare(id, spec.volume!.sizeGb * 1024, key);
      this.o.log(`deployment ${id}: encrypted volume cld-${id} open`);
    } else {
      const vol = await this.dk.volumeEnsure(id);
      this.o.log(`deployment ${id}: volume cld-${id} ${vol}`);
      await this.dk.remove(id); // a stale container with this name would make `docker run` fail
    }
    await this.dk.run(args);
    if (gpus.length) this.o.log(`deployment ${id}: GPU device(s) ${gpus.join(",")}`);
    return {
      gpus,
      ports: [ports.web, ports.ssh].filter((p): p is number => p !== undefined),
      keepDays: keepDaysOf(spec),
      ...(ports.ssh !== undefined && { sshPort: ports.ssh }),
      report: workstationReport(this.o.publicHost, spec, ports, token, relayed),
    };
  }

  /** Remove a workstation's volume: an encrypted one is erased and deleted, and the Docker volume (if any) goes. */
  private async removeVolume(id: string): Promise<boolean> {
    const wiped = this.o.volumes ? await this.o.volumes.wipe(id) : true;
    return (await this.dk.volumeRemove(id)) && wiped;
  }

  /** Keep a stopped workstation's volume until now + keepDays (0: remove now; housekeeping retries if that fails). */
  private async retainVolume(id: string, keepDays: number) {
    if (keepDays <= 0 && (await this.removeVolume(id))) {
      if (this.kept.delete(id)) this.saveVolumes();
      return;
    }
    this.kept.set(id, { id, keepUntil: keepUntil(Date.now(), keepDays) });
    this.saveVolumes();
    if (keepDays > 0) this.o.log(`deployment ${id}: volume cld-${id} kept ${keepDays} day(s)`);
  }

  /** Remove kept volumes whose keep period is over. Run on boot and hourly. Volumes that will not go stay listed. */
  async housekeep(): Promise<void> {
    const inUse = new Set([...this.records.keys(), ...this.busy]);
    for (const id of dueVolumes([...this.kept.values()], Date.now(), inUse)) {
      if (this.busy.has(id) || this.records.has(id)) continue; // a start arrived meanwhile
      this.busy.add(id);
      try {
        if (await this.removeVolume(id)) {
          this.kept.delete(id);
          this.saveVolumes();
          this.o.log(`deployment ${id}: volume cld-${id} removed (keep period over)`);
        }
      } finally {
        this.busy.delete(id);
      }
    }
  }

  /** Workstation purge: container and volume go now. */
  private async purge(id: string) {
    const rec = this.records.get(id);
    await this.dk.remove(id);
    this.gpuAlloc.delete(id);
    if (rec) {
      this.records.delete(id);
      this.save();
    }
    await this.retainVolume(id, 0);
    this.o.log(`deployment ${id}: purged`);
    // Always confirmed, also for an already-stopped workstation (no record): the API re-sends a purge until it is.
    await this.send(id, { status: "stopped" });
  }

  private async stop(id: string, kind: Kind, spec?: unknown) {
    const rec = this.records.get(id);
    await this.cleanup(id, rec?.kind ?? kind, rec ? rec.keepDays : volumeKeepDays(kind, spec));
    if (rec) {
      this.records.delete(id);
      this.save();
    }
    this.o.log(`deployment ${id}: stopped`);
    await this.send(id, { status: "stopped" });
  }

  /**
   * Close the server / remove the container (a volume is kept: a workstation's always, a container's when it has one, i.e.
   * keepDays is set) and delete site files. Best-effort.
   * `kept`: the volume was kept before a start that failed: it goes back to the kept list as it was.
   */
  private async cleanup(id: string, kind: Kind, keepDays?: number, kept?: KeptVolume) {
    const server = this.servers.get(id);
    if (server) {
      this.servers.delete(id);
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
    }
    if (kind === "container" || kind === "workstation") {
      await this.dk.remove(id);
      this.gpuAlloc.delete(id);
    }
    if (kind === "workstation" || (kind === "container" && keepDays !== undefined)) {
      await this.o.volumes?.close(id); // an encrypted volume is unmounted and closed: the kernel forgets its key
      if (kept) {
        this.kept.set(id, kept);
        this.saveVolumes();
      } else await this.retainVolume(id, keepDays ?? keepDaysOf(undefined));
    }
    rmSync(this.siteDir(id), { recursive: true, force: true });
  }

  /** Close every static server (tests / shutdown). Containers keep running under Docker. */
  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.servers.values()].map(
        (s) =>
          new Promise<void>((r) => {
            s.close(() => r());
            s.closeAllConnections();
          }),
      ),
    );
    this.servers.clear();
  }
}
