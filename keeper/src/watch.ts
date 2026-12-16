/**
 * H3 guardian watcher (Base mainnet only; runs at the start of every keeper pass, same cron).
 *
 * For every epoch that is Posted on-chain and still inside its veto window, it rebuilds the root from the API's
 * leaves and checks, against the on-chain epoch:
 *   - the API knows the epoch at all (closed or posted), and its leaves rebuild to the on-chain root;
 *   - the API's totals equal the on-chain totals (lane A, lane B, treasury, fees burned, refunds);
 *   - the leaves sum to the on-chain totals (lane A, lane B, refunds);
 *   - no account's refunds (already paid + unclaimed refunds of epochs posted before this one + this one) pass what
 *     was deposited for it (`escrowOf`), which would make that account's claims revert for good.
 * On any mismatch it calls veto(epoch) from the VETOER key and reports through the API's /vetoed hook.
 *
 * Alerts (each one log line starting with "KEEPER_ALERT <kind>:", also returned in the run summary and /health):
 *   veto, veto-failed, late (an epoch ended more than 2 epoch lengths ago and is still not posted), low-balance
 *   (poster or vetoer ETH under the threshold), foreign-tx (the poster nonce moved by more than the keeper's own
 *   transactions), claim-failed (run.ts), watcher-error (run.ts).
 *
 * foreign-tx limits: the expected nonce lives in the Worker isolate's memory, so the first pass of a fresh isolate
 * only records a baseline, and a transaction sent from elsewhere between the end of one isolate and the start of the
 * next is not seen. A keeper transaction that was broadcast but whose send call then threw is not counted and will be
 * reported as foreign once. A keeper that does not run at all raises nothing here: watch GET /health from outside.
 */
import { formatEther, zeroHash, type Address, type Hex } from "viem";
import type { EpochPayload } from "./api";
import type { OnChainEpoch } from "./chain";
import { EpochStatus, FLAG_R_CLAIMED } from "./abi";
import { buildTree, sumLanes, toWei, type Tree } from "./tree";
import type { Logger, MainnetDeps } from "./run";

export const ALERT_PREFIX = "KEEPER_ALERT";
export type AlertKind = "veto" | "veto-failed" | "late" | "low-balance" | "foreign-tx" | "claim-failed" | "watcher-error";
export type Alert = { kind: AlertKind; message: string; epoch?: number };

/** Survives between passes only as long as the Worker isolate does. */
export type WatchState = { expectedPosterNonce?: number };
export type WatchOptions = { state: WatchState; minBalanceWei: bigint };

export function alert(log: Logger, kind: AlertKind, message: string, data?: Record<string, unknown> & { epoch?: number }): Alert {
  log(`${ALERT_PREFIX} ${kind}: ${message}`, { alert: kind, ...(data ?? {}) });
  return data?.epoch === undefined ? { kind, message } : { kind, message, epoch: data.epoch };
}

export type WatchResult = {
  /** Epochs vetoed this pass (already reported to the API): run.ts leaves them alone until the API re-closes them. */
  vetoed: Map<number, { reason: string; txHash: Hex }>;
  alerts: Alert[];
  /** Call at the end of the pass: records the poster nonce the next pass should find. */
  finish(): void;
};

const LATE_EPOCHS = 2n;

export async function watch(deps: MainnetDeps, payloads: EpochPayload[]): Promise<WatchResult> {
  const { api, chain, log, watch: opts } = deps;
  const alerts: Alert[] = [];
  const vetoed = new Map<number, { reason: string; txHash: Hex }>();
  const raise = (kind: AlertKind, message: string, data?: Record<string, unknown> & { epoch?: number }) =>
    alerts.push(alert(log, kind, message, data));

  // ---- poster key used elsewhere ----
  const sentBefore = chain.posterTxsSent();
  const nonce = await chain.getPosterNonce();
  const expected = opts.state.expectedPosterNonce;
  if (expected !== undefined && nonce !== expected) {
    raise("foreign-tx", `poster nonce is ${nonce}, the keeper expected ${expected}: a transaction it did not send (key used elsewhere?)`, { nonce, expected });
  }
  const finish = () => {
    opts.state.expectedPosterNonce = nonce + (chain.posterTxsSent() - sentBefore);
  };

  try {
    await checks();
  } catch (e: any) {
    // still return finish(): the keeper's own transactions this pass must not look foreign next pass
    raise("watcher-error", `watcher pass failed: ${e?.shortMessage ?? e?.message ?? String(e)}`);
  }
  return { vetoed, alerts, finish };

  async function checks() {
    // ---- balances ----
    const [posterBal, vetoerBal] = await Promise.all([chain.getPosterBalance(), chain.getVetoerBalance()]);
    if (posterBal < opts.minBalanceWei) {
      raise("low-balance", `poster balance ${formatEther(posterBal)} ETH is below ${formatEther(opts.minBalanceWei)} ETH`, { who: "poster" });
    }
    if (vetoerBal < opts.minBalanceWei) {
      raise("low-balance", `vetoer balance ${formatEther(vetoerBal)} ETH is below ${formatEther(opts.minBalanceWei)} ETH: it may not afford a veto`, { who: "vetoer" });
    }

    // ---- every epoch since genesis: a stolen poster key could post any unposted one ----
    const params = await chain.getParams();
    const now = await chain.now();
    const current = now / params.epochSeconds;
    const range: bigint[] = [];
    for (let e = params.genesisEpoch; e <= current; e++) range.push(e);
    const onList = await chain.getEpochs(range);
    const on = new Map<number, OnChainEpoch>();
    range.forEach((e, i) => on.set(Number(e), onList[i]));
    const byEpoch = new Map(payloads.map((p) => [p.epoch, p]));

    // posting order = finalize order = the order refunds become claimable
    const inWindow = [...on.entries()]
      .filter(([, x]) => x.status === EpochStatus.Posted && now < x.postedAt + params.vetoDelaySeconds)
      .sort(([ea, a], [eb, b]) => (a.postedAt === b.postedAt ? ea - eb : a.postedAt < b.postedAt ? -1 : 1));

    for (const [epoch, x] of inWindow) {
      const reason = await check(epoch, x);
      if (!reason) continue;
      try {
        const txHash = await chain.veto(BigInt(epoch));
        vetoed.set(epoch, { reason, txHash });
        raise("veto", `vetoed epoch ${epoch}: ${reason}`, { epoch, txHash });
        try {
          await api.vetoed(epoch, `watcher: ${reason}`, txHash);
        } catch (e: any) {
          log(`epoch ${epoch}: /vetoed failed after the veto (the next pass reports it)`, { error: e?.message ?? String(e) });
        }
      } catch (e: any) {
        raise("veto-failed", `could not veto epoch ${epoch} (${reason}): ${e?.shortMessage ?? e?.message ?? String(e)}`, { epoch });
      }
    }

    // ---- keeper late: an epoch the keeper should have posted, more than 2 epoch lengths after it ended ----
    for (const p of payloads) {
      const x = on.get(p.epoch);
      if (!x || (x.status !== EpochStatus.None && x.status !== EpochStatus.Vetoed)) continue;
      if (!p.leaves?.length && safeWei(p.feesBurnedUcld) === 0n) continue; // nothing to post
      const endedAt = (BigInt(p.epoch) + 1n) * params.epochSeconds;
      if (now > endedAt + LATE_EPOCHS * params.epochSeconds) {
        raise("late", `epoch ${p.epoch} ended at ${endedAt} and is still not posted (chain time ${now})`, { epoch: p.epoch });
      }
    }

    /** Why `epoch` must be vetoed, or null if the API's data matches it. */
    async function check(epoch: number, x: OnChainEpoch): Promise<string | null> {
      const p = byEpoch.get(epoch);
      if (!p) return "posted on-chain but the API has no closed or posted epoch with that number";
      let tree: Tree;
      let fromApi: { laneA: bigint; laneB: bigint; treasury: bigint; fees: bigint; refund: bigint };
      try {
        tree = p.leaves?.length ? buildTree(BigInt(epoch), p.leaves, "mainnet") : { root: zeroHash, leaves: [], leafHashes: [], proofs: [] };
        fromApi = {
          laneA: toWei(p.totalLaneAUcld), laneB: toWei(p.totalLaneBUcld), treasury: toWei(p.treasuryUcld),
          fees: toWei(p.feesBurnedUcld), refund: toWei(p.totalRefundUcld ?? 0),
        };
      } catch (e: any) {
        return `the API's epoch data is unusable: ${e?.message ?? String(e)}`;
      }
      if (tree.root.toLowerCase() !== x.root.toLowerCase()) return `root mismatch: on-chain ${x.root}, rebuilt from the API's leaves ${tree.root}`;
      const pairs: [string, bigint, bigint][] = [
        ["totalLaneA", x.totalLaneA, fromApi.laneA], ["totalLaneB", x.totalLaneB, fromApi.laneB],
        ["treasuryAmount", x.treasuryAmount, fromApi.treasury], ["feesBurned", x.feesBurned, fromApi.fees],
        ["totalRefund", x.totalRefund, fromApi.refund],
      ];
      for (const [name, chainV, apiV] of pairs) {
        if (chainV !== apiV) return `totals mismatch: ${name} on-chain ${chainV}, API ${apiV}`;
      }
      const sums = sumLanes(tree.leaves);
      const sumPairs: [string, bigint, bigint][] = [
        ["lane A", sums.laneA, x.totalLaneA], ["lane B", sums.laneB, x.totalLaneB], ["refund", sums.refund, x.totalRefund],
      ];
      for (const [name, sum, total] of sumPairs) {
        if (sum !== total) return `leaf sums mismatch: ${name} leaves sum to ${sum}, on-chain total ${total}`;
      }
      return refundsOverDeposits(epoch, x, tree);
    }

    async function refundsOverDeposits(epoch: number, x: OnChainEpoch, tree: Tree): Promise<string | null> {
      const mine = tree.leaves.filter((l) => l.refund > 0n);
      if (!mine.length) return null;
      const accounts = mine.map((l) => l.account);
      const owed = new Map<Address, bigint>(mine.map((l) => [l.account, l.refund]));
      // Unclaimed refunds of other live epochs posted before this one are paid first.
      for (const [other, y] of on) {
        if (other === epoch || vetoed.has(other)) continue;
        if (y.status !== EpochStatus.Posted && y.status !== EpochStatus.Finalized) continue;
        if (y.postedAt > x.postedAt || (y.postedAt === x.postedAt && other > epoch)) continue;
        const q = byEpoch.get(other);
        if (!q?.leaves?.length) continue;
        let t: Tree;
        try {
          t = buildTree(BigInt(other), q.leaves, "mainnet");
        } catch {
          continue; // that epoch's own check reports it
        }
        const theirs = t.leaves.filter((l) => l.refund > 0n && owed.has(l.account));
        if (!theirs.length) continue;
        const flags = y.status === EpochStatus.Finalized ? await chain.getLaneFlags(BigInt(other), theirs.map((l) => l.account)) : theirs.map(() => 0);
        theirs.forEach((l, i) => {
          if ((flags[i] & FLAG_R_CLAIMED) === 0) owed.set(l.account, owed.get(l.account)! + l.refund);
        });
      }
      const escrow = await chain.getAccountEscrow(accounts);
      for (let i = 0; i < accounts.length; i++) {
        const total = escrow[i].refundedTo + owed.get(accounts[i])!;
        if (total > escrow[i].escrowOf) {
          return `refunds for ${accounts[i]} would reach ${total}, above its deposits ${escrow[i].escrowOf} (escrowOf)`;
        }
      }
      return null;
    }
  }
}

function safeWei(v: string | number | undefined): bigint {
  try {
    return toWei(v ?? 0);
  } catch {
    return 0n;
  }
}
