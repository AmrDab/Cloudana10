/**
 * The mainnet refund bound, shared by the watcher (veto a posted epoch) and the keeper (do not post one): an account's
 * refunds over all epochs can never pass what was deposited for it (`refundedTo + refund <= escrowOf`), and a leaf
 * that would pass it makes that account's whole claim (lanes included) revert for good.
 */
import { getAddress, type Address } from "viem";
import type { ApiLeaf } from "./tree";
import type { MainnetChain } from "./chain";
import { EpochStatus, FLAG_R_CLAIMED } from "./abi";
import { buildTree, type Tree } from "./tree";

/** An epoch whose unclaimed refunds are paid before the one being checked. */
export type EarlierEpoch = { epoch: bigint; status: EpochStatus; leaves?: ApiLeaf[] };

const sumByAccount = (tree: Tree): Map<Address, bigint> => {
  const m = new Map<Address, bigint>();
  for (const l of tree.leaves) {
    if (l.refund === 0n) continue;
    const a = getAddress(l.account);
    m.set(a, (m.get(a) ?? 0n) + l.refund); // a duplicated account adds up, never last-wins
  }
  return m;
};

/**
 * Why paying `tree`'s refunds after the unclaimed refunds of `earlier` (only its Posted and Finalized epochs count)
 * would take some account past its deposits; null if every account stays within `escrowOf`.
 */
export async function refundsOverDeposits(chain: MainnetChain, tree: Tree, earlier: EarlierEpoch[]): Promise<string | null> {
  const owed = sumByAccount(tree);
  if (!owed.size) return null;
  for (const y of earlier) {
    if (y.status !== EpochStatus.Posted && y.status !== EpochStatus.Finalized) continue;
    if (!y.leaves?.length) continue;
    let t: Tree;
    try {
      t = buildTree(y.epoch, y.leaves, "mainnet");
    } catch {
      continue; // that epoch's own checks report it
    }
    const theirs = [...sumByAccount(t)].filter(([a]) => owed.has(a));
    if (!theirs.length) continue;
    const flags = y.status === EpochStatus.Finalized ? await chain.getLaneFlags(y.epoch, theirs.map(([a]) => a)) : theirs.map(() => 0);
    theirs.forEach(([a, r], i) => {
      if ((flags[i] & FLAG_R_CLAIMED) === 0) owed.set(a, owed.get(a)! + r);
    });
  }
  const accounts = [...owed.keys()];
  const escrow = await chain.getAccountEscrow(accounts);
  for (let i = 0; i < accounts.length; i++) {
    const total = escrow[i].refundedTo + owed.get(accounts[i])!;
    if (total > escrow[i].escrowOf) {
      return `refunds for ${accounts[i]} would reach ${total}, above its deposits ${escrow[i].escrowOf} (escrowOf)`;
    }
  }
  return null;
}
