import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ALLOCATION, BURNED_WALLETS, MAINNET, MONTH, MainnetParams, VESTING, checkParams, deployMainnet, utc, verifyMainnet,
  writeAddresses,
} from "../../scripts/mainnet/deploy";
import { CLD, DAY, MINTER_ROLE, YEAR, tree } from "./helpers";

async function deployed() {
  const [deployer, safe, poster, vetoer, tBen, teamBen, ecoBen, stranger, user] = await ethers.getSigners();
  const genesisTimestamp = (await time.latest()) + 3600;
  const params: MainnetParams = {
    safe: safe.address, poster: poster.address, vetoer: vetoer.address, genesisTimestamp,
    beneficiaries: { treasury: tBen.address, team: teamBen.address, ecosystem: ecoBen.address },
  };
  const d = await deployMainnet(deployer, params);
  const token = await ethers.getContractAt("CLDTokenMainnet", d.token);
  const settlement = await ethers.getContractAt("CloudanaSettlementMainnet", d.settlement);
  const timelock = await ethers.getContractAt("TimelockController", d.timelock);
  return { d, params, token, settlement, timelock, deployer, safe, poster, vetoer, tBen, teamBen, ecoBen, stranger, user, g: BigInt(genesisTimestamp) };
}

describe("scripts/mainnet/deploy.ts", () => {
  it("leaves the deployer with no role and no CLD anywhere; the timelock is admin; the Safe is guardian", async () => {
    const { d, params, token, settlement, timelock, deployer, safe, poster, vetoer } = await deployed();
    const ADMIN = ethers.ZeroHash;
    const roles = {
      token: [ADMIN, MINTER_ROLE],
      settlement: [ADMIN, await settlement.POSTER_ROLE(), await settlement.GUARDIAN_ROLE(), await settlement.VETOER_ROLE()],
      timelock: [ADMIN, await timelock.PROPOSER_ROLE(), await timelock.EXECUTOR_ROLE(), await timelock.CANCELLER_ROLE()],
    };
    for (const r of roles.token) expect(await token.hasRole(r, deployer.address)).to.equal(false);
    for (const r of roles.settlement) expect(await settlement.hasRole(r, deployer.address)).to.equal(false);
    for (const r of roles.timelock) expect(await timelock.hasRole(r, deployer.address)).to.equal(false);
    expect(await token.balanceOf(deployer.address)).to.equal(0n);

    expect(await token.hasRole(ADMIN, d.timelock)).to.equal(true);
    expect(await settlement.hasRole(ADMIN, d.timelock)).to.equal(true);
    expect(await token.hasRole(MINTER_ROLE, d.settlement)).to.equal(true);
    expect(await settlement.hasRole(roles.settlement[2], safe.address)).to.equal(true);
    expect(await settlement.hasRole(roles.settlement[1], poster.address)).to.equal(true);
    expect(await settlement.hasRole(roles.settlement[3], vetoer.address)).to.equal(true);
    for (const r of roles.timelock.slice(1)) expect(await timelock.hasRole(r, safe.address)).to.equal(true);
    expect(await timelock.getMinDelay()).to.equal(BigInt(MAINNET.timelockDelaySeconds));
    expect(MAINNET.timelockDelaySeconds).to.equal(172_800);

    // mainnet parameters
    expect(await settlement.epochSeconds()).to.equal(86_400n);
    expect(await settlement.vetoDelaySeconds()).to.equal(86_400n);
    expect(await settlement.vestBSeconds()).to.equal(604_800n);
    expect(await token.maxMintBpsPerYear()).to.equal(1000n);
    expect(await settlement.treasury()).to.equal(safe.address);

    // genesis distribution
    expect(await token.totalSupply()).to.equal(100_000_000n * CLD);
    expect(await token.balanceOf(d.treasuryVesting)).to.equal(40_000_000n * CLD);
    expect(await token.balanceOf(d.teamVesting)).to.equal(20_000_000n * CLD);
    expect(await token.balanceOf(d.ecosystemVesting)).to.equal(25_000_000n * CLD);
    expect(await token.balanceOf(safe.address)).to.equal(10_000_000n * CLD);
    expect(await token.balanceOf(d.retroHolder)).to.equal(5_000_000n * CLD);
    expect(Object.values(ALLOCATION).reduce((a, b) => a + b, 0n)).to.equal(MAINNET.genesisSupplyWei);

    // re-running the on-chain check passes
    await verifyMainnet(d, params, deployer.address);
  });

  it("enforces the 48 h delay: only the Safe schedules, nothing executes early", async () => {
    const { token, settlement, timelock, deployer, safe, stranger, d } = await deployed();
    const data = token.interface.encodeFunctionData("grantRole", [MINTER_ROLE, stranger.address]);
    const salt = ethers.id("test");
    const delay = BigInt(MAINNET.timelockDelaySeconds);
    for (const who of [deployer, stranger]) {
      await expect(timelock.connect(who).schedule(d.token, 0, data, ethers.ZeroHash, salt, delay))
        .to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
    }
    await expect(timelock.connect(safe).schedule(d.token, 0, data, ethers.ZeroHash, salt, delay - 1n))
      .to.be.revertedWithCustomError(timelock, "TimelockInsufficientDelay");
    await timelock.connect(safe).schedule(d.token, 0, data, ethers.ZeroHash, salt, delay);
    await time.increase(delay - 5n);
    await expect(timelock.connect(safe).execute(d.token, 0, data, ethers.ZeroHash, salt))
      .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
    await time.increase(5n);
    await expect(timelock.connect(stranger).execute(d.token, 0, data, ethers.ZeroHash, salt))
      .to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");
    await timelock.connect(safe).execute(d.token, 0, data, ethers.ZeroHash, salt);
    expect(await token.hasRole(MINTER_ROLE, stranger.address)).to.equal(true);
    // the Safe has no direct admin power
    await expect(settlement.connect(safe).unpause()).to.be.revertedWithCustomError(settlement, "AccessControlUnauthorizedAccount");
  });

  it("guardian (Safe) pauses instantly; unpausing goes through the timelock", async () => {
    const { settlement, timelock, safe, d } = await deployed();
    await settlement.connect(safe).pause();
    const data = settlement.interface.encodeFunctionData("unpause");
    const delay = BigInt(MAINNET.timelockDelaySeconds);
    await timelock.connect(safe).schedule(d.settlement, 0, data, ethers.ZeroHash, ethers.ZeroHash, delay);
    await time.increase(delay);
    await timelock.connect(safe).execute(d.settlement, 0, data, ethers.ZeroHash, ethers.ZeroHash);
    expect(await settlement.paused()).to.equal(false);
  });

  it("guardian vetoes and claws, the vetoer only vetoes, the poster only posts", async () => {
    const { token, settlement, safe, poster, vetoer, stranger, user, g } = await deployed();
    // fund a user from the Safe's liquidity allocation and deposit
    await token.connect(safe).transfer(user.address, 100n * CLD);
    await token.connect(user).approve(await settlement.getAddress(), 100n * CLD);
    await settlement.connect(user).deposit(100n * CLD);
    const epoch = g / DAY + 1n;
    await time.increaseTo((epoch + 1n) * DAY);
    const laneB = (await settlement.allowance(epoch)) / 2n;
    const t = tree(epoch, [[stranger.address, 0n, laneB, 0n], [user.address, 0n, 0n, 10n * CLD]]);
    await expect(settlement.connect(vetoer).postEpoch(epoch, t.root, 0, laneB, 0, 0, 10n * CLD)).to.be.reverted;
    await expect(settlement.connect(safe).postEpoch(epoch, t.root, 0, laneB, 0, 0, 10n * CLD)).to.be.reverted;
    await settlement.connect(poster).postEpoch(epoch, t.root, 0, laneB, 0, 0, 10n * CLD);
    await expect(settlement.connect(poster).veto(epoch)).to.be.reverted;
    await settlement.connect(vetoer).veto(epoch);
    await settlement.connect(poster).postEpoch(epoch, t.root, 0, laneB, 0, 0, 10n * CLD);
    await settlement.connect(safe).veto(epoch);
    await settlement.connect(poster).postEpoch(epoch, t.root, 0, laneB, 0, 0, 10n * CLD);
    await time.increase(DAY);
    await settlement.finalize(epoch);
    await expect(settlement.connect(vetoer).clawLaneB(epoch, stranger.address, 0n, laneB, 0n, t.getProof(0))).to.be.reverted;
    await expect(settlement.connect(vetoer).pause()).to.be.reverted;
    await settlement.connect(safe).clawLaneB(epoch, stranger.address, 0n, laneB, 0n, t.getProof(0));
    await settlement.claim(epoch, user.address, 0n, 0n, 10n * CLD, t.getProof(1));
    expect(await token.balanceOf(user.address)).to.equal(10n * CLD);
  });

  it("writes the addresses file before the on-chain check (verified: false), then verified: true", async () => {
    const [deployer, safe, poster, vetoer, tBen, teamBen, ecoBen] = await ethers.getSigners();
    const params: MainnetParams = {
      safe: safe.address, poster: poster.address, vetoer: vetoer.address, genesisTimestamp: (await time.latest()) + 60,
      beneficiaries: { treasury: tBen.address, team: teamBen.address, ecosystem: ecoBen.address },
    };
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cld-mainnet-")), "addresses.base.json");
    let before: any = null;
    const d = await deployMainnet(deployer, params, () => {}, {
      beforeVerify: (dep) => { writeAddresses(file, dep, params, 8453, "base", false); before = JSON.parse(fs.readFileSync(file, "utf8")); },
    });
    expect(before.verified).to.equal(false);
    expect(before.contracts.CloudanaSettlementMainnet).to.equal(d.settlement);
    writeAddresses(file, d, params, 8453, "base", true);
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(j.verified).to.equal(true);
    expect(j.chainId).to.equal(8453);
    expect(j.contracts.CloudanaSettlementMainnet).to.equal(d.settlement);
    expect(j.contracts.TimelockController).to.equal(d.timelock);
    expect(j.roles.admin).to.equal(d.timelock);
    expect(j.params.genesisEpoch).to.equal(d.genesisEpoch);
    expect(j.params.vestBSeconds).to.equal(604_800);
  });

  it("refuses bad params: burned wallet, zero address, the deployer as a role holder", async () => {
    const [deployer, a, b, c, e, f, h] = await ethers.getSigners();
    const base: MainnetParams = {
      safe: a.address, poster: b.address, vetoer: c.address, genesisTimestamp: await time.latest(),
      beneficiaries: { treasury: e.address, team: f.address, ecosystem: h.address },
    };
    const burned = ethers.getAddress(BURNED_WALLETS[0]);
    for (const k of ["safe", "poster", "vetoer"] as const) {
      await expect(deployMainnet(deployer, { ...base, [k]: burned })).to.be.rejectedWith(/burned wallet/);
      await expect(deployMainnet(deployer, { ...base, [k]: ethers.ZeroAddress })).to.be.rejectedWith(/zero address/);
      await expect(deployMainnet(deployer, { ...base, [k]: deployer.address })).to.be.rejectedWith(/is the deployer/);
    }
    await expect(deployMainnet(deployer, { ...base, beneficiaries: { ...base.beneficiaries, team: burned } })).to.be.rejectedWith(/burned wallet/);
    await expect(deployMainnet(deployer, { ...base, genesisTimestamp: 0 })).to.be.rejectedWith(/genesisTimestamp/);
    // colliding roles
    await expect(deployMainnet(deployer, { ...base, poster: a.address })).to.be.rejectedWith(/safe and poster/);
    await expect(deployMainnet(deployer, { ...base, vetoer: a.address })).to.be.rejectedWith(/safe and vetoer/);
    await expect(deployMainnet(deployer, { ...base, vetoer: b.address })).to.be.rejectedWith(/poster and vetoer/);
    await expect(deployMainnet(deployer, { ...base, beneficiaries: { ...base.beneficiaries, team: b.address } })).to.be.rejectedWith(/team and poster/);
    await expect(deployMainnet(deployer, { ...base, beneficiaries: { ...base.beneficiaries, ecosystem: c.address } })).to.be.rejectedWith(/ecosystem and vetoer/);
    await expect(deployMainnet(deployer, { ...base, beneficiaries: { ...base.beneficiaries, treasury: deployer.address } })).to.be.rejectedWith(/is the deployer/);
  });

  it("checks genesisTimestamp: seconds, within 1 day before to 30 days after now; override for local runs", async () => {
    const [deployer, a, b, c, e, f, h] = await ethers.getSigners();
    const now = await time.latest();
    const base: MainnetParams = {
      safe: a.address, poster: b.address, vetoer: c.address, genesisTimestamp: now,
      beneficiaries: { treasury: e.address, team: f.address, ecosystem: h.address },
    };
    await expect(deployMainnet(deployer, { ...base, genesisTimestamp: now * 1000 })).to.be.rejectedWith(/milliseconds/);
    await expect(deployMainnet(deployer, { ...base, genesisTimestamp: now * 1000 }, () => {}, { allowAnyGenesis: true })).to.be.rejectedWith(/milliseconds/);
    await expect(deployMainnet(deployer, { ...base, genesisTimestamp: now - 86_400 - 10 })).to.be.rejectedWith(/1 day before and 30 days after/);
    await expect(deployMainnet(deployer, { ...base, genesisTimestamp: now + 31 * 86_400 })).to.be.rejectedWith(/1 day before and 30 days after/);
    expect(() => checkParams(base, deployer.address)).to.throw(/nowSeconds/);
    expect(checkParams({ ...base, genesisTimestamp: now - 86_000 }, deployer.address, { nowSeconds: now }).genesisTimestamp).to.equal(now - 86_000);
    expect(utc(1_798_761_600)).to.equal("2027-01-01 00:00:00 UTC");
    // the override lifts the window (the settlement still refuses more than a year ahead)
    const d = await deployMainnet(deployer, { ...base, genesisTimestamp: now + 60 * 86_400 }, () => {}, { allowAnyGenesis: true });
    expect(d.genesisEpoch).to.equal(Math.floor((now + 60 * 86_400) / 86_400));
  });

  it("the guardian (Safe) replaces the vetoer instantly; the vetoer and the timelock path are not needed", async () => {
    const { settlement, safe, vetoer, stranger } = await deployed();
    const VETOER = await settlement.VETOER_ROLE();
    expect(await settlement.getRoleAdmin(VETOER)).to.equal(await settlement.GUARDIAN_ROLE());
    await settlement.connect(safe).revokeRole(VETOER, vetoer.address);
    await settlement.connect(safe).grantRole(VETOER, stranger.address);
    expect(await settlement.hasRole(VETOER, vetoer.address)).to.equal(false);
    expect(await settlement.hasRole(VETOER, stranger.address)).to.equal(true);
  });

  describe("vesting (start = genesisTimestamp; month = 365 d / 12)", () => {
    it("month arithmetic is explicit", () => {
      expect(MONTH).to.equal(2_628_000);
      expect(12 * MONTH).to.equal(Number(YEAR));
      expect(VESTING.treasury).to.deep.equal({ cliffSeconds: 15_768_000, durationSeconds: 126_144_000 }); // 6 / 48 months
      expect(VESTING.team).to.deep.equal({ cliffSeconds: 31_536_000, durationSeconds: 126_144_000 }); // 12 / 48 months
      expect(VESTING.ecosystem.durationSeconds).to.equal(315_360_000); // 10 years
    });

    it("treasury 40M: 6-month cliff, linear over 48 months", async () => {
      const { d, token, g, tBen } = await deployed();
      const w = await ethers.getContractAt("CLDVestingWalletCliff", d.treasuryVesting);
      const T = await token.getAddress();
      const total = 40_000_000n * CLD;
      const cliff = g + BigInt(VESTING.treasury.cliffSeconds);
      const dur = BigInt(VESTING.treasury.durationSeconds);
      expect(await w.cliff()).to.equal(cliff);
      expect(await w["vestedAmount(address,uint64)"](T, cliff - 1n)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](T, cliff)).to.equal(total / 8n); // 6/48 = 12.5% = 5M
      expect(await w["vestedAmount(address,uint64)"](T, g + dur / 2n)).to.equal(total / 2n); // 24 months = 20M
      expect(await w["vestedAmount(address,uint64)"](T, g + dur - 1n)).to.equal((total * (dur - 1n)) / dur);
      expect(await w["vestedAmount(address,uint64)"](T, g + dur)).to.equal(total);
      // nothing releasable before the cliff, 5M at the cliff, all of it to the beneficiary
      await time.increaseTo(cliff - 2n);
      await w["release(address)"](T); // releases 0 (cliff not reached at the mined block)
      expect(await token.balanceOf(tBen.address)).to.equal(0n);
      await time.setNextBlockTimestamp(cliff);
      await w["release(address)"](T);
      expect(await token.balanceOf(tBen.address)).to.equal(total / 8n);
    });

    it("team 20M: 12-month cliff (25% at the cliff), then the remaining 75% linearly over 36 months", async () => {
      const { d, token, g } = await deployed();
      const w = await ethers.getContractAt("CLDVestingWalletCliff", d.teamVesting);
      const T = await token.getAddress();
      const total = 20_000_000n * CLD;
      const cliff = g + YEAR;
      const dur = 4n * YEAR;
      expect(await w.cliff()).to.equal(cliff);
      expect(await w.duration()).to.equal(dur);
      expect(await w["vestedAmount(address,uint64)"](T, cliff - 1n)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](T, cliff)).to.equal(total / 4n); // 5M
      expect(await w["vestedAmount(address,uint64)"](T, g + 2n * YEAR)).to.equal(total / 2n); // month 24: 10M
      expect(await w["vestedAmount(address,uint64)"](T, g + 3n * YEAR)).to.equal((total * 3n) / 4n); // month 36: 15M
      expect(await w["vestedAmount(address,uint64)"](T, g + dur - 1n)).to.equal((total * (dur - 1n)) / dur);
      expect(await w["vestedAmount(address,uint64)"](T, g + dur)).to.equal(total);
    });

    it("ecosystem 25M: linear over 10 years, never more than 10% per year", async () => {
      const { d, token, g } = await deployed();
      const w = await ethers.getContractAt("VestingWallet", d.ecosystemVesting);
      const T = await token.getAddress();
      const total = 25_000_000n * CLD;
      let prev = 0n;
      for (let y = 1n; y <= 10n; y++) {
        const v = await w["vestedAmount(address,uint64)"](T, g + y * YEAR);
        expect(v - prev).to.be.lte(total / 10n);
        prev = v;
      }
      expect(await w["vestedAmount(address,uint64)"](T, g - 1n)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](T, g + YEAR)).to.equal(total / 10n);
      expect(await w["vestedAmount(address,uint64)"](T, g + 5n * YEAR)).to.equal(total / 2n);
      expect(await w["vestedAmount(address,uint64)"](T, g + 10n * YEAR)).to.equal(total);
    });

    it("retro 5M: held in its own wallet; it can only ever be released to the Safe", async () => {
      const { d, token, safe, stranger, g } = await deployed();
      const w = await ethers.getContractAt("VestingWallet", d.retroHolder);
      const T = await token.getAddress();
      expect(await w.owner()).to.equal(safe.address);
      expect(await w["vestedAmount(address,uint64)"](T, g - 1n)).to.equal(0n);
      expect(await w["vestedAmount(address,uint64)"](T, g)).to.equal(5_000_000n * CLD);
      await time.increaseTo(g);
      const before = await token.balanceOf(safe.address);
      await w.connect(stranger)["release(address)"](T); // anyone may trigger it; it pays the owner (the Safe)
      expect(await token.balanceOf(safe.address)).to.equal(before + 5_000_000n * CLD);
      expect(await token.balanceOf(stranger.address)).to.equal(0n);
    });
  });
});
