#!/usr/bin/env node
/**
 * cloudana — deploy a folder as a static site, or any deployment from a spec, on the Cloudana network; list, inspect,
 * wait for, read the logs of, label and stop deployments; start a stopped workstation again.
 *
 *   cloudana login --key cld_sk_…  [--api https://api.cloudana.io]
 *   cloudana deploy ./dist [--name my-site] [--label k=v…] [--no-wait] [--timeout <sec>] [--idempotency-key <key>]
 *   cloudana deploy --spec spec.json|-   (the body of POST /v1/deployments: containers, endpoints, machines…; same flags)
 *   cloudana quote spec.json|-           (what that create would hold, and whether it would go through now)
 *   cloudana list [--label k=v…]
 *   cloudana get <id>
 *   cloudana wait <id> [--for running|stopped|deleted] [--timeout <sec>]
 *   cloudana logs <id> [--tail N]
 *   cloudana labels <id> [k=v…] [--clear]
 *   cloudana account                     (balance and monthly spend cap)
 *   cloudana stop <id>
 *   cloudana start <id> [--secret K=V] [--secret-env K]   (a stopped workstation or machine, on its node, with its kept
 *                                                          volume; secrets replace the sealed ones for this run)
 *   cloudana secrets set <id> [K=V…] [--secret-env K]      (seal secrets for a deployment waiting for them)
 *   cloudana ssh <id> [-l user] [--print] [-- ssh options]
 *   cloudana ssh --proxy <id>.cloudana.run       (ssh's ProxyCommand: stdin/stdout ↔ the workstation's sshd)
 *
 * Every command takes --json (or CLOUDANA_JSON=1): exactly one JSON document on stdout, the API's data on success or
 * { "error": { code, message, status?, details?, idempotencyKey? } } on failure; progress goes to stderr. --quiet drops
 * progress. --yes: never wait on the terminal. Exit codes: EXIT below (README "For agents and scripts").
 *
 * The key comes from the console (Keys → New key, scopes "read" and "deployments"); it is stored in ~/.cloudana/config.json or
 * read from CLOUDANA_API_KEY.
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { isatty } from "node:tty";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Readable, Writable } from "node:stream";
import { ApiError, client, type Client, type CreateBody, type Deployment, type Sealed, type WaitResult, type WaitTarget } from "./api.js";
import { parseApiUrls, resolve, saveConfig } from "./config.js";
import { collectSecrets, sealFor } from "./secrets.js";
import { readSite } from "./site.js";
import { DEFAULT_SITES_DOMAIN, hostFromUrl, pipe, platformSocket, proxyCommand, sshProtocols, sshUrl, trustedHost, type SocketFactory } from "./ssh.js";
import { VERSION } from "./version.js";

export interface Io {
  log: (line: string) => void;
  error: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** `ssh`: the WebSocket client (default: Node's own), the ssh binary runner, and the proxy's stdin/stdout. */
  webSocket?: SocketFactory | null;
  runSsh?: (args: string[]) => Promise<number>;
  /** Also where `--spec -` and `quote -` read the spec from. */
  stdin?: Readable;
  stdout?: Writable;
}

/** Exit codes: stable, scripts branch on them. */
export const EXIT = { ok: 0, error: 1, usage: 2, auth: 3, notFound: 4, credits: 5, rateLimited: 6, timeout: 7 } as const;

/** A failure the CLI itself reports (a usage error, a wait that timed out, a missing key), with its exit code. */
export class CliError extends Error {
  idempotencyKey?: string;
  constructor(
    readonly code: string,
    message: string,
    readonly exit: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** The exit code for a failure: the API's HTTP status mapped to EXIT, anything else 1. */
export function exitCode(err: unknown): number {
  if (err instanceof CliError) return err.exit;
  if (err instanceof ApiError) {
    if (err.httpStatus === 401 || err.httpStatus === 403) return EXIT.auth;
    if (err.httpStatus === 404) return EXIT.notFound;
    if (err.httpStatus === 422) return EXIT.credits;
    if (err.httpStatus === 429) return EXIT.rateLimited;
  }
  return EXIT.error;
}

/** What --json prints for a failure. */
export function errorDoc(err: unknown): { error: { code: string; message: string; status?: number; details?: unknown; idempotencyKey?: string } } {
  if (err instanceof ApiError || err instanceof CliError) {
    return {
      error: {
        code: err.code,
        message: err.message,
        ...(err instanceof ApiError && err.httpStatus > 0 && { status: err.httpStatus }),
        ...(err.details !== undefined && { details: err.details }),
        ...(err.idempotencyKey && { idempotencyKey: err.idempotencyKey }),
      },
    };
  }
  return { error: { code: "error", message: err instanceof Error ? err.message : String(err) } };
}

const USAGE = `usage: cloudana <command> [--json] [--quiet] [--yes]
  login --key <cld_sk_…> [--api <url>]   store the API key (or set CLOUDANA_API_KEY)
  deploy <dir> [--name <name>]             deploy a folder as a static site (index.html required, ≤ 2 MB)
  deploy --spec <file|-> [--name <name>]   deploy the body of POST /v1/deployments (container, endpoint, machine…)
         … [--label k=v]… [--no-wait] [--timeout <sec>] [--idempotency-key <key>]
                                           waits for running (default 120 s); a fresh Idempotency-Key is sent and
                                           printed unless given: retry with it and nothing is created twice
  quote <file|-> [--name] [--label k=v]…   price, hold and whether that create would go through now (holds nothing)
  list [--label k=v]…                      your deployments (with all these labels)
  get <id>                                 one deployment and its latest events
  wait <id> [--for running|stopped|deleted] [--timeout <sec>]
                                           until it is there (default running, 300 s; exit 7 on timeout)
  logs <id> [--tail <lines>]               its latest log lines (containers, endpoint replicas)
  labels <id> [k=v…] [--clear]             show its labels, or replace them all
  account                                  balance, held credits and the monthly spend cap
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
  ssh --proxy <id>.cloudana.run            the ProxyCommand itself: pipes stdin/stdout to the workstation's sshd

  --json   one JSON document on stdout (also CLOUDANA_JSON=1); errors as {"error":{code,message,status?}}
  --quiet  no progress messages      --yes  never wait on the terminal (ssh runs with BatchMode=yes)
  --version  print the CLI's version
  exit codes: 0 ok · 1 error · 2 usage · 3 auth (401/403, no key) · 4 not found · 5 credits or spend cap (422)
              6 rate limited · 7 timed out`;

/** Server text goes to a terminal: no control characters but newline and tab (escape sequences could rewrite the screen). */
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const line = (d: Deployment) => clean(`${d.id}  ${d.status.padEnd(11)} ${d.kind.padEnd(11)} ${d.name}${d.url ? `  ${d.url}` : ""}`);
const cld = (ucld: number) => `${(ucld / 1e6).toFixed(6).replace(/\.?0+$/, "")} CLD`;
const labelLines = (l: Record<string, string>) => (Object.keys(l).length ? Object.entries(l).map(([k, v]) => clean(`${k}=${v}`)) : ["no labels"]);

/** Where each kind of output goes: data on stdout, as JSON or lines; progress on stdout for people, stderr with --json. */
export interface Out {
  json: boolean;
  quiet: boolean;
  /** stdin is a terminal and neither --yes nor --json: something may wait on it. */
  interactive: boolean;
  progress(msg: string): void;
  /** Prints the result (`data` with --json, else `human`); returns 0. */
  result(data: unknown, human: string[]): number;
  /** Prints the failure; returns its exit code. */
  fail(err: unknown): number;
  usage(why?: string): number;
}

function output(io: Io, json: boolean, quiet: boolean, interactive: boolean): Out {
  const out: Out = {
    json,
    quiet,
    interactive,
    progress: (msg) => {
      if (!quiet) (json ? io.error : io.log)(msg);
    },
    result: (data, human) => {
      if (json) io.log(JSON.stringify(data));
      else for (const l of human) io.log(l);
      return EXIT.ok;
    },
    fail: (err) => {
      if (err instanceof CliError && err.exit === EXIT.usage) return out.usage(err.message);
      if (json) io.log(JSON.stringify(errorDoc(err)));
      else {
        io.error(clean(err instanceof ApiError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err)));
        const key = (err as { idempotencyKey?: string }).idempotencyKey;
        if (key) io.error(`retry with --idempotency-key ${key}: the API answers the first request again instead of creating twice`);
      }
      return exitCode(err);
    },
    usage: (why) => {
      if (json) io.log(JSON.stringify({ error: { code: "usage", message: why ?? "no command; see cloudana --help" } }));
      else {
        if (why) io.error(why);
        io.error(USAGE);
      }
      return EXIT.usage;
    },
  };
  return out;
}

/** Without opening process.stdin (an opened stdin can keep the process alive). */
const stdinIsTTY = (io: Io) => (io.stdin ? !!(io.stdin as { isTTY?: boolean }).isTTY : isatty(0));

const usageError = (message: string) => new CliError("usage", message, EXIT.usage);

/** A whole number of seconds (or lines) ≥ 1 from a flag; `fallback` when absent. */
function count(flag: string, v: string | undefined, fallback: number): number;
function count(flag: string, v: string | undefined): number | undefined;
function count(flag: string, v: string | undefined, fallback?: number): number | undefined {
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v) || Number(v) < 1) throw usageError(`--${flag} wants a whole number ≥ 1, not ${JSON.stringify(v)}`);
  return Number(v);
}

/** `k=v` pairs as an object (undefined for none); the API checks the key and value rules. */
export function parseLabels(pairs: string[]): Record<string, string> | undefined {
  if (!pairs.length) return undefined;
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const at = p.indexOf("=");
    if (at <= 0) throw usageError(`label ${JSON.stringify(p)}: want key=value`);
    out[p.slice(0, at)] = p.slice(at + 1);
  }
  return out;
}

const WAIT_TARGETS: WaitTarget[] = ["running", "stopped", "deleted"];

/** Runs one command; returns the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  const env = io.env ?? process.env;
  const jsonEnv = env.CLOUDANA_JSON === "1" || env.CLOUDANA_JSON === "true";
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        key: { type: "string" }, api: { type: "string" }, name: { type: "string" }, "no-wait": { type: "boolean" },
        proxy: { type: "boolean" }, user: { type: "string", short: "l" }, print: { type: "boolean" },
        secret: { type: "string", multiple: true }, "secret-env": { type: "string", multiple: true },
        json: { type: "boolean" }, quiet: { type: "boolean", short: "q" }, yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
        spec: { type: "string" }, label: { type: "string", multiple: true }, "idempotency-key": { type: "string" },
        for: { type: "string" }, timeout: { type: "string" }, tail: { type: "string" }, clear: { type: "boolean" },
      },
    });
  } catch (err) {
    // Unknown flag or a missing value: still answer in the mode asked for.
    const before = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
    return output(io, jsonEnv || before.includes("--json"), false, false).usage(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  const [cmd, arg] = positionals;
  // ssh --proxy: stdout is the SSH channel, never a JSON document.
  const json = (!!values.json || jsonEnv) && !values.proxy;
  const out = output(io, json, !!values.quiet, stdinIsTTY(io) && !values.yes && !json);

  if (values.version) return out.result({ version: VERSION }, [VERSION]);
  if (values.help || cmd === "help") {
    if (json) return out.result({ usage: USAGE }, []);
    io.log(USAGE);
    return EXIT.ok;
  }
  try {
    if (cmd === "login") {
      if (!values.key) return out.usage("login needs --key");
      if (values.api) parseApiUrls(values.api); // refuse now what every later command would refuse
      const file = await saveConfig({ apiKey: values.key, ...(values.api && { api: values.api }) });
      return out.result({ saved: file }, [`saved to ${file}`]);
    }
    if (!cmd) return out.usage();
    if (!["deploy", "quote", "list", "get", "wait", "logs", "labels", "account", "stop", "start", "secrets", "ssh"].includes(cmd)) {
      return out.usage(`unknown command ${JSON.stringify(cmd)}`);
    }

    const { api, apiKey, sitesDomain } = await resolve(env);
    if (!apiKey) throw new CliError("no_api_key", "no API key: run `cloudana login --key cld_sk_…` (console → Keys) or set CLOUDANA_API_KEY", EXIT.auth);
    const c = client(values.api ?? api, apiKey, { fetch: io.fetch, sleep: io.sleep, onRetry: out.progress });
    switch (cmd) {
      case "deploy": {
        if (arg && values.spec) return out.usage("deploy takes a folder or --spec, not both");
        if (!arg && !values.spec) return out.usage("deploy needs a folder, or --spec <file|-> for a container, endpoint or machine");
        return await deploy(c, {
          dir: arg, spec: values.spec, name: values.name, labels: parseLabels(values.label ?? []),
          key: values["idempotency-key"] ?? randomUUID(), wait: !values["no-wait"], timeout: count("timeout", values.timeout, 120),
        }, out, io);
      }
      case "quote": {
        if (!arg) return out.usage("quote needs a spec file, or - for stdin");
        const q = await c.quote(await readBody(arg, values.name, parseLabels(values.label ?? []), io, out));
        const cap = (x: { allowed: boolean } | null, what: string) => (x ? `${what} ${x.allowed ? "allows it" : "would refuse it"}` : null);
        return out.result(q, [
          `$${q.pricePerHourUsd}/h (${q.pricePerHourUcld} µCLD/h); the create holds ${cld(q.holdUcld)} now; balance ${cld(q.balanceUcld)}`,
          `capacity now: ${q.capacityNow ? "yes" : "no (it would queue until a node can take it)"}`,
          [cap(q.spendCap, "monthly spend cap"), cap(q.keyCap, "key cap")].filter(Boolean).join("; "),
        ]);
      }
      case "list": {
        const filters = parseLabels(values.label ?? []);
        const all = await c.list(filters ? Object.entries(filters).map(([k, v]) => `${k}=${v}`) : []);
        return out.result({ deployments: all }, all.length ? all.map(line) : ["no deployments"]);
      }
      case "get": {
        if (!arg) return out.usage("get needs an id");
        const got = await c.get(arg);
        const { deployment, events } = got;
        return out.result(got, [
          line(deployment),
          ...events.slice(-10).map((e) => clean(`  ${new Date(e.at).toISOString()} ${e.level} ${e.message}`)),
          ...(deployment.logs ? [`  logs:\n${clean(deployment.logs)}`] : []),
        ]);
      }
      case "wait": {
        if (!arg) return out.usage("wait needs an id");
        const target = (values.for ?? "running") as WaitTarget;
        if (!WAIT_TARGETS.includes(target)) return out.usage(`--for is one of ${WAIT_TARGETS.join(", ")}`);
        const timeout = count("timeout", values.timeout, 300);
        const r = await waitFor(c, arg, target, timeout);
        if (!r.reached) throw waitError(r, target, timeout);
        return out.result(r, [line(r.deployment)]);
      }
      case "logs": {
        if (!arg) return out.usage("logs needs an id");
        const l = await c.logs(arg, count("tail", values.tail));
        if (l.source === "last_failure") out.progress("no node runs it: this is the tail kept from its last failure");
        if (l.truncated) out.progress("(cut to the last 64 KiB)");
        return out.result(l, [clean(l.logs.replace(/\n$/, ""))]);
      }
      case "labels": {
        if (!arg) return out.usage("labels needs an id");
        const pairs = positionals.slice(2);
        if (values.clear && pairs.length) return out.usage("labels: key=value pairs or --clear, not both");
        if (!pairs.length && !values.clear) {
          const labels = (await c.get(arg)).deployment.labels ?? {};
          return out.result({ labels }, labelLines(labels));
        }
        const r = await c.setLabels(arg, values.clear ? {} : parseLabels(pairs)!);
        return out.result(r, labelLines(r.labels));
      }
      case "account": {
        const a = await c.account();
        const capped = a.spendCap.monthlyCapUcld;
        return out.result(a, [
          clean(`address ${a.address}`),
          `balance ${cld(a.balanceUcld)} (held ${cld(a.heldUcld)})`,
          `spend cap ${capped === null ? "none" : `${cld(capped)} a month`}; this month so far ${cld(a.spendCap.monthToDateUcld)}`,
        ]);
      }
      case "stop": {
        if (!arg) return out.usage("stop needs an id");
        const r = await c.stop(arg);
        return out.result({ id: arg, ...r }, [`stopped ${arg}`]);
      }
      case "start": {
        if (!arg) return out.usage("start needs an id");
        const secrets = collectSecrets(values.secret ?? [], values["secret-env"] ?? [], env);
        const keys = Object.keys(secrets);
        const r = await c.start(arg, keys.length ? await sealed(c, arg, secrets, io, out, false) : undefined);
        return out.result({ id: arg, ...r }, [`starting ${arg} again on its node (first hour held)${keys.length ? `; secrets replaced: ${keys.join(", ")}` : ""}`]);
      }
      case "secrets": {
        const id = positionals[2];
        if (arg !== "set" || !id) return out.usage("secrets set needs an id");
        const secrets = collectSecrets([...positionals.slice(3), ...(values.secret ?? [])], values["secret-env"] ?? [], env);
        if (!Object.keys(secrets).length) return out.usage("secrets set needs KEY=VALUE or --secret-env KEY");
        const s = await sealed(c, id, secrets, io, out, true);
        await c.setSecrets(id, s);
        return out.result({ id, node: s.node, sealed: Object.keys(secrets) }, [clean(`sealed ${Object.keys(secrets).join(", ")} to node ${s.node} for ${id}`)]);
      }
      case "ssh":
        if (!arg) return out.usage("ssh needs a workstation id");
        return await ssh(
          c, arg, positionals.slice(2),
          { proxy: !!values.proxy, user: values.user, print: !!values.print, batch: !!values.yes, api: values.api, sitesDomain: sitesDomain ?? DEFAULT_SITES_DOMAIN },
          apiKey, io, out,
        );
    }
  } catch (err) {
    return out.fail(err);
  }
  return out.usage();
}

/**
 * The body of POST /deployments from a file or stdin ("-"); --name and --label override what it says. Reading a
 * terminal waits for someone to type: only when the session is interactive.
 */
async function readBody(src: string, name: string | undefined, labels: Record<string, string> | undefined, io: Io, out: Out): Promise<CreateBody> {
  let text: string;
  if (src === "-") {
    const stdin = io.stdin ?? process.stdin;
    if (stdinIsTTY(io)) {
      if (!out.interactive) throw usageError("the spec comes from stdin, which is a terminal: pipe it in, or give a file");
      out.progress("reading the spec from the terminal; end it with Ctrl-D");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    text = Buffer.concat(chunks).toString("utf8");
  } else text = await readFile(src, "utf8");
  const where = src === "-" ? "stdin" : src;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (err) {
    throw new Error(`${where} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(`${where}: want a JSON object, the body of POST /v1/deployments ({ "name", "kind", "spec", … })`);
  const b = body as CreateBody;
  return { ...b, ...(name && { name }), ...(labels && { labels: { ...b.labels, ...labels } }) };
}

/** Long-polls GET /deployments/{id}/wait (at most 60 s a call) until it answers, or `timeoutSec` in all has been asked for. */
export async function waitFor(c: Client, id: string, target: WaitTarget, timeoutSec: number): Promise<WaitResult> {
  let left = timeoutSec;
  for (;;) {
    const t = Math.min(60, left);
    left -= t;
    const r = await c.wait(id, target, t);
    if (r.outcome !== "timeout" || left <= 0) return r;
  }
}

function waitError(r: WaitResult, target: WaitTarget, timeoutSec: number): CliError {
  const d = r.deployment;
  const details = { outcome: r.outcome, deployment: d };
  return r.outcome === "timeout"
    ? new CliError("timeout", `${d.id} is still ${d.status} after ${timeoutSec} s; check later with: cloudana wait ${d.id}`, EXIT.timeout, details)
    : new CliError("terminal", `${d.id} is ${d.status}${d.statusReason ? ` (${d.statusReason})` : ""} and will not be ${target}; see cloudana get ${d.id}`, EXIT.error, details);
}

async function deploy(
  c: Client,
  o: { dir?: string; spec?: string; name?: string; labels?: Record<string, string>; key: string; wait: boolean; timeout: number },
  out: Out,
  io: Io,
): Promise<number> {
  let body: CreateBody;
  if (o.dir) {
    const site = await readSite(o.dir);
    out.progress(`${site.files.length} files, ${(site.bytes / 1024).toFixed(0)} KB${site.skipped.length ? ` (not published: ${site.skipped.join(", ")})` : ""}`);
    body = { name: o.name ?? path.basename(path.resolve(o.dir)), kind: "static", spec: { files: site.files }, ...(o.labels && { labels: o.labels }) };
  } else body = await readBody(o.spec!, o.name, o.labels, io, out);
  try {
    const created = await c.create(body, o.key);
    out.progress(clean(`deployment ${created.id} queued, $${created.priceUsdPerHour.toFixed(4)}/h`));
    const doc = { ...created, idempotencyKey: o.key };
    if (!o.wait) return out.result(doc, out.quiet ? [created.id] : []);
    const r = await waitFor(c, created.id, "running", o.timeout);
    if (!r.reached) throw waitError(r, "running", o.timeout);
    return out.result({ ...doc, deployment: r.deployment }, [r.deployment.url ? clean(`live at ${r.deployment.url}`) : line(r.deployment)]);
  } catch (err) {
    if (err instanceof ApiError || err instanceof CliError) err.idempotencyKey = o.key;
    throw err;
  }
}

/**
 * Seal `secrets` to the node that holds deployment `id`. `wait`: while it is still queued (no node, so no key), poll
 * for up to 5 minutes. Keys outside the template's secretEnv are refused here: the API cannot see inside the payload.
 */
async function sealed(c: Client, id: string, secrets: Record<string, string>, io: Io, out: Out, wait: boolean): Promise<Sealed> {
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let got = await c.get(id);
  for (let i = 0; wait && got.deployment.status === "queued" && i < 100; i++) {
    if (i === 0) out.progress(`waiting for a node to take ${id}…`);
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
 * go to stderr only, and --json does not apply). Otherwise it looks the workstation up, then runs `ssh` with this CLI
 * as its ProxyCommand; with --json only --print is possible (an ssh session is not a JSON document).
 */
async function ssh(
  c: Client,
  target: string,
  extra: string[],
  o: { proxy: boolean; user?: string; print: boolean; batch: boolean; api?: string; sitesDomain: string },
  apiKey: string,
  io: Io,
  out: Out,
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
  if (out.json && !o.print) return out.usage("ssh opens an interactive session: with --json, use ssh <id> --print");
  const { deployment: d } = await c.get(target);
  if (d.kind !== "workstation") throw new CliError("not_a_workstation", clean(`${d.id} is a ${d.kind}, not a workstation`), EXIT.error);
  if (d.status !== "running") throw new CliError("not_running", clean(`workstation ${d.id} is ${d.status}; SSH works once it is running`), EXIT.error);
  const host = hostOf(d);
  const user = o.user ?? d.spec?.access?.ssh?.user ?? "root";
  const cli = process.argv[1] ? path.resolve(process.argv[1]) : fileURLToPath(import.meta.url);
  // The id, not %h: proxy mode then takes the host from the API, whatever sites domain this API serves.
  const proxy = proxyCommand(process.execPath, cli, o.api, d.id);
  // The destination before `extra`: ssh still parses options after it, and the rest is the remote command.
  // --yes: BatchMode, so ssh fails instead of asking for a passphrase or a host key decision.
  const args = ["-o", `ProxyCommand=${proxy}`, "-o", "ServerAliveInterval=30", ...(o.batch ? ["-o", "BatchMode=yes"] : []), `${user}@${host}`, ...extra];
  if (o.print) {
    const command = `ssh -o 'ProxyCommand=cloudana ssh --proxy %h' -o ServerAliveInterval=30 ${user}@${host}`;
    return out.result({ command }, [command]);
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

/** Run as a program (also through npm's bin link, whose path is not this file's: compare real paths). */
function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  // exitCode, not process.exit(): exiting while a handle closes trips a libuv assertion on Windows (exit 127).
  run(process.argv.slice(2), { log: console.log, error: console.error }).then((code) => {
    process.exitCode = code;
  });
}
