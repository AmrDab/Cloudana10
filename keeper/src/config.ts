/**
 * Keeper configuration from Worker bindings. CHAIN_ID picks the contract:
 *   84532 (Base Sepolia) and any other non-mainnet chain: CloudanaSettlementV2, exactly as before
 *     (RPC_URL, SETTLEMENT_ADDRESS, POSTER_PRIVATE_KEY).
 *   8453 (Base mainnet): CloudanaSettlementMainnet. The settlement address and the expected poster and vetoer
 *     addresses come from shared/addresses.base.json (compiled in, see scripts/sync-addresses.mjs); the keeper refuses
 *     to start without that file, with an unverified one, or with keys that do not match its roles. Needs RPC_URL_8453
 *     (never falls back to RPC_URL, which is the testnet endpoint) and the VETOER_PRIVATE_KEY secret for the watcher.
 */
import { getAddress, isAddress, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BASE_MAINNET_CHAIN_ID, settlementKindFor, type SettlementKind } from "./abi";
import { baseAddresses } from "./generated/addresses.base";

export interface Env {
  API_URL: string;
  CHAIN_ID: string;
  /** RPC for chains other than 8453. */
  RPC_URL?: string;
  /** RPC for Base mainnet (required on 8453). Any chain may use RPC_URL_<chainId> instead of RPC_URL. */
  RPC_URL_8453?: string;
  /** v2 only; on 8453 the address comes from shared/addresses.base.json. */
  SETTLEMENT_ADDRESS?: string;
  CLAIM_CHUNK?: string;
  /** Mainnet alert threshold for the poster and vetoer ETH balances (default 0.005). */
  POSTER_MIN_BALANCE_ETH?: string;
  /** Mainnet: consecutive passes an in-window posted epoch may stay unverifiable before the watcher vetoes it (3). */
  WATCH_UNVERIFIED_PASSES?: string;
  POSTER_PRIVATE_KEY: string; // secret
  INTERNAL_API_KEY: string; // secret
  /** secret, mainnet only: key holding VETOER_ROLE (never the poster key) */
  VETOER_PRIVATE_KEY?: string;
}

export type KeeperConfig = {
  kind: SettlementKind;
  chainId: number;
  rpcUrl: string;
  settlement: Address;
  posterKey: Hex;
  vetoerKey?: Hex;
  minBalanceWei: bigint;
  claimChunk?: number;
  unverifiedPasses?: number;
};

export const DEFAULT_MIN_BALANCE_ETH = "0.005";

/** The parts of shared/addresses.base.json the keeper uses (contract/scripts/mainnet/deploy.ts writeAddresses). */
type BaseAddresses = {
  chainId: number;
  verified: boolean;
  contracts: { CloudanaSettlementMainnet: string };
  roles: { poster: string; vetoer: string };
};

const MISSING_FILE =
  "CHAIN_ID=8453 but shared/addresses.base.json is not in this build: the mainnet contracts are not deployed yet, or " +
  "the file was added after this keeper was built (commit it, run `npm run sync-addresses` in keeper/, redeploy). " +
  "Refusing to start on Base mainnet.";

/** Wallets (MetaMask) export keys without the 0x prefix that viem needs. */
const hexKey = (k: string): Hex => (k.trim().startsWith("0x") ? k.trim() : `0x${k.trim()}`) as Hex;

export function loadConfig(env: Env, addresses: unknown = baseAddresses): KeeperConfig {
  for (const k of ["API_URL", "CHAIN_ID", "POSTER_PRIVATE_KEY", "INTERNAL_API_KEY"] as const) {
    if (!env[k]) throw new Error(`missing binding ${k}`);
  }
  const chainId = Number(env.CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`CHAIN_ID ${env.CHAIN_ID} is not a chain id`);
  const kind = settlementKindFor(chainId);
  const claimChunk = env.CLAIM_CHUNK ? Number(env.CLAIM_CHUNK) : undefined;
  const minBalanceWei = parseEther(env.POSTER_MIN_BALANCE_ETH || DEFAULT_MIN_BALANCE_ETH);
  const posterKey = hexKey(env.POSTER_PRIVATE_KEY);
  const perChainRpc = (env as unknown as Record<string, string | undefined>)[`RPC_URL_${chainId}`];

  if (kind === "v2") {
    const rpcUrl = perChainRpc || env.RPC_URL;
    if (!rpcUrl) throw new Error("missing binding RPC_URL");
    if (!env.SETTLEMENT_ADDRESS) throw new Error("missing binding SETTLEMENT_ADDRESS");
    return { kind, chainId, rpcUrl, settlement: env.SETTLEMENT_ADDRESS as Address, posterKey, minBalanceWei, claimChunk };
  }

  // ---- Base mainnet ----
  if (addresses === null || addresses === undefined) throw new Error(MISSING_FILE);
  const a = addresses as Partial<BaseAddresses>;
  if (a.chainId !== BASE_MAINNET_CHAIN_ID) throw new Error(`shared/addresses.base.json is for chain ${a.chainId}, not ${BASE_MAINNET_CHAIN_ID}`);
  if (a.verified !== true) {
    throw new Error("shared/addresses.base.json has verified != true: the deploy script's on-chain check did not pass. Refusing to start.");
  }
  const settlement = a.contracts?.CloudanaSettlementMainnet;
  const poster = a.roles?.poster;
  const vetoer = a.roles?.vetoer;
  if (!settlement || !isAddress(settlement) || !poster || !isAddress(poster) || !vetoer || !isAddress(vetoer)) {
    throw new Error("shared/addresses.base.json lacks contracts.CloudanaSettlementMainnet, roles.poster or roles.vetoer");
  }
  if (env.SETTLEMENT_ADDRESS && getAddress(env.SETTLEMENT_ADDRESS) !== getAddress(settlement)) {
    throw new Error(`SETTLEMENT_ADDRESS ${env.SETTLEMENT_ADDRESS} differs from shared/addresses.base.json (${settlement}); remove it on mainnet`);
  }
  if (!perChainRpc) throw new Error(`missing binding RPC_URL_${chainId} (the Base mainnet RPC; RPC_URL is not used on mainnet)`);
  if (!env.VETOER_PRIVATE_KEY) throw new Error("missing secret VETOER_PRIVATE_KEY (the watcher's VETOER_ROLE key)");
  const vetoerKey = hexKey(env.VETOER_PRIVATE_KEY);
  const posterAddr = privateKeyToAccount(posterKey).address;
  const vetoerAddr = privateKeyToAccount(vetoerKey).address;
  if (posterAddr !== getAddress(poster)) {
    throw new Error(`POSTER_PRIVATE_KEY is for ${posterAddr}, but the mainnet poster is ${getAddress(poster)} (a testnet key left in place?)`);
  }
  if (vetoerAddr !== getAddress(vetoer)) {
    throw new Error(`VETOER_PRIVATE_KEY is for ${vetoerAddr}, but the mainnet vetoer is ${getAddress(vetoer)}`);
  }
  if (posterAddr === vetoerAddr) throw new Error("POSTER_PRIVATE_KEY and VETOER_PRIVATE_KEY are the same key: use two keys");
  const unverifiedPasses = env.WATCH_UNVERIFIED_PASSES ? Number(env.WATCH_UNVERIFIED_PASSES) : undefined;
  if (unverifiedPasses !== undefined && !(Number.isInteger(unverifiedPasses) && unverifiedPasses >= 1)) {
    throw new Error(`WATCH_UNVERIFIED_PASSES ${env.WATCH_UNVERIFIED_PASSES} is not a whole number >= 1`);
  }
  return {
    kind, chainId, rpcUrl: perChainRpc, settlement: getAddress(settlement), posterKey, vetoerKey, minBalanceWei, claimChunk, unverifiedPasses,
  };
}
