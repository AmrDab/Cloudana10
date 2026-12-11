#!/usr/bin/env node
/**
 * cloudana — deploy a folder as a static site on the Cloudana network, list, inspect and stop deployments, start a
 * stopped workstation again.
 *
 *   cloudana login --key cld_sk_…  [--api https://api.cloudana.io]
 *   cloudana deploy ./dist [--name my-site] [--no-wait]
 *   cloudana list
 *   cloudana get <id>
 *   cloudana stop <id>
 *   cloudana start <id> [--secret K=V] [--secret-env K]   (a stopped workstation or machine, on its node, with its kept
 *                                                          volume; secrets replace the sealed ones for this run)
 *   cloudana secrets set <id> [K=V…] [--secret-env K]      (seal secrets for a deployment waiting for them)
 *   cloudana ssh <id> [-l user] [--print] [-- ssh options]
 *   cloudana ssh --proxy <id>.cloudana.run       (ssh's ProxyCommand: stdin/stdout ↔ the workstation's sshd)
 *
 * The key comes from the console (Keys → New key, scopes "read" and "deployments"); it is stored in ~/.cloudana/config.json or
 * read from CLOUDANA_API_KEY. Exit codes: 0 ok, 1 the API or the site refused, 2 usage.
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { ApiError, client, type Client, type Deployment, type Sealed } from "./api.js";
import { resolve, saveConfig } from "./config.js";
import { collectSecrets, sealFor } from "./secrets.js";
import { readSite } from "./site.js";
import { DEFAULT_SITES_DOMAIN, hostFromUrl, pipe, platformSocket, proxyCommand, sshProtocols, sshUrl, trustedHost, type SocketFactory } from "./ssh.js";

export interface Io {
  log: (line: string) => void;
  error: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** `ssh`: the WebSocket client (default: Node's own), the ssh binary runner, and the proxy's stdin/stdout. */
  webSocket?: SocketFactory | null;
  runSsh?: (args: string[]) => Promise<number>;
  stdin?: Readable;
  stdout?: Writable;
}

const USAGE = `usage: cloudana <command>
  login --key <cld_sk_…> [--api <url>]   store the API key (or set CLOUDANA_API_KEY)
  deploy <dir> [--name <name>] [--no-wait] deploy a folder as a static site (index.html required, ≤ 2 MB)
  list                                     your deployments
  get <id>                                 one deployment and its latest events
  stop <id>                                stop and remove a deployment
  start <id> [--secret K=V] [--secret-env K]
                                           start a stopped workstation or machine again on its node, with its kept
                                           volume (holds the first hour); secrets, sealed here to that node, replace
                                           the stored ones for this run (templates that take secrets, e.g. Coder)
  secrets set <id> [K=V…] [--secret-env K] seal secrets for a deployment whose start waits for them (waits up to
                                           5 min for a node); --secret-env K reads K's value from the environment
  ssh <id> [-l <user>] [--print] [-- <ssh options>]
                                           SSH to a workstation through the relay (runs ssh with this CLI as ProxyCommand;
                                           --print shows that command instead)
  ssh --proxy <id>.cloudana.run            the ProxyCommand itself: pipes stdin/stdout to the workstation's sshd`;

/** Server text goes to a terminal: no control characters but newline and tab (escape sequences could rewrite the screen). */
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const line = (d: Deployment) => clean(`${d.id}  ${d.status.padEnd(11)} ${d.kind.padEnd(11)} ${d.name}${d.url ? `  ${d.url}` : ""}`);

/** Runs one command; returns the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: "string" }, api: { type: "string" }, name: { type: "string" }, "no-wait": { type: "boolean" },
      proxy: { type: "boolean" }, user: { type: "string", short: "l" }, print: { type: "boolean" },
      secret: { type: "string", multiple: true }, "secret-env": { type: "string", multiple: true },
    },
  });
  const [cmd, arg] = positionals;
  const env = io.env ?? process.env;

  if (cmd === "login") {
    if (!values.key) return usage(io, "login needs --key");
    const file = await saveConfig({ apiKey: values.key, ...(values.api && { api: values.api }) });
    io.log(`saved to ${file}`);
    return 0;
  }
  if (!cmd || !["deploy", "list", "get", "stop", "start", "secrets", "ssh"].includes(cmd)) return usage(io);

  const { api, apiKey, sitesDomain } = await resolve(env);
  if (!apiKey) {
    io.error("no API key: run `cloudana login --key cld_sk_…` (console → Keys) or set CLOUDANA_API_KEY");
    return 1;
  }
  const c = client(values.api ?? api, apiKey, io.fetch);
  try {
    switch (cmd) {
      case "deploy":
        return arg ? await deploy(c, arg, values.name, !values["no-wait"], io) : usage(io, "deploy needs a folder");
      case "list": {
        const all = await c.list();
        if (!all.length) io.log("no deployments");
        for (const d of all) io.log(line(d));
        return 0;
      }
      case "get": {
        if (!arg) return usage(io, "get needs an id");
        const { deployment, events } = await c.get(arg);
        io.log(line(deployment));
        for (const e of events.slice(-10)) io.log(clean(`  ${new Date(e.at).toISOString()} ${e.level} ${e.message}`));
        if (deployment.logs) io.log(`  logs:\n${clean(deployment.logs)}`);
        return 0;
      }
      case "stop":
        if (!arg) return usage(io, "stop needs an id");
        await c.stop(arg);
        io.log(`stopped ${arg}`);
        return 0;
      case "start": {
        if (!arg) return usage(io, "start needs an id");
        const secrets = collectSecrets(values.secret ?? [], values["secret-env"] ?? [], env);
        const keys = Object.keys(secrets);
        await c.start(arg, keys.length ? await sealed(c, arg, secrets, io, false) : undefined);
        io.log(`starting ${arg} again on its node (first hour held)${keys.length ? `; secrets replaced: ${keys.join(", ")}` : ""}`);
        return 0;
      }
      case "secrets": {
        const id = positionals[2];
        if (arg !== "set" || !id) return usage(io, "secrets set needs an id");
        const secrets = collectSecrets([...positionals.slice(3), ...(values.secret ?? [])], values["secret-env"] ?? [], env);
        if (!Object.keys(secrets).length) return usage(io, "secrets set needs KEY=VALUE or --secret-env KEY");
        const s = await sealed(c, id, secrets, io, true);
        await c.setSecrets(id, s);
        io.log(clean(`sealed ${Object.keys(secrets).join(", ")} to node ${s.node} for ${id}`));
        return 0;
      }
      case "ssh":
        if (!arg) return usage(io, "ssh needs a workstation id");
        return await ssh(
          c, arg, positionals.slice(2),
          { proxy: !!values.proxy, user: values.user, print: !!values.print, api: values.api, sitesDomain: sitesDomain ?? DEFAULT_SITES_DOMAIN },
          apiKey, io,
        );
    }
  } catch (err) {
    if (err instanceof ApiError) io.error(clean(`${err.code}: ${err.message}`));
    else io.error(clean(err instanceof Error ? err.message : String(err)));
    return 1;
  }
  return usage(io);
}

async function deploy(c: Client, dir: string, name: string | undefined, wait: boolean, io: Io): Promise<number> {
  const site = await readSite(dir);
  io.log(`${site.files.length} files, ${(site.bytes / 1024).toFixed(0)} KB${site.skipped.length ? ` (not published: ${site.skipped.join(", ")})` : ""}`);
  const created = await c.create({ name: name ?? path.basename(path.resolve(dir)), kind: "static", spec: { files: site.files } });
  io.log(`deployment ${created.id} queued, $${created.priceUsdPerHour.toFixed(4)}/h`);
  if (!wait) return 0;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 40; i++) {
    const { deployment } = await c.get(created.id);
    if (deployment.status === "running") {
      io.log(`live at ${deployment.url}`);
      return 0;
    }
    if (deployment.status === "failed" || deployment.status === "stopped") {
      io.error(clean(`deployment ${deployment.status}${deployment.logs ? `:\n${deployment.logs}` : ""}`));
      return 1;
    }
    await sleep(3000);
  }
  io.log(`still ${(await c.get(created.id)).deployment.status}; check later with: cloudana get ${created.id}`);
  return 0;
}

/**
 * Seal `secrets` to the node that holds deployment `id`. `wait`: while it is still queued (no node, so no key), poll
 * for up to 5 minutes. Keys outside the template's secretEnv are refused here: the API cannot see inside the payload.
 */
async function sealed(c: Client, id: string, secrets: Record<string, string>, io: Io, wait: boolean): Promise<Sealed> {
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let got = await c.get(id);
  for (let i = 0; wait && got.deployment.status === "queued" && i < 100; i++) {
    if (i === 0) io.log(`waiting for a node to take ${id}…`);
    await sleep(3000);
    got = await c.get(id);
  }
  const { deployment: d, nodePubkey } = got;
  if (d.templateId) {
    const allowed = await c.templateSecretEnv(d.templateId).catch(() => [] as string[]);
    const extra = Object.keys(secrets).filter((k) => !allowed.includes(k));
    if (allowed.length && extra.length) throw new Error(`the ${d.templateId} template takes ${allowed.join(", ")} sealed, not ${extra.join(", ")}`);
  }
  return sealFor(id, d.node, nodePubkey, secrets);
}

/**
 * `cloudana ssh`. Proxy mode pipes stdin/stdout through `wss://<host>/_cld/ssh` (stdout is the SSH channel: messages
 * go to stderr only). Otherwise it looks the workstation up, then runs `ssh` with this CLI as its ProxyCommand.
 */
async function ssh(
  c: Client,
  target: string,
  extra: string[],
  o: { proxy: boolean; user?: string; print: boolean; api?: string; sitesDomain: string },
  apiKey: string,
  io: Io,
): Promise<number> {
  if (o.proxy) {
    const ws = io.webSocket === undefined ? platformSocket() : io.webSocket;
    if (!ws) {
      io.error("cloudana ssh needs Node 22 or newer (its built-in WebSocket client)");
      return 1;
    }
    // ssh passes the host name (%h): the key goes only to <uuid>.<sites domain>. A bare id is looked up, and its
    // own URL from the API names the host. Checked before anything is opened or sent.
    const host = target.includes(".") ? trustedHost(target, o.sitesDomain) : hostOf((await c.get(target)).deployment);
    const socket = ws(sshUrl(host), sshProtocols(apiKey));
    return pipe(socket, io.stdin ?? process.stdin, io.stdout ?? process.stdout, io.error);
  }
  const { deployment: d } = await c.get(target);
  if (d.kind !== "workstation") {
    io.error(clean(`${d.id} is a ${d.kind}, not a workstation`));
    return 1;
  }
  if (d.status !== "running") {
    io.error(clean(`workstation ${d.id} is ${d.status}; SSH works once it is running`));
    return 1;
  }
  const host = hostOf(d);
  const user = o.user ?? d.spec?.access?.ssh?.user ?? "root";
  const cli = process.argv[1] ? path.resolve(process.argv[1]) : fileURLToPath(import.meta.url);
  // The id, not %h: proxy mode then takes the host from the API, whatever sites domain this API serves.
  const proxy = proxyCommand(process.execPath, cli, o.api, d.id);
  // The destination before `extra`: ssh still parses options after it, and the rest is the remote command.
  const args = ["-o", `ProxyCommand=${proxy}`, "-o", "ServerAliveInterval=30", `${user}@${host}`, ...extra];
  if (o.print) {
    io.log(`ssh -o 'ProxyCommand=cloudana ssh --proxy %h' -o ServerAliveInterval=30 ${user}@${host}`);
    return 0;
  }
  return (io.runSsh ?? runSsh)(args);
}

/** The workstation's host name under the user-content domain, from its gateway URL (its own id, https, no port). */
function hostOf(d: Deployment): string {
  if (!d.url) throw new Error(`deployment ${d.id} has no address through the relay (a direct workstation: use the SSH command the console shows)`);
  return hostFromUrl(d.id, d.url);
}

/** Runs the local ssh with the terminal attached; its exit code is ours. */
function runSsh(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: "inherit" });
    child.on("error", () => {
      console.error("could not run ssh: is an OpenSSH client installed and on PATH?");
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function usage(io: Io, why?: string): number {
  if (why) io.error(why);
  io.error(USAGE);
  return 2;
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  // exitCode, not process.exit(): exiting while a handle closes trips a libuv assertion on Windows (exit 127).
  run(process.argv.slice(2), { log: console.log, error: console.error }).then((code) => {
    process.exitCode = code;
  });
}
