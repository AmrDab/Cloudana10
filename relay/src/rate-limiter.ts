/**
 * Strict per-key rate limit counter (B-25 follow-up). The Workers ratelimit binding is approximate per location: a
 * hard test let 116 of 120 burst requests through a 20/min limit. One instance per bucket:client key (idFromName)
 * counts fixed windows in memory — exact while the instance lives, no storage writes. An idle instance may be evicted
 * and forget its window, so the API (client/api/src/middleware/rate-limit.ts) uses it only for windows of 60 s or less.
 * Hosted here, not in the API Worker: Cloudflare gives no preview URLs to a Worker that defines a Durable Object class,
 * and the API is deployed preview-first. The API binds it with script_name = "cloudana-relay", as it binds RelayNode.
 */
import { DurableObject } from "cloudflare:workers";

export class RateLimiterDO extends DurableObject {
  private readonly counts = new Map<number, number>();

  async hit(limit: number, windowSec: number): Promise<{ success: boolean; remaining: number }> {
    const window = Math.floor(Date.now() / 1000 / windowSec);
    for (const w of this.counts.keys()) if (w < window) this.counts.delete(w);
    const n = (this.counts.get(window) ?? 0) + 1;
    this.counts.set(window, n);
    return { success: n <= limit, remaining: Math.max(0, limit - n) };
  }
}
