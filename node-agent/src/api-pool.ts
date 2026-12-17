/**
 * API failover (README "API and relay failover"). CLOUDANA_API / --api take an ordered, comma-separated list of base
 * URLs. Requests go to the current one; a network error, a timeout or a 5xx moves on to the next, and the agent sticks
 * with whichever answered. A 4xx is an answer and never fails over — except 401/403/404 from any URL but the first
 * configured one: such a URL is treated as failing (it may be a stale or foreign server) and the next request starts
 * from the first URL again. Every RETRY_PRIMARY_MS the first URL is tried again. One request spends at most
 * DEADLINE_MS across all URLs. The caller builds each attempt's request afresh, so a signed request gets a new
 * timestamp and nonce per URL.
 *
 * GET /v1/network may carry `endpoints: { api, relay }`. They are learned (in memory only) when the answer came from the
 * first configured URL: API URLs as bare https origins, relay URLs as wss, appended after the configured URLs (which
 * always win), at most MAX_URLS in all.
 */

/** At most this many API URLs (configured + learned), and this many learned relay URLs. */
export const MAX_URLS = 8;
/** While on a fallback URL, the first one is tried again this often. */
export const RETRY_PRIMARY_MS = 10 * 60_000;
/** One request gives up after this long across all URLs (default; a call can pass its own). */
export const DEADLINE_MS = 45_000;
/** From any URL but the first configured one, these mean "wrong server", not an answer. */
const SOFT_FAIL = new Set([401, 403, 404]);

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])$/i;

/** A configured API URL: https, or plain http to this machine only (local development). */
export function apiUrlAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOST.test(u.hostname));
  } catch {
    return false;
  }
}

/** Parse CLOUDANA_API / --api: comma-separated, trailing slashes dropped, duplicates removed. Throws on a bad entry. */
export function parseApiList(raw: string): string[] {
  const list = raw
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (list.length === 0) throw new Error("no API URL given");
  for (const url of list) {
    if (!apiUrlAllowed(url)) throw new Error(`CLOUDANA_API must be https (got ${url}); plain http is allowed only for 127.0.0.1 / localhost`);
  }
  return [...new Set(list)];
}

/**
 * A learned URL in canonical form (URL lowercases the host and drops a default port): exactly `protocol`, no
 * credentials, query or fragment. API URLs (https) must be a bare origin and are stored as one; relay URLs (wss) keep
 * their path, without trailing slashes.
 */
function learnedUrl(v: unknown, protocol: "https:" | "wss:"): string | null {
  if (typeof v !== "string" || v.length > 512) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== protocol || u.username || u.password || u.search || u.hash) return null;
    if (protocol === "https:") return u.pathname === "/" ? u.origin : null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Cancel the body of an answer that is being discarded (frees the connection). */
function discard(res: Response) {
  void res.body?.cancel().catch(() => {});
}

function learnedList(v: unknown, protocol: "https:" | "wss:", skip: readonly string[], max: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const url = learnedUrl(item, protocol);
    if (url && !skip.includes(url) && !out.includes(url)) out.push(url);
    if (out.length >= max) break;
  }
  return out;
}

export interface ApiPoolOptions {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Every URL failed at the network level (or timed out). */
export class AllUnreachable extends Error {}

export class ApiPool {
  private learned: string[] = [];
  private relays: string[] = [];
  private currentUrl: string;
  private lastPrimaryTry = 0;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly configured: readonly string[],
    private readonly o: ApiPoolOptions = {},
  ) {
    if (configured.length === 0) throw new Error("ApiPool needs at least one URL");
    this.currentUrl = configured[0];
    this.fetchFn = o.fetch ?? ((...a) => fetch(...a));
    this.now = o.now ?? Date.now;
  }

  /** Configured URLs, then learned ones. */
  urls(): string[] {
    return [...this.configured, ...this.learned];
  }

  /** The first configured URL: the only one whose 401 is taken as final (index.ts). */
  isPrimary(base: string): boolean {
    return base === this.configured[0];
  }

  /** The URL requests go to first. */
  current(): string {
    return this.currentUrl;
  }

  /** Learned relay URLs (wss only), for the relay client to try after the ticket's own. */
  learnedRelays(): string[] {
    return [...this.relays];
  }

  /**
   * Send `path` to the current URL, failing over in order on a network error, timeout, 5xx, or a 401/403/404 from any
   * URL but the first configured one. `init()` is called once per attempt (sign there: fresh timestamp and nonce each
   * time); its signal is cut short so the whole call ends within `deadlineMs`. Returns the first real answer — or, when
   * every URL failed, the last failing answer (discarded ones have their bodies cancelled); throws AllUnreachable when
   * none answered at all.
   */
  async fetch(path: string, init: () => Promise<RequestInit> | RequestInit, deadlineMs = DEADLINE_MS): Promise<{ res: Response; base: string }> {
    const urls = this.urls();
    const deadline = this.now() + deadlineMs;
    let start = Math.max(0, urls.indexOf(this.currentUrl));
    if (start !== 0 && this.now() - this.lastPrimaryTry >= RETRY_PRIMARY_MS) {
      this.lastPrimaryTry = this.now();
      start = 0; // time to see whether the first URL is back
    }
    let lastFailed: { res: Response; base: string } | null = null;
    for (let i = 0; i < urls.length; i++) {
      const left = deadline - this.now();
      if (left <= 0) break;
      const base = urls[(start + i) % urls.length];
      let res: Response;
      try {
        const req = await init();
        const cap = AbortSignal.timeout(left);
        res = await this.fetchFn(`${base}${path}`, { ...req, signal: req.signal ? AbortSignal.any([req.signal, cap]) : cap });
      } catch {
        continue;
      }
      const soft = !this.isPrimary(base) && SOFT_FAIL.has(res.status);
      if (res.status >= 500 || soft) {
        if (soft && base === this.currentUrl) {
          this.currentUrl = this.configured[0];
          this.o.log?.(`api: ${base} answered ${res.status} — back to ${this.configured[0]}`);
        }
        if (lastFailed) discard(lastFailed.res);
        lastFailed = { res, base };
        continue;
      }
      if (lastFailed) discard(lastFailed.res);
      this.use(base);
      return { res, base };
    }
    if (lastFailed) return lastFailed;
    throw new AllUnreachable(`no API URL answered (${urls.join(", ")})`);
  }

  private use(base: string) {
    if (base === this.currentUrl) return;
    const wasPrimary = this.currentUrl === this.configured[0];
    this.currentUrl = base;
    // Leaving the first URL starts the clock for trying it again.
    if (wasPrimary) this.lastPrimaryTry = this.now();
    this.o.log?.(`api: now using ${base}`);
  }

  /**
   * Learn `endpoints` from a GET /v1/network answer that came from `from`. Ignored unless `from` is the first
   * configured URL.
   * Replaces what was learned before (the API withdraws an endpoint by leaving it out). Returns whether the answer
   * was accepted.
   */
  learn(from: string, endpoints: unknown): boolean {
    if (!this.isPrimary(from) || !endpoints || typeof endpoints !== "object") return false;
    const e = endpoints as { api?: unknown; relay?: unknown };
    const api = learnedList(e.api, "https:", this.configured, Math.max(0, MAX_URLS - this.configured.length));
    const relay = learnedList(e.relay, "wss:", [], MAX_URLS);
    const changed = api.join() !== this.learned.join() || relay.join() !== this.relays.join();
    this.learned = api;
    this.relays = relay;
    if (!this.urls().includes(this.currentUrl)) this.currentUrl = this.configured[0];
    if (changed) this.o.log?.(`api: learned endpoints · api ${api.join(", ") || "none"} · relay ${relay.join(", ") || "none"}`);
    return true;
  }
}
