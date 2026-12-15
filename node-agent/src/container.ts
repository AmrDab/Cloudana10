import { execFile } from "node:child_process";
import net from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_VOLUME_DIR } from "./volumes.ts";

export type ContainerSpec = {
  image: string;
  command?: string[];
  env?: Record<string, string>;
  ports: { container: number; protocol?: "tcp"; name?: string }[];
  cpu: number; // millicores
  memMb: number;
  storageMb: number;
  /** "uid[:gid]" (numeric). Plain containers default to DEFAULT_USER; workstations to the image's user. */
  user?: string;
  /** GPUs to hand the container (explicit device indices, like workstations). */
  gpu?: { count: number; minVramGb?: number; class?: string };
  /** GPU endpoints (docs/V4_ENDPOINTS_CONTRACT.md): report `running` only once GET path on the first port answers 2xx/3xx. */
  health?: { path?: string; startupGraceSec?: number };
  /** A persistent volume mounted at workdir (agents ≥ 1.19.0, `container-volumes`): kept keepDays after a stop, as for workstations. */
  volume?: { sizeGb: number; keepDays: number; encrypted?: boolean };
  workdir?: string;
};

/** Where a container's volume goes: `target` in the container; `source` = an encrypted volume's directory, else the Docker volume cld-<id>. */
export type VolumeMount = { target: string; source?: string };
const MOUNT_PATH = /^\/[A-Za-z0-9._/-]*$/;

export function docker(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).toString().trim().split("\n").pop() || "docker failed"));
      else resolve(stdout.toString().trim());
    });
  });
}

/** True when a Docker daemon answers `docker info` within 3 s. */
export async function dockerAvailable(): Promise<boolean> {
  try {
    await docker(["info"], 3000);
    return true;
  } catch {
    return false;
  }
}

export const containerName = (id: string) => `cld-${id}`;

export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const USER = /^\d{1,7}(:\d{1,7})?$/;

// ── Hardening (docs/IMPL_SPEC_2026-10.md "Node capabilities & hardening") ──────────────────────────────
/** User-defined bridge every tenant container joins; hardening.ts creates it and installs the egress rules. */
export const TENANT_NETWORK = "cld-tenant";
export const PIDS_LIMIT = 512;
/** Non-root default for plain containers outside gVisor (workstations run the image's user: sshd, code-server…). */
export const DEFAULT_USER = "1000:1000";
/**
 * Under gVisor a plain container without an explicit user runs as the image's own user, as images expect: nginx,
 * postgres and most official images start as root, prepare their directories and drop to their own user. Root there
 * is root of the gVisor sandbox, not of the host kernel (the model machines use: workstation.ts MACHINE_CAPS), and the
 * egress rules live on the host. It gets back only what such images need: CHOWN, DAC_OVERRIDE and FOWNER to prepare
 * directories, SETUID and SETGID to drop privileges, KILL for a root master to signal workers running as another user.
 * Checked on the R440 (2026-12-13) with nginx:1.27, nginx:alpine, postgres:16-alpine and redis:7-alpine.
 * No NET_RAW, MKNOD, SYS_CHROOT, SETPCAP, SETFCAP or AUDIT_WRITE; no-new-privileges stays.
 */
export const IMAGE_USER_CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "KILL"];
/** Tenant env keys that could steal GPUs or drivers from the host; always stripped and set by the agent. */
const STRIPPED_ENV = /^(NVIDIA_|CUDA_VISIBLE_DEVICES$)/;

/**
 * Flags every tenant container gets: memory and swap capped at the same value (no swap), and the writable layer
 * capped at storageMb (`--storage-opt size=`; needs a quota-capable storage driver — hardening.ts checks).
 */
export function hardeningArgs(memMb: number, storageMb: number): string[] {
  const mem = `${Math.floor(memMb)}m`;
  if (!(storageMb > 0)) throw new Error("storageMb must be positive");
  return [
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${PIDS_LIMIT}`,
    "--memory", mem,
    "--memory-swap", mem,
    "--storage-opt", `size=${Math.floor(storageMb)}m`,
    "--network", TENANT_NETWORK,
  ];
}

/**
 * An image's VOLUME paths would become anonymous Docker volumes outside --storage-opt (uncapped host disk, left behind
 * on removal). Each is shadowed by a tmpfs of at most storageMb instead: memory-backed, so it also counts against the
 * container's memory limit, and gone with the container (plain containers keep no data). A path Docker's --mount
 * syntax cannot carry safely refuses the start.
 */
export function volumeShadowArgs(paths: string[], storageMb: number): string[] {
  return paths.flatMap((p) => {
    if (!/^\/[A-Za-z0-9._\/-]*$/.test(p) || p.length > 256) throw new Error(`image volume path not supported: ${JSON.stringify(p).slice(0, 80)}`);
    return ["--mount", `type=tmpfs,destination=${p},tmpfs-size=${Math.floor(storageMb)}m`];
  });
}

/** The image's declared VOLUME paths (pulls it first; `docker run` then finds it present). */
export async function dockerImageVolumes(image: string): Promise<string[]> {
  await docker(["pull", image], 30 * 60_000);
  const out = await docker(["image", "inspect", "--format", "{{json .Config.Volumes}}", image], 30_000);
  const parsed = out && out !== "null" ? (JSON.parse(out) as Record<string, unknown>) : {};
  return Object.keys(parsed ?? {});
}

/**
 * `--runtime=runsc` (gVisor) when this node announced `sandbox` and the container has no GPU. GPU containers keep
 * Docker's default runtime: gVisor reaches GPUs only through nvproxy, configured daemon-side and limited to some
 * drivers and CUDA calls, so they are not sandboxed — `sandbox` covers every non-GPU container (README "gVisor").
 */
export const sandboxArgs = (sandbox: boolean, gpuDevices: number[]): string[] =>
  sandbox && gpuDevices.length === 0 ? ["--runtime=runsc", "-v", `${SANDBOX_RESOLV_PATH}:/etc/resolv.conf:ro`] : [];

/**
 * DNS for gVisor containers. On cld-tenant Docker points /etc/resolv.conf at its resolver on 127.0.0.11, reached
 * through an iptables redirect inside the container's namespace that gVisor's network stack does not apply, so lookups
 * fail (first real machine, 2026-11-29); --dns does not help (it only sets that resolver's upstreams) and Docker
 * restores an edited file on restart. So sandboxed containers get this file bind-mounted read-only instead. Public
 * resolvers: tenants cannot reach the provider's LAN one anyway.
 */
export const SANDBOX_RESOLV_CONF = "nameserver 1.1.1.1\nnameserver 9.9.9.9\noptions edns0\n";
/** A host path (the Docker daemon resolves -v): the volume directory, which a containerized agent shares at the same path. */
export const SANDBOX_RESOLV_PATH = path.posix.join(process.env.CLOUDANA_VOLUME_DIR?.trim() || DEFAULT_VOLUME_DIR, "resolv.conf");

/** Writes SANDBOX_RESOLV_PATH at boot; false when it cannot (then the node must not announce `sandbox`). */
export function writeSandboxResolvConf(file = SANDBOX_RESOLV_PATH): boolean {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(file)) return false; // no ":" or "," (they would split the -v field)
  try {
    mkdirSync(path.posix.dirname(file), { recursive: true });
    writeFileSync(file, SANDBOX_RESOLV_CONF, { mode: 0o644 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Tenant env as it reaches `docker run`: NVIDIA_* / CUDA_VISIBLE_DEVICES from the spec or sealed env are dropped,
 * and NVIDIA_VISIBLE_DEVICES is set explicitly to the GPU indices allocated to this container ("none" without any),
 * so a tenant cannot ask the NVIDIA runtime for `all`.
 */
export function sanitizeTenantEnv(env: Record<string, string>, gpuDevices: number[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (!STRIPPED_ENV.test(k)) out[k] = v;
  out.NVIDIA_VISIBLE_DEVICES = gpuDevices.length ? gpuDevices.join(",") : "none";
  return out;
}

/**
 * Local image allowlist: CLOUDANA_IMAGE_ALLOWLIST is a comma-separated list of regexes matched against the whole
 * image reference. null = not configured (only the API's imageAllowed flag decides).
 */
export function imageAllowedLocally(image: string, allowlist: string | undefined): boolean | null {
  const patterns = (allowlist ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (patterns.length === 0) return null;
  return patterns.some((p) => {
    try {
      return new RegExp(`^(?:${p})$`).test(image);
    } catch {
      return false;
    }
  });
}

/** CLOUDANA_ANY_IMAGE=1: this node runs any image the network sends it (announced as `any-image`; GPU endpoints need it). */
export const anyImageOptIn = (value = process.env.CLOUDANA_ANY_IMAGE) => /^(1|true|yes)$/i.test(value ?? "");

/** Whether to run `image`: the API's flag, a local allowlist match, or the any-image opt-in. */
export function imageAllowed(image: string, apiFlag: unknown, allowlist = process.env.CLOUDANA_IMAGE_ALLOWLIST, anyImage = anyImageOptIn()): boolean {
  return apiFlag === true || anyImage || imageAllowedLocally(image, allowlist) === true;
}

export function userArgs(user: string | undefined, fallback: string | undefined): string[] {
  const u = user ?? fallback;
  if (u === undefined) return [];
  if (!USER.test(u)) throw new Error("invalid user (want numeric uid[:gid])");
  return ["--user", u];
}

/**
 * Build the `docker run` argv for a plain container. `hostPorts[i]` maps to `spec.ports[i].container`. `relayed`:
 * served through the relay, so the ports are published on the host's 127.0.0.1 only (needs Docker ≥ 28 to stay off
 * the LAN — hardening.ts checks). `devices`: the GPU indices allocated to it (pickGpus), one per spec.gpu.count;
 * GPU containers also get 1 GB of /dev/shm (inference engines need it). `sandbox`: the node announced `sandbox`
 * (runs under gVisor unless it has GPUs — sandboxArgs).
 */
export function dockerRunArgs(
  id: string,
  spec: ContainerSpec,
  env: Record<string, string>,
  hostPorts: number[],
  relayed = false,
  devices: number[] = [],
  sandbox = false,
  imageVolumes: string[] = [],
  volume?: VolumeMount,
): string[] {
  if (typeof spec.image !== "string" || !spec.image || spec.image.startsWith("-")) throw new Error("invalid image");
  if (!(spec.cpu > 0) || !(spec.memMb > 0)) throw new Error("cpu and memMb must be positive");
  // An explicit root user is refused (the API refuses it too); an image's own root runs only under gVisor (below).
  // Any run of zeros is uid/gid 0 to Docker ("00", "000:0"); the root group is refused too.
  if (spec.user !== undefined && /^(0+(:\d+)?|\d+:0+)$/.test(spec.user)) throw new Error("containers cannot run as root (uid or gid 0)");
  const wanted = Number.isInteger(spec.gpu?.count) && spec.gpu!.count > 0 ? spec.gpu!.count : 0;
  if (devices.length !== wanted || devices.some((d) => !Number.isInteger(d) || d < 0)) throw new Error("GPU devices do not match gpu.count");
  const args = ["run", "-d", "--name", containerName(id), "--restart", "unless-stopped", ...sandboxArgs(sandbox, devices)];
  args.push(...hardeningArgs(spec.memMb, spec.storageMb), "--cpus", String(spec.cpu / 1000));
  // "/data/" and "/data" are one mount point to Docker: compare and mount without the trailing slash.
  if (volume) volume = { ...volume, target: volume.target.replace(/\/+$/, "") || "/" };
  if (volume) {
    const bad = (p: string) => !MOUNT_PATH.test(p) || p.length > 256 || p.split("/").includes("..");
    if (bad(volume.target) || volume.target === "/" || (volume.source !== undefined && bad(volume.source))) throw new Error("invalid volume mount");
    args.push(...(volume.source !== undefined ? ["--mount", `type=bind,source=${volume.source},target=${volume.target}`] : ["-v", `${volumeName(id)}:${volume.target}`]));
  }
  // An image VOLUME at or under the volume's mount point is the volume's to hold, not a tmpfs that would hide it.
  const under = (p: string) => volume !== undefined && (p.replace(/\/+$/, "") === volume.target || p.startsWith(volume.target + "/"));
  args.push(...volumeShadowArgs(imageVolumes.filter((p) => !under(p)), spec.storageMb));
  // gVisor and no explicit user: the image's own user with IMAGE_USER_CAPS. Elsewhere (runc, GPUs): uid 1000, no caps.
  if (sandbox && devices.length === 0 && spec.user === undefined) args.push(...IMAGE_USER_CAPS.map((c) => `--cap-add=${c}`));
  else args.push(...userArgs(spec.user, DEFAULT_USER));
  // Explicit indices, never count=N (Docker would hand every container GPU 0); the inner quotes keep one --gpus field.
  if (devices.length) args.push("--gpus", `"device=${devices.join(",")}"`, "--shm-size=1g");
  spec.ports.forEach((p, i) => {
    if (!Number.isInteger(p.container) || p.container < 1 || p.container > 65535) throw new Error("invalid container port");
    args.push("-p", `${relayed ? "127.0.0.1:" : ""}${hostPorts[i]}:${p.container}`);
  });
  for (const [k, v] of Object.entries(sanitizeTenantEnv(env, devices))) {
    if (!ENV_KEY.test(k)) throw new Error(`invalid env key ${JSON.stringify(k)}`);
    args.push("-e", `${k}=${String(v)}`);
  }
  args.push(spec.image, ...(spec.command ?? []).map(String));
  return args;
}

/** `docker run -d` returns once the container started, pull included: inference images run to 10+ GB, allow 30 minutes. */
export const dockerRun = (args: string[]) => docker(args, 30 * 60_000);

export async function dockerRemove(id: string): Promise<void> {
  try {
    await docker(["rm", "-f", "-v", containerName(id)], 30_000); // -v: its anonymous volumes too (named ones stay)
  } catch {} // already gone is fine
}

export async function dockerRunning(id: string): Promise<boolean> {
  try {
    const out = await docker(["ps", "--filter", `name=^${containerName(id)}$`, "--format", "{{.Names}}"], 10_000);
    return out.split("\n").includes(containerName(id));
  } catch {
    return false;
  }
}

/** Volume names match container names: `cld-<id>`. */
export const volumeName = containerName;

/** Create the workstation volume, or reuse it when it already exists. */
export async function dockerVolumeEnsure(id: string): Promise<"created" | "reused"> {
  try {
    await docker(["volume", "inspect", volumeName(id)], 10_000);
    return "reused";
  } catch {
    await docker(["volume", "create", volumeName(id)], 30_000);
    return "created";
  }
}

/** Remove the workstation volume. true = removed or already gone; false = still there (in use, Docker down…). */
export async function dockerVolumeRemove(id: string): Promise<boolean> {
  try {
    await docker(["volume", "rm", volumeName(id)], 60_000);
    return true;
  } catch (err) {
    return /no such volume/i.test((err as Error).message);
  }
}

/** GPU device indices from `docker inspect … {{json .HostConfig.DeviceRequests}}`. null: unknown (no ids, or `all`). */
export function parseDeviceRequests(json: string): number[] | null {
  let reqs: unknown;
  try {
    reqs = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(reqs)) return reqs === null ? [] : null;
  const ids: number[] = [];
  for (const r of reqs as { Count?: number; DeviceIDs?: string[] | null }[]) {
    if (r?.Count === -1) return null; // --gpus all: indices not listed
    for (const d of r?.DeviceIDs ?? []) {
      if (!/^\d+$/.test(d)) return null; // UUIDs: cannot map to indices
      ids.push(Number(d));
    }
  }
  return ids.sort((a, b) => a - b);
}

/** GPU indices the running container `cld-<id>` was started with; null when Docker cannot say. */
export async function dockerGpuDevices(id: string): Promise<number[] | null> {
  try {
    return parseDeviceRequests(await docker(["inspect", "--format", "{{json .HostConfig.DeviceRequests}}", containerName(id)], 10_000));
  } catch {
    return null;
  }
}

/** Most the owner sees of a failed container's output (the API caps `logs` at 16 KB). */
export const LOGS_MAX_CHARS = 8192;

/**
 * The last `tail` lines of `docker logs` (stdout + stderr), at most `maxChars`; "" when Docker cannot say. Failure
 * reports use the defaults; the owner's live log requests (ops.ts, through the relay) ask for more.
 */
export function dockerLogs(id: string, tail = 100, maxChars = LOGS_MAX_CHARS): Promise<string> {
  return new Promise((resolve) => {
    execFile("docker", ["logs", "--tail", String(tail), containerName(id)], { timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout && !stderr) return resolve("");
      const text = `${stdout ?? ""}${stderr ?? ""}`;
      resolve(text.length > maxChars ? text.slice(-maxChars) : text);
    });
  });
}

/**
 * Something answers on 127.0.0.1:`port`: a TCP connection opens and the peer does not close it within `holdMs` (or it
 * sends data first). Docker's userland proxy accepts on a published port before the app listens, then drops the
 * connection when the container refuses it; that counts as not answering.
 */
export function portAnswers(port: number, holdMs = 300, deadlineMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    let held: NodeJS.Timeout | undefined;
    const done = (ok: boolean) => {
      clearTimeout(held);
      clearTimeout(deadline);
      sock.destroy();
      resolve(ok);
    };
    const sock = net.connect({ host: "127.0.0.1", port });
    const deadline = setTimeout(() => done(false), deadlineMs);
    sock.once("connect", () => (held = setTimeout(() => done(true), holdMs)));
    sock.once("data", () => done(true));
    sock.once("error", () => done(false));
    sock.once("close", () => done(false));
  });
}

/** The Docker operations DeploymentManager uses — injectable so selftests run without Docker. */
export const realDocker = {
  run: dockerRun,
  remove: dockerRemove,
  running: dockerRunning,
  volumeEnsure: dockerVolumeEnsure,
  volumeRemove: dockerVolumeRemove,
  gpuDevices: dockerGpuDevices,
  logs: dockerLogs,
  imageVolumes: dockerImageVolumes,
  portAnswers,
};
/**
 * imageVolumes is optional so selftest fakes without it start containers with no shadowed paths; portAnswers so they
 * report running without waiting for a port.
 */
export type DockerOps = Omit<typeof realDocker, "imageVolumes" | "portAnswers"> & {
  imageVolumes?: (image: string) => Promise<string[]>;
  portAnswers?: (port: number) => Promise<boolean>;
};
