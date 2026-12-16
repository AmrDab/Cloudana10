import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { CLD, DAY, GENESIS_SUPPLY, YEAR, claimArgs, setup, split, tree } from "./helpers";

const ACCT = (n: number) => ethers.getAddress("0x" + n.toString(16).padStart(40, "0"));

describe("CloudanaSettlementMainnet", () => {
  describe("leaf format", () => {
    it("matches OZ StandardMerkleTree and the API vector (client/api/tests/epoch-merkle-mainnet.test.ts)", async () => {
      const { settlement } = await setup({ escrow: 0n });
      const W = 10n ** 12n;
      expect(await settlement.leafOf(498_000n, ACCT(0xa1), 950n * W, 250n * W, 40n * W))
        .to.equal("0xb7eb6dc833b9038eb017c46c93498122225562c096f55a612c25132543f9d330");
      const t = tree(498_000n, [[ACCT(0xa3), 0n, 0n, 7n * W]]);
      expect(await settlement.leafOf(498_000n, ACCT(0xa3), 0n, 0n, 7n * W)).to.equal(t.leafHash([498_000n, ACCT(0xa3), 0n, 0n, 7n * W]));
    });
  });

  describe("subsidy schedule (M0.1): 4% of genesis/yr, halving every 4 years, 1% floor", () => {
    it("rate and annual cap at years 0, 3, 4, 7, 8, 20", async () => {
      const { settlement, genesis } = await setup({ escrow: 0n });
      const cases: [bigint, bigint][] = [[0n, 400n], [3n, 400n], [4n, 200n], [7n, 200n], [8n, 100n], [20n, 100n]];
      for (const [y, bps] of cases) {
        const t = genesis + y * YEAR;
        expect(await settlement.rateBpsAt(t), `year ${y}`).to.equal(bps);
        expect(await settlement.rateBpsAt(t + YEAR - 1n), `end of year ${y}`).to.equal(bps);
        // annualSubsidyCap for an epoch starting a little after the year begins
        const epoch = (t + DAY) / DAY;
        expect(await settlement.annualSubsidyCap(epoch), `cap year ${y}`).to.equal((GENESIS_SUPPLY * bps) / 10_000n);
      }
      expect(await settlement.rateBpsAt(genesis + 4n * YEAR - 1n)).to.equal(400n);
      expect(await settlement.rateBpsAt(genesis + 8n * YEAR - 1n)).to.equal(200n);
      expect(await settlement.rateBpsAt(genesis + 1000n * YEAR)).to.equal(100n);
      expect(await settlement.rateBpsAt(0n)).to.equal(400n); // before genesis counts as year 0
    });

    it("is based on the fixed genesis supply, not the current supply", async () => {
      const { settlement, token, treasury, epoch } = await setup({ escrow: 0n });
      const before = await settlement.annualSubsidyCap(epoch);
      expect(before).to.equal(4_000_000n * CLD);
      await token.connect(treasury).burn(30_000_000n * CLD);
      expect(await settlement.annualSubsidyCap(epoch)).to.equal(before);
      expect(await settlement.allowance(epoch)).to.equal((before * DAY) / YEAR);
    });

    it("caps lane B per epoch at the pro-rata allowance", async () => {
      const { settlement, poster, epoch } = await setup({ escrow: 0n });
      const cap = await settlement.allowance(epoch);
      await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, cap + 1n, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "LaneBExceedsAllowance");
      await settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, cap, 0, 0, 0);
      expect(await settlement.subsidyByYear(0)).to.equal(cap);
    });
  });

  describe("token ceiling and finalize", () => {
    it("finalize never reverts on the token's net ceiling: its own burn makes room for the treasury share", async () => {
      const s = await setup({ escrow: 100n * CLD });
      const { settlement, token, poster, admin, stranger, treasury, epoch } = s;
      const fees = 100n * CLD;
      const tAmt = 98n * CLD; // the largest treasury share the split allows (lane A 0)
      await settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, 0, tAmt, fees, 0);
      // another minter uses up the whole yearly ceiling before finalize
      await token.connect(admin).grantRole(await token.MINTER_ROLE(), stranger.address);
      await token.connect(stranger).mint(stranger.address, await token.mintRemainingThisYear());
      expect(await token.mintRemainingThisYear()).to.equal(0n);
      await time.increase(s.vetoDelay);
      const before = await token.balanceOf(treasury.address);
      await settlement.finalize(epoch);
      expect(await token.balanceOf(treasury.address)).to.equal(before + tAmt);
      expect(await token.mintRemainingThisYear()).to.equal(fees - tAmt);
    });
  });

  describe("V2 rules kept", () => {
    it("enforces treasury >= 3%, lane A + treasury <= 98%, elapsed epoch, genesis epoch, single post", async () => {
      const { settlement, poster, epoch } = await setup({ escrow: 100n * CLD });
      const fees = 100n * CLD;
      await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, 0, 3n * CLD - 1n, fees, 0))
        .to.be.revertedWithCustomError(settlement, "TreasuryBelowMin");
      await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 95n * CLD + 1n, 0, 3n * CLD, fees, 0))
        .to.be.revertedWithCustomError(settlement, "LaneAExceedsFees");
      await expect(settlement.connect(poster).postEpoch(epoch + 2n, ethers.ZeroHash, 0, 0, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "EpochNotElapsed");
      await expect(settlement.connect(poster).postEpoch(epoch - 1n, ethers.ZeroHash, 0, 0, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "EpochBeforeGenesis");
      await settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 95n * CLD, 0, 3n * CLD, fees, 0);
      await expect(settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, 0, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "AlreadyPosted");
    });

    it("burns fees, mints treasury and lane A, vests and claws lane B (lane A and refund untouched by the claw)", async () => {
      const { settlement, token, poster, guardian, treasury, user, provA, epoch, vetoDelay, vestB } = await setup({ escrow: 100n * CLD });
      const fees = 60n * CLD;
      const { laneA, treasury: tAmt } = split(fees);
      const laneB = 10n * CLD;
      const t = tree(epoch, [[provA.address, laneA, laneB, 0n], [user.address, 0n, 0n, 40n * CLD]]);
      await settlement.connect(poster).postEpoch(epoch, t.root, laneA, laneB, tAmt, fees, 40n * CLD);
      await time.increase(vetoDelay);
      const supply0 = await token.totalSupply();
      const tBal0 = await token.balanceOf(treasury.address);
      await settlement.finalize(epoch);
      expect(await token.totalSupply()).to.equal(supply0 - fees + tAmt);
      expect(await token.balanceOf(treasury.address)).to.equal(tBal0 + tAmt);
      // guardian claws provA's lane B; lane A still claimable afterwards
      await settlement.connect(guardian).clawLaneB(epoch, provA.address, laneA, laneB, 0n, t.getProof(0));
      await settlement.claim(epoch, provA.address, laneA, laneB, 0n, t.getProof(0));
      expect(await token.balanceOf(provA.address)).to.equal(laneA);
      // the user's refund is unaffected by any claw
      await settlement.claim(epoch, user.address, 0n, 0n, 40n * CLD, t.getProof(1));
      await time.increase(vestB);
      await expect(settlement.claim(epoch, provA.address, laneA, laneB, 0n, t.getProof(0)))
        .to.be.revertedWithCustomError(settlement, "NothingToClaim");
    });
  });

  describe("refunds (M0.4)", () => {
    async function posted() {
      const s = await setup({ escrow: 100n * CLD });
      const fees = 30n * CLD;
      const refund = 50n * CLD;
      const { laneA, treasury: tAmt } = split(fees);
      const t = tree(s.epoch, [[s.provA.address, laneA, 0n, 0n], [s.user.address, 0n, 0n, refund]]);
      await s.settlement.connect(s.poster).postEpoch(s.epoch, t.root, laneA, 0, tAmt, fees, refund);
      return { ...s, fees, refund, laneA, tAmt, t };
    }

    it("post reserves the refund out of free escrow; fees + refund must fit", async () => {
      const s = await setup({ escrow: 100n * CLD });
      await expect(s.settlement.connect(s.poster).postEpoch(s.epoch, ethers.ZeroHash, 0, 0, 3n * CLD, 60n * CLD, 40n * CLD + 1n))
        .to.be.revertedWithCustomError(s.settlement, "FeesExceedEscrow").withArgs(100n * CLD + 1n, 100n * CLD);
      await s.settlement.connect(s.poster).postEpoch(s.epoch, ethers.ZeroHash, 0, 0, 3n * CLD, 60n * CLD, 40n * CLD);
      expect(await s.settlement.pendingBurn()).to.equal(60n * CLD);
      expect(await s.settlement.pendingRefund()).to.equal(40n * CLD);
      // nothing left for the next epoch
      await expect(s.settlement.connect(s.poster).postEpoch(s.epoch + 1n, ethers.ZeroHash, 0, 0, 0, 0, 1n))
        .to.be.revertedWithCustomError(s.settlement, "FeesExceedEscrow").withArgs(1n, 0n);
    });

    it("veto releases the reservation and the epoch can be re-posted", async () => {
      const s = await posted();
      await s.settlement.connect(s.vetoer).veto(s.epoch);
      expect(await s.settlement.pendingRefund()).to.equal(0n);
      expect(await s.settlement.pendingBurn()).to.equal(0n);
      await s.settlement.connect(s.poster).postEpoch(s.epoch, s.t.root, s.laneA, 0, s.tAmt, s.fees, s.refund);
      expect(await s.settlement.pendingRefund()).to.equal(s.refund);
    });

    it("finalize moves the refund out of totalEscrow into refundsOwed; refund-only claim works right away", async () => {
      const s = await posted();
      await expect(s.settlement.claim(s.epoch, s.user.address, 0n, 0n, s.refund, s.t.getProof(1)))
        .to.be.revertedWithCustomError(s.settlement, "NotFinalized");
      await time.increase(s.vetoDelay);
      await s.settlement.finalize(s.epoch);
      expect(await s.settlement.totalEscrow()).to.equal(100n * CLD - s.fees - s.refund);
      expect(await s.settlement.refundsOwed()).to.equal(s.refund);
      expect(await s.settlement.pendingRefund()).to.equal(0n);
      expect(await s.token.balanceOf(s.sAddr)).to.equal((await s.settlement.totalEscrow()) + (await s.settlement.refundsOwed()));

      const supply = await s.token.totalSupply();
      const bal = await s.token.balanceOf(s.user.address);
      await expect(s.settlement.claim(s.epoch, s.user.address, 0n, 0n, s.refund, s.t.getProof(1)))
        .to.emit(s.settlement, "Claimed").withArgs(s.epoch, s.user.address, 0n, 0n, s.refund);
      expect(await s.token.balanceOf(s.user.address)).to.equal(bal + s.refund);
      expect(await s.token.totalSupply()).to.equal(supply); // transferred, not minted
      expect(await s.settlement.refundsOwed()).to.equal(0n);
      expect(await s.settlement.refundedTo(s.user.address)).to.equal(s.refund);
      const e = await s.settlement.epochs(s.epoch);
      expect(e.refunded).to.equal(s.refund);
      expect(await s.settlement.laneFlags(s.epoch, s.user.address)).to.equal(8n);
      // double claim refused
      await expect(s.settlement.claim(s.epoch, s.user.address, 0n, 0n, s.refund, s.t.getProof(1)))
        .to.be.revertedWithCustomError(s.settlement, "NothingToClaim");
      expect(await s.token.balanceOf(s.sAddr)).to.equal(await s.settlement.totalEscrow());
    });

    it("pays lane A, lane B and refund from one leaf; lane B only after the vest", async () => {
      const s = await setup({ escrow: 100n * CLD });
      const { settlement, token, poster, user, epoch } = s;
      const laneB = (await settlement.allowance(epoch)) / 2n;
      const t = tree(epoch, [[user.address, 19n * CLD, laneB, 30n * CLD]]);
      await settlement.connect(poster).postEpoch(epoch, t.root, 19n * CLD, laneB, (6n * CLD) / 10n, 20n * CLD, 30n * CLD); // 19 + 0.6 = 98%
      await time.increase(s.vetoDelay);
      await settlement.finalize(epoch);
      await expect(settlement.claim(epoch, user.address, 19n * CLD, laneB, 30n * CLD, t.getProof(0)))
        .to.emit(settlement, "Claimed").withArgs(epoch, user.address, 19n * CLD, 0n, 30n * CLD);
      await time.increase(s.vestB);
      await expect(settlement.claim(epoch, user.address, 19n * CLD, laneB, 30n * CLD, t.getProof(0)))
        .to.emit(settlement, "Claimed").withArgs(epoch, user.address, 0n, laneB, 0n);
      expect(await token.balanceOf(user.address)).to.equal(19n * CLD + laneB + 30n * CLD);
    });

    it("per-epoch paid cap: leaves summing above totalRefund cannot all be paid", async () => {
      const s = await setup({ escrow: 0n });
      const { settlement, token, poster, treasury, user, provB, epoch, sAddr } = s;
      for (const who of [user, provB]) {
        await token.connect(treasury).transfer(who.address, 50n * CLD);
        await token.connect(who).approve(sAddr, 50n * CLD);
        await settlement.connect(who).deposit(50n * CLD);
      }
      // bad root: two refunds of 30 against a declared total of 40
      const t = tree(epoch, [[user.address, 0n, 0n, 30n * CLD], [provB.address, 0n, 0n, 30n * CLD]]);
      await settlement.connect(poster).postEpoch(epoch, t.root, 0, 0, 0, 0, 40n * CLD);
      await time.increase(s.vetoDelay);
      await settlement.finalize(epoch);
      await settlement.claim(epoch, user.address, 0n, 0n, 30n * CLD, t.getProof(0));
      await expect(settlement.claim(epoch, provB.address, 0n, 0n, 30n * CLD, t.getProof(1)))
        .to.be.revertedWithCustomError(settlement, "RefundCapExceeded");
      expect((await settlement.epochs(epoch)).refunded).to.equal(30n * CLD);
      expect(await token.balanceOf(sAddr)).to.equal((await settlement.totalEscrow()) + (await settlement.refundsOwed()));
    });

    it("an account never receives more refund than was deposited for it", async () => {
      const s = await setup({ escrow: 100n * CLD });
      const { settlement, poster, user, stranger, epoch } = s;
      const t = tree(epoch, [[stranger.address, 0n, 0n, 10n * CLD], [user.address, 0n, 0n, 60n * CLD]]);
      await settlement.connect(poster).postEpoch(epoch, t.root, 0, 0, 0, 0, 70n * CLD);
      await time.increase(s.vetoDelay);
      await settlement.finalize(epoch);
      await expect(settlement.claim(epoch, stranger.address, 0n, 0n, 10n * CLD, t.getProof(0)))
        .to.be.revertedWithCustomError(settlement, "RefundExceedsDeposits").withArgs(stranger.address, 10n * CLD, 0n);
      await settlement.claim(epoch, user.address, 0n, 0n, 60n * CLD, t.getProof(1));
      // someone else's deposit refills the pool; a second epoch refunding the user 40 CLD + 1 wei (more than the
      // 40 the user has left) is reserved fine but refused at claim
      await s.token.connect(s.treasury).approve(s.sAddr, 50n * CLD);
      await settlement.connect(s.treasury).depositFor(s.provB.address, 50n * CLD);
      const e2 = epoch + 1n;
      const t2 = tree(e2, [[user.address, 0n, 0n, 40n * CLD + 1n]]);
      await settlement.connect(poster).postEpoch(e2, t2.root, 0, 0, 0, 0, 40n * CLD + 1n);
      await time.increase(s.vetoDelay);
      await settlement.finalize(e2);
      await expect(settlement.claim(e2, user.address, 0n, 0n, 40n * CLD + 1n, t2.getProof(0)))
        .to.be.revertedWithCustomError(settlement, "RefundExceedsDeposits").withArgs(user.address, 100n * CLD + 1n, 100n * CLD);
    });

    it("claimFor pays refunds in a batch and checks lengths", async () => {
      const s = await posted();
      await time.increase(s.vetoDelay);
      await s.settlement.finalize(s.epoch);
      const a = claimArgs(s.t);
      await expect(s.settlement.claimFor(s.epoch, a.accounts, a.laneAs, a.laneBs, a.refunds.slice(1), a.proofs))
        .to.be.revertedWithCustomError(s.settlement, "LengthMismatch");
      await s.settlement.claimFor(s.epoch, a.accounts, a.laneAs, a.laneBs, a.refunds, a.proofs);
      expect(await s.token.balanceOf(s.user.address)).to.equal(s.refund);
      expect(await s.token.balanceOf(s.provA.address)).to.equal(s.laneA);
    });

    it("rejects a wrong refund amount in the proof", async () => {
      const s = await posted();
      await time.increase(s.vetoDelay);
      await s.settlement.finalize(s.epoch);
      await expect(s.settlement.claim(s.epoch, s.user.address, 0n, 0n, s.refund + 1n, s.t.getProof(1)))
        .to.be.revertedWithCustomError(s.settlement, "InvalidProof");
    });
  });

  describe("pause (M0.3)", () => {
    it("guardian pauses deposits and posting; veto, finalize, claims and claw stay open; only admin unpauses", async () => {
      const s = await setup({ escrow: 100n * CLD });
      const { settlement, token, poster, guardian, vetoer, admin, user, provA, stranger, epoch } = s;
      const fees = 20n * CLD;
      const { laneA, treasury: tAmt } = split(fees);
      const laneB = 1n * CLD;
      const t = tree(epoch, [[provA.address, laneA, laneB, 0n], [user.address, 0n, 0n, 10n * CLD]]);
      await settlement.connect(poster).postEpoch(epoch, t.root, laneA, laneB, tAmt, fees, 10n * CLD);
      await settlement.connect(poster).postEpoch(epoch + 1n, ethers.ZeroHash, 0, 0, 0, 0, 0);

      for (const who of [stranger, vetoer, poster, admin]) {
        await expect(settlement.connect(who).pause()).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      }
      await settlement.connect(guardian).pause();
      expect(await settlement.paused()).to.equal(true);

      await expect(settlement.connect(user).deposit(1n)).to.be.revertedWithCustomError(settlement, "EnforcedPause");
      await expect(settlement.connect(user).depositFor(provA.address, 1n)).to.be.revertedWithCustomError(settlement, "EnforcedPause");
      await time.increase(DAY);
      await expect(settlement.connect(poster).postEpoch(epoch + 2n, ethers.ZeroHash, 0, 0, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "EnforcedPause");

      // finalize, lane A, refund and claw while paused
      await settlement.finalize(epoch);
      await settlement.claim(epoch, provA.address, laneA, laneB, 0n, t.getProof(0));
      await settlement.claim(epoch, user.address, 0n, 0n, 10n * CLD, t.getProof(1));
      await settlement.connect(guardian).clawLaneB(epoch, provA.address, laneA, laneB, 0n, t.getProof(0));
      expect(await token.balanceOf(provA.address)).to.equal(laneA);

      await expect(settlement.connect(guardian).unpause()).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await settlement.connect(admin).unpause();
      await settlement.connect(user).deposit(1n);
    });

    it("veto works while paused", async () => {
      const s = await setup({ escrow: 10n * CLD });
      await s.settlement.connect(s.poster).postEpoch(s.epoch, ethers.ZeroHash, 0, 0, 1n * CLD, 10n * CLD, 0);
      await s.settlement.connect(s.guardian).pause();
      await s.settlement.connect(s.vetoer).veto(s.epoch);
      expect((await s.settlement.epochs(s.epoch)).status).to.equal(2n);
    });
  });

  describe("roles (M0.5)", () => {
    it("vetoer can only veto; poster can only post; guardian can veto, claw and pause", async () => {
      const s = await setup({ escrow: 100n * CLD });
      const { settlement, poster, guardian, vetoer, stranger, provA, epoch } = s;
      const t = tree(epoch, [[provA.address, 0n, 1n * CLD, 0n]]);
      await expect(settlement.connect(vetoer).postEpoch(epoch, t.root, 0, 1n * CLD, 0, 0, 0))
        .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await settlement.connect(poster).postEpoch(epoch, t.root, 0, 1n * CLD, 0, 0, 0);
      for (const who of [poster, stranger]) {
        await expect(settlement.connect(who).veto(epoch)).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      }
      await settlement.connect(vetoer).veto(epoch);
      await settlement.connect(poster).postEpoch(epoch, t.root, 0, 1n * CLD, 0, 0, 0);
      await settlement.connect(guardian).veto(epoch);
      await settlement.connect(poster).postEpoch(epoch, t.root, 0, 1n * CLD, 0, 0, 0);
      await time.increase(s.vetoDelay);
      await settlement.finalize(epoch);
      for (const who of [vetoer, poster, stranger]) {
        await expect(settlement.connect(who).clawLaneB(epoch, provA.address, 0n, 1n * CLD, 0n, t.getProof(0)))
          .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
        await expect(settlement.connect(who).grantRole(await settlement.VETOER_ROLE(), who.address))
          .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      }
      await settlement.connect(guardian).clawLaneB(epoch, provA.address, 0n, 1n * CLD, 0n, t.getProof(0));
    });

    it("refuses zero addresses in the constructor", async () => {
      const [a] = await ethers.getSigners();
      const F = await ethers.getContractFactory("CloudanaSettlementMainnet");
      const now = BigInt(await time.latest());
      const args = [a.address, a.address, a.address, a.address, a.address, a.address, DAY, DAY, 7n * DAY, now] as const;
      for (let i = 0; i < 6; i++) {
        const bad = [...args] as any[];
        bad[i] = ethers.ZeroAddress;
        await expect(F.deploy(...(bad as typeof args))).to.be.revertedWithCustomError(F, "ZeroAddress");
      }
    });

    it("refuses a genesis more than 1 day in the past or more than 365 days ahead", async () => {
      const [a] = await ethers.getSigners();
      const F = await ethers.getContractFactory("CloudanaSettlementMainnet");
      const mk = (g: bigint) => F.deploy(a.address, a.address, a.address, a.address, a.address, a.address, DAY, DAY, 7n * DAY, g);
      const now = BigInt(await time.latest()) + 1n; // the deploy block
      await expect(mk(now - DAY - 1n)).to.be.revertedWithCustomError(F, "GenesisOutOfRange");
      await expect(mk(now + 365n * DAY + 100n)).to.be.revertedWithCustomError(F, "GenesisOutOfRange");
      await expect(mk(now * 1000n)).to.be.revertedWithCustomError(F, "GenesisOutOfRange"); // milliseconds
      await mk(now - DAY + 100n);
      await mk(now + 364n * DAY);
    });

    it("guardian administers the vetoer role: revokes and grants it; the vetoer cannot; the guardian gets no other role", async () => {
      const { settlement, guardian, vetoer, poster, stranger, admin, epoch } = await setup({ escrow: 0n });
      const [VETOER, POSTER, GUARDIAN] = [await settlement.VETOER_ROLE(), await settlement.POSTER_ROLE(), await settlement.GUARDIAN_ROLE()];
      expect(await settlement.getRoleAdmin(VETOER)).to.equal(GUARDIAN);
      await expect(settlement.connect(vetoer).grantRole(VETOER, stranger.address))
        .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await expect(settlement.connect(vetoer).revokeRole(VETOER, vetoer.address))
        .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await settlement.connect(guardian).revokeRole(VETOER, vetoer.address);
      await settlement.connect(poster).postEpoch(epoch, ethers.ZeroHash, 0, 0, 0, 0, 0);
      await expect(settlement.connect(vetoer).veto(epoch)).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await settlement.connect(guardian).grantRole(VETOER, stranger.address);
      await settlement.connect(stranger).veto(epoch);
      for (const role of [ethers.ZeroHash, POSTER, GUARDIAN]) {
        await expect(settlement.connect(guardian).grantRole(role, guardian.address))
          .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      }
      // the admin (timelock) can no longer grant VETOER_ROLE directly; it still rotates the guardian
      await expect(settlement.connect(admin).grantRole(VETOER, admin.address))
        .to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
      await settlement.connect(admin).grantRole(GUARDIAN, stranger.address);
    });
  });
});
