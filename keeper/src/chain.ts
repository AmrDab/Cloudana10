/**
 * viem-backed access to the settlement contract: CloudanaSettlementV2 (Base Sepolia, local chains) or
 * CloudanaSettlementMainnet (Base mainnet, chain 8453), picked by chain id. `Chain` is the interface run.ts depends
 * on; `MainnetChain` adds what only the mainnet contract has (pause, refunds, the vetoer key) for run.ts and watch.ts.
 */
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, http, keccak256, toHex, zeroHash,
  type Address, type Hex, type PublicClient, type WalletClient, type Chain as ViemChain, type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { EpochStatus, settlementAbi, settlementKindFor, settlementMainnetAbi, type SettlementKind } from "./abi";

export type OnChainEpoch = {
  root: Hex;
  totalLaneA: bigint;
  totalLaneB: bigint;
  treasuryAmount: bigint;
  feesBurned: bigint;
  /** Mainnet only (0 on v2). */
  totalRefund: bigint;
  mintedA: bigint;
  mintedB: bigint;
  /** Mainnet only (0 on v2). */
  refunded: bigint;
  postedAt: bigint;
  finalizedAt: bigint;
  status: EpochStatus;
};

/** `refund` is mainnet only; the v2 contract has no refund argument (it is always 0 there). */
export type ClaimEntry = { account: Address; laneA: bigint; laneB: bigint; refund: bigint; proof: Hex[] };
export type PostArgs = {
  epoch: bigint; root: Hex; totalLaneA: bigint; totalLaneB: bigint; treasuryAmount: bigint; feesBurned: bigint; totalRefund: bigint;
};
export type AccountEscrow = { escrowOf: bigint; refundedTo: bigint };
/** Whether the settlement has code and the keeper's poster and vetoer still hold their roles. */
export type RoleStatus = { hasCode: boolean; poster: boolean; vetoer: boolean };

export const POSTER_ROLE = keccak256(toHex("POSTER_ROLE"));
export const VETOER_ROLE = keccak256(toHex("VETOER_ROLE"));

export interface Chain {
  getEpoch(epoch: bigint): Promise<OnChainEpoch>;
  getParams(): Promise<{ epochSeconds: bigint; vetoDelaySeconds: bigint; vestBSeconds: bigint; genesisEpoch: bigint }>;
  /** Escrow not reserved by posted epochs: v2 totalEscrow - pendingBurn; mainnet also minus pendingRefund. */
  getEscrowAvailable(): Promise<bigint>;
  getAllowance(epoch: bigint): Promise<bigint>;
  getLaneFlags(epoch: bigint, accounts: Address[]): Promise<number[]>;
  /** Latest block timestamp (the contract's notion of "now"). */
  now(): Promise<bigint>;
  getPosterBalance(): Promise<bigint>;
  /** Transaction hash of the live EpochPosted log for `epoch`, if it can be found in recent blocks. */
  findPostTx(epoch: bigint): Promise<Hex | null>;
  postEpoch(a: PostArgs): Promise<Hex>;
  finalize(epoch: bigint): Promise<Hex>;
  claimFor(epoch: bigint, entries: ClaimEntry[]): Promise<Hex>;
  /**
   * Simulate claimFor with `entry` alone against the latest state: null if it would succeed, otherwise the decoded
   * revert (e.g. "RefundExceedsDeposits(0x…, 5, 3)"). Throws when the call failed for another reason (RPC down).
   */
  simulateClaim(epoch: bigint, entry: ClaimEntry): Promise<string | null>;
}

export interface MainnetChain extends Chain {
  paused(): Promise<boolean>;
  /** epochs(e) for many epochs (one multicall per 200). */
  getEpochs(epochs: bigint[]): Promise<OnChainEpoch[]>;
  getAccountEscrow(accounts: Address[]): Promise<AccountEscrow[]>;
  /** veto(epoch), sent from the VETOER key (VETOER_ROLE), never the poster. */
  veto(epoch: bigint): Promise<Hex>;
  getVetoerBalance(): Promise<bigint>;
  getRoleStatus(): Promise<RoleStatus>;
  /** Confirmed ("latest") transaction count of the poster address. */
  getPosterNonce(): Promise<number>;
  /** Transactions this instance has broadcast from the poster key. */
  posterTxsSent(): number;
}

export function chainFor(chainId: number, rpcUrl: string): ViemChain {
  if (chainId === baseSepolia.id) return { ...baseSepolia, rpcUrls: { default: { http: [rpcUrl] } } };
  if (chainId === base.id) return { ...base, rpcUrls: { default: { http: [rpcUrl] } } };
  return defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

/** Decoded custom error of a revert, or null if `err` is not a contract revert. */
export function revertReason(err: unknown): string | null {
  if (!(err instanceof BaseError)) return null;
  const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(r instanceof ContractFunctionRevertedError)) return null;
  if (r.data?.errorName) return `${r.data.errorName}(${(r.data.args ?? []).map(String).join(", ")})`;
  return r.reason ?? r.shortMessage;
}

// Public Base RPCs cap eth_getLogs at 200 blocks: look back in 200-block windows, newest first (~67 min at 2 s blocks).
const LOG_WINDOW_BLOCKS = 200n;
const LOG_WINDOWS = 10;
const READ_BATCH = 200;

type Opts = { rpcUrl: string; chainId: number; settlement: Address; posterKey: Hex };
type WithCheck = { checkChainId(): Promise<void> };

export function createChain(opts: Opts): Chain & WithCheck {
  return makeChain(settlementKindFor(opts.chainId), opts);
}

export function createMainnetChain(opts: Opts & { vetoerKey: Hex }): MainnetChain & WithCheck {
  if (settlementKindFor(opts.chainId) !== "mainnet") throw new Error(`chain ${opts.chainId} does not run the mainnet settlement`);
  return makeChain("mainnet", opts, opts.vetoerKey);
}

function makeChain(kind: SettlementKind, opts: Opts, vetoerKey?: Hex): MainnetChain & WithCheck {
  const chain = chainFor(opts.chainId, opts.rpcUrl);
  const transport = http(opts.rpcUrl);
  const pub: PublicClient = createPublicClient({ chain, transport });
  const account: Account = privateKeyToAccount(opts.posterKey);
  const wallet: WalletClient = createWalletClient({ chain, transport, account });
  const vetoer: Account | null = vetoerKey ? privateKeyToAccount(vetoerKey) : null;
  const vetoWallet: WalletClient | null = vetoer ? createWalletClient({ chain, transport, account: vetoer }) : null;
  const address = opts.settlement;
  const mainnet = kind === "mainnet";
  // The two ABIs differ in argument counts; viem's per-ABI typing cannot follow a runtime switch, hence `any` here.
  const abi: any = mainnet ? settlementMainnetAbi : settlementAbi;
  const read = <T>(functionName: string, args?: readonly unknown[]): Promise<T> =>
    pub.readContract({ address, abi, functionName, args } as any) as Promise<T>;
  let params: { epochSeconds: bigint; vetoDelaySeconds: bigint; vestBSeconds: bigint; genesisEpoch: bigint } | null = null;
  let posterTxs = 0;
  let chainIdChecked = false;

  async function write(from: Account, w: WalletClient, functionName: string, args: readonly unknown[]): Promise<Hex> {
    // simulate first: a revert surfaces as a decoded custom error instead of a burned tx
    const { request } = await pub.simulateContract({ address, abi, functionName, args, account: from } as any);
    const hash = await w.writeContract(request as any);
    if (from === account) posterTxs++;
    const receipt = await pub.waitForTransactionReceipt({ hash, confirmations: 1 });
    if (receipt.status !== "success") throw new Error(`${functionName} tx ${hash} reverted on-chain`);
    return hash;
  }

  const claimArgs = (epoch: bigint, entries: ClaimEntry[]) =>
    mainnet
      ? [epoch, entries.map((e) => e.account), entries.map((e) => e.laneA), entries.map((e) => e.laneB), entries.map((e) => e.refund), entries.map((e) => e.proof)]
      : [epoch, entries.map((e) => e.account), entries.map((e) => e.laneA), entries.map((e) => e.laneB), entries.map((e) => e.proof)];

  function toEpoch(r: readonly any[]): OnChainEpoch {
    if (mainnet) {
      const [root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, totalRefund, mintedA, mintedB, refunded, postedAt, finalizedAt, status] = r;
      return { root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, totalRefund, mintedA, mintedB, refunded, postedAt, finalizedAt, status: Number(status) as EpochStatus };
    }
    const [root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, mintedA, mintedB, postedAt, finalizedAt, status] = r;
    return { root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, totalRefund: 0n, mintedA, mintedB, refunded: 0n, postedAt, finalizedAt, status: Number(status) as EpochStatus };
  }

  /** Many reads of one function: multicall where the chain has Multicall3, else 25 parallel reads at a time. */
  async function readMany<T>(functionName: string, argsList: readonly unknown[][]): Promise<T[]> {
    if (argsList.length === 0) return [];
    const out: T[] = [];
    if (chain.contracts?.multicall3) {
      for (let i = 0; i < argsList.length; i += READ_BATCH) {
        const contracts = argsList.slice(i, i + READ_BATCH).map((args) => ({ address, abi, functionName, args }));
        out.push(...((await pub.multicall({ contracts, allowFailure: false } as any)) as T[]));
      }
      return out;
    }
    for (let i = 0; i < argsList.length; i += 25) {
      out.push(...(await Promise.all(argsList.slice(i, i + 25).map((args) => read<T>(functionName, args)))));
    }
    return out;
  }

  return {
    async checkChainId() {
      if (chainIdChecked) return;
      const id = await pub.getChainId();
      if (id !== opts.chainId) throw new Error(`RPC reports chain ${id}, but CHAIN_ID is ${opts.chainId}: wrong RPC URL`);
      chainIdChecked = true;
    },
    async getEpoch(epoch) {
      return toEpoch(await read<readonly any[]>("epochs", [epoch]));
    },
    async getEpochs(epochs) {
      return (await readMany<readonly any[]>("epochs", epochs.map((e) => [e]))).map(toEpoch);
    },
    async getParams() {
      if (!params) {
        const [epochSeconds, vetoDelaySeconds, vestBSeconds, genesisEpoch] = await Promise.all([
          read<bigint>("epochSeconds"), read<bigint>("vetoDelaySeconds"), read<bigint>("vestBSeconds"), read<bigint>("genesisEpoch"),
        ]);
        params = { epochSeconds, vetoDelaySeconds, vestBSeconds, genesisEpoch };
      }
      return params;
    },
    async getEscrowAvailable() {
      const [total, pending, pendingRefund] = await Promise.all([
        read<bigint>("totalEscrow"), read<bigint>("pendingBurn"), mainnet ? read<bigint>("pendingRefund") : Promise.resolve(0n),
      ]);
      return total - pending - pendingRefund;
    },
    getAllowance: (epoch) => read<bigint>("allowance", [epoch]),
    async getLaneFlags(epoch, accounts) {
      return (await readMany<number | bigint>("laneFlags", accounts.map((a) => [epoch, a]))).map(Number);
    },
    async getAccountEscrow(accounts) {
      const [esc, ref] = await Promise.all([
        readMany<bigint>("escrowOf", accounts.map((a) => [a])),
        readMany<bigint>("refundedTo", accounts.map((a) => [a])),
      ]);
      return accounts.map((_, i) => ({ escrowOf: esc[i], refundedTo: ref[i] }));
    },
    paused: () => (mainnet ? read<boolean>("paused") : Promise.resolve(false)),
    async now() {
      return (await pub.getBlock({ blockTag: "latest" })).timestamp;
    },
    getPosterBalance: () => pub.getBalance({ address: account.address }),
    getVetoerBalance: () => (vetoer ? pub.getBalance({ address: vetoer.address }) : Promise.resolve(0n)),
    async getRoleStatus() {
      const code = await pub.getCode({ address });
      if (!code || code === "0x") return { hasCode: false, poster: false, vetoer: false };
      const [poster, vet] = await Promise.all([
        read<boolean>("hasRole", [POSTER_ROLE, account.address]),
        vetoer ? read<boolean>("hasRole", [VETOER_ROLE, vetoer.address]) : Promise.resolve(false),
      ]);
      return { hasCode: true, poster, vetoer: vet };
    },
    getPosterNonce: () => pub.getTransactionCount({ address: account.address, blockTag: "latest" }),
    posterTxsSent: () => posterTxs,
    async findPostTx(epoch) {
      try {
        let to = await pub.getBlockNumber();
        for (let i = 0; i < LOG_WINDOWS && to >= 0n; i++) {
          const from = to >= LOG_WINDOW_BLOCKS - 1n ? to - (LOG_WINDOW_BLOCKS - 1n) : 0n;
          const logs = await pub.getLogs({
            address,
            // the mainnet EpochPosted has a 7th field (totalRefund), so its topic differs from v2's
            event: (abi as readonly any[]).find((x) => x.type === "event" && x.name === "EpochPosted"),
            args: { epoch },
            fromBlock: from,
            toBlock: to,
          } as any);
          if (logs.length) return logs[logs.length - 1].transactionHash as Hex;
          if (from === 0n) break;
          to = from - 1n;
        }
        return null;
      } catch {
        return null;
      }
    },
    postEpoch: (a) =>
      write(account, wallet, "postEpoch", mainnet
        ? [a.epoch, a.root, a.totalLaneA, a.totalLaneB, a.treasuryAmount, a.feesBurned, a.totalRefund]
        : [a.epoch, a.root, a.totalLaneA, a.totalLaneB, a.treasuryAmount, a.feesBurned]),
    finalize: (epoch) => write(account, wallet, "finalize", [epoch]),
    claimFor: (epoch, entries) => write(account, wallet, "claimFor", claimArgs(epoch, entries)),
    async simulateClaim(epoch, entry) {
      try {
        await pub.simulateContract({ address, abi, functionName: "claimFor", args: claimArgs(epoch, [entry]), account } as any);
        return null;
      } catch (e) {
        const reason = revertReason(e);
        if (reason === null) throw e;
        return reason;
      }
    },
    async veto(epoch) {
      if (!vetoer || !vetoWallet) throw new Error("no vetoer key configured");
      return write(vetoer, vetoWallet, "veto", [epoch]);
    },
  };
}

export const ZERO_TX: Hex = zeroHash;
