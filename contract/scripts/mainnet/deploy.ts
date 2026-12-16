/**
 * Base mainnet deploy (milestone M1): CLDTokenMainnet, CloudanaSettlementMainnet, a 48 h TimelockController and the
 * genesis vesting wallets.
 *   MAINNET_PARAMS=scripts/mainnet/params.json npx hardhat run scripts/mainnet/deploy.ts --network base
 *
 * Params JSON (see params.example.json): { safe, poster, vetoer, genesisTimestamp,
 *   beneficiaries: { treasury, team, ecosystem } }. No addresses or keys are hardcoded; the deployer is PRIVATE_KEY.
 *
 * What it does, in order:
 *   1. TimelockController(48 h): the Safe proposes, executes and cancels; no admin (the timelock administers itself).
 *   2. CLDTokenMainnet: 100M genesis minted to the deployer (the distributor step), net mint ceiling 10%/yr.
 *   3. CloudanaSettlementMainnet: admin = timelock, guardian = Safe, poster, vetoer; epoch 1 d, veto 1 d, lane-B vest 7 d.
 *   4. Vesting wallets (start = genesisTimestamp; month = 365 d / 12):
 *        Treasury  40M  CLDVestingWalletCliff  6-month cliff, 48 months linear from the start
 *        Team      20M  CLDVestingWalletCliff  12-month cliff, 48 months linear from the start (25% at the cliff,
 *                                              then the other 75% linearly over the next 36 months)
 *        Ecosystem 25M  VestingWallet          10 years linear (10%/yr)
 *        Liquidity 10M  straight to the Safe
 *        Retro      5M  VestingWallet owned by the Safe, duration 0: a separate on-chain box only the Safe can
 *                       release to, held until counsel decides how it is distributed
 *   5. Token roles: MINTER -> settlement, DEFAULT_ADMIN -> timelock, then the deployer renounces its admin.
 *   6. Reads the final state back from the chain and throws on any mismatch (deployer holds no role and no CLD).
 * Writes shared/addresses.<network>.json (shared/addresses.base.json on Base) and prints Basescan verify commands.
 * The owner runs this; it is never run by the build or CI.
 */
import { ethers, network } from "hardhat";
import type { Signer } from "ethers";
import * as fs from "fs";
import * as path from "path";

export const SHARED = path.join(__dirname, "../../../shared");

const CLD = 10n ** 18n;
const DAY = 86_400;
const YEAR = 365 * DAY;
/** One month = a twelfth of a 365-day year (2,628,000 s), so 12 months is exactly the contracts' YEAR. */
export const MONTH = YEAR / 12;

export const MAINNET = {
  epochSeconds: DAY,
  vetoDelaySeconds: DAY,
  vestBSeconds: 7 * DAY,
  maxMintBpsPerYear: 1000,
  timelockDelaySeconds: 48 * 3600,
  genesisSupplyWei: 100_000_000n * CLD,
} as const;

export const ALLOCATION = {
  treasury: 40_000_000n * CLD,
  team: 20_000_000n * CLD,
  ecosystem: 25_000_000n * CLD,
  liquidity: 10_000_000n * CLD,
  retro: 5_000_000n * CLD,
} as const;

export const VESTING = {
  treasury: { cliffSeconds: 6 * MONTH, durationSeconds: 48 * MONTH },
  team: { cliffSeconds: 12 * MONTH, durationSeconds: 48 * MONTH },
  ecosystem: { durationSeconds: 10 * YEAR },
  retro: { durationSeconds: 0 },
} as const;

export type MainnetParams = {
  safe: string;
  poster: string;
  vetoer: string;
  genesisTimestamp: number;
  beneficiaries: { treasury: string; team: string; ecosystem: string };
};

export type MainnetDeployment = {
  timelock: string;
  token: string;
  settlement: string;
  treasuryVesting: string;
  teamVesting: string;
  ecosystemVesting: string;
  retroHolder: string;
  genesisEpoch: number;
  args: Record<string, (string | bigint | number | string[])[]>;
};

/** Wallets whose private key is public; never a deployer, role holder or beneficiary. */
export const BURNED_WALLETS = ["0xF29283Dc81D7Ff69AE6B592d86682Bfb998Ac61A"].map((a) => a.toLowerCase());

/** Normalised copy of the params; throws on a missing, zero, burned or deployer address. */
export function checkParams(p: MainnetParams, deployerAddr: string): MainnetParams {
  const addr = (what: string, v: unknown): string => {
    if (typeof v !== "string" || !ethers.isAddress(v)) throw new Error(`${what} must be an address`);
    const a = ethers.getAddress(v);
    if (a === ethers.ZeroAddress) throw new Error(`${what} is the zero address`);
    if (BURNED_WALLETS.includes(a.toLowerCase())) throw new Error(`${what} ${a} is a burned wallet (its private key is public)`);
    if (a.toLowerCase() === deployerAddr.toLowerCase()) throw new Error(`${what} is the deployer; the deployer must end with nothing`);
    return a;
  };
  if (BURNED_WALLETS.includes(deployerAddr.toLowerCase())) throw new Error("the deployer is a burned wallet");
  if (!Number.isInteger(p.genesisTimestamp) || p.genesisTimestamp <= 0) throw new Error("genesisTimestamp must be a unix timestamp");
  if (!p.beneficiaries) throw new Error("beneficiaries missing");
  return {
    safe: addr("safe", p.safe),
    poster: addr("poster", p.poster),
    vetoer: addr("vetoer", p.vetoer),
    genesisTimestamp: p.genesisTimestamp,
    beneficiaries: {
      treasury: addr("beneficiaries.treasury", p.beneficiaries.treasury),
      team: addr("beneficiaries.team", p.beneficiaries.team),
      ecosystem: addr("beneficiaries.ecosystem", p.beneficiaries.ecosystem),
    },
  };
}

async function deploy(name: string, deployer: Signer, args: unknown[]) {
  const c = await (await ethers.getContractFactory(name, deployer)).deploy(...args);
  await c.waitForDeployment();
  return c;
}

/** Deploy everything from `deployer`, distribute the genesis, wire the roles and verify the end state. */
export async function deployMainnet(deployer: Signer, raw: MainnetParams, log: (s: string) => void = () => {}): Promise<MainnetDeployment> {
  const me = await deployer.getAddress();
  const p = checkParams(raw, me);
  const g = p.genesisTimestamp;
  const args: MainnetDeployment["args"] = {};

  args.timelock = [MAINNET.timelockDelaySeconds, [p.safe], [p.safe], ethers.ZeroAddress];
  const timelock = await deploy("TimelockController", deployer, args.timelock);
  const timelockAddr = await timelock.getAddress();
  log(`TimelockController          ${timelockAddr}`);

  args.token = [me, MAINNET.genesisSupplyWei, MAINNET.maxMintBpsPerYear, me];
  const token = await deploy("CLDTokenMainnet", deployer, args.token);
  const tokenAddr = await token.getAddress();
  log(`CLDTokenMainnet             ${tokenAddr}`);

  args.settlement = [
    tokenAddr, p.safe, timelockAddr, p.poster, p.safe, p.vetoer,
    MAINNET.epochSeconds, MAINNET.vetoDelaySeconds, MAINNET.vestBSeconds, g,
  ];
  const settlement = await deploy("CloudanaSettlementMainnet", deployer, args.settlement);
  const settlementAddr = await settlement.getAddress();
  log(`CloudanaSettlementMainnet   ${settlementAddr}`);

  args.treasuryVesting = [p.beneficiaries.treasury, g, VESTING.treasury.durationSeconds, VESTING.treasury.cliffSeconds];
  const treasuryVesting = await deploy("CLDVestingWalletCliff", deployer, args.treasuryVesting);
  args.teamVesting = [p.beneficiaries.team, g, VESTING.team.durationSeconds, VESTING.team.cliffSeconds];
  const teamVesting = await deploy("CLDVestingWalletCliff", deployer, args.teamVesting);
  args.ecosystemVesting = [p.beneficiaries.ecosystem, g, VESTING.ecosystem.durationSeconds];
  const ecosystemVesting = await deploy("VestingWallet", deployer, args.ecosystemVesting);
  args.retroHolder = [p.safe, g, VESTING.retro.durationSeconds];
  const retroHolder = await deploy("VestingWallet", deployer, args.retroHolder);
  const out = {
    treasuryVesting: await treasuryVesting.getAddress(),
    teamVesting: await teamVesting.getAddress(),
    ecosystemVesting: await ecosystemVesting.getAddress(),
    retroHolder: await retroHolder.getAddress(),
  };
  log(`vesting: treasury ${out.treasuryVesting} team ${out.teamVesting} ecosystem ${out.ecosystemVesting} retro ${out.retroHolder}`);

  // Distributor step: the deployer hands out the whole genesis.
  const tk = token as any;
  for (const [to, amount] of [
    [out.treasuryVesting, ALLOCATION.treasury],
    [out.teamVesting, ALLOCATION.team],
    [out.ecosystemVesting, ALLOCATION.ecosystem],
    [p.safe, ALLOCATION.liquidity],
    [out.retroHolder, ALLOCATION.retro],
  ] as const) {
    await (await tk.transfer(to, amount)).wait();
  }
  log("genesis distributed: 40M treasury, 20M team, 25M ecosystem, 10M Safe, 5M retro");

  const MINTER = await tk.MINTER_ROLE();
  const ADMIN = ethers.ZeroHash;
  await (await tk.grantRole(MINTER, settlementAddr)).wait();
  await (await tk.grantRole(ADMIN, timelockAddr)).wait();
  await (await tk.renounceRole(ADMIN, me)).wait(); // last: the deployer can do nothing afterwards
  log("token roles: minter=settlement admin=timelock deployer=none");

  const genesisEpoch = Number(await (settlement as any).genesisEpoch());
  const d: MainnetDeployment = { timelock: timelockAddr, token: tokenAddr, settlement: settlementAddr, ...out, genesisEpoch, args };
  await verifyMainnet(d, p, me);
  log("verified on-chain: roles, balances, parameters and vesting schedules match");
  return d;
}

/** Read the deployed state and throw on any mismatch. Safe to re-run against a live deployment. */
export async function verifyMainnet(d: MainnetDeployment, raw: MainnetParams, deployerAddr: string): Promise<void> {
  const p = checkParams(raw, deployerAddr);
  const problems: string[] = [];
  const want = (ok: boolean, what: string) => { if (!ok) problems.push(what); };
  const token = await ethers.getContractAt("CLDTokenMainnet", d.token);
  const s = await ethers.getContractAt("CloudanaSettlementMainnet", d.settlement);
  const tl = await ethers.getContractAt("TimelockController", d.timelock);
  const ADMIN = ethers.ZeroHash;
  const MINTER = await token.MINTER_ROLE();
  const [POSTER, GUARDIAN, VETOER] = [await s.POSTER_ROLE(), await s.GUARDIAN_ROLE(), await s.VETOER_ROLE()];
  const [PROPOSER, EXECUTOR, CANCELLER] = [await tl.PROPOSER_ROLE(), await tl.EXECUTOR_ROLE(), await tl.CANCELLER_ROLE()];

  // The deployer holds nothing anywhere.
  for (const r of [ADMIN, MINTER]) want(!(await token.hasRole(r, deployerAddr)), `deployer has token role ${r}`);
  for (const r of [ADMIN, POSTER, GUARDIAN, VETOER]) want(!(await s.hasRole(r, deployerAddr)), `deployer has settlement role ${r}`);
  for (const r of [ADMIN, PROPOSER, EXECUTOR, CANCELLER]) want(!(await tl.hasRole(r, deployerAddr)), `deployer has timelock role ${r}`);
  want((await token.balanceOf(deployerAddr)) === 0n, "deployer still holds CLD");

  // Timelock: 48 h, Safe proposes/executes/cancels, administers itself, no open executor.
  want((await tl.getMinDelay()) === BigInt(MAINNET.timelockDelaySeconds), "timelock min delay is not 48 h");
  for (const r of [PROPOSER, EXECUTOR, CANCELLER]) want(await tl.hasRole(r, p.safe), `Safe lacks timelock role ${r}`);
  want(await tl.hasRole(ADMIN, d.timelock), "timelock does not administer itself");
  want(!(await tl.hasRole(EXECUTOR, ethers.ZeroAddress)), "timelock execution is open to anyone");

  // Token: timelock is admin, settlement is the minter, nobody else we know of.
  want(await token.hasRole(ADMIN, d.timelock), "timelock is not token admin");
  want(await token.hasRole(MINTER, d.settlement), "settlement is not the minter");
  for (const a of [p.safe, d.timelock, p.poster, p.vetoer]) want(!(await token.hasRole(MINTER, a)), `${a} can mint`);
  want((await token.totalSupply()) === MAINNET.genesisSupplyWei, "total supply is not 100M");
  want((await token.maxMintBpsPerYear()) === BigInt(MAINNET.maxMintBpsPerYear), "mint ceiling mismatch");

  // Settlement roles and parameters.
  want(await s.hasRole(ADMIN, d.timelock), "timelock is not settlement admin");
  want(await s.hasRole(GUARDIAN, p.safe), "Safe is not guardian");
  want(await s.hasRole(POSTER, p.poster), "poster lacks POSTER_ROLE");
  want(await s.hasRole(VETOER, p.vetoer), "vetoer lacks VETOER_ROLE");
  for (const r of [ADMIN, GUARDIAN, POSTER]) want(!(await s.hasRole(r, p.vetoer)), `vetoer has settlement role ${r}`);
  for (const r of [ADMIN, GUARDIAN, VETOER]) want(!(await s.hasRole(r, p.poster)), `poster has settlement role ${r}`);
  want(!(await s.hasRole(ADMIN, p.safe)), "Safe holds settlement admin directly (must go through the timelock)");
  want(!(await token.hasRole(ADMIN, p.safe)), "Safe holds token admin directly (must go through the timelock)");
  want((await s.cld()) === d.token, "settlement token mismatch");
  want((await s.treasury()) === p.safe, "settlement treasury is not the Safe");
  want((await s.epochSeconds()) === BigInt(MAINNET.epochSeconds), "epochSeconds mismatch");
  want((await s.vetoDelaySeconds()) === BigInt(MAINNET.vetoDelaySeconds), "vetoDelaySeconds mismatch");
  want((await s.vestBSeconds()) === BigInt(MAINNET.vestBSeconds), "vestBSeconds mismatch");
  want((await s.genesisTimestamp()) === BigInt(p.genesisTimestamp), "genesisTimestamp mismatch");
  want(!(await s.paused()), "settlement is paused");

  // Genesis distribution and vesting schedules.
  const vest = async (addr: string, owner: string, amount: bigint, duration: number, cliff?: number) => {
    const w = await ethers.getContractAt(cliff === undefined ? "VestingWallet" : "CLDVestingWalletCliff", addr);
    want((await token.balanceOf(addr)) === amount, `${addr} holds the wrong amount`);
    want((await w.owner()) === owner, `${addr} beneficiary is not ${owner}`);
    want((await w.start()) === BigInt(p.genesisTimestamp), `${addr} start mismatch`);
    want((await w.duration()) === BigInt(duration), `${addr} duration mismatch`);
    if (cliff !== undefined) {
      want((await (w as any).cliff()) === BigInt(p.genesisTimestamp + cliff), `${addr} cliff mismatch`);
    }
  };
  await vest(d.treasuryVesting, p.beneficiaries.treasury, ALLOCATION.treasury, VESTING.treasury.durationSeconds, VESTING.treasury.cliffSeconds);
  await vest(d.teamVesting, p.beneficiaries.team, ALLOCATION.team, VESTING.team.durationSeconds, VESTING.team.cliffSeconds);
  await vest(d.ecosystemVesting, p.beneficiaries.ecosystem, ALLOCATION.ecosystem, VESTING.ecosystem.durationSeconds);
  await vest(d.retroHolder, p.safe, ALLOCATION.retro, VESTING.retro.durationSeconds);
  want((await token.balanceOf(p.safe)) >= ALLOCATION.liquidity, "Safe did not receive the liquidity allocation");

  if (problems.length) throw new Error(`mainnet deployment check failed:\n  ${problems.join("\n  ")}`);
}

/** Write the deployment to `file` (shared/addresses.base.json on Base). */
export function writeAddresses(file: string, d: MainnetDeployment, raw: MainnetParams, chainId: number, networkName: string): void {
  const out = {
    chainId,
    network: networkName,
    contracts: {
      CLDTokenMainnet: d.token,
      CloudanaSettlementMainnet: d.settlement,
      TimelockController: d.timelock,
      TreasuryVesting: d.treasuryVesting,
      TeamVesting: d.teamVesting,
      EcosystemVesting: d.ecosystemVesting,
      RetroHolder: d.retroHolder,
    },
    roles: {
      safe: raw.safe,
      guardian: raw.safe,
      poster: raw.poster,
      vetoer: raw.vetoer,
      admin: d.timelock,
    },
    beneficiaries: raw.beneficiaries,
    params: {
      epochSeconds: MAINNET.epochSeconds,
      vetoDelaySeconds: MAINNET.vetoDelaySeconds,
      vestBSeconds: MAINNET.vestBSeconds,
      timelockDelaySeconds: MAINNET.timelockDelaySeconds,
      maxMintBpsPerYear: MAINNET.maxMintBpsPerYear,
      genesisSupplyWei: MAINNET.genesisSupplyWei.toString(),
      genesisTimestamp: raw.genesisTimestamp,
      genesisEpoch: d.genesisEpoch,
    },
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  if (network.name !== "base" && network.name !== "localhost") throw new Error("use --network base (or localhost for a dry run)");
  if (network.name === "base" && chainId !== 8453n) throw new Error(`network base reports chainId ${chainId}, expected 8453`);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("no deployer: set PRIVATE_KEY");
  const file = process.env.MAINNET_PARAMS;
  if (!file) throw new Error("set MAINNET_PARAMS to the params JSON (see scripts/mainnet/params.example.json)");
  const params = checkParams(JSON.parse(fs.readFileSync(file, "utf8")) as MainnetParams, deployer.address);
  if (network.name === "base" && (await ethers.provider.getCode(params.safe)) === "0x") {
    throw new Error(`safe ${params.safe} has no code on Base; it must be the deployed Safe`);
  }
  console.log(`network=${network.name} chainId=${chainId} deployer=${deployer.address}`);
  console.log(JSON.stringify(params, null, 2));

  const d = await deployMainnet(deployer, params, console.log);

  const out = path.join(SHARED, `addresses.${network.name}.json`);
  writeAddresses(out, d, params, Number(chainId), network.name);
  console.log(`wrote ${path.relative(process.cwd(), out)}`);

  const argList = (xs: (string | bigint | number | string[])[]) => xs.map((x) => `"${x.toString()}"`).join(" ");
  console.log("\nVerify on Basescan:");
  const pairs: [string, string][] = [
    ["token", d.token], ["settlement", d.settlement], ["treasuryVesting", d.treasuryVesting],
    ["teamVesting", d.teamVesting], ["ecosystemVesting", d.ecosystemVesting], ["retroHolder", d.retroHolder],
  ];
  for (const [k, a] of pairs) console.log(`  npx hardhat verify --network ${network.name} ${a} ${argList(d.args[k])}`);
  // The timelock takes arrays, which the verify CLI only accepts from a file.
  console.log(`  echo 'module.exports = ${JSON.stringify(d.args.timelock)};' > timelock-args.js`);
  console.log(`  npx hardhat verify --network ${network.name} --constructor-args timelock-args.js ${d.timelock}`);
  console.log(`\nKeeper vars: SETTLEMENT_ADDRESS=${d.settlement} CHAIN_ID=${chainId}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
