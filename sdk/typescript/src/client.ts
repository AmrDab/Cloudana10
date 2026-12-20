import { CloudanaError } from "./errors.js";
import { webhooks } from "./webhooks.js";
import type {
  Account,
  ChargeList,
  CreateDeploymentBody,
  CreateJobBody,
  CreatedDeployment,
  CreatedEndpointKey,
  CreatedJob,
  DeploymentDetail,
  DeploymentList,
  DeploymentLogs,
  IdempotentResult,
  JobDetail,
  Labels,
  Network,
  Quote,
  SpendCap,
  StartedDeployment,
  StoppedDeployment,
  TemplateList,
  WaitResult,
  WaitTarget,
} from "./types.js";

export const DEFAULT_BASE_URL = "https://api.cloudana.io";

export interface CloudanaOptions {
  /** A developer API key (cld_sk_…). Default: the CLOUDANA_API_KEY environment variable, where there is one. */
  apiKey?: string;
  /**
   * Default https://api.cloudana.io. Several origins (an array or a comma list) fail over in order: a network error
   * or a 5xx sends the request to the next one (when it is safe to repeat, or the connection never opened) and the
   * client stays on the origin that answered. https only; plain http just for localhost / 127.0.0.1 / [::1].
   */
  baseUrl?: string | readonly string[];
  /** Retries after the first attempt (429/503, and network errors on calls that are safe to repeat). Default 2. */
  maxRetries?: number;
  /** A Retry-After longer than this (seconds) is not waited out: the error is thrown with `retryAfter` set. Default 60. */
  maxRetryAfterSec?: number;
  /** Per attempt, in milliseconds. Default 90,000 (the server-side wait holds a request up to 60 s). */
  timeoutMs?: number;
  /** A fetch implementation. Default: the global fetch. */
  fetch?: typeof fetch;
}

export type QueryValue = string | number | boolean | undefined | Array<string | number | boolean>;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  /** Sent as Idempotency-Key. With one set, network errors are retried too. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

interface Sent<T> {
  data: T;
  status: number;
  headers: Headers;
}

/** Methods a repeat cannot double: network errors on these are retried. POSTs only with an Idempotency-Key. */
const REPEATABLE = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

/** Errors where the connection never carried the request (no DNS, refused, unreachable, TLS): safe to send elsewhere. */
const NOT_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);
function notSent(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" && NOT_SENT.has(code);
}

/** The API origins without trailing slashes: https only, plain http just for localhost (the key is in every request). */
export function parseBaseUrls(value: string | readonly string[]): string[] {
  const list = (typeof value === "string" ? value.split(",") : [...value]).map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean);
  if (!list.length) throw new TypeError("baseUrl is empty");
  for (const u of list) {
    if (!/^https:\/\/[^/]/i.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(u)) {
      throw new TypeError(`baseUrl must be https (got ${u}); plain http is allowed only for 127.0.0.1 / localhost`);
    }
  }
  return list;
}

function envApiKey(): string | undefined {
  try {
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    return p?.env?.CLOUDANA_API_KEY || undefined;
  } catch {
    return undefined; // e.g. Deno without --allow-env
  }
}

/** A random UUID v4 from getRandomValues (crypto.randomUUID needs a secure context in browsers). */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (!c?.getRandomValues) throw new Error("Web Crypto is not available: use Node ≥ 20");
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Retry-After as seconds: delta-seconds or an HTTP date. */
function parseRetryAfter(v: string | null): number | undefined {
  if (v === null) return undefined;
  if (/^\d+$/.test(v.trim())) return Number(v.trim());
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): CloudanaError {
  return new CloudanaError({ status: 0, code: "aborted", message: "The request was aborted", cause: signal.reason });
}

const backoffSec = (attempt: number) => Math.min(8, 0.5 * 2 ** attempt);

export class Cloudana {
  /** Every origin given, in failover order. */
  readonly baseUrls: readonly string[];
  readonly account: AccountResource;
  readonly network: NetworkResource;
  readonly templates: TemplatesResource;
  readonly deployments: DeploymentsResource;
  readonly jobs: JobsResource;
  /** Spend webhook signature checks; also exported as `webhooks`. */
  readonly webhooks = webhooks;

  readonly #apiKey: string | undefined;
  readonly #maxRetries: number;
  readonly #maxRetryAfterSec: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch | undefined;
  #current = 0;

  /** The origin requests go to now: the first, or the last one that answered. */
  get baseUrl(): string {
    return this.baseUrls[this.#current]!;
  }

  constructor(opts: CloudanaOptions = {}) {
    this.baseUrls = parseBaseUrls(opts.baseUrl ?? DEFAULT_BASE_URL);
    this.#apiKey = opts.apiKey ?? envApiKey();
    this.#maxRetries = opts.maxRetries ?? 2;
    this.#maxRetryAfterSec = opts.maxRetryAfterSec ?? 60;
    this.#timeoutMs = opts.timeoutMs ?? 90_000;
    this.#fetch = opts.fetch;
    this.account = new AccountResource(this);
    this.network = new NetworkResource(this);
    this.templates = new TemplatesResource(this);
    this.deployments = new DeploymentsResource(this);
    this.jobs = new JobsResource(this);
  }

  /**
   * Any API route, e.g. `request("GET", "/v1/deployments/<id>/keys")`. Returns the JSON answer without the envelope's
   * `status: "success"`; throws CloudanaError on anything else.
   */
  async request<T = Record<string, unknown>>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    return (await this.send<T>(method, path, body, opts)).data;
  }

  /** @internal The request with its status and headers. */
  async send<T>(method: string, path: string, body: unknown, opts: RequestOptions = {}): Promise<Sent<T>> {
    method = method.toUpperCase();
    if (!path.startsWith("/")) throw new TypeError(`path must start with "/" (e.g. "/v1/account"), got ${JSON.stringify(path)}`);
    const rest = path + queryString(opts.query);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    if (opts.idempotencyKey !== undefined) headers["Idempotency-Key"] = opts.idempotencyKey;
    // One serialisation for every attempt: an idempotent replay needs the same bytes.
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const repeatable = REPEATABLE.has(method) || opts.idempotencyKey !== undefined;
    const tag = (e: CloudanaError) => {
      if (opts.idempotencyKey !== undefined) e.idempotencyKey = opts.idempotencyKey;
      return e;
    };

    let failedOver = 0; // origins left behind in this request
    const failOver = (): boolean => {
      if (failedOver >= this.baseUrls.length - 1) return false;
      failedOver++;
      this.#current = (this.#current + 1) % this.baseUrls.length;
      return true;
    };

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetchOnce(this.baseUrl + rest, { method, headers, body: payload }, opts.signal);
      } catch (err) {
        if (err instanceof CloudanaError && err.code === "aborted") throw tag(err);
        if ((repeatable || notSent(err)) && failOver()) {
          attempt--;
          continue;
        }
        const e = err instanceof CloudanaError ? err : new CloudanaError({ status: 0, code: "network_error", message: `Request failed: ${String((err as Error)?.message ?? err)}`, cause: err });
        if (repeatable && attempt < this.#maxRetries) {
          await sleep(backoffSec(attempt) * 1000, opts.signal);
          continue;
        }
        throw tag(e);
      }

      // The API never redirects, and a followed redirect could carry the key to another host: fetch runs with
      // redirect "manual" and any 3xx (or a browser's opaque redirect, status 0) is refused here.
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        const location = res.headers.get("Location");
        throw tag(
          new CloudanaError({
            status: res.status,
            code: "unexpected_redirect",
            message: `The API answered ${res.status || "a redirect"}${location ? ` (redirect to ${location})` : ""}; redirects are not followed`,
            requestId: res.headers.get("X-Request-Id") ?? undefined,
          }),
        );
      }

      const text = await res.text();
      let json: unknown;
      try {
        json = text === "" ? {} : JSON.parse(text);
      } catch {
        json = undefined;
      }
      const requestId = res.headers.get("X-Request-Id") ?? undefined;

      if (res.ok) {
        if (json === undefined || typeof json !== "object" || json === null) {
          throw tag(new CloudanaError({ status: res.status, code: "invalid_response", message: `Expected JSON, got: ${text.slice(0, 200)}`, requestId }));
        }
        const { status, ...rest } = json as Record<string, unknown>;
        const data = (status === "success" ? rest : json) as T;
        return { data, status: res.status, headers: res.headers };
      }

      if (res.status >= 500 && repeatable && failOver()) {
        attempt--;
        continue;
      }
      const e = toError(res, json, text, requestId);
      const retryable =
        res.status === 429 ||
        (res.status === 503 && (e.retryAfter !== undefined || repeatable)) ||
        (res.status === 409 && opts.idempotencyKey !== undefined && e.retryAfter !== undefined) || // the same key still in flight
        (repeatable && (res.status === 500 || res.status === 502 || res.status === 504));
      if (retryable && attempt < this.#maxRetries) {
        const waitSec = e.retryAfter ?? backoffSec(attempt);
        if (waitSec <= this.#maxRetryAfterSec) {
          await sleep(waitSec * 1000, opts.signal);
          continue;
        }
      }
      throw tag(e);
    }
  }

  async #fetchOnce(url: string, init: { method: string; headers: Record<string, string>; body?: string }, signal?: AbortSignal): Promise<Response> {
    if (signal?.aborted) throw abortError(signal);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const f = this.#fetch ?? globalThis.fetch;
    try {
      return await f(url, { ...init, redirect: "manual", signal: controller.signal });
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      if (timedOut) throw new CloudanaError({ status: 0, code: "timeout", message: `No answer within ${this.#timeoutMs} ms`, cause: err });
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function queryString(query?: Record<string, QueryValue>): string {
  if (!query) return "";
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) q.append(k, String(item));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

function toError(res: Response, json: unknown, text: string, requestId?: string): CloudanaError {
  const err = (json as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
  const details = err?.details;
  const retryAfter =
    parseRetryAfter(res.headers.get("Retry-After")) ??
    (typeof (details as { retryAfterSec?: unknown } | undefined)?.retryAfterSec === "number" ? (details as { retryAfterSec: number }).retryAfterSec : undefined);
  return new CloudanaError({
    status: res.status,
    code: typeof err?.code === "string" ? err.code : `http_${res.status}`,
    message: typeof err?.message === "string" ? err.message : `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
    details,
    retryAfter,
    requestId,
  });
}

const enc = encodeURIComponent;

class Resource {
  constructor(protected readonly c: Cloudana) {}
}

class AccountResource extends Resource {
  /** Spendable and held credits (needs the `read` scope). */
  get(opts?: RequestOptions): Promise<Account> {
    return this.c.request("GET", "/v1/account", undefined, opts);
  }

  /** The account's monthly hosting cap and month-to-date spend (needs `read`). A key can read it, never change it. */
  spendCap(opts?: RequestOptions): Promise<SpendCap> {
    return this.c.request("GET", "/v1/account/spend-cap", undefined, opts);
  }

  /** What the account was charged, newest first: hosting bills and job fees (needs `read`). `limit` ≤ 200, default 50. */
  charges(params: { limit?: number; offset?: number } = {}, opts: RequestOptions = {}): Promise<ChargeList> {
    return this.c.request("GET", "/v1/account/charges", undefined, { ...opts, query: { ...opts.query, limit: params.limit, offset: params.offset } });
  }
}

class NetworkResource extends Resource {
  /** Public: nodes, regions, the price table and the job quote. */
  get(opts?: RequestOptions): Promise<Network> {
    return this.c.request("GET", "/v1/network", undefined, opts);
  }
}

class TemplatesResource extends Resource {
  /** Public: curated templates grouped by category. */
  list(opts?: RequestOptions): Promise<TemplateList> {
    return this.c.request("GET", "/v1/templates", undefined, opts);
  }
}

class DeploymentsResource extends Resource {
  /** Price and check a create body without holding anything (needs `read`). */
  quote(body: CreateDeploymentBody, opts?: RequestOptions): Promise<Quote> {
    return this.c.request("POST", "/v1/quote", body, opts);
  }

  /**
   * Create a deployment (needs `deployments`). Holds the first hour. Always sends an Idempotency-Key (a new UUID unless
   * you pass one) and returns it: call again with the same key and body to retry without paying twice. A thrown
   * CloudanaError carries it as `idempotencyKey` too.
   */
  async create(body: CreateDeploymentBody, opts: RequestOptions = {}): Promise<CreatedDeployment & IdempotentResult> {
    const idempotencyKey = opts.idempotencyKey ?? newIdempotencyKey();
    const r = await this.c.send<CreatedDeployment>("POST", "/v1/deployments", body, { ...opts, idempotencyKey });
    return { ...r.data, idempotencyKey, idempotentReplayed: r.headers.get("Idempotent-Replayed") === "true" };
  }

  /** One deployment with its newest 50 events. */
  get(id: string, opts?: RequestOptions): Promise<DeploymentDetail> {
    return this.c.request("GET", `/v1/deployments/${enc(id)}`, undefined, opts);
  }

  /** Your newest 100 deployments; with `labels`, only those carrying all of them. */
  list(params: { labels?: Record<string, string> } = {}, opts: RequestOptions = {}): Promise<DeploymentList> {
    const label = Object.entries(params.labels ?? {}).map(([k, v]) => `${k}=${v}`);
    return this.c.request("GET", "/v1/deployments", undefined, { ...opts, query: { ...opts.query, label } });
  }

  /**
   * Wait until the deployment reaches `for` (default "running"), ends in a state that will not reach it (outcome
   * "terminal"), or `timeoutSec` passes (default 300; outcome "timeout"). Calls the server-side wait (≤ 60 s each)
   * in a loop.
   */
  async wait(id: string, params: { for?: WaitTarget; timeoutSec?: number } = {}, opts: RequestOptions = {}): Promise<WaitResult> {
    const deadline = Date.now() + (params.timeoutSec ?? 300) * 1000;
    for (;;) {
      const timeout = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)));
      const r = await this.c.request<WaitResult>("GET", `/v1/deployments/${enc(id)}/wait`, undefined, {
        ...opts,
        query: { ...opts.query, for: params.for ?? "running", timeout },
      });
      if (r.outcome !== "timeout" || Date.now() >= deadline) return r;
    }
  }

  /** The last log lines, read live from the node (1–1,000; default 200). Not for static sites. */
  logs(id: string, params: { tail?: number } = {}, opts: RequestOptions = {}): Promise<DeploymentLogs> {
    return this.c.request("GET", `/v1/deployments/${enc(id)}/logs`, undefined, { ...opts, query: { ...opts.query, tail: params.tail } });
  }

  /** Stop now: billing ends. `purge` also deletes a kept volume. */
  stop(id: string, params: { purge?: boolean } = {}, opts: RequestOptions = {}): Promise<StoppedDeployment> {
    return this.c.request("DELETE", `/v1/deployments/${enc(id)}`, undefined, { ...opts, query: { ...opts.query, purge: params.purge ? "1" : undefined } });
  }

  /** Start a stopped deployment again; holds the first hour. Sends an Idempotency-Key like create. */
  async start(id: string, opts: RequestOptions = {}): Promise<StartedDeployment & IdempotentResult> {
    const idempotencyKey = opts.idempotencyKey ?? newIdempotencyKey();
    const r = await this.c.send<StartedDeployment>("POST", `/v1/deployments/${enc(id)}/start`, undefined, { ...opts, idempotencyKey });
    return { ...r.data, idempotencyKey, idempotentReplayed: r.headers.get("Idempotent-Replayed") === "true" };
  }

  /** Replace all labels ({} removes them). */
  setLabels(id: string, labels: Record<string, string>, opts?: RequestOptions): Promise<Labels> {
    return this.c.request("PUT", `/v1/deployments/${enc(id)}/labels`, { labels }, opts);
  }

  /** A visitor key for an endpoint with auth "key"; `key.key` is shown once. */
  createEndpointKey(id: string, name: string, opts?: RequestOptions): Promise<CreatedEndpointKey> {
    return this.c.request("POST", `/v1/deployments/${enc(id)}/keys`, { name }, opts);
  }
}

class JobsResource extends Resource {
  /** Queue a compute job (needs `jobs`). Holds its price. Sends an Idempotency-Key like deployments.create. */
  async create(body: CreateJobBody, opts: RequestOptions = {}): Promise<CreatedJob & IdempotentResult> {
    const idempotencyKey = opts.idempotencyKey ?? newIdempotencyKey();
    const r = await this.c.send<CreatedJob>("POST", "/v1/jobs", body, { ...opts, idempotencyKey });
    return { ...r.data, idempotencyKey, idempotentReplayed: r.headers.get("Idempotent-Replayed") === "true" };
  }

  /** One job; `result` once it is done. */
  get(id: string, opts?: RequestOptions): Promise<JobDetail> {
    return this.c.request("GET", `/v1/jobs/${enc(id)}`, undefined, opts);
  }

  /** Withdraw a job no node has started yet (needs `jobs`): it fails and its hold is released. Safe to repeat; 409 once a node has it. */
  cancel(id: string, opts?: RequestOptions): Promise<JobDetail> {
    return this.c.request("POST", `/v1/jobs/${enc(id)}/cancel`, undefined, opts);
  }
}
