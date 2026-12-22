/**
 * The API calls the CLI makes, with the API's envelope ({ status: "success", ... } | { status: "error",
 * error: { code, message } }) turned into values (the data without the envelope's `status`) and thrown errors.
 * 429 and 503 are retried when the API says when (Retry-After); a request that got no answer is sent again only when
 * it is a read or carries an Idempotency-Key.
 * Several API origins fail over in order (client()).
 * shortcut: responses hand-typed for these calls, generate from GET /v1/doc when the surface grows (B-22).
 */
import { parseApiUrls } from "./config.js";
import { VERSION } from "./version.js";

export class ApiError extends Error {
  /** Set by `deploy` on a failed create: the key a retry should send again. */
  idempotencyKey?: string;
  constructor(
    readonly code: string,
    message: string,
    /** 0: no answer (the request failed on the network). */
    readonly httpStatus: number,
    /** The API's `error.details`, when it sent one. */
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface Deployment {
  id: string;
  name: string;
  kind: "static" | "container" | "workstation" | "endpoint";
  status: string;
  /** https://{id}.cloudana.run for sites and containers; null for workstations. */
  url: string | null;
  createdAt?: number;
  logs?: string;
  /** Workstations: the spec as created (`cloudana ssh` reads the SSH user from it). */
  spec?: { access?: { ssh?: { user?: string } } };
  /** The node that holds it (secrets are sealed to its key), and the template it was made from. */
  node?: string | null;
  templateId?: string | null;
  /** True while its start waits for PATCH /deployments/{id}/secrets. */
  awaitingSecrets?: boolean;
  statusReason?: string | null;
  labels?: Record<string, string>;
}

/** A payload sealed to one node (secrets.ts sealFor). */
export interface Sealed {
  sealedEnv: string;
  node: string;
}

export interface Created {
  id: string;
  priceUcldPerHour: number;
  priceUsdPerHour: number;
  deploymentStatus: string;
}

/** The body of POST /deployments (and of POST /quote): kind and spec are checked by the API. */
export interface CreateBody {
  name: string;
  kind: string;
  spec: unknown;
  templateId?: string;
  labels?: Record<string, string>;
}

export interface WaitResult {
  reached: boolean;
  outcome: "reached" | "terminal" | "timeout";
  deployment: Deployment;
}

export interface Quote {
  pricePerHourUcld: number;
  pricePerHourUsd: number;
  holdUcld: number;
  balanceUcld: number;
  capacityNow: boolean;
  spendCap: { allowed: boolean; monthlyCapUcld: number | null; monthToDateUcld: number };
  keyCap: { allowed: boolean; monthlyCapUcld: number | null; monthToDateUcld: number } | null;
}

export interface Account {
  address: string;
  balanceUcld: number;
  heldUcld: number;
  spendCap: { monthlyCapUcld: number | null; monthToDateUcld: number; monthStartedAt: number; updatedAt: number | null };
}

export interface Logs {
  id: string;
  node: string | null;
  tail: number;
  source: "node" | "last_failure";
  logs: string;
  truncated: boolean;
}

export type WaitTarget = "running" | "stopped" | "deleted";

export interface Client {
  /** idempotencyKey: sent as Idempotency-Key, so a retry of the same body creates and holds nothing twice. */
  create(body: CreateBody, idempotencyKey?: string): Promise<Created>;
  /** labels: "key=value", all must match (GET /deployments?label=…). */
  list(labels?: string[]): Promise<Deployment[]>;
  /** nodePubkey: the assigned node's key, once there is one. */
  get(id: string): Promise<{ deployment: Deployment; events: { at: number; level: string; message: string }[]; nodePubkey?: string }>;
  stop(id: string): Promise<{ deploymentStatus: string }>;
  /** A stopped workstation or machine, again on its node with its kept volume (POST /deployments/{id}/start); `sealed` replaces its secrets. */
  start(id: string, sealed?: Sealed): Promise<{ deploymentStatus: string }>;
  /** PATCH /deployments/{id}/secrets: the payload its start waits for. */
  setSecrets(id: string, sealed: Sealed): Promise<void>;
  /** GET /templates/{id}: the env keys it takes sealed (secretEnv). */
  templateSecretEnv(id: string): Promise<string[]>;
  /** GET /deployments/{id}/wait: one long-poll of at most 60 s. */
  wait(id: string, target: WaitTarget, timeoutSec: number): Promise<WaitResult>;
  logs(id: string, tail?: number): Promise<Logs>;
  /** PUT /deployments/{id}/labels: replaces them all. */
  setLabels(id: string, labels: Record<string, string>): Promise<{ labels: Record<string, string> }>;
  quote(body: CreateBody): Promise<Quote>;
  /** GET /account and GET /account/spend-cap. */
  account(): Promise<Account>;
}

export interface ClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Told before each retry (the CLI prints it as progress). */
  onRetry?: (message: string) => void;
}

/** At most this many tries per request; a Retry-After above MAX_RETRY_AFTER_SEC is not waited for. */
export const MAX_TRIES = 3;
export const MAX_RETRY_AFTER_SEC = 60;

/**
 * How long to wait before trying again, or null to give up. 429 and 503 are retried when the API says when
 * (Retry-After, seconds or an HTTP date, at most 60 s); with an Idempotency-Key, so is 409 "still in progress".
 */
export function retryDelayMs(res: Response, attempt: number, keyed: boolean, now = Date.now()): number | null {
  if (attempt >= MAX_TRIES) return null;
  if (!(res.status === 429 || res.status === 503 || (res.status === 409 && keyed))) return null;
  const header = res.headers.get("retry-after")?.trim();
  if (!header) return null;
  const sec = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - now) / 1000;
  if (!Number.isFinite(sec) || sec > MAX_RETRY_AFTER_SEC) return null;
  return Math.max(0, Math.ceil(sec * 1000));
}

/** Errors where the connection never carried the request (no DNS, refused, unreachable, TLS): safe to send elsewhere. */
const NOT_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);
export function notSent(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && NOT_SENT.has(code);
}

/**
 * `api` is one origin or several (a comma list or an array, parseApiUrls). With several, a network error or a 5xx
 * sends the request to the next origin, and the client stays on the one that answered for later calls; a 4xx is an
 * answer and is never sent elsewhere. A request the first origin may have processed (no answer, or a 5xx) moves only
 * when it is safe to repeat: a read, or a create with an Idempotency-Key. Once every origin has failed, the retries
 * above apply as they do with one origin.
 */
export function client(api: string | readonly string[], apiKey: string, opts: ClientOptions = {}): Client {
  const fetchFn = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const origins = parseApiUrls(api);
  let current = 0; // sticky: the origin that last answered
  async function call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    // One body for every try: the API matches a retried Idempotency-Key byte for byte.
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const repeatable = method === "GET" || !!idempotencyKey;
    let failedOver = 0; // origins left behind in this call
    const failOver = (): boolean => {
      if (failedOver >= origins.length - 1) return false;
      failedOver++;
      const from = origins[current];
      current = (current + 1) % origins.length;
      opts.onRetry?.(`${method} ${path}: ${from} failed; trying ${origins[current]}`);
      return true;
    };
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetchFn(`${origins[current]}/v1${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            ...(payload !== undefined && { "Content-Type": "application/json" }),
            ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
            "User-Agent": `cloudana-cli/${VERSION}`,
          },
          body: payload,
        });
      } catch (err) {
        // No answer: the request may or may not have reached the API. Only a read, or a create the API can match by
        // its Idempotency-Key, is safe to send again.
        if ((repeatable || notSent(err)) && failOver()) {
          attempt--;
          continue;
        }
        const why = err instanceof Error ? (err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message) : String(err);
        if (attempt < MAX_TRIES && repeatable) {
          opts.onRetry?.(`${method} ${path}: ${why}; retrying (${attempt}/${MAX_TRIES - 1})`);
          await sleep(1000 * attempt);
          continue;
        }
        throw new ApiError("network_error", `${method} ${path}: ${why}`, 0);
      }
      if (res.status >= 500 && repeatable && failOver()) {
        await res.text().catch(() => undefined);
        attempt--;
        continue;
      }
      const delay = retryDelayMs(res, attempt, !!idempotencyKey);
      if (delay !== null) {
        await res.text().catch(() => undefined);
        opts.onRetry?.(`${method} ${path}: HTTP ${res.status}; retrying in ${Math.round(delay / 1000)} s (${attempt}/${MAX_TRIES - 1})`);
        await sleep(delay);
        continue;
      }
      const text = await res.text();
      let json: { status?: string; error?: { code?: string; message?: string; details?: unknown } } & Record<string, unknown> = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new ApiError("bad_response", `${method} ${path}: HTTP ${res.status}, not JSON`, res.status);
      }
      if (!res.ok || json.status === "error") {
        throw new ApiError(json.error?.code ?? `http_${res.status}`, json.error?.message ?? `HTTP ${res.status}`, res.status, json.error?.details);
      }
      // The data without the envelope's own `status` ("success").
      const { status: _envelope, ...data } = json;
      return data as T;
    }
  }
  const at = (id: string) => `/deployments/${encodeURIComponent(id)}`;
  return {
    create: (body, idempotencyKey) => call<Created>("POST", "/deployments", body, idempotencyKey),
    list: async (labels = []) => {
      const q = new URLSearchParams(labels.map((l): [string, string] => ["label", l])).toString();
      return (await call<{ deployments: Deployment[] }>("GET", `/deployments${q ? `?${q}` : ""}`)).deployments;
    },
    get: (id) => call("GET", at(id)),
    stop: (id) => call("DELETE", at(id)),
    start: (id, sealed) => call("POST", `${at(id)}/start`, sealed),
    setSecrets: async (id, sealed) => {
      await call("PATCH", `${at(id)}/secrets`, sealed);
    },
    templateSecretEnv: async (id) => (await call<{ data: { secretEnv?: string[] } }>("GET", `/templates/${encodeURIComponent(id)}`)).data.secretEnv ?? [],
    wait: (id, target, timeoutSec) => call("GET", `${at(id)}/wait?for=${target}&timeout=${timeoutSec}`),
    logs: (id, tail) => call("GET", `${at(id)}/logs${tail === undefined ? "" : `?tail=${tail}`}`),
    setLabels: (id, labels) => call("PUT", `${at(id)}/labels`, { labels }),
    quote: (body) => call("POST", "/quote", body),
    account: async () => {
      const [acct, spendCap] = await Promise.all([
        call<Omit<Account, "spendCap">>("GET", "/account"),
        call<Account["spendCap"]>("GET", "/account/spend-cap"),
      ]);
      return { ...acct, spendCap };
    },
  };
}
