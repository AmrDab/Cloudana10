/**
 * Property-style soak for CloudanaSettlementMainnet: random weekly epochs over ~4.6 simulated years
 * (PROP_EPOCHS=240 by default, so the year-4 halving is crossed). Several users deposit; each epoch spends part of
 * their escrow as fees and refunds part of what is left; lane B is often maxed; periodic veto + re-post (vetoer and
 * guardian), claws, pauses between post and finalize, refunds claimed late, over-limit posts that must revert, and
 * double claims that must revert. The token runs with the mainnet ceiling (10%/yr net), so any claim the ceiling
 * blocked would fail the run. After every epoch:
 *   totalSupply == genesis - fees burned + lane A + lane B + treasury minted
 *   lane A + treasury minted <= 98% of fees burned
 *   subsidyByYear(y) <= annualSubsidyCap(y) and totalSupply <= genesis + sum of annual caps so far
 *   balanceOf(settlement) == totalEscrow + refundsOwed        (the accounting identity)
 *   totalEscrow == sum of users' unspent escrow (model); pendingBurn == pendingRefund == 0
 *   refunds paid <= refunds reserved; refundsOwed == reserved - paid; fees + refunds paid <= deposits;
 *   refundedTo(user) <= escrowOf(user)
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { CLD, DAY, GENESIS_SUPPLY, Leaf, claimArgs, setup, split, tree } from "./helpers";

const N_EPOCHS = Number(process.env.PROP_EPOCHS ?? 240);
const N_PROVIDERS = 8;
const EPOCH_SECONDS = 7n * DAY;
const VETO = DAY;
const VEST = 7n * DAY;

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261216);
const randBig = (max: bigint) => (max <= 0n ? 0n : (BigInt(Math.floor(rand() * 1e9)) * max) / 1_000_000_000n);

function splitRandom(total: bigint, addrs: string[]): Map<string, bigint> {
  const w = addrs.map(() => BigInt(1 + Math.floor(rand() * 1_000_000)));
  const W = w.reduce((a, b) => a + b, 0n);
  const out = new Map<string, bigint>();
  let given = 0n;
  addrs.forEach((a, i) => { const v = (total * w[i]) / W; out.set(a, v); given += v; });
  out.set(addrs[0], out.get(addrs[0])! + total - given);
  return out;
}

describe(`CloudanaSettlementMainnet property soak (${N_EPOCHS} weekly epochs)`, function () {
  this.timeout(0);

  it("supply, fee split, schedule, refund and escrow invariants hold under random sequences", async () => {
    const s = await setup({ epochSeconds: EPOCH_SECONDS, vetoDelay: VETO, vestB: VEST, escrow: 0n });
    const { token, settlement, sAddr, poster, guardian, vetoer, admin, treasury, stranger } = s;
    const signers = await ethers.getSigners();
    const users = signers.slice(10, 14);
    const providers = Array.from({ length: N_PROVIDERS }, (_, i) =>
      ethers.getAddress("0x" + ethers.keccak256(ethers.toUtf8Bytes(`mainnet-prov-${i}`)).slice(26)));
    providers[0] = users[0].address; // one user is also a provider: lanes and refund in the same leaf
    for (const u of users) {
      await token.connect(treasury).transfer(u.address, 1_000_000n * CLD);
      await token.connect(u).approve(sAddr, ethers.MaxUint256);
    }

    const unspent = new Map<string, bigint>(users.map((u) => [u.address, 0n]));
    let sumDeposits = 0n, sumFees = 0n, sumA = 0n, sumB = 0n, sumT = 0n, reserved = 0n, paid = 0n;
    let vetoes = 0, rejected = 0, claws = 0, pauses = 0, doubleClaims = 0, lateRefunds = 0;
    type Done = { epoch: bigint; t: ReturnType<typeof tree>; leaves: Leaf[]; clawed: Set<string>; refundsLeft: number[] };
    const done: Done[] = [];
    const capByYear = new Map<bigint, bigint>();

    const claimAll = async (e: Done, idx: number[]) => {
      if (!idx.length) return;
      const a = claimArgs(e.t, idx);
      await settlement.claimFor(e.epoch, a.accounts, a.laneAs, a.laneBs, a.refunds, a.proofs);
    };

    for (let k = 0; k < N_EPOCHS; k++) {
      const epoch = s.epoch + 2n + BigInt(k); // the first epoch not yet elapsed after setup, so every step moves time on
      const endsAt = (epoch + 1n) * EPOCH_SECONDS + 1n;
      if (endsAt > BigInt(await time.latest())) await time.increaseTo(endsAt);

      // deposits
      for (const u of users) {
        if (rand() < 0.5) {
          const amt = BigInt(1 + Math.floor(rand() * 200)) * CLD;
          await settlement.connect(u).deposit(amt);
          unspent.set(u.address, unspent.get(u.address)! + amt);
          sumDeposits += amt;
        }
      }
      const free = [...unspent.values()].reduce((a, b) => a + b, 0n);
      expect(await settlement.totalEscrow()).to.equal(free);

      // fees spent from users' escrow; refunds of part of what is left
      let fees = randBig((free * 6n) / 10n);
      fees -= fees % 100n; // a multiple of 100 wei, so the 95% / 3% split is exact
      let toSpend = fees;
      for (const u of users) {
        const take = toSpend < unspent.get(u.address)! ? toSpend : unspent.get(u.address)!;
        unspent.set(u.address, unspent.get(u.address)! - take);
        toSpend -= take;
      }
      fees -= toSpend;
      const refundOf = new Map<string, bigint>();
      for (const u of users) {
        if (rand() < 0.35) {
          const r = randBig(unspent.get(u.address)!);
          if (r > 0n) { refundOf.set(u.address, r); unspent.set(u.address, unspent.get(u.address)! - r); }
        }
      }
      const refund = [...refundOf.values()].reduce((a, b) => a + b, 0n);

      const { laneA, treasury: tMin } = split(fees);
      const maxAT = (fees * 9800n) / 10_000n;
      const tAmt = rand() < 0.2 ? tMin + randBig(maxAT - laneA - tMin) : tMin;
      const cap = await settlement.allowance(epoch);
      const laneB = rand() < 0.5 ? cap : randBig(cap);

      // over-limit posts revert and leave nothing behind
      const r = rand();
      if (r < 0.08) {
        await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, laneA, laneB, tAmt, fees, free - fees + 1n))
          .to.be.revertedWithCustomError(settlement, "FeesExceedEscrow");
        rejected++;
      } else if (r < 0.14) {
        await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, maxAT - tAmt + 1n, laneB, tAmt, fees, refund))
          .to.be.revertedWithCustomError(settlement, "LaneAExceedsFees");
        rejected++;
      } else if (r < 0.2) {
        await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, laneA, cap + 1n, tAmt, fees, refund))
          .to.be.revertedWithCustomError(settlement, "LaneBExceedsAllowance");
        rejected++;
      }
      expect(await settlement.pendingBurn()).to.equal(0n);
      expect(await settlement.pendingRefund()).to.equal(0n);

      // leaves: providers get lanes, users get refunds (users[0] may get both)
      const recipients = [...providers].sort(() => rand() - 0.5).slice(0, 2 + Math.floor(rand() * (N_PROVIDERS - 2)));
      const aSplit = splitRandom(laneA, recipients);
      const bSplit = laneB > 0n ? splitRandom(laneB, recipients.slice(0, 1 + Math.floor(rand() * recipients.length))) : new Map<string, bigint>();
      const accounts = [...new Set([...recipients, ...refundOf.keys()])];
      const leaves: Leaf[] = accounts.map((a) => [a, aSplit.get(a) ?? 0n, bSplit.get(a) ?? 0n, refundOf.get(a) ?? 0n]);
      const t = tree(epoch, leaves);

      if (k % 10 === 9) {
        const bad = tree(epoch, [[stranger.address, laneA, laneB, refund]]);
        await settlement.connect(poster).postEpoch(epoch, bad.root, laneA, laneB, tAmt, fees, refund);
        expect(await settlement.pendingRefund()).to.equal(refund);
        await settlement.connect(k % 20 === 9 ? vetoer : guardian).veto(epoch);
        expect(await settlement.pendingRefund()).to.equal(0n);
        expect(await settlement.allowance(epoch)).to.equal(cap);
        vetoes++;
      }
      await settlement.connect(poster).postEpoch(epoch, t.root, laneA, laneB, tAmt, fees, refund);
      const y = await settlement.yearOf(epoch);
      capByYear.set(y, await settlement.annualSubsidyCap(epoch));

      // sometimes pause between post and finalize: finalize and claims must still work
      const pausedNow = k % 15 === 7;
      if (pausedNow) {
        await settlement.connect(guardian).pause();
        await expect(settlement.connect(users[1]).deposit(1n)).to.be.revertedWithCustomError(settlement, "EnforcedPause");
        await expect(settlement.connect(poster).postEpoch(epoch + 1n, ethers.ZeroHash, 0, 0, 0, 0, 0))
          .to.be.revertedWithCustomError(settlement, "EnforcedPause");
        pauses++;
      }

      await time.increase(VETO);
      await settlement.finalize(epoch);
      sumFees += fees; sumT += tAmt; reserved += refund;
      expect(await settlement.pendingBurn()).to.equal(0n);
      expect(await settlement.pendingRefund()).to.equal(0n);

      // lane A now; refunds now, except some left for a later epoch
      const refundsLeft: number[] = [];
      const idxNow: number[] = [];
      leaves.forEach((l, i) => {
        const lateRefund = l[3] > 0n && rand() < 0.25;
        if (lateRefund) refundsLeft.push(i);
        if (l[1] > 0n || (l[3] > 0n && !lateRefund)) idxNow.push(i);
      });
      if (refundsLeft.length) {
        // a leaf whose refund waits but whose lane A is due: claim lane A now; the refund goes with it, so only
        // leaves without lane A can wait.
        for (const i of [...refundsLeft]) if (leaves[i][1] > 0n) refundsLeft.splice(refundsLeft.indexOf(i), 1);
        lateRefunds += refundsLeft.length;
      }
      await claimAll({ epoch, t, leaves, clawed: new Set(), refundsLeft }, idxNow.filter((i) => !refundsLeft.includes(i)));
      sumA += laneA;
      paid += leaves.reduce((acc, l, i) => acc + (refundsLeft.includes(i) ? 0n : l[3]), 0n);
      const eNow = await settlement.epochs(epoch);
      expect(eNow.mintedA).to.equal(laneA);
      expect(eNow.refunded).to.be.lte(eNow.totalRefund);

      // double claim of something already paid (and lane B not vested) reverts
      const j = idxNow.find((i) => !refundsLeft.includes(i));
      if (j !== undefined) {
        await expect(settlement.claim(epoch, leaves[j][0], leaves[j][1], leaves[j][2], leaves[j][3], t.getProof(j)))
          .to.be.revertedWithCustomError(settlement, "NothingToClaim");
        doubleClaims++;
      }

      const clawed = new Set<string>();
      if (k % 7 === 3) {
        const i = leaves.findIndex((l) => l[2] > 0n);
        if (i >= 0) {
          await settlement.connect(guardian).clawLaneB(epoch, leaves[i][0], leaves[i][1], leaves[i][2], leaves[i][3], t.getProof(i));
          clawed.add(leaves[i][0]);
          claws++;
        }
      }
      if (pausedNow) await settlement.connect(admin).unpause();
      done.push({ epoch, t, leaves, clawed, refundsLeft });

      // late refunds from the previous epoch
      if (done.length >= 2) {
        const p = done[done.length - 2];
        if (p.refundsLeft.length) {
          await claimAll(p, p.refundsLeft);
          paid += p.refundsLeft.reduce((acc, i) => acc + p.leaves[i][3], 0n);
          p.refundsLeft = [];
        }
      }
      // lane B two epochs back has vested (finalized + 7 d <= now)
      if (done.length >= 3) {
        const p = done[done.length - 3];
        expect(BigInt(await time.latest())).to.be.gte(await settlement.laneBVestsAt(p.epoch));
        const idxB = p.leaves.map((l, i) => (l[2] > 0n && !p.clawed.has(l[0]) ? i : -1)).filter((i) => i >= 0);
        await claimAll(p, idxB);
        const expectedB = p.leaves.reduce((acc, l) => acc + (p.clawed.has(l[0]) ? 0n : l[2]), 0n);
        const e = await settlement.epochs(p.epoch);
        expect(e.mintedB).to.equal(expectedB);
        expect(e.mintedB).to.be.lte(e.totalLaneB);
        expect(e.refunded).to.equal(e.totalRefund);
        sumB += expectedB;
      }

      // invariants
      const supply = await token.totalSupply();
      expect(supply).to.equal(GENESIS_SUPPLY - sumFees + sumA + sumB + sumT);
      expect((sumA + sumT) * 10_000n).to.be.lte(sumFees * 9800n);
      let capsSoFar = 0n;
      for (const [yy, c] of capByYear) {
        expect(await settlement.subsidyByYear(yy)).to.be.lte(c);
        capsSoFar += c;
      }
      expect(supply).to.be.lte(GENESIS_SUPPLY + capsSoFar);
      const escrow = await settlement.totalEscrow();
      const owed = await settlement.refundsOwed();
      expect(await token.balanceOf(sAddr)).to.equal(escrow + owed);
      expect(escrow).to.equal([...unspent.values()].reduce((a, b) => a + b, 0n));
      expect(paid).to.be.lte(reserved);
      expect(owed).to.equal(reserved - paid);
      expect(sumFees + paid).to.be.lte(sumDeposits);
      for (const u of users) expect(await settlement.refundedTo(u.address)).to.be.lte(await settlement.escrowOf(u.address));
    }

    const lastYear = await settlement.yearOf(s.epoch + 2n + BigInt(N_EPOCHS - 1));
    console.log(
      `      soak: ${N_EPOCHS} epochs (to schedule year ${lastYear}), ${vetoes} vetoes, ${rejected} rejected posts, ${claws} claws, ` +
      `${pauses} pauses, ${doubleClaims} double claims refused, ${lateRefunds} late refunds; deposits ${ethers.formatEther(sumDeposits)}, ` +
      `fees ${ethers.formatEther(sumFees)}, refunds ${ethers.formatEther(paid)}, lane B ${ethers.formatEther(sumB)} CLD`,
    );
    expect(vetoes).to.be.gt(0);
    expect(rejected).to.be.gt(0);
    expect(claws).to.be.gt(0);
    expect(pauses).to.be.gt(0);
    expect(lateRefunds).to.be.gt(0);
    if (N_EPOCHS >= 240) expect(lastYear).to.be.gte(4n); // crossed the first halving
  });
});
