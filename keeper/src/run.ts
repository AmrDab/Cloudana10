/**
 * One keeper pass (IMPL_SPEC_2026-10 "Keeper"). Stateless: every decision is taken from the API payloads and the
 * on-chain epoch status read in this pass, so a re-run after any failure continues where it stopped.
 *
 *   close -> for each closed|posted epoch:
 *     rebuild tree, require root == payload.root (else skip + log); no leaves but fees (all clawed) -> the zero root
 *     None/Vetoed  : postEpoch (not a vetoed root again), then API /posted
 *     Posted       : (API still "closed" -> /posted) ; after the veto window finalize
 *     Finalized    : claimFor lane A (+ lane B once vested) in chunks; when every lane is paid or void -> API /settled
 *
 * /settled is only sent once lane B is vested and claimed (or void / zero): the API has no state between
 * "finalized, lane A paid" and "lane B paid", and a settled epoch is no longer listed, so settling earlier would
 * orphan lane B. On testnet (vest 1 h) that is one extra cron cycle.
 *
 * Base mainnet (deps.kind "mainnet", CloudanaSettlementMainnet): leaves carry a refund (5-field leaf); refunds are
 * claimed right after finalize, with lane A; nothing is posted while the guardian has paused the contract; the
 * guardian watcher (watch.ts) runs first, before the keeper calls the API, and may veto a posted epoch; an epoch
 * whose refunds would pass an account's deposits is not posted; payloads without this chain's chainId are refused.
 * A claimFor batch that reverts is re-checked entry by entry: the entries that fail alone are skipped and reported,
 * the rest are claimed; if every entry passes alone the batch is halved and retried (both chains).
 */
import { zeroHash, type Address, type Hex } from "viem";
import { chainIdProblem, type Api, type EpochPayload } from "./api";
import type { Chain, ClaimEntry, MainnetChain } from "./chain";
import {
  BASE_MAINNET_CHAIN_ID, EpochStatus, FLAG_A_CLAIMED, FLAG_B_CLAIMED, FLAG_B_VOID, FLAG_R_CLAIMED, type SettlementKind,
} from "./abi";
import { buildTree, sumLanes, toWei } from "./tree";
import { alert, watch, type Alert, type WatchOptions } from "./watch";
import { refundsOverDeposits } from "./refunds";

/** EIP-7825 caps a tx at 2^24 gas; a cold lane-A leaf costs ~62k, so 250 leaves (~15.5M) fit with margin. */
export const DEFAULT_CLAIM_CHUNK = 250;
/**
 * Mainnet leaves are heavier: lane A + lane B mint (~62k cold) plus the refund leg (refundedTo and refunded SSTOREs,
 * refundsOwed, a CLD transfer to a possibly new holder, the event: ~55k) and a longer proof, so ~120-130k worst case.
 * 100 leaves ≈ 13M gas, under the 2^24 = 16.7M per-tx cap with room for proof growth.
 */
export const DEFAULT_CLAIM_CHUNK_MAINNET = 100;

/** An epoch without leaves: the zero root (what the API's epochRoot returns for no leaves), nothing to claim. */
const EMPTY_TREE: ReturnType<typeof buildTree> = { root: zeroHash, leaves: [], leafHashes: [], proofs: [] };

export type Logger = (msg: string, data?: Record<string, unknown>) => void;

type BaseDeps = {
  api: Api;
  log: Logger;
  claimChunk?: number;
  /** The keeper's CHAIN_ID. A payload whose chainId differs is refused (mainnet: also a missing one). */
  chainId?: number;
};
/** `kind` defaults to "v2" (Base Sepolia, local chains); "mainnet" is Base mainnet and always runs the watcher. */
export type Deps = BaseDeps & ({ kind?: "v2"; chain: Chain } | { kind: "mainnet"; chain: MainnetChain; watch: WatchOptions });
export type MainnetDeps = Extract<Deps, { kind: "mainnet" }>;

export type FailedClaim = { account: Address; reason: string };

export type EpochOutcome =
  | { epoch: number; action: "posted"; txHash: Hex }
  | { epoch: number; action: "finalized"; txHash: Hex; claims: number; settled: boolean; failed?: FailedClaim[] }
  | { epoch: number; action: "claimed"; claims: number; settled: boolean; txHash?: Hex; failed?: FailedClaim[] }
  | { epoch: number; action: "settled"; txHash: Hex }
  | { epoch: number; action: "marked-posted" | "marked-vetoed" }
  | { epoch: number; action: "vetoed"; reason: string; txHash: Hex }
  | { epoch: number; action: "waiting"; reason: string }
  | { epoch: number; action: "skipped"; reason: string }
  | { epoch: number; action: "error"; error: string };

export type RunSummary = {
  startedAt: string;
  finishedAt: string;
  closedNow: number;
  epochs: EpochOutcome[];
  /** What this pass raised (each also logged with the KEEPER_ALERT prefix): the watcher's on mainnet, plus refused
   *  payloads, failed claims and epoch errors on both chains. */
  alerts?: Alert[];
};

/**
 * Epochs that are not moving: skips other than "no leaves" (e.g. fees above free escrow), errors, and claims that keep
 * failing for some accounts (a bad leaf).
 */
export const stuckEpochs = (r: RunSummary | null): { epoch: number; reason: string }[] =>
  (r?.epochs ?? []).flatMap((e) => {
    if (e.action === "skipped" && e.reason !== "no leaves") return [{ epoch: e.epoch, reason: e.reason }];
    if (e.action === "error") return [{ epoch: e.epoch, reason: e.error }];
    if ((e.action === "finalized" || e.action === "claimed") && e.failed?.length) {
      return [{ epoch: e.epoch, reason: `claim failing for ${e.failed[0].account}: ${e.failed[0].reason}` }];
    }
    return [];
  });

/** Epochs held back on purpose: a guardian veto the API has not answered with a new root yet. */
export const parkedEpochs = (r: RunSummary | null): number[] =>
  (r?.epochs ?? [])
    .filter((e) => e.action === "marked-vetoed" || (e.action === "skipped" && e.reason.startsWith("vetoed all-clawed")))
    .map((e) => e.epoch);

const chunk = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

export async function runOnce(deps: Deps): Promise<RunSummary> {
  const startedAt = new Date().toISOString();
  const { api, log } = deps;

  // Mainnet: the guardian watcher first, before the keeper calls the API, so it runs (chain-only, failing closed) even
  // when the API is down, and a bad posted epoch is vetoed before anything else touches it.
  let watched: Awaited<ReturnType<typeof watch>> | null = null;
  const alerts: Alert[] = [];
  if (deps.kind === "mainnet") {
    try {
      watched = await watch(deps);
      alerts.push(...watched.alerts);
    } catch (e: any) {
      deps.watch.state.expectedPosterNonce = undefined; // no baseline this pass: do not compare next pass
      alerts.push(alert(log, "watcher-error", `watcher pass failed: ${e?.shortMessage ?? e?.message ?? String(e)}`));
    }
  }

  const epochs: EpochOutcome[] = [];
  let closedCount = 0;
  try {
    const closedNow = await api.close();
    closedCount = closedNow.length;
    log("closed epochs", { count: closedNow.length, epochs: closedNow.map((e) => e.epoch) });

    // Re-read everything the API still considers open (stateless; `close` output is a subset of `closed`).
    const [closed, posted] = await Promise.all([api.list("closed"), api.list("posted")]);
    const byEpoch = new Map<number, EpochPayload>();
    for (const p of [...closedNow, ...closed, ...posted]) byEpoch.set(p.epoch, p);
    const payloads = [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch);

    // An API computing epochs for another chain (or, on mainnet, not saying which) must not drive this keeper.
    const expected = deps.kind === "mainnet" ? BASE_MAINNET_CHAIN_ID : deps.chainId;
    const refused = chainIdProblem(payloads, expected, deps.kind === "mainnet");
    if (refused) {
      alerts.push(alert(log, "chain-mismatch", `${refused}: not acting on any epoch this pass`));
      return { startedAt, finishedAt: new Date().toISOString(), closedNow: closedCount, epochs, alerts };
    }

    for (const p of payloads) {
      const v = watched?.vetoed.get(p.epoch);
      if (v) {
        // reported to the API by the watcher; the next pass sees the API's re-closed epoch
        epochs.push({ epoch: p.epoch, action: "vetoed", ...v });
        continue;
      }
      try {
        const out = await processEpoch(deps, p, payloads);
        epochs.push(out);
        log(`epoch ${p.epoch}: ${out.action}`, out as unknown as Record<string, unknown>);
        if (out.action === "skipped" && out.reason.startsWith(REFUND_BLOCKED)) {
          alerts.push(alert(log, "refund-blocked", `epoch ${p.epoch} not posted: ${out.reason}`, { epoch: p.epoch }));
        }
      } catch (e: any) {
        const error = e?.shortMessage ?? e?.message ?? String(e);
        epochs.push({ epoch: p.epoch, action: "error", error });
        alerts.push(alert(log, "epoch-error", `epoch ${p.epoch}: ${error}`, { epoch: p.epoch }));
      }
    }
  } finally {
    watched?.finish();
  }
  for (const e of epochs) {
    if ((e.action === "finalized" || e.action === "claimed") && e.failed?.length) {
      for (const f of e.failed) alerts.push({ kind: "claim-failed", epoch: e.epoch, message: `${f.account}: ${f.reason}` });
    }
  }
  return { startedAt, finishedAt: new Date().toISOString(), closedNow: closedCount, epochs, alerts };
}

const REFUND_BLOCKED = "refunds over deposits";

/** `payloads`: every epoch the API listed this pass (mainnet: the refunds of the others count against deposits). */
export async function processEpoch(deps: Deps, p: EpochPayload, payloads: EpochPayload[] = [p]): Promise<EpochOutcome> {
  const { api, chain, log } = deps;
  const kind: SettlementKind = deps.kind ?? "v2";
  const epoch = BigInt(p.epoch);
  // Refunds exist only on the mainnet contract (missing = 0 there). On v2 a refund would be dropped from the leaf.
  const totalRefund = toWei(p.totalRefundUcld ?? 0);
  if (kind === "v2" && (totalRefund !== 0n || p.leaves?.some((l) => toWei(l.refundUcld ?? 0) !== 0n))) {
    return { epoch: p.epoch, action: "skipped", reason: "refunds are not supported by the v2 settlement (only Base mainnet has them)" };
  }
  // No leaves but fees: every provider entry was clawed (a failed sampled check, B-6) while the fees still burn and the
  // treasury still mints. Post it with the zero root the API computes for no leaves (epochRoot([])); it then finalizes
  // and settles with nothing to claim.
  if (!p.leaves?.length && toWei(p.feesBurnedUcld) === 0n) return { epoch: p.epoch, action: "skipped", reason: "no leaves" };

  const tree = p.leaves?.length ? buildTree(epoch, p.leaves, kind) : EMPTY_TREE;
  if (tree.root.toLowerCase() !== String(p.root).toLowerCase()) {
    log(`epoch ${p.epoch}: ROOT MISMATCH, not posting`, { apiRoot: p.root, rebuilt: tree.root, leaves: p.leaves?.length ?? 0 });
    return { epoch: p.epoch, action: "skipped", reason: `root mismatch (api ${p.root}, rebuilt ${tree.root})` };
  }
  const totals = {
    totalLaneA: toWei(p.totalLaneAUcld),
    totalLaneB: toWei(p.totalLaneBUcld),
    treasuryAmount: toWei(p.treasuryUcld),
    feesBurned: toWei(p.feesBurnedUcld),
  };
  const sums = sumLanes(tree.leaves);
  if (sums.laneA !== totals.totalLaneA || sums.laneB !== totals.totalLaneB) {
    return {
      epoch: p.epoch, action: "skipped",
      reason: `leaf sums (${sums.laneA}/${sums.laneB}) != totals (${totals.totalLaneA}/${totals.totalLaneB})`,
    };
  }
  if (sums.refund !== totalRefund) {
    return { epoch: p.epoch, action: "skipped", reason: `leaf sums: refunds ${sums.refund} != total refund ${totalRefund}` };
  }

  let on = await chain.getEpoch(epoch);
  const params = await chain.getParams();
  const now = await chain.now();

  // ---- not live on-chain: post ----
  if (on.status === EpochStatus.None || on.status === EpochStatus.Vetoed) {
    // Vetoed on-chain with this root: tell the API whatever it thinks (a missed /posted leaves it
    // 'closed'), so it re-closes with a corrected root. Never re-post the identical vetoed root.
    if (on.status === EpochStatus.Vetoed && on.root.toLowerCase() === tree.root.toLowerCase()) {
      // An all-clawed epoch always re-closes with the zero root (treasury entries cannot be clawed), so reporting the
      // veto would only loop: re-close, same root, veto reported again. Leave it as the guardian left it.
      if (tree.root === zeroHash) {
        return { epoch: p.epoch, action: "skipped", reason: "vetoed all-clawed epoch: the guardian's decision stands" };
      }
      await api.vetoed(p.epoch, "vetoed on-chain; re-close with a corrected root");
      return { epoch: p.epoch, action: "marked-vetoed" };
    }
    if (p.status === "posted") {
      return { epoch: p.epoch, action: "skipped", reason: "API says posted but nothing is on-chain (wrong contract or chain?)" };
    }
    if (epoch < params.genesisEpoch) {
      return { epoch: p.epoch, action: "skipped", reason: `epoch is before the contract's genesis epoch ${params.genesisEpoch} (set GENESIS_TIMESTAMP earlier at deploy)` };
    }
    const endsAt = (epoch + 1n) * params.epochSeconds;
    if (now < endsAt) return { epoch: p.epoch, action: "waiting", reason: `epoch ends at ${endsAt}, chain time ${now}` };
    if (deps.kind === "mainnet" && (await deps.chain.paused())) {
      log(`epoch ${p.epoch}: settlement paused by the guardian, not posting (retried next run)`);
      return { epoch: p.epoch, action: "waiting", reason: "settlement is paused: postEpoch is blocked until the timelock unpauses" };
    }
    const available = await chain.getEscrowAvailable();
    if (totals.feesBurned + totalRefund > available) {
      const what = totalRefund ? `fees ${totals.feesBurned} + refunds ${totalRefund}` : `fees ${totals.feesBurned}`;
      return { epoch: p.epoch, action: "skipped", reason: `${what} exceed free escrow ${available}` };
    }
    const allowance = await chain.getAllowance(epoch);
    if (totals.totalLaneB > allowance) {
      return { epoch: p.epoch, action: "skipped", reason: `lane B ${totals.totalLaneB} exceeds allowance ${allowance}` };
    }
    if (deps.kind === "mainnet" && totalRefund > 0n) {
      // The watcher would veto it (and the account's claims would revert for good): do not post it at all.
      const others = payloads.filter((q) => q.epoch !== p.epoch && q.leaves?.some((l) => toWei(l.refundUcld ?? 0) > 0n));
      const onOthers = await deps.chain.getEpochs(others.map((q) => BigInt(q.epoch)));
      const over = await refundsOverDeposits(
        deps.chain, tree, others.map((q, i) => ({ epoch: BigInt(q.epoch), status: onOthers[i].status, leaves: q.leaves })),
      );
      if (over) return { epoch: p.epoch, action: "skipped", reason: `${REFUND_BLOCKED}: ${over}` };
    }
    const txHash = await chain.postEpoch({ epoch, root: tree.root, ...totals, totalRefund });
    await api.posted(p.epoch, tree.root, txHash);
    return { epoch: p.epoch, action: "posted", txHash };
  }

  // ---- live on-chain: the API must agree on the root ----
  if (on.root.toLowerCase() !== tree.root.toLowerCase()) {
    log(`epoch ${p.epoch}: on-chain root differs from the API's leaves`, { onChain: on.root, api: tree.root });
    return { epoch: p.epoch, action: "skipped", reason: `on-chain root ${on.root} != api root ${tree.root}` };
  }
  if (p.status === "closed") {
    // the previous pass posted but failed to tell the API
    const tx = (await chain.findPostTx(epoch)) ?? zeroHash;
    await api.posted(p.epoch, tree.root, tx);
    log(`epoch ${p.epoch}: marked posted after the fact`, { tx });
  }

  let finalizeTx: Hex | undefined;
  if (on.status === EpochStatus.Posted) {
    const opensAt = on.postedAt + params.vetoDelaySeconds;
    if (now < opensAt) return { epoch: p.epoch, action: "waiting", reason: `veto window open until ${opensAt}, chain time ${now}` };
    finalizeTx = await chain.finalize(epoch);
    on = await chain.getEpoch(epoch);
  }

  // ---- finalized: claims ----
  const claimed = await claimAll(deps, epoch, tree, on.finalizedAt + params.vestBSeconds);
  if (claimed.done) {
    const tx = claimed.lastTx ?? finalizeTx ?? (await chain.findPostTx(epoch)) ?? zeroHash;
    await api.settled(p.epoch, tx);
  }
  const failed = claimed.failed.length ? { failed: claimed.failed } : {};
  if (finalizeTx) return { epoch: p.epoch, action: "finalized", txHash: finalizeTx, claims: claimed.count, settled: claimed.done, ...failed };
  if (claimed.count === 0 && !claimed.done && !claimed.failed.length) {
    return { epoch: p.epoch, action: "waiting", reason: `lane A paid; lane B vests at ${on.finalizedAt + params.vestBSeconds}` };
  }
  return { epoch: p.epoch, action: "claimed", claims: claimed.count, settled: claimed.done, txHash: claimed.lastTx, ...failed };
}

async function claimAll(deps: Deps, epoch: bigint, tree: ReturnType<typeof buildTree>, vestsAt: bigint) {
  const { chain, log } = deps;
  const now = await chain.now();
  const vested = now >= vestsAt;
  const accounts = tree.leaves.map((l) => l.account) as Address[];
  const flags = await chain.getLaneFlags(epoch, accounts);

  const entries: ClaimEntry[] = [];
  let stillVesting = 0;
  tree.leaves.forEach((l, i) => {
    const f = flags[i];
    const needA = l.laneA > 0n && (f & FLAG_A_CLAIMED) === 0;
    const bOpen = l.laneB > 0n && (f & (FLAG_B_CLAIMED | FLAG_B_VOID)) === 0;
    // mainnet: the refund is paid at once after finalize (no vest); always 0 on v2
    const needR = l.refund > 0n && (f & FLAG_R_CLAIMED) === 0;
    if (needA || needR || (bOpen && vested)) {
      entries.push({ account: l.account, laneA: l.laneA, laneB: l.laneB, refund: l.refund, proof: tree.proofs[i] });
    }
    if (bOpen && !vested) stillVesting++;
  });

  let lastTx: Hex | undefined;
  let count = 0;
  const failed: FailedClaim[] = [];

  async function claimPart(part: ClaimEntry[]): Promise<void> {
    try {
      lastTx = await chain.claimFor(epoch, part);
      count += part.length;
      log(`epoch ${epoch}: claimFor ${part.length} leaves`, { tx: lastTx, vested });
      return;
    } catch (e: any) {
      // One bad leaf (e.g. a refund above the account's deposits) reverts the whole batch: find it, claim the rest.
      const batchError = e?.shortMessage ?? e?.message ?? String(e);
      log(`epoch ${epoch}: claimFor batch of ${part.length} reverted, checking each entry alone`, { error: batchError });
      const good: ClaimEntry[] = [];
      let dropped = 0;
      for (const x of part) {
        const reason = await chain.simulateClaim(epoch, x);
        if (reason === null) good.push(x);
        else if (reason.startsWith("NothingToClaim")) dropped++; // claimed meanwhile (e.g. by the account itself)
        else {
          dropped++;
          failed.push({ account: x.account, reason });
          alert(log, "claim-failed", `epoch ${epoch} account ${x.account} skipped: ${reason}`, { epoch: Number(epoch), account: x.account });
        }
      }
      if (dropped) {
        if (good.length) await claimPart(good);
        return;
      }
      // Every entry passes alone: too big for one transaction (gas), or a cap only the sum reaches. Halve and retry;
      // a single entry that still reverts is not a bad leaf (nonce, RPC): leave the epoch to the next pass.
      if (part.length === 1) throw e;
      const half = Math.ceil(part.length / 2);
      await claimPart(part.slice(0, half));
      await claimPart(part.slice(half));
    }
  }
  const size = deps.claimChunk ?? (deps.kind === "mainnet" ? DEFAULT_CLAIM_CHUNK_MAINNET : DEFAULT_CLAIM_CHUNK);
  for (const part of chunk(entries, size)) await claimPart(part);
  // After this pass every lane and refund is paid or void, unless some lane B is still vesting or a claim failed.
  const done = stillVesting === 0 && failed.length === 0;
  return { count, lastTx, done, failed };
}
