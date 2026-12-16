/**
 * Whether the mainnet settlement contract is paused (owner decision M0.3, docs/MAINNET_CONTRACTS.md "Pause"): read
 * from the chain's `paused()` through CHAIN_RPC_URL, cached per isolate for PAUSED_CACHE_MS. While paused the contract
 * refuses deposits and epoch posts; the API then refuses refund requests with 503 contract_paused and keeps closing
 * epochs (the keeper posts them once the timelock unpauses). Unknown (no chain configured, or the read failed) counts
 * as paused: a refund request is cheap to retry, a reservation the contract cannot take is not.
 */
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { getEnv } from "../config/env.js";
import { log } from "../lib/logger.js";

const ABI = parseAbi(["function paused() view returns (bool)"]);
export const PAUSED_CACHE_MS = 30_000;

export type PausedSource = () => Promise<boolean>;
let source: PausedSource | null = null;
let cache: { at: number; paused: boolean } | null = null;

/** Tests: a stand-in for the chain read; also clears the cache. null = the chain. */
export function setPausedSource(s: PausedSource | null): void {
  source = s;
  cache = null;
}

export interface SettlementState {
  paused: boolean;
  /** Why it counts as paused when the chain did not say so; absent when the chain answered. */
  unknown?: string;
}

export async function settlementState(now = Date.now()): Promise<SettlementState> {
  if (cache && now - cache.at < PAUSED_CACHE_MS) return { paused: cache.paused };
  const env = getEnv();
  if (!source && !(env.SETTLEMENT_ADDRESS && env.CHAIN_RPC_URL)) return { paused: true, unknown: "SETTLEMENT_ADDRESS / CHAIN_RPC_URL not set" };
  try {
    const paused = source
      ? await source()
      : await createPublicClient({ transport: http(env.CHAIN_RPC_URL) }).readContract({
          address: env.SETTLEMENT_ADDRESS as Address,
          abi: ABI,
          functionName: "paused",
        });
    cache = { at: now, paused };
    return { paused };
  } catch (err) {
    // The error's details carry the RPC URL (which may hold a provider key): log the short message only.
    const why = (err as { shortMessage?: string })?.shortMessage ?? (err instanceof Error ? err.message.split("\n")[0] : String(err));
    log.api.warn(`[settlement] could not read paused(): ${why}`);
    return { paused: true, unknown: "the settlement contract could not be read" };
  }
}
