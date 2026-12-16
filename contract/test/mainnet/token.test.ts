import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { CLD, GENESIS_SUPPLY, MINTER_ROLE, YEAR } from "./helpers";

describe("CLDTokenMainnet net mint ceiling (10%/yr)", () => {
  async function token() {
    const [deployer, minter, holder] = await ethers.getSigners();
    const t = await (await ethers.getContractFactory("CLDTokenMainnet")).deploy(holder.address, GENESIS_SUPPLY, 1000n, deployer.address);
    await t.grantRole(MINTER_ROLE, minter.address);
    return { t, minter, holder };
  }

  it("leaves room in one year for this year's 4% subsidy, last year's 4% claimed late and 2% of lane A claimed late", async () => {
    const { t, minter, holder } = await token();
    const subsidy = (GENESIS_SUPPLY * 400n) / 10_000n; // 4M
    await t.connect(minter).mint(holder.address, subsidy); // last year's lane B, claimed this year
    await t.connect(minter).mint(holder.address, subsidy); // this year's lane B
    await t.connect(minter).mint(holder.address, 2_000_000n * CLD); // lane A for fees burned last year
    await expect(t.connect(minter).mint(holder.address, 1n)).to.be.revertedWithCustomError(t, "AnnualMintCeilingExceeded");
  });

  it("is net: burns (the settlement burns fees at finalize) credit the ceiling back", async () => {
    const { t, minter, holder } = await token();
    await t.connect(minter).mint(holder.address, 10_000_000n * CLD);
    await t.connect(holder).burn(50_000_000n * CLD);
    await t.connect(minter).mint(holder.address, 49_000_000n * CLD); // 98% re-mint of the burned fees
    expect(await t.mintRemainingThisYear()).to.equal(1_000_000n * CLD);
  });

  it("re-bases on the supply at the start of each year", async () => {
    const { t, minter, holder } = await token();
    await t.connect(minter).mint(holder.address, 10_000_000n * CLD);
    await time.increase(YEAR);
    expect(await t.mintRemainingThisYear()).to.equal(11_000_000n * CLD); // 10% of 110M
  });
});
