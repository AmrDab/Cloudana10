/**
 * The lane-B budget an epoch may mint. Mainnet: the chain's allowance(epoch) itself (mainnetBudget). Testnet:
 * EPOCH_SUBSIDY_BUDGET_UCLD, never above the settlement contract's `allowance(epoch)`
 * (the contract rejects an over-allowance post whole, lane A included; the keeper would skip the epoch every pass —
 * seen in the simulation's phase 4, docs/POUW_SIMULATION_REPORT.md). Read from the chain when SETTLEMENT_ADDRESS and
 * CHAIN_RPC_URL are set; a failed read keeps the env budget, with a warning.
 */
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { getEnv, isMainnet } from "../config/env.js";
import { log } from "../lib/logger.js";

const ABI = parseAbi(["function allowance(uint256 epoch) view returns (uint256)"]);
const WEI_PER_UCLD = 10n ** 12n;

export type AllowanceSource = (epoch: number) => Promise<bigint>;
let source: AllowanceSource | null = null;
/** Tests: a stand-in for the chain read (wei). null = the chain. */
export function setAllowanceSource(s: AllowanceSource | null): void {
  source = s;
}

/**
 * The mainnet schedule (CloudanaSettlementMainnet, owner decision M0.1) in µCLD: 4 % of the 100M genesis supply a year
 * for years 0–3, halving every 4 years, 1 % floor; an epoch gets annual × epochSeconds / 365 days. Years count from
 * genesisTimestamp by the epoch's start, as the contract's rateBpsAt does. A 365-day year holds exactly 365 daily
 * epoch starts, so the per-epoch share always fits what is left of the year and this equals allowance(epoch) unless an
 * epoch of the same year was posted over its share (the contract refuses that).
 */
export function scheduleAllowanceUcld(epoch: number, genesisTimestamp: number, epochSeconds: number): number {
  const YEAR = 365n * 86_400n;
  const t = BigInt(epoch) * BigInt(epochSeconds);
  const g = BigInt(genesisTimestamp);
  const halvings = (t > g ? (t - g) / YEAR : 0n) / 4n;
  const rateBps = halvings >= 8n ? 100n : (400n >> halvings) < 100n ? 100n : 400n >> halvings;
  const annualWei = (100_000_000n * 10n ** 18n * rateBps) / 10_000n;
  return Number((annualWei * BigInt(epochSeconds)) / YEAR / WEI_PER_UCLD);
}

/**
 * Mainnet: the epoch's whole allowance(epoch), read from the chain (EPOCH_SUBSIDY_BUDGET_UCLD is ignored). When the
 * read fails, the schedule computed from GENESIS_TIMESTAMP; with neither it throws, so the epoch stays open for the next
 * close rather than being closed with a guessed lane B (a lane B over the allowance makes the contract reject the post).
 */
async function mainnetBudget(epoch: number): Promise<number> {
  const env = getEnv();
  const settlement = env.SETTLEMENT_ADDRESS;
  const rpc = env.CHAIN_RPC_URL;
  let why = "SETTLEMENT_ADDRESS / CHAIN_RPC_URL not set";
  if (source || (settlement && rpc)) {
    try {
      const wei = source
        ? await source(epoch)
        : await createPublicClient({ transport: http(rpc) }).readContract({ address: settlement as Address, abi: ABI, functionName: "allowance", args: [BigInt(epoch)] });
      return Number(wei / WEI_PER_UCLD);
    } catch (err) {
      why = (err as { shortMessage?: string })?.shortMessage ?? (err instanceof Error ? err.message.split("\n")[0] : String(err));
    }
  }
  if (env.GENESIS_TIMESTAMP) {
    const budget = scheduleAllowanceUcld(epoch, env.GENESIS_TIMESTAMP, env.EPOCH_SECONDS);
    log.api.warn(`[ledger] epoch ${epoch}: could not read the chain allowance (${why}); using the schedule from GENESIS_TIMESTAMP: ${budget} µCLD`);
    return budget;
  }
  throw new Error(`epoch ${epoch}: no lane-B budget on mainnet — the chain allowance could not be read (${why}) and GENESIS_TIMESTAMP is not set`);
}

export async function laneBBudget(epoch: number): Promise<number> {
  const env = getEnv();
  if (isMainnet(env)) return mainnetBudget(epoch);
  const budget = env.EPOCH_SUBSIDY_BUDGET_UCLD;
  const settlement = env.SETTLEMENT_ADDRESS;
  const rpc = env.CHAIN_RPC_URL;
  if (!source && !(settlement && rpc)) return budget;
  try {
    const wei = source
      ? await source(epoch)
      : await createPublicClient({ transport: http(rpc) }).readContract({ address: settlement as Address, abi: ABI, functionName: "allowance", args: [BigInt(epoch)] });
    const allowance = Number(wei / WEI_PER_UCLD);
    if (allowance < budget) log.api.warn(`[ledger] epoch ${epoch}: EPOCH_SUBSIDY_BUDGET_UCLD ${budget} is above the chain allowance ${allowance} µCLD — lane B capped at the allowance`);
    return Math.min(budget, allowance);
  } catch (err) {
    // The error's details carry the RPC URL (which may hold a provider key): log the short message only.
    const why = (err as { shortMessage?: string })?.shortMessage ?? (err instanceof Error ? err.message.split("\n")[0] : String(err));
    log.api.warn(`[ledger] epoch ${epoch}: could not read the chain allowance, using the env budget ${budget}: ${why}`);
    return budget;
  }
}
