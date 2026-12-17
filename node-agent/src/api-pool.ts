/**
 * API failover (README "API and relay failover"). CLOUDANA_API / --api take an ordered, comma-separated list of base
 * URLs. Requests go to the current one; a network error, a timeout or a 5xx moves on to the next (a 4xx is an answer
 * and never fails over), and the agent sticks with whichever answered. Every RETRY_PRIMARY_MS it tries the first URL
 * again. The caller builds each attempt's request afresh, so a signed request gets a new timestamp and nonce per URL.
 *
 * GET /v1/network may carry `endpoints: { api, relay }`. They are learned (in memory only) when the answer came from a
 * configured URL: https / wss only, appended after the configured URLs (which always win), at most MAX_URLS in all.
 */

/** At most this many API URLs (configured + learned), and this many learned relay URLs. */
export const MAX_URLS = 8;
/** While on a fallback URL, the first one is tried again this often. */
export const RETRY_PRIMARY_MS = 10 * 60_000;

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

/** A learned URL: exactly `protocol`, no credentials, query or fragment; normalised without trailing slashes. */
function learnedUrl(v: unknown, protocol: "https:" | "wss:"): string | null {
  if (typeof v !== "string" || v.length > 512) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== protocol || u.username || u.password || u.search || u.hash) return null;
    return v.replace(/\/+$/, "");
  } catch {
    return null;
  }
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

  /** The URL requests go to first. */
  current(): string {
    return this.currentUrl;
  }

  /** Learned relay URLs (wss only), for the relay client to try after the ticket's own. */
  learnedRelays(): string[] {
    return [...this.relays];
  }

  /**
   * Send `path` to the current URL, failing over in order on a network error, timeout or 5xx. `init()` is called once
   * per attempt (sign there: fresh timestamp and nonce each time). Returns the first answer below 500 — or, when every
   * URL answered 5xx or failed, the last 5xx answer; throws AllUnreachable when none answered at all.
   */
  async fetch(path: string, init: () => Promise<RequestInit> | RequestInit): Promise<{ res: Response; base: string }> {
    const urls = this.urls();
    let start = Math.max(0, urls.indexOf(this.currentUrl));
    if (start !== 0 && this.now() - this.lastPrimaryTry >= RETRY_PRIMARY_MS) {
      this.lastPrimaryTry = this.now();
      start = 0; // time to see whether the first URL is back
    }
    let last5xx: { res: Response; base: string } | null = null;
    for (let i = 0; i < urls.length; i++) {
      const base = urls[(start + i) % urls.length];
      let res: Response;
      try {
        res = await this.fetchFn(`${base}${path}`, await init());
      } catch {
        continue;
      }
      if (res.status >= 500) {
        last5xx = { res, base };
        continue;
      }
      this.use(base);
      return { res, base };
    }
    if (last5xx) return last5xx;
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
   * Learn `endpoints` from a GET /v1/network answer that came from `from`. Ignored unless `from` is a configured URL.
   * Replaces what was learned before (the API withdraws an endpoint by leaving it out). Returns whether the answer
   * was accepted.
   */
  learn(from: string, endpoints: unknown): boolean {
    if (!this.configured.includes(from) || !endpoints || typeof endpoints !== "object") return false;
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
