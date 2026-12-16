/**
 * GET /health views. The full body (balances, failing accounts, error text, last run) is only for callers that send the
 * keeper's INTERNAL_API_KEY as `x-internal-key`; everyone else gets the status and counts.
 */
export type HealthBody = Record<string, unknown> & { ok: boolean };

const PUBLIC_KEYS = [
  "ok", "now", "chainId", "contract", "unsettledEpochs", "oldestUnsettledAgeSeconds", "stuckEpochs", "parkedEpochs", "alerts",
] as const;

export function publicHealth(full: HealthBody): HealthBody {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_KEYS) if (full[k] !== undefined) out[k] = full[k];
  return out as HealthBody;
}

/** Constant-time comparison of the presented key with the configured one (no early exit on the first difference). */
export function isInternal(presented: string | null, key: string | undefined): boolean {
  if (!presented || !key) return false;
  let diff = presented.length ^ key.length;
  for (let i = 0; i < Math.max(presented.length, key.length); i++) {
    diff |= (presented.charCodeAt(i) || 0) ^ (key.charCodeAt(i) || 0);
  }
  return diff === 0;
}
