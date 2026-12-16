/**
 * H3 guardian watcher (Base mainnet only). Runs first in every keeper pass (same cron), before the keeper touches the
 * API, and never depends on the API being up: every section has its own try/catch, so one failed read only loses that
 * section.
 *
 * For every epoch that is Posted on-chain and still inside its veto window it rebuilds the root from the API's leaves
 * and checks, against the on-chain epoch:
 *   - the API knows the epoch at all (closed or posted), and its leaves rebuild to the on-chain root;
 *   - the API's totals equal the on-chain totals (lane A, lane B, treasury, fees burned, refunds);
 *   - the leaves sum to the on-chain totals (lane A, lane B, refunds);
 *   - no account's refunds (already paid + unclaimed refunds of epochs posted before this one + this one) pass what
 *     was deposited for it (`escrowOf`, see refunds.ts).
 * On any mismatch it calls veto(epoch) from the VETOER key and reports through the API's /vetoed hook.
 *
 * Fail closed: an in-window epoch that cannot be checked (API down, API for another chain, a read that keeps failing)
 * is vetoed once it has stayed unverified for `unverifiedPasses` consecutive passes (default 3), or at once when less
 * than a quarter of its veto window is left (the pass count lives in isolate memory and may be lost).
 *
 * Alerts (each one log line starting with "KEEPER_ALERT <kind>:", also returned in the run summary and /health):
 *   veto, veto-unverified, veto-failed, unverified, api-unreachable, chain-mismatch, role-missing, paused, late,
 *   low-balance, foreign-tx, watcher-error; run.ts adds claim-failed, refund-blocked, epoch-error.
 *
 * foreign-tx limits: the expected nonce lives in the Worker isolate's memory, so the first pass of a fresh isolate
 * only records a baseline, and a transaction sent from elsewhere between the end of one isolate and the start of the
 * next is not seen. A keeper transaction that was broadcast but whose send call then threw is not counted and will be
 * reported as foreign once. A keeper that does not run at all raises nothing here: watch GET /health from outside.
 */
import { formatEther, zeroHash, type Hex } from "viem";
import { chainIdProblem, type EpochPayload } from "./api";
import type { OnChainEpoch } from "./chain";
import { BASE_MAINNET_CHAIN_ID, EpochStatus } from "./abi";
import { buildTree, sumLanes, toWei, type Tree } from "./tree";
import { refundsOverDeposits } from "./refunds";
import type { Logger, MainnetDeps } from "./run";

export const ALERT_PREFIX = "KEEPER_ALERT";
export type AlertKind =
  | "veto" | "veto-unverified" | "veto-failed" | "unverified" | "api-unreachable" | "chain-mismatch" | "role-missing"
  | "paused" | "late" | "low-balance" | "foreign-tx" | "watcher-error" | "claim-failed" | "refund-blocked" | "epoch-error";
export type Alert = { kind: AlertKind; message: string; epoch?: number };

/** Survives between passes only as long as the Worker isolate does. */
export type WatchState = { expectedPosterNonce?: number; unverified?: Map<number, number> };
export type WatchOptions = { state: WatchState; minBalanceWei: bigint; unverifiedPasses?: number };
export const DEFAULT_UNVERIFIED_PASSES = 3;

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
const errText = (e: any): string => e?.shortMessage ?? e?.message ?? String(e);

/** One retry, for a single flaky RPC answer. */
async function retry<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch {
    return f();
  }
}

export async function watch(deps: MainnetDeps): Promise<WatchResult> {
  const { api, chain, log, watch: opts } = deps;
  const alerts: Alert[] = [];
  const vetoed = new Map<number, { reason: string; txHash: Hex }>();
  const unverified = (opts.state.unverified ??= new Map());
  const passes = opts.unverifiedPasses ?? DEFAULT_UNVERIFIED_PASSES;
  const raise = (kind: AlertKind, message: string, data?: Record<string, unknown> & { epoch?: number }) => {
    alerts.push(alert(log, kind, message, data));
  };
  const section = async (name: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      raise("watcher-error", `${name}: ${errText(e)}`);
    }
  };

  // ---- poster key used elsewhere ----
  let finish = () => {
    opts.state.expectedPosterNonce = undefined; // no baseline this pass: compare nothing next pass
  };
  await section("poster nonce", async () => {
    const sentBefore = chain.posterTxsSent();
    const nonce = await retry(() => chain.getPosterNonce());
    const expected = opts.state.expectedPosterNonce;
    if (expected !== undefined && nonce !== expected) {
      raise("foreign-tx", `poster nonce is ${nonce}, the keeper expected ${expected}: a transaction it did not send (key used elsewhere?)`, { nonce, expected });
    }
    finish = () => {
      opts.state.expectedPosterNonce = nonce + (chain.posterTxsSent() - sentBefore);
    };
  });

  // ---- balances, roles, pause (chain only) ----
  await section("balances", async () => {
    const [posterBal, vetoerBal] = await Promise.all([retry(() => chain.getPosterBalance()), retry(() => chain.getVetoerBalance())]);
    if (posterBal < opts.minBalanceWei) {
      raise("low-balance", `poster balance ${formatEther(posterBal)} ETH is below ${formatEther(opts.minBalanceWei)} ETH`, { who: "poster" });
    }
    if (vetoerBal < opts.minBalanceWei) {
      raise("low-balance", `vetoer balance ${formatEther(vetoerBal)} ETH is below ${formatEther(opts.minBalanceWei)} ETH: it may not afford a veto`, { who: "vetoer" });
    }
  });
  await section("roles", async () => {
    const r = await retry(() => chain.getRoleStatus());
    if (!r.hasCode) {
      raise("role-missing", "no contract code at the settlement address: wrong address or chain");
      return;
    }
    if (!r.vetoer) raise("role-missing", "the vetoer key does not hold VETOER_ROLE: the watcher cannot veto", { who: "vetoer" });
    if (!r.poster) raise("role-missing", "the poster key does not hold POSTER_ROLE: nothing can be posted", { who: "poster" });
  });
  await section("pause", async () => {
    if (await retry(() => chain.paused())) raise("paused", "the settlement is paused: no epoch can be posted until the timelock unpauses");
  });

  // ---- the API's view (may be down; the chain checks below still run) ----
  let byEpoch: Map<number, EpochPayload> | null = null;
  let apiProblem = "";
  try {
    const [closed, posted] = await Promise.all([api.list("closed"), api.list("posted")]);
    const all = [...closed, ...posted];
    const bad = chainIdProblem(all, BASE_MAINNET_CHAIN_ID, true);
    if (bad) {
      apiProblem = bad;
      raise("chain-mismatch", bad);
    } else {
      byEpoch = new Map(all.map((p) => [p.epoch, p]));
    }
  } catch (e) {
    apiProblem = `API unreachable: ${errText(e)}`;
    raise("api-unreachable", `${apiProblem} (posted epochs cannot be verified)`);
  }

  // ---- every epoch since genesis: a stolen poster key could post any unposted one ----
  let params: Awaited<ReturnType<typeof chain.getParams>>;
  let now: bigint;
  const on = new Map<number, OnChainEpoch>();
  try {
    params = await retry(() => chain.getParams());
    now = await retry(() => chain.now());
    const range: bigint[] = [];
    for (let e = params.genesisEpoch; e <= now / params.epochSeconds; e++) range.push(e);
    const onList = await retry(() => chain.getEpochs(range));
    range.forEach((e, i) => on.set(Number(e), onList[i]));
  } catch (e) {
    raise("watcher-error", `cannot read the epochs on-chain: ${errText(e)}`);
    return { vetoed, alerts, finish };
  }

  // posting order = finalize order = the order refunds become claimable
  const inWindow = [...on.entries()]
    .filter(([, x]) => x.status === EpochStatus.Posted && now < x.postedAt + params.vetoDelaySeconds)
    .sort(([ea, a], [eb, b]) => (a.postedAt === b.postedAt ? ea - eb : a.postedAt < b.postedAt ? -1 : 1));
  for (const key of [...unverified.keys()]) if (!inWindow.some(([e]) => e === key)) unverified.delete(key);

  for (const [epoch, x] of inWindow) {
    let reason: string | null = null;
    let cannot = apiProblem;
    if (!cannot) {
      try {
        reason = await retry(() => check(epoch, x));
      } catch (e) {
        cannot = errText(e);
      }
    }
    if (cannot) {
      const count = (unverified.get(epoch) ?? 0) + 1;
      unverified.set(epoch, count);
      const left = x.postedAt + params.vetoDelaySeconds - now;
      if (count >= passes || left <= params.vetoDelaySeconds / 4n) {
        await veto(epoch, `unverified for ${count} pass(es) with ${left} s of the veto window left: ${cannot}`, "veto-unverified");
      } else {
        raise("unverified", `epoch ${epoch} could not be checked (${count}/${passes}): ${cannot}`, { epoch });
      }
      continue;
    }
    unverified.delete(epoch);
    if (reason) await veto(epoch, reason, "veto");
  }

  // ---- keeper late: an epoch the keeper should have posted, more than 2 epoch lengths after it ended ----
  for (const p of byEpoch?.values() ?? []) {
    const x = on.get(p.epoch);
    if (!x || (x.status !== EpochStatus.None && x.status !== EpochStatus.Vetoed)) continue;
    if (!p.leaves?.length && safeWei(p.feesBurnedUcld) === 0n) continue; // nothing to post
    const endedAt = (BigInt(p.epoch) + 1n) * params.epochSeconds;
    if (now > endedAt + LATE_EPOCHS * params.epochSeconds) {
      raise("late", `epoch ${p.epoch} ended at ${endedAt} and is still not posted (chain time ${now})`, { epoch: p.epoch });
    }
  }

  return { vetoed, alerts, finish };

  async function veto(epoch: number, reason: string, kind: "veto" | "veto-unverified") {
    try {
      const txHash = await chain.veto(BigInt(epoch));
      vetoed.set(epoch, { reason, txHash });
      unverified.delete(epoch);
      raise(kind, `vetoed epoch ${epoch}: ${reason}`, { epoch, txHash });
      try {
        await api.vetoed(epoch, `watcher: ${reason}`, txHash);
      } catch (e) {
        log(`epoch ${epoch}: /vetoed failed after the veto (the next pass reports it)`, { error: errText(e) });
      }
    } catch (e) {
      raise("veto-failed", `could not veto epoch ${epoch} (${reason}): ${errText(e)}`, { epoch });
    }
  }

  /** Why `epoch` must be vetoed, or null if the API's data matches it. Throws when a chain read fails. */
  async function check(epoch: number, x: OnChainEpoch): Promise<string | null> {
    const p = byEpoch!.get(epoch);
    if (!p) return "posted on-chain but the API has no closed or posted epoch with that number";
    let tree: Tree;
    let fromApi: { laneA: bigint; laneB: bigint; treasury: bigint; fees: bigint; refund: bigint };
    try {
      tree = p.leaves?.length ? buildTree(BigInt(epoch), p.leaves, "mainnet") : { root: zeroHash, leaves: [], leafHashes: [], proofs: [] };
      fromApi = {
        laneA: toWei(p.totalLaneAUcld), laneB: toWei(p.totalLaneBUcld), treasury: toWei(p.treasuryUcld),
        fees: toWei(p.feesBurnedUcld), refund: toWei(p.totalRefundUcld ?? 0),
      };
    } catch (e) {
      return `the API's epoch data is unusable: ${errText(e)}`;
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
    // Unclaimed refunds of other live epochs posted before this one are paid first.
    const earlier = [...on]
      .filter(([other, y]) => other !== epoch && !vetoed.has(other) && (y.postedAt < x.postedAt || (y.postedAt === x.postedAt && other < epoch)))
      .map(([other, y]) => ({ epoch: BigInt(other), status: y.status, leaves: byEpoch!.get(other)?.leaves }));
    return refundsOverDeposits(chain, tree, earlier);
  }
}

function safeWei(v: string | number | undefined): bigint {
  try {
    return toWei(v ?? 0);
  } catch {
    return 0n;
  }
}
