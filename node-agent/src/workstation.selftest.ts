// Workstation selftest: pure argv/env/report/volume functions, plus the manager's stop/purge volume bookkeeping.
// Needs neither Docker nor a GPU.
import os from "node:os";
import path from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { diskOf, parseNvidiaSmi } from "./hardware.ts";
import { dockerRunArgs, parseDeviceRequests, portAnswers, type DockerOps } from "./container.ts";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { DeploymentManager, httpOk, type StatusBody } from "./deployments.ts";
import {
  dueVolumes,
  keepDaysOf,
  newWebToken,
  pickGpus,
  workTypes,
  workstationEnv,
  workstationReport,
  workstationRunArgs,
  type WorkstationSpec,
} from "./workstation.ts";

let passed = 0;
function check(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`✗ workstation selftest failed: ${msg}`);
    process.exit(1);
  }
  passed++;
}
function throws(fn: () => unknown, re: RegExp, msg: string) {
  try {
    fn();
  } catch (err) {
    return check(re.test((err as Error).message), `${msg} (got "${(err as Error).message}")`);
  }
  check(false, `${msg} (did not throw)`);
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const allAfter = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0 me@laptop";
const base: WorkstationSpec = {
  image: "jupyter/pytorch-notebook",
  ports: [],
  cpu: 4000,
  memMb: 16384,
  storageMb: 51200,
  tier: "on-demand",
  maxHours: 4,
  gpu: { count: 1 },
  access: { web: { port: 8888 } },
  volume: { sizeGb: 50, keepDays: 7 },
  tokenEnv: "JUPYTER_TOKEN",
};

async function main() {
  // Capabilities + nvidia-smi parsing
  const gpus = parseNvidiaSmi("NVIDIA GeForce RTX 4090, 24564 MiB\nNVIDIA A100-SXM4-80GB, 81920 MiB\n\n");
  check(gpus.length === 2 && gpus[0].name === "NVIDIA GeForce RTX 4090" && gpus[0].vramGB === 24, "parse nvidia-smi");
  check(gpus[1].vramGB === 80, "parse vram GB");
  check(parseNvidiaSmi("Tesla T4, [N/A]")[0].vramGB === 0, "unparseable vram → 0");

  // Disk size for placement: the first readable path wins, whole GB rounded down; nothing readable → no diskGB.
  const fakeFs = (p: string) => {
    if (p === "/missing") throw new Error("ENOENT");
    return p === "/vols" ? { blocks: 2_400_000_000, bsize: 1024 } : { blocks: 10, bsize: 4096 };
  };
  check(diskOf(["/missing", "/vols", "/"], fakeFs).diskGB === 2288, "diskOf: volume dir's disk in whole GB");
  check(diskOf(["/missing", "/tiny"], fakeFs).diskGB === undefined, "diskOf: under 1 GB → not reported");
  check(diskOf(["/missing"], fakeFs).diskGB === undefined, "diskOf: unreadable → not reported");
  check((diskOf(["/"]).diskGB ?? 0) > 0, "diskOf: the real root filesystem has a size");
  check(workTypes(false, []).join() === "matmul,int8-mlp,int8-model,hosting", "no docker, no gpu");
  check(workTypes(true, []).join() === "matmul,int8-mlp,int8-model,hosting,container,container-volumes,named-ports,egress-v2", "docker, no gpu (egress rules verified → egress-v2)");
  check(workTypes(false, gpus).join() === "matmul,int8-mlp,int8-model,hosting", "gpu without docker is not advertised");
  check(workTypes(true, gpus).join() === "matmul,int8-mlp,int8-model,hosting,container,container-volumes,named-ports,gpu,egress-v2", "docker + gpu");
  check(workTypes(true, gpus, true).join() === "matmul,int8-mlp,int8-model,hosting,container,container-volumes,named-ports,gpu,any-image,egress-v2", "any-image opt-in");
  check(workTypes(false, gpus, true).join() === "matmul,int8-mlp,int8-model,hosting", "any-image needs containers");
  check(workTypes(true, [], false, true).join() === "matmul,int8-mlp,int8-model,hosting,container,container-volumes,named-ports,egress-v2,sandbox", "runsc registered → sandbox");
  check(workTypes(true, gpus, false, true).join() === "matmul,int8-mlp,int8-model,hosting,container,container-volumes,named-ports,gpu,egress-v2,sandbox", "GPU node with runsc still announces sandbox (covers its non-GPU containers)");
  check(workTypes(false, [], false, true).join() === "matmul,int8-mlp,int8-model,hosting", "sandbox and egress-v2 need containers");

  // Token
  const token = newWebToken();
  check(/^[A-Za-z0-9_-]{32}$/.test(token) && token !== newWebToken(), "24-byte base64url token");

  // GPU / no-GPU command
  const env = workstationEnv(base, {}, token);
  check(env.JUPYTER_TOKEN === token, "token env set under tokenEnv");
  let a = workstationRunArgs("ws1", base, env, { web: 42001 }, [1]);
  check(a.slice(0, 6).join(" ") === "run -d --name cld-ws1 --restart unless-stopped", "name + restart");
  check(after(a, "--memory") === "16384m" && after(a, "--cpus") === "4" && a.includes("--shm-size=1g"), "limits + shm");
  check(after(a, "--gpus") === '"device=1"' && !a.some((x) => /count=|^all$/.test(x)), "--gpus device=<i>, never count/all");
  check(after(a, "-v") === "cld-ws1:/workspace", "volume cld-<id> at default workdir");
  check(allAfter(a, "-p").join() === "42001:8888", "web port mapping");
  check(a[a.length - 1] === "jupyter/pytorch-notebook", "image last when no command");
  a = workstationRunArgs("ws1", { ...base, gpu: { count: 2 } }, env, { web: 42001 }, [0, 2]);
  check(after(a, "--gpus") === '"device=0,2"', "--gpus \"device=0,2\" for two GPUs");
  throws(() => workstationRunArgs("ws1", { ...base, gpu: { count: 2 } }, env, { web: 1 }, [0]), /do not match/, "device count must match");
  a = workstationRunArgs("ws1", { ...base, gpu: { count: 0 } }, env, { web: 42001 }, []);
  check(!a.includes("--gpus"), "CPU workstation has no --gpus");
  check(!workstationRunArgs("ws1", { ...base, gpu: undefined }, env, { web: 42001 }, []).includes("--gpus"), "no gpu field");
  check(pickGpus(2, 4, new Set([0, 2])).join() === "1,3" && pickGpus(0, 0, new Set()).length === 0, "lowest free indices");
  throws(() => pickGpus(1, 0, new Set()), /no usable GPU/, "GPU spec on a GPU-less node");
  throws(() => pickGpus(2, 2, new Set([1])), /not enough free GPUs/, "over-subscription refused");
  a = workstationRunArgs("ws1", { ...base, workdir: "/home/coder/project" }, env, { web: 42001 }, [0]);
  check(after(a, "-v") === "cld-ws1:/home/coder/project", "template workdir");
  for (const w of ["relative", "/a:/b", "/a,b", "/../etc", "/x y"])
    throws(() => workstationRunArgs("ws1", { ...base, workdir: w }, env, { web: 1 }, [0]), /workdir/, `workdir ${w} rejected`);

  // SSH
  const ssh: WorkstationSpec = { ...base, image: "pytorch-sshd", access: { ssh: { publicKey: KEY } }, tokenEnv: undefined };
  const sshEnv = workstationEnv(ssh, {}, undefined);
  check(sshEnv.PUBLIC_KEY === KEY && sshEnv.SSH_PUBLIC_KEY === KEY, "public key injected as PUBLIC_KEY + SSH_PUBLIC_KEY");
  a = workstationRunArgs("ws2", ssh, sshEnv, { ssh: 42005 }, [0]);
  check(allAfter(a, "-p").join() === "42005:22", "ssh → container port 22");
  a = workstationRunArgs("ws2", { ...ssh, sshPort: 2222 }, sshEnv, { ssh: 42005 }, [0]);
  check(allAfter(a, "-p").join() === "42005:2222", "template sshPort");
  a = workstationRunArgs("ws2", { ...base, access: { web: { port: 8888 }, ssh: { publicKey: KEY } } }, env, { web: 42001, ssh: 42002 }, [0]);
  check(allAfter(a, "-p").join() === "42001:8888,42002:22", "web + ssh mappings");
  throws(() => workstationRunArgs("ws2", ssh, sshEnv, {}, [0]), /host port for ssh/, "ssh without a host port");
  for (const k of ["ssh-ed25519 AAAA\nssh-rsa BBBB evil", "command=\"sh\" ssh-ed25519 AAAA", "not a key"])
    throws(() => workstationRunArgs("ws2", { ...ssh, access: { ssh: { publicKey: k } } }, {}, { ssh: 1 }, [0]), /ssh public key/, "bad key rejected");
  throws(() => workstationRunArgs("ws3", { ...base, access: {} }, {}, {}, [0]), /access\.web or access\.ssh/, "access required");

  // Env key validation
  throws(() => workstationRunArgs("ws1", base, { "BAD KEY": "x" }, { web: 1 }, [0]), /invalid env key/, "env key with space");
  throws(() => workstationRunArgs("ws1", base, { "A=B": "x" }, { web: 1 }, [0]), /invalid env key/, "env key with =");
  throws(() => workstationRunArgs("ws1", base, { "--privileged": "x" }, { web: 1 }, [0]), /invalid env key/, "env key as flag");
  throws(() => workstationRunArgs("ws1", { ...base, tokenEnv: "X;rm" }, {}, { web: 1 }, [0]), /tokenEnv/, "bad tokenEnv");

  // No shell injection: hostile strings stay single argv elements; flag-like images are rejected.
  const evil = "$(rm -rf /); `id` && echo pwned | sh";
  a = workstationRunArgs("ws1", { ...base, command: ["bash", "-c", evil] }, { X: evil }, { web: 42001 }, [0]);
  check(a.slice(-3).join("\u0000") === ["bash", "-c", evil].join("\u0000"), "command passed verbatim, after image");
  check(a.includes(`X=${evil}`) && a[a.indexOf(`X=${evil}`) - 1] === "-e", "env value is one argv element");
  throws(() => workstationRunArgs("ws1", { ...base, image: "--privileged" }, {}, { web: 1 }, [0]), /invalid image/, "flag image");
  throws(() => workstationRunArgs("ws1", { ...base, command: "rm -rf /" as unknown as string[] }, {}, { web: 1 }, [0]), /array of strings/, "string command");

  // Reports
  let r = workstationReport("203.0.113.5", base, { web: 42001 }, token);
  check(r.endpoint === `http://203.0.113.5:42001/?token=${token}` && !r.webToken, "Jupyter: token in the URL");
  const code: WorkstationSpec = { ...base, image: "codercom/code-server", access: { web: { port: 8080 } }, tokenEnv: "PASSWORD" };
  r = workstationReport("203.0.113.5", code, { web: 42003 }, token);
  check(r.endpoint === "http://203.0.113.5:42003" && r.webToken === token, "code-server: plain endpoint + webToken");
  r = workstationReport("h", { ...code, tokenQuery: "tkn", access: { web: { port: 1, path: "/lab" } } }, { web: 9 }, token);
  check(r.endpoint === `http://h:9/lab?tkn=${token}`, "explicit tokenQuery + path");
  r = workstationReport("h", { ...base, tokenEnv: undefined, access: { web: { port: 3000 }, ssh: { publicKey: KEY } } }, { web: 1, ssh: 2 });
  check(r.endpoint === "http://h:1" && r.sshEndpoint === "h:2" && r.webToken === undefined, "no token + sshEndpoint");

  // Volume schedule
  check(keepDaysOf(base) === 7 && keepDaysOf({ volume: { keepDays: 0 } }) === 0 && keepDaysOf({}) === 30, "keepDays");
  const now = Date.now();
  const kept = [{ id: "old", keepUntil: now - 1 }, { id: "new", keepUntil: now + 1e6 }, { id: "busy", keepUntil: now - 1 }];
  check(dueVolumes(kept, now, new Set(["busy"])).join() === "old", "only expired, unused volumes are due");

  // Manager: stop keeps the volume for keepDays; purge drops it (or leaves it due for housekeeping without Docker).
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "cld-ws-selftest-"));
  const reports: StatusBody[] = [];
  const logs: string[] = [];
  const m = new DeploymentManager({
    dataDir,
    publicHost: "127.0.0.1",
    ports: [42000, 42100],
    privateKey: "0x" + "11".repeat(32),
    containersReady: true,
    hardening: async () => ({ ok: true, notes: [] }),
    log: (s) => logs.push(s),
    report: async (_id, body) => (reports.push(body), true),
  });
  await m.handle({ id: "wsA", action: "stop", kind: "workstation", spec: base });
  const file = JSON.parse(readFileSync(path.join(dataDir, "volumes.json"), "utf8"));
  check(file.length === 1 && file[0].id === "wsA" && Math.abs(file[0].keepUntil - (Date.now() + 7 * 86_400_000)) < 60_000, "volumes.json entry");
  check(reports.at(-1)?.status === "stopped", "stop reported");
  await m.handle({ id: "wsA", action: "purge", kind: "workstation", spec: null });
  const left = m.keptVolumes().find((v) => v.id === "wsA");
  check(!left || left.keepUntil <= Date.now(), "purge removes now (or marks due when Docker is absent)");
  check(reports.filter((r) => r.status === "stopped").length === 2, "purge of an already-stopped workstation is confirmed");
  // A start that cannot run (no GPU on this node) fails cleanly and never leaks the token into logs or messages.
  await m.handle({ id: "wsB", action: "start", kind: "workstation", spec: base, imageAllowed: true });
  check(reports.at(-1)?.status === "failed" && /no usable GPU/.test(reports.at(-1)?.message ?? ""), "GPU start on GPU-less node fails");
  check(!JSON.stringify({ logs, reports }).match(/JUPYTER_TOKEN=|\?token=/), "no token in logs or failure reports");
  check(logs.every((l) => !l.includes(KEY)), "no ssh key in logs");
  rmSync(dataDir, { recursive: true, force: true });

  // GPU device allocation with a fake Docker (2-GPU node).
  check(parseDeviceRequests('[{"Driver":"","Count":0,"DeviceIDs":["1","0"],"Capabilities":[["gpu"]]}]')?.join() === "0,1", "inspect DeviceIDs");
  check(parseDeviceRequests("null")?.length === 0, "inspect: no device requests");
  check(parseDeviceRequests('[{"Count":-1}]') === null && parseDeviceRequests('[{"DeviceIDs":["GPU-ab12"]}]') === null, "inspect: all/UUID → unknown");
  const gpuDir = mkdtempSync(path.join(os.tmpdir(), "cld-ws-gpu-"));
  const runs = new Map<string, string[]>();
  const live = new Map<string, number[] | null>(); // container id → devices docker reports
  const fake: DockerOps = {
    run: async (args) => {
      const id = args[args.indexOf("--name") + 1].slice(4);
      runs.set(id, args);
      const g = args.includes("--gpus") ? args[args.indexOf("--gpus") + 1].replace(/"/g, "").slice(7).split(",").map(Number) : [];
      live.set(id, g);
      return "cid";
    },
    remove: async (id) => void live.delete(id),
    running: async (id) => live.has(id),
    volumeEnsure: async () => "created",
    volumeRemove: async () => true,
    gpuDevices: async (id) => live.get(id) ?? null,
    logs: async (id) => `logs of ${id}`,
  };
  const hardening = async () => ({ ok: true, notes: [] });
  const gopts = { dataDir: gpuDir, publicHost: "h", ports: [42200, 42300] as [number, number], privateKey: "0x" + "11".repeat(32), gpuCount: 2, docker: fake, containersReady: true, hardening, log: () => {} };
  const g1 = new DeploymentManager({ ...gopts, report: async (_i, b) => (reports.push(b), true) });
  const one = { ...base, gpu: { count: 1 } };
  await g1.handle({ id: "g1", action: "start", kind: "workstation", spec: one, imageAllowed: true });
  await g1.handle({ id: "g2", action: "start", kind: "workstation", spec: one, imageAllowed: true });
  check(after(runs.get("g1")!, "--gpus") === '"device=0"' && after(runs.get("g2")!, "--gpus") === '"device=1"', "two 1-GPU starts → device=0, device=1");
  await g1.handle({ id: "g3", action: "start", kind: "workstation", spec: one, imageAllowed: true });
  check(reports.at(-1)?.status === "failed" && reports.at(-1)?.message === "not enough free GPUs" && !runs.has("g3"), "third start: not enough free GPUs");
  check(g1.allocatedGpus().g3 === undefined, "failed start releases its reservation");
  await g1.handle({ id: "g1", action: "stop", kind: "workstation", spec: one });
  check(g1.allocatedGpus().g1 === undefined, "stop frees device 0");
  await g1.handle({ id: "g3", action: "start", kind: "workstation", spec: one, imageAllowed: true });
  check(after(runs.get("g3")!, "--gpus") === '"device=0"', "freed device is reused");
  const saved = JSON.parse(readFileSync(path.join(gpuDir, "deployments.json"), "utf8")) as { id: string; gpus?: number[] }[];
  check(saved.find((r) => r.id === "g2")?.gpus?.join() === "1", "gpus persisted in deployments.json");
  // Boot: g2's record says GPU 1 but Docker says it holds GPU 0 → trust Docker; g3 is gone → its GPU is released.
  live.set("g2", [0]);
  live.delete("g3");
  const g2 = new DeploymentManager({ ...gopts, report: async (_i, b) => (reports.push(b), true) });
  await g2.resume();
  const alloc = g2.allocatedGpus();
  check(alloc.g2?.join() === "0" && alloc.g3 === undefined, "boot reconciles GPU map with docker inspect");
  await g2.handle({ id: "g4", action: "start", kind: "workstation", spec: one, imageAllowed: true });
  check(after(runs.get("g4")!, "--gpus") === '"device=1"', "after reconcile the stale index is free again");
  rmSync(gpuDir, { recursive: true, force: true });

  // GPU endpoint replicas are plain containers with gpu + health (docs/V4_ENDPOINTS_CONTRACT.md).
  const epDir = mkdtempSync(path.join(os.tmpdir(), "cld-ep-"));
  runs.clear();
  live.clear();
  let healthy = false;
  let probes = 0;
  const eopts = { ...gopts, dataDir: epDir, probe: async () => (probes++, healthy), healthPollMs: 5, report: async (_i: string, b: StatusBody) => (reports.push(b), true) };
  const e1 = new DeploymentManager(eopts);
  const replica = { image: "vllm/vllm-openai:v0.6.3", ports: [{ container: 8000 }], cpu: 4000, memMb: 16384, storageMb: 51200, gpu: { count: 1 }, health: { path: "/health", startupGraceSec: 900 } };
  // Without the any-image opt-in an uncurated image is refused before Docker is called.
  await e1.handle({ id: "ep0", action: "start", kind: "container", spec: replica, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "failed" && /curated list/.test(reports.at(-1)?.message ?? "") && !runs.has("ep0"), "uncurated image refused without CLOUDANA_ANY_IMAGE");
  process.env.CLOUDANA_ANY_IMAGE = "1";
  // Healthy after a few polls: running is reported only then, on the loopback port, with the GPU and shm.
  setTimeout(() => (healthy = true), 30);
  await e1.handle({ id: "ep1", action: "start", kind: "container", spec: replica, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "running" && reports.at(-1)?.endpoint === undefined, "replica reports running without an endpoint");
  check(probes >= 2, `running waited for the health path (${probes} polls)`);
  check(after(runs.get("ep1")!, "--gpus") === '"device=0"' && runs.get("ep1")!.includes("--shm-size=1g"), "GPU container: device + shm");
  check(runs.get("ep1")!.some((a) => /^127\.0\.0\.1:\d+:8000$/.test(a)), "published on 127.0.0.1 only");
  check(e1.allocatedGpus().ep1?.join() === "0" && e1.localTarget("ep1")?.kind === "container", "GPU reserved; served through the relay");
  // Never healthy: failed with the log tail; the GPU and the container are released.
  healthy = false;
  await e1.handle({ id: "ep2", action: "start", kind: "container", spec: { ...replica, health: { path: "/health", startupGraceSec: 0.02 } }, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "failed" && /not healthy after/.test(reports.at(-1)?.message ?? "") && reports.at(-1)?.logs === "logs of ep2", "unhealthy start fails with logs");
  check(e1.allocatedGpus().ep2 === undefined && !live.has("ep2"), "failed replica frees its GPU and container");
  // Exits while loading: failed at once, with logs.
  const e2 = new DeploymentManager({ ...eopts, docker: { ...fake, running: async () => false } });
  await e2.handle({ id: "ep3", action: "start", kind: "container", spec: replica, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "failed" && /exited/.test(reports.at(-1)?.message ?? "") && reports.at(-1)?.logs === "logs of ep3", "exited container fails with logs");
  // No GPU asked for: no --gpus, no health wait for plain containers.
  probes = 0;
  await e1.handle({ id: "c0", action: "start", kind: "container", spec: { ...replica, gpu: undefined, health: undefined }, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "running" && !runs.get("c0")!.includes("--gpus") && probes === 0, "plain container: no gpus, no health wait");
  // No health path (1.20.1): running waits until the first port answers on 127.0.0.1, and only up to portWaitMs.
  const asked: number[] = [];
  let answersAfter = 3;
  const portFake: DockerOps = { ...fake, portAnswers: async (p) => (asked.push(p), --answersAfter <= 0) };
  const portLogs: string[] = [];
  const pwDir = mkdtempSync(path.join(os.tmpdir(), "cld-pw-"));
  const pw = new DeploymentManager({ ...eopts, dataDir: pwDir, docker: portFake, portWaitMs: 5000, log: (m: string) => portLogs.push(m) });
  const plain = { ...replica, gpu: undefined, health: undefined, ports: [{ container: 8080 }, { container: 9000 }] };
  await pw.handle({ id: "pw1", action: "start", kind: "container", spec: plain, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "running" && asked.length === 3, `running reported once the port answered (${asked.length} tries)`);
  check(asked.every((p) => p === pw.localTarget("pw1")?.port), "the first published port is the one waited on");
  asked.length = 0;
  answersAfter = Infinity;
  const pw2 = new DeploymentManager({ ...eopts, dataDir: mkdtempSync(path.join(os.tmpdir(), "cld-pw2-")), docker: portFake, portWaitMs: 600, log: (m: string) => portLogs.push(m) });
  await pw2.handle({ id: "pw2", action: "start", kind: "container", spec: plain, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "running" && asked.length >= 2, "a port that never answers: running anyway after the bound");
  check(portLogs.some((m) => /pw2: port \d+ did not answer within 1 s; reporting running anyway/.test(m)), "the timeout is logged");
  // Boot: a GPU container's devices are reconciled like a workstation's.
  const e3 = new DeploymentManager(eopts);
  await e3.resume();
  check(e3.allocatedGpus().ep1?.join() === "0", "resume keeps the GPU container's device");
  // A stop that arrives while the replica is still waiting for health cancels the wait: stopped, container and GPU gone.
  healthy = false;
  const e4 = new DeploymentManager({ ...eopts, dataDir: mkdtempSync(path.join(os.tmpdir(), "cld-ep4-")) });
  const starting = e4.handle({ id: "ep5", action: "start", kind: "container", spec: { ...replica, health: { path: "/health", startupGraceSec: 60 } }, imageAllowed: false, relayed: true });
  await new Promise((r) => setTimeout(r, 20));
  await e4.handle({ id: "ep5", action: "stop", kind: "container", spec: null }); // ignored as busy, but cancels the wait
  await starting;
  check(reports.at(-1)?.status === "stopped" && !live.has("ep5") && e4.allocatedGpus().ep5 === undefined, "stop during the health wait: stopped, released");
  // The real probe has a hard deadline: a port that never answers cannot stall the wait.
  const hang = http.createServer(() => {}); // accepts, never answers
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
  const t0 = Date.now();
  check((await httpOk(`http://127.0.0.1:${(hang.address() as AddressInfo).port}/health`, 150)) === false && Date.now() - t0 < 1000, "httpOk gives up at its deadline");
  hang.close();
  // portAnswers: a listener answers; a closed port does not; nor does one that accepts and drops at once (Docker's
  // userland proxy before the app listens).
  const tcp = net.createServer(() => {});
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
  const tcpPort = (tcp.address() as AddressInfo).port;
  check((await portAnswers(tcpPort, 100)) === true, "portAnswers: a listening port answers");
  await new Promise<void>((r) => tcp.close(() => r()));
  check((await portAnswers(tcpPort, 100)) === false, "portAnswers: a closed port does not");
  const drop = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => drop.listen(0, "127.0.0.1", r));
  check((await portAnswers((drop.address() as AddressInfo).port, 300)) === false, "portAnswers: accept-then-drop does not count");
  drop.close();
  // Tier- and VRAM-aware picking on a mixed node (shared/gpu-tier.ts).
  const mixed = [{ name: "NVIDIA GeForce RTX 3060", vramGB: 12 }, { name: "NVIDIA A100-SXM4-80GB", vramGB: 80 }, { name: "NVIDIA H100 80GB HBM3", vramGB: 80 }];
  check(pickGpus(1, mixed, new Set()).join() === "0", "standard (default) gets the 3060, never the A100 or H100");
  check(pickGpus(1, mixed, new Set(), 40, "large").join() === "1" && pickGpus(1, mixed, new Set(), 0, "h100").join() === "2", "large → A100, h100 → H100");
  check(pickGpus(1, mixed, new Set(), 0, "datacenter").join() === "1" && pickGpus(1, mixed, new Set(), 0, "any").join() === "0", "legacy class names are mapped");
  throws(() => pickGpus(1, mixed, new Set(), 16), /not enough free GPUs/, "no standard card with 16 GB");
  throws(() => pickGpus(1, mixed, new Set([1]), 40, "large"), /not enough free GPUs/, "no eligible free GPU");
  // A GPU replica refused by a node whose GPU is taken: "not enough free GPUs" (the API re-queues it).
  await e3.handle({ id: "ep4", action: "start", kind: "container", spec: { ...replica, gpu: { count: 2 } }, imageAllowed: false, relayed: true });
  check(reports.at(-1)?.status === "failed" && reports.at(-1)?.message === "not enough free GPUs", "GPU shortage is reported as such");
  // Volumes on plain containers (1.19.0): mounted at workdir, kept keepDays after a stop, reused on the next start,
  // erased by a purge; an image VOLUME under the mount point is left to the volume, not shadowed by a tmpfs.
  const vDir = mkdtempSync(path.join(os.tmpdir(), "cld-cv-"));
  const vols = new Set<string>();
  const vruns = new Map<string, string[]>();
  const vfake: DockerOps = {
    ...fake,
    run: async (args) => (vruns.set(args[args.indexOf("--name") + 1].slice(4), args), "cid"),
    remove: async () => {},
    volumeEnsure: async (id) => (vols.has(id) ? "reused" : (vols.add(id), "created")),
    volumeRemove: async (id) => (vols.delete(id), true),
    imageVolumes: async () => ["/var/lib/postgresql/data", "/cache"],
  };
  const vm = new DeploymentManager({ ...gopts, gpuCount: 0, dataDir: vDir, docker: vfake, report: async (_i, b) => (reports.push(b), true) });
  const pg = { image: "postgres:16", ports: [{ container: 5432 }], cpu: 500, memMb: 512, storageMb: 1024, volume: { sizeGb: 5, keepDays: 3 }, workdir: "/var/lib/postgresql" };
  await vm.handle({ id: "cv1", action: "start", kind: "container", spec: pg, imageAllowed: true });
  const va = vruns.get("cv1")!;
  check(reports.at(-1)?.status === "running" && vols.has("cv1"), "container volume created and started");
  check(after(va, "-v") === "cld-cv1:/var/lib/postgresql", "volume mounted at workdir");
  check(!va.some((a) => a.includes("destination=/var/lib/postgresql/data")) && va.some((a) => a.includes("destination=/cache,")), "image VOLUME under workdir not shadowed; others still are");
  await vm.handle({ id: "cv1", action: "stop", kind: "container", spec: pg });
  const kv = vm.keptVolumes().find((v) => v.id === "cv1");
  check(vols.has("cv1") && !!kv && Math.abs(kv.keepUntil - (Date.now() + 3 * 86_400_000)) < 60_000, "stop keeps the container's volume keepDays");
  await vm.handle({ id: "cv1", action: "start", kind: "container", spec: pg, imageAllowed: true });
  check(reports.at(-1)?.status === "running" && !vm.keptVolumes().some((v) => v.id === "cv1"), "start again reuses the kept volume");
  await vm.handle({ id: "cv1", action: "purge", kind: "container", spec: null });
  check(!vols.has("cv1"), "purge erases the container's volume");
  // No volume: nothing created, nothing kept.
  await vm.handle({ id: "cv2", action: "start", kind: "container", spec: { ...pg, volume: undefined, workdir: undefined }, imageAllowed: true });
  await vm.handle({ id: "cv2", action: "stop", kind: "container", spec: null });
  check(!vols.has("cv2") && !vm.keptVolumes().some((v) => v.id === "cv2") && !vruns.get("cv2")!.includes("-v"), "container without a volume: none made or kept");
  // An encrypted volume on a node without encrypted volumes is unservable here, never run on a plain one.
  await vm.handle({ id: "cv3", action: "start", kind: "container", spec: { ...pg, volume: { sizeGb: 5, keepDays: 3, encrypted: true } }, imageAllowed: true });
  check(reports.at(-1)?.status === "failed" && /no encrypted volumes/.test(reports.at(-1)?.message ?? "") && !vruns.has("cv3"), "encrypted volume refused without LUKS support");
  throws(() => dockerRunArgs("x", pg, {}, [42001], false, [], false, [], { target: "/" }), /invalid volume mount/, "volume at / refused");
  throws(() => dockerRunArgs("x", pg, {}, [42001], false, [], false, [], { target: "/data", source: "/v/../etc" }), /invalid volume mount/, "volume source with .. refused");
  check(after(dockerRunArgs("x", pg, {}, [42001], false, [], false, [], { target: "/data", source: "/var/lib/cloudana/volumes/x/data" }), "--mount") === "type=bind,source=/var/lib/cloudana/volumes/x/data,target=/data", "encrypted volume bind-mounted");
  // Named ports (1.20.0): `<id>--<name>` reaches the port so named, only when relayed; WebSockets only on class web.
  const np = { image: "nginx:1", ports: [{ container: 8080 }, { container: 8081, name: "phone" }], cpu: 500, memMb: 512, storageMb: 1024 };
  await vm.handle({ id: "np1", action: "start", kind: "container", spec: np, imageAllowed: true, relayed: true });
  const npHost = vruns.get("np1")!.filter((a) => /^127\.0\.0\.1:\d+:808[01]$/.test(a)).map((a) => Number(a.split(":")[1]));
  check(vm.localTarget("np1")?.port === npHost[0] && vm.localTarget("np1--phone")?.port === npHost[1], "default and named port map to their host ports");
  check(vm.localTarget("np1--nope") === null && vm.localTarget("zz--phone") === null, "unknown name or deployment: not served");
  check(vm.streamPort("np1--phone", "web") === npHost[1] && vm.streamPort("np1--phone", "ssh") === "refused", "named port takes web streams only");
  await vm.handle({ id: "np2", action: "start", kind: "container", spec: np, imageAllowed: true, relayed: false });
  check(vm.localTarget("np2--phone") === null, "named ports only through the relay");
  const slashed = dockerRunArgs("x", pg, {}, [42001], false, [], false, ["/var/lib/postgresql/data"], { target: "/var/lib/postgresql/data/" });
  check(after(slashed, "-v") === "cld-x:/var/lib/postgresql/data" && !slashed.some((a) => a.includes("destination=/var/lib/postgresql/data")), "trailing-slash workdir: one mount, image VOLUME not shadowed");
  rmSync(vDir, { recursive: true, force: true });

  delete process.env.CLOUDANA_ANY_IMAGE;
  rmSync(epDir, { recursive: true, force: true });

  console.log(`✓ workstation selftest passed — ${passed} checks`);
}

main();
