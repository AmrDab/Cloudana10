/** For agents and scripts: --json, exit codes, retries with Retry-After, Idempotency-Key reuse, wait looping, spec deploys. */
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { run, exitCode, errorDoc, parseLabels, CliError, EXIT } from "../src/cli.js";
import { ApiError, client, retryDelayMs } from "../src/api.js";

// Generated at runtime: no secret-looking literal in the source.
const KEY = "cld_sk_" + randomBytes(20).toString("hex");
const API = "https://api.test";
const ID = "6f1c2a3e-1111-4222-8333-444455556666";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A scripted fetch: `route` answers each call (an Error is thrown as a network failure); every call is recorded. */
function fakeFetch(route: (c: Call, n: number) => Reply) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? "GET", url: String(input), headers: { ...(init?.headers as Record<string, string>) }, body: init?.body as string | undefined };
    calls.push(c);
    const r = route(c, calls.length);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200, headers: { "Content-Type": "application/json", ...r.headers } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const ok = (data: Record<string, unknown>) => ({ body: { status: "success", ...data } });
const err = (status: number, code: string, message: string, headers?: Record<string, string>) => ({ status, body: { status: "error", error: { code, message } }, headers });
const dep = (status: string, extra: Record<string, unknown> = {}) => ({ id: ID, name: "web", kind: "container", status, url: `https://${ID}.cloudana.run`, labels: {}, ...extra });

function harness(route: (c: Call, n: number) => Reply, opts: { env?: Record<string, string>; stdin?: Readable } = {}) {
  const out: string[] = [];
  const errs: string[] = [];
  const slept: number[] = [];
  const f = fakeFetch(route);
  const io = {
    log: (l: string) => out.push(l),
    error: (l: string) => errs.push(l),
    sleep: async (ms: number) => void slept.push(ms),
    fetch: f.fn,
    env: { CLOUDANA_API: API, CLOUDANA_API_KEY: KEY, ...opts.env },
    stdin: opts.stdin ?? Readable.from([]),
  };
  return { io, out, errs, slept, calls: f.calls, doc: () => (expect(out).toHaveLength(1), JSON.parse(out[0])) };
}

const tty = () => Object.assign(Readable.from([]), { isTTY: true });

describe("flags", () => {
  it("--json anywhere on the line, CLOUDANA_JSON=1, --help, and an unknown flag as a usage error in the mode asked for", async () => {
    const list = () => ok({ deployments: [dep("running")] });
    let t = harness(list);
    expect(await run(["list", "--json"], t.io)).toBe(0);
    expect(t.doc()).toEqual({ deployments: [dep("running")] });

    t = harness(list, { env: { CLOUDANA_JSON: "1" } });
    expect(await run(["list"], t.io)).toBe(0);
    expect(t.doc().deployments[0].id).toBe(ID);

    t = harness(list);
    expect(await run(["--help"], t.io)).toBe(0);
    expect(t.out[0]).toMatch(/^usage: cloudana/);

    t = harness(list);
    expect(await run(["list", "--json", "--bogus"], t.io)).toBe(EXIT.usage);
    expect(t.doc().error.code).toBe("usage");
    expect(t.calls).toHaveLength(0);

    t = harness(list);
    expect(await run(["wait", ID, "--timeout", "soon", "--json"], t.io)).toBe(EXIT.usage);
    expect(t.doc().error).toEqual({ code: "usage", message: '--timeout wants a whole number ≥ 1, not "soon"' });
    expect(await run(["wait", ID, "--for", "gone", "--json"], t.io)).toBe(EXIT.usage);
    expect(await run(["frobnicate", "--json"], t.io)).toBe(EXIT.usage);
  });

  it("parseLabels: key=value pairs, = allowed in the value, a pair without = refused", () => {
    expect(parseLabels([])).toBeUndefined();
    expect(parseLabels(["env=prod", "note=a=b", "empty="])).toEqual({ env: "prod", note: "a=b", empty: "" });
    expect(() => parseLabels(["env"])).toThrow(/want key=value/);
    expect(() => parseLabels(["=x"])).toThrow(/want key=value/);
  });
});

describe("--json output", () => {
  it("one document of the API's data on stdout (no envelope status); errors as { error } with the HTTP status", async () => {
    const t = harness((c) =>
      c.url.endsWith("/v1/account")
        ? ok({ address: "0xabc", balanceUcld: 9_850_000, heldUcld: 150_000 })
        : c.url.endsWith("/v1/account/spend-cap")
          ? ok({ monthlyCapUcld: null, monthToDateUcld: 42, monthStartedAt: 1, updatedAt: null })
          : err(404, "not_found", "deployment not found"),
    );
    expect(await run(["account", "--json"], t.io)).toBe(0);
    expect(t.doc()).toEqual({ address: "0xabc", balanceUcld: 9_850_000, heldUcld: 150_000, spendCap: { monthlyCapUcld: null, monthToDateUcld: 42, monthStartedAt: 1, updatedAt: null } });
    t.out.length = 0;
    expect(await run(["get", "nope", "--json"], t.io)).toBe(EXIT.notFound);
    expect(t.doc()).toEqual({ error: { code: "not_found", message: "deployment not found", status: 404 } });
    expect(t.errs).toEqual([]);
  });

  it("a missing key is exit 3 with code no_api_key", async () => {
    const t = harness(() => ok({}), { env: { CLOUDANA_API_KEY: "", CLOUDANA_HOME: path.join(tmpdir(), "no-such-home-" + Date.now()) } });
    expect(await run(["account", "--json"], t.io)).toBe(EXIT.auth);
    expect(t.doc().error.code).toBe("no_api_key");
  });

  it("deploy of a folder: progress goes to stderr, stdout is only the result with the Idempotency-Key it sent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cloudana-agent-"));
    await writeFile(path.join(dir, "index.html"), "<h1>hi</h1>");
    const t = harness((c) =>
      c.method === "POST"
        ? { status: 201, body: { status: "success", id: ID, priceUcldPerHour: 50, priceUsdPerHour: 0.000005, usdPerCld: 0.1, deploymentStatus: "queued" } }
        : ok({ reached: true, outcome: "reached", deployment: dep("running", { kind: "static" }) }),
    );
    expect(await run(["deploy", dir, "--json", "--label", "env=ci"], t.io)).toBe(0);
    const d = t.doc();
    expect(d).toMatchObject({ id: ID, deploymentStatus: "queued", deployment: { status: "running" } });
    expect(d.idempotencyKey).toBe(t.calls[0].headers["Idempotency-Key"]);
    expect(JSON.parse(t.calls[0].body!).labels).toEqual({ env: "ci" });
    expect(t.errs.join("\n")).toMatch(/1 files[\s\S]*queued/);
    // --quiet: no progress at all.
    const q = harness(() => ({ status: 201, body: { status: "success", id: ID, priceUcldPerHour: 50, priceUsdPerHour: 0.000005, deploymentStatus: "queued" } }));
    expect(await run(["deploy", dir, "--json", "--quiet", "--no-wait"], q.io)).toBe(0);
    expect(q.errs).toEqual([]);
    expect(q.doc().id).toBe(ID);
  });
});

describe("exit codes", () => {
  it("map the API's status: 401/403 → 3, 404 → 4, 422 → 5, 429 → 6, anything else → 1; the CLI's own errors carry theirs", () => {
    const api = (s: number) => exitCode(new ApiError("x", "y", s));
    expect([api(401), api(403), api(404), api(422), api(429), api(400), api(409), api(500), api(0)]).toEqual([3, 3, 4, 5, 6, 1, 1, 1, 1]);
    expect(exitCode(new CliError("timeout", "t", EXIT.timeout))).toBe(7);
    expect(exitCode(new Error("folder"))).toBe(1);
    expect(errorDoc(new ApiError("network_error", "no route", 0))).toEqual({ error: { code: "network_error", message: "no route" } });
  });

  it("a 422 from the create (credits or cap) is exit 5, and the error names the key to retry with", async () => {
    const t = harness(() => err(422, "unprocessable", "Insufficient credits: the first hour costs 55500 µCLD"));
    const spec = await specFile({ name: "web", kind: "container", spec: { image: "nginx:alpine" } });
    expect(await run(["deploy", "--spec", spec, "--json", "--idempotency-key", "retry-me-1"], t.io)).toBe(EXIT.credits);
    expect(t.doc()).toEqual({ error: { code: "unprocessable", message: "Insufficient credits: the first hour costs 55500 µCLD", status: 422, idempotencyKey: "retry-me-1" } });
  });
});

describe("retries", () => {
  it("429 waits Retry-After and tries again, at most 3 tries in all; then exit 6", async () => {
    const t = harness((_c, n) => (n < 3 ? err(429, "rate_limited", "Too many requests", { "Retry-After": "2" }) : ok({ deployments: [] })));
    expect(await run(["list", "--json"], t.io)).toBe(0);
    expect(t.slept).toEqual([2000, 2000]);
    expect(t.errs.join("\n")).toMatch(/HTTP 429; retrying in 2 s/);

    const always = harness(() => err(429, "rate_limited", "Too many requests", { "Retry-After": "1" }));
    expect(await run(["list", "--json"], always.io)).toBe(EXIT.rateLimited);
    expect(always.calls).toHaveLength(3);
    expect(always.doc().error.status).toBe(429);
  });

  it("503 is retried only when the API says when; a Retry-After above 60 s is not waited for", async () => {
    const noHeader = harness(() => err(503, "not_configured", "off"));
    expect(await run(["list", "--json"], noHeader.io)).toBe(1);
    expect(noHeader.calls).toHaveLength(1);

    const withHeader = harness((_c, n) => (n === 1 ? err(503, "service_unavailable", "briefly", { "Retry-After": "5" }) : ok({ deployments: [] })));
    expect(await run(["list", "--json"], withHeader.io)).toBe(0);
    expect(withHeader.slept).toEqual([5000]);

    const tooLong = harness(() => err(429, "rate_limited", "Too many requests", { "Retry-After": "3600" }));
    expect(await run(["list", "--json"], tooLong.io)).toBe(EXIT.rateLimited);
    expect(tooLong.calls).toHaveLength(1);
  });

  it("retryDelayMs reads seconds and HTTP dates", () => {
    const res = (status: number, ra?: string) => new Response("", { status, headers: ra ? { "Retry-After": ra } : {} });
    expect(retryDelayMs(res(429, "3"), 1, false)).toBe(3000);
    expect(retryDelayMs(res(429, new Date(10_000).toUTCString()), 1, false, 4_000)).toBe(6000);
    expect(retryDelayMs(res(429, "3"), 3, false)).toBeNull(); // the third try was the last
    expect(retryDelayMs(res(409, "1"), 1, false)).toBeNull(); // 409 only with an Idempotency-Key
    expect(retryDelayMs(res(409, "1"), 1, true)).toBe(1000);
    expect(retryDelayMs(res(500, "1"), 1, true)).toBeNull();
  });

  it("a network failure: reads and keyed creates are sent again, other writes are not", async () => {
    const get = harness((_c, n) => (n === 1 ? new TypeError("fetch failed") : ok({ deployments: [] })));
    expect(await run(["list", "--json"], get.io)).toBe(0);
    expect(get.calls).toHaveLength(2);

    const stop = harness(() => new TypeError("fetch failed"));
    expect(await run(["stop", ID, "--json"], stop.io)).toBe(1);
    expect(stop.calls).toHaveLength(1);
    expect(stop.doc().error.code).toBe("network_error");

    // Without a key the client never resends a POST.
    const f = fakeFetch(() => new TypeError("fetch failed"));
    await expect(client(API, KEY, { fetch: f.fn, sleep: async () => undefined }).create({ name: "w", kind: "container", spec: {} })).rejects.toThrow(/fetch failed/);
    expect(f.calls).toHaveLength(1);
  });

  it("a keyed create is resent with the same Idempotency-Key and the same body bytes (network failure, then 409 in progress)", async () => {
    const t = harness((c, n) => {
      if (c.method !== "POST") return ok({});
      if (n === 1) return new TypeError("socket hang up");
      if (n === 2) return err(409, "conflict", "A request with this Idempotency-Key is still in progress; retry shortly", { "Retry-After": "1" });
      return { status: 201, body: { status: "success", id: ID, priceUcldPerHour: 55500, priceUsdPerHour: 0.00555, usdPerCld: 0.1, deploymentStatus: "queued" }, headers: { "Idempotent-Replayed": "true" } };
    });
    const spec = await specFile({ name: "web", kind: "container", spec: { image: "nginx:alpine", ports: [{ container: 80 }] } });
    expect(await run(["deploy", "--spec", spec, "--no-wait", "--json"], t.io)).toBe(0);
    const posts = t.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(3);
    const keys = new Set(posts.map((p) => p.headers["Idempotency-Key"]));
    expect(keys.size).toBe(1);
    expect(new Set(posts.map((p) => p.body)).size).toBe(1);
    expect(t.doc()).toMatchObject({ id: ID, idempotencyKey: [...keys][0] });
  });
});

describe("wait", () => {
  const waitRoute = (outcomes: string[]) => (c: Call, n: number) => {
    const outcome = outcomes[Math.min(n, outcomes.length) - 1];
    const status = outcome === "reached" ? "running" : outcome === "terminal" ? "failed" : "queued";
    return ok({ reached: outcome === "reached", outcome, deployment: dep(status, outcome === "terminal" ? { statusReason: "image pull failed" } : {}) });
  };

  it("loops the 60 s server wait up to --timeout (60 + 60 + 30), then exit 7 with the last answer in details", async () => {
    const t = harness(waitRoute(["timeout"]));
    expect(await run(["wait", ID, "--timeout", "150", "--json"], t.io)).toBe(EXIT.timeout);
    expect(t.calls.map((c) => new URL(c.url).search)).toEqual(["?for=running&timeout=60", "?for=running&timeout=60", "?for=running&timeout=30"]);
    const d = t.doc();
    expect(d.error).toMatchObject({ code: "timeout", details: { outcome: "timeout", deployment: { id: ID, status: "queued" } } });
  });

  it("stops as soon as it is reached (exit 0, the API's answer) or has ended (exit 1, terminal)", async () => {
    const t = harness(waitRoute(["timeout", "reached"]));
    expect(await run(["wait", ID, "--for", "running", "--timeout", "600", "--json"], t.io)).toBe(0);
    expect(t.calls).toHaveLength(2);
    expect(t.doc()).toMatchObject({ reached: true, outcome: "reached", deployment: { status: "running" } });

    const failed = harness(waitRoute(["terminal"]));
    expect(await run(["wait", ID, "--json"], failed.io)).toBe(1);
    expect(failed.doc().error).toMatchObject({ code: "terminal", message: expect.stringMatching(/failed \(image pull failed\)/) });

    const stopped = harness(waitRoute(["reached"]));
    expect(await run(["wait", ID, "--for", "deleted", "--timeout", "5"], stopped.io)).toBe(0);
    expect(new URL(stopped.calls[0].url).search).toBe("?for=deleted&timeout=5");
  });
});

async function specFile(body: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cloudana-spec-"));
  const file = path.join(dir, "spec.json");
  await writeFile(file, JSON.stringify(body));
  return file;
}

describe("spec deploys, quote, list --label, labels, logs", () => {
  const created = { status: 201, body: { status: "success", id: ID, priceUcldPerHour: 55500, priceUsdPerHour: 0.00555, usdPerCld: 0.1, deploymentStatus: "queued" } };

  it("deploy --spec - reads stdin; --name and --label override it; a given --idempotency-key is sent and returned", async () => {
    const spec = { name: "from-file", kind: "container", spec: { image: "nginx:alpine" }, labels: { team: "ml" } };
    const t = harness((c) => (c.method === "POST" ? created : ok({ reached: true, outcome: "reached", deployment: dep("running") })), { stdin: Readable.from([JSON.stringify(spec)]) });
    expect(await run(["deploy", "--spec", "-", "--name", "web", "--label", "env=prod", "--idempotency-key", "agent-run-7", "--json"], t.io)).toBe(0);
    expect(JSON.parse(t.calls[0].body!)).toEqual({ name: "web", kind: "container", spec: { image: "nginx:alpine" }, labels: { team: "ml", env: "prod" } });
    expect(t.calls[0].headers["Idempotency-Key"]).toBe("agent-run-7");
    expect(t.calls[1].url).toBe(`${API}/v1/deployments/${ID}/wait?for=running&timeout=60`);
    expect(t.doc()).toMatchObject({ id: ID, idempotencyKey: "agent-run-7", deployment: { status: "running", url: `https://${ID}.cloudana.run` } });
  });

  it("never waits on a terminal in --json or --yes mode: stdin that is a TTY is a usage error", async () => {
    for (const flag of ["--json", "--yes"]) {
      const t = harness(() => created, { stdin: tty() });
      expect(await run(["deploy", "--spec", "-", flag], t.io), flag).toBe(EXIT.usage);
      expect(t.calls).toHaveLength(0);
    }
  });

  it("deploy refuses a folder and --spec together, and a spec that is not a JSON object", async () => {
    const t = harness(() => created);
    expect(await run(["deploy", "dir", "--spec", "x.json", "--json"], t.io)).toBe(EXIT.usage);
    const bad = harness(() => created, { stdin: Readable.from(["[1,2]"]) });
    expect(await run(["deploy", "--spec", "-", "--json"], bad.io)).toBe(1);
    expect(bad.doc().error.message).toMatch(/want a JSON object/);
  });

  it("quote posts the same body to /v1/quote and prints the API's answer", async () => {
    const quote = { pricePerHourUcld: 55500, pricePerHourUsd: 0.00555, holdUcld: 55500, balanceUcld: 9_000_000, capacityNow: true, spendCap: { allowed: true, monthlyCapUcld: null, monthToDateUcld: 0 }, keyCap: null };
    const t = harness(() => ok(quote));
    const file = await specFile({ name: "web", kind: "container", spec: { image: "nginx:alpine" } });
    expect(await run(["quote", file, "--json"], t.io)).toBe(0);
    expect(t.calls[0]).toMatchObject({ method: "POST", url: `${API}/v1/quote` });
    expect(t.calls[0].headers["Idempotency-Key"]).toBeUndefined();
    expect(t.doc()).toEqual(quote);
    const human = harness(() => ok(quote));
    expect(await run(["quote", file], human.io)).toBe(0);
    expect(human.out[0]).toMatch(/^\$0\.00555\/h \(55500 µCLD\/h\); the create holds 0\.0555 CLD now; balance 9 CLD$/);
  });

  it("list --label filters with repeated label=k=v; labels shows, replaces and clears them", async () => {
    const t = harness((c) => (c.method === "PUT" ? ok({ labels: JSON.parse(c.body!).labels }) : c.url.includes("?label") ? ok({ deployments: [] }) : ok({ deployment: dep("running", { labels: { env: "prod" } }), events: [] })));
    expect(await run(["list", "--label", "env=prod", "--label", "team=ml"], t.io)).toBe(0);
    expect(t.calls[0].url).toBe(`${API}/v1/deployments?label=env%3Dprod&label=team%3Dml`);
    expect(t.out).toEqual(["no deployments"]);
    expect(await run(["labels", ID], t.io)).toBe(0);
    expect(t.out.at(-1)).toBe("env=prod");
    expect(await run(["labels", ID, "env=staging", "tier=web"], t.io)).toBe(0);
    expect(t.calls.at(-1)).toMatchObject({ method: "PUT", url: `${API}/v1/deployments/${ID}/labels`, body: JSON.stringify({ labels: { env: "staging", tier: "web" } }) });
    expect(await run(["labels", ID, "--clear", "--json"], t.io)).toBe(0);
    expect(t.calls.at(-1)!.body).toBe(JSON.stringify({ labels: {} }));
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ labels: {} });
  });

  it("logs --tail asks for that many lines; the text is printed as is, or the API's answer with --json", async () => {
    const answer = { id: ID, node: "0xn", tail: 2, source: "node", logs: "a\nb\n", truncated: false };
    const t = harness(() => ok(answer));
    expect(await run(["logs", ID, "--tail", "2"], t.io)).toBe(0);
    expect(t.calls[0].url).toBe(`${API}/v1/deployments/${ID}/logs?tail=2`);
    expect(t.out).toEqual(["a\nb"]);
    t.out.length = 0;
    expect(await run(["logs", ID, "--json"], t.io)).toBe(0);
    expect(t.calls[1].url).toBe(`${API}/v1/deployments/${ID}/logs`);
    expect(t.doc()).toEqual(answer);
  });

  it("ssh with --json only prints the command; --yes adds BatchMode so ssh never asks", async () => {
    const ws = ok({ deployment: { id: ID, name: "box", kind: "workstation", status: "running", url: `https://${ID}.cloudana.run` }, events: [] });
    const t = harness(() => ws);
    expect(await run(["ssh", ID, "--json"], t.io)).toBe(EXIT.usage);
    expect(await run(["ssh", ID, "--print", "--json"], t.io)).toBe(0);
    expect(JSON.parse(t.out.at(-1)!).command).toMatch(/^ssh -o 'ProxyCommand=cloudana ssh --proxy %h'/);
    let args: string[] = [];
    expect(await run(["ssh", ID, "--yes"], { ...t.io, runSsh: async (a: string[]) => ((args = a), 0) })).toBe(0);
    expect(args).toContain("BatchMode=yes");
  });
});

describe("several API origins (CLOUDANA_API comma list)", () => {
  const A = "https://api-a.test";
  const B = "https://api-b.test";
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

  it("a network error or a 5xx moves to the next origin, and later calls stay there", async () => {
    const t = harness((c) => (c.url.startsWith(A) ? refused() : ok({ deployments: [] })), { env: { CLOUDANA_API: `${A}, ${B}/` } });
    expect(await run(["list", "--json"], t.io)).toBe(0);
    expect(t.calls.map((c) => c.url)).toEqual([`${A}/v1/deployments`, `${B}/v1/deployments`]);
    expect(t.slept).toEqual([]);

    const f = fakeFetch((c, n) => (n === 1 ? err(502, "bad_gateway", "upstream down") : c.url.startsWith(B) ? ok({ deployments: [] }) : err(500, "x", "x")));
    const c = client([A, B], KEY, { fetch: f.fn, sleep: async () => undefined });
    await c.list();
    await c.list();
    expect(f.calls.map((x) => x.url)).toEqual([`${A}/v1/deployments`, `${B}/v1/deployments`, `${B}/v1/deployments`]);
  });

  it("a 4xx is an answer: never sent to another origin", async () => {
    const t = harness(() => err(404, "not_found", "no such deployment"), { env: { CLOUDANA_API: `${A},${B}` } });
    expect(await run(["get", ID, "--json"], t.io)).toBe(4);
    expect(t.calls).toHaveLength(1);
  });

  it("a write the first origin may have processed is not resent elsewhere; one that never left is", async () => {
    const hung = fakeFetch(() => new TypeError("socket hang up"));
    await expect(client(`${A},${B}`, KEY, { fetch: hung.fn, sleep: async () => undefined }).stop(ID)).rejects.toThrow(/socket hang up/);
    expect(hung.calls).toHaveLength(1);

    const fiveHundred = fakeFetch(() => err(500, "internal", "boom"));
    await expect(client(`${A},${B}`, KEY, { fetch: fiveHundred.fn }).stop(ID)).rejects.toThrow(/boom/);
    expect(fiveHundred.calls).toHaveLength(1);

    const never = fakeFetch((c) => (c.url.startsWith(A) ? refused() : ok({ deploymentStatus: "stopping" })));
    expect(await client(`${A},${B}`, KEY, { fetch: never.fn }).stop(ID)).toEqual({ deploymentStatus: "stopping" });
    expect(never.calls.map((x) => x.url)).toEqual([`${A}/v1/deployments/${ID}`, `${B}/v1/deployments/${ID}`]);
  });

  it("when every origin fails, the usual retries run and the last error is thrown", async () => {
    const t = harness(() => refused(), { env: { CLOUDANA_API: `${A},${B}` } });
    expect(await run(["list", "--json"], t.io)).toBe(1);
    // A, B, then the two retries on B
    expect(t.calls.map((c) => c.url.slice(0, A.length))).toEqual([A, B, B, B]);
    expect(t.doc().error.code).toBe("network_error");
  });

  it("https only, plain http just for localhost (the key is in every request)", async () => {
    const { parseApiUrls } = await import("../src/config.js");
    expect(parseApiUrls(" https://a.test/ ,http://127.0.0.1:7002,, http://localhost")).toEqual(["https://a.test", "http://127.0.0.1:7002", "http://localhost"]);
    expect(() => parseApiUrls("https://a.test,http://b.test")).toThrow(/must be https/);
    expect(() => parseApiUrls(" , ")).toThrow(/no API URL/);
    const t = harness(() => ok({}), { env: { CLOUDANA_API: "http://api.example.com" } });
    expect(await run(["list", "--json"], t.io)).toBe(1);
    expect(t.calls).toHaveLength(0);
  });
});
