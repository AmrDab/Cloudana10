/**
 * Base mainnet (CloudanaSettlementMainnet) orchestration: refunds, pause, the claim batch fallback and the H3 guardian
 * watcher, against a mocked API and a mocked chain that models the mainnet contract's state machine.
 */
import { describe, expect, it } from "vitest";
import { getAddress, keccak256, toHex, zeroHash, type Address, type Hex } from "viem";
import type { Api, EpochPayload } from "../src/api";
import type { AccountEscrow, ClaimEntry, MainnetChain, OnChainEpoch, PostArgs } from "../src/chain";
import { EpochStatus, FLAG_A_CLAIMED, FLAG_B_CLAIMED, FLAG_B_VOID, FLAG_R_CLAIMED } from "../src/abi";
import { buildTree, leafOfMainnet, processProof, UCLD_TO_WEI } from "../src/tree";
import { parkedEpochs, processEpoch, runOnce, stuckEpochs, type Deps } from "../src/run";
import { createApi } from "../src/api";
import { isInternal, publicHealth } from "../src/health";

const addr = (tag: string) => getAddress("0x" + keccak256(toHex(tag)).slice(26));
const W = UCLD_TO_WEI;
const EPOCH_SECONDS = 86400n, VETO = 86400n, VEST = 604800n, GENESIS = 990n;
const empty = (): OnChainEpoch => ({
  root: zeroHash, totalLaneA: 0n, totalLaneB: 0n, treasuryAmount: 0n, feesBurned: 0n, totalRefund: 0n, mintedA: 0n, mintedB: 0n,
  refunded: 0n, postedAt: 0n, finalizedAt: 0n, status: EpochStatus.None,
});

class Revert extends Error {}

// ---- mock chain (CloudanaSettlementMainnet semantics) ----
class MockMainnet implements MainnetChain {
  time: bigint;
  epochs = new Map<bigint, OnChainEpoch>();
  flags = new Map<string, number>();
  escrowOf = new Map<Address, bigint>();
  refundedTo = new Map<Address, bigint>();
  totalEscrow = 0n;
  pendingBurn = 0n;
  pendingRefund = 0n;
  isPaused = false;
  allowance = 100_000n * 10n ** 18n;
  posterBalance = 10n ** 17n;
  vetoerBalance = 10n ** 17n;
  vetoFails = false;
  /** Accounts whose claim always reverts with the given reason (a bad leaf). */
  badAccounts = new Map<Address, string>();
  /** claimFor batches larger than this revert with something no single entry causes (gas). */
  maxBatch = Infinity;
  /** Every claimFor send fails although each entry simulates fine (nonce trouble, RPC). */
  sendsFail = false;
  /** Runs at the start of every claimFor (e.g. an account claims for itself first). */
  beforeClaim: (() => void) | null = null;
  roles = { hasCode: true, poster: true, vetoer: true };
  txs: { fn: string; args: any }[] = [];
  nonce = 40;
  private sent = 0;
  private n = 0;

  constructor(time: bigint) { this.time = time; }
  deposit(user: Address, ucld: bigint) {
    this.escrowOf.set(user, (this.escrowOf.get(user) ?? 0n) + ucld * W);
    this.totalEscrow += ucld * W;
  }
  private tx(fn: string, args: unknown, keeper = true): Hex {
    this.txs.push({ fn, args });
    if (fn !== "veto") { this.nonce++; if (keeper) this.sent++; }
    return `0x${(++this.n).toString(16).padStart(64, "0")}` as Hex;
  }
  async getEpoch(epoch: bigint) { return { ...(this.epochs.get(epoch) ?? empty()) }; }
  async getEpochs(epochs: bigint[]) { return Promise.all(epochs.map((e) => this.getEpoch(e))); }
  async getParams() { return { epochSeconds: EPOCH_SECONDS, vetoDelaySeconds: VETO, vestBSeconds: VEST, genesisEpoch: GENESIS }; }
  async getEscrowAvailable() { return this.totalEscrow - this.pendingBurn - this.pendingRefund; }
  async getAllowance() { return this.allowance; }
  async getLaneFlags(epoch: bigint, accounts: Address[]) { return accounts.map((a) => this.flags.get(`${epoch}:${a}`) ?? 0); }
  async getAccountEscrow(accounts: Address[]): Promise<AccountEscrow[]> {
    return accounts.map((a) => ({ escrowOf: this.escrowOf.get(a) ?? 0n, refundedTo: this.refundedTo.get(a) ?? 0n }));
  }
  async paused() { return this.isPaused; }
  async now() { return this.time; }
  async getPosterBalance() { return this.posterBalance; }
  async getVetoerBalance() { return this.vetoerBalance; }
  async getPosterNonce() { return this.nonce; }
  async getRoleStatus() { return { ...this.roles }; }
  posterTxsSent() { return this.sent; }
  async findPostTx(epoch: bigint) { return this.epochs.has(epoch) ? (`0xf${epoch.toString(16).padStart(63, "0")}` as Hex) : null; }

  private post(a: PostArgs) {
    if (this.isPaused) throw new Revert("EnforcedPause");
    const e = this.epochs.get(a.epoch) ?? empty();
    if (e.status !== EpochStatus.None && e.status !== EpochStatus.Vetoed) throw new Revert("AlreadyPosted");
    if (a.feesBurned + a.totalRefund > this.totalEscrow - this.pendingBurn - this.pendingRefund) throw new Revert("FeesExceedEscrow");
    this.pendingBurn += a.feesBurned;
    this.pendingRefund += a.totalRefund;
    const { epoch: _e, ...rest } = a;
    this.epochs.set(a.epoch, { ...e, ...rest, mintedA: 0n, mintedB: 0n, refunded: 0n, postedAt: this.time, finalizedAt: 0n, status: EpochStatus.Posted });
  }
  async postEpoch(a: PostArgs) { this.post(a); return this.tx("postEpoch", a); }
  /** The poster key used from somewhere else (a leaked key). */
  foreignPost(a: PostArgs) { this.post(a); return this.tx("postEpoch", a, false); }
  async veto(epoch: bigint) {
    if (this.vetoFails) throw new Revert("AccessControlUnauthorizedAccount");
    const e = this.epochs.get(epoch);
    if (!e || e.status !== EpochStatus.Posted) throw new Revert("NotPosted");
    if (this.time >= e.postedAt + VETO) throw new Revert("VetoWindowClosed");
    this.pendingBurn -= e.feesBurned; this.pendingRefund -= e.totalRefund;
    e.status = EpochStatus.Vetoed;
    return this.tx("veto", epoch);
  }
  async finalize(epoch: bigint) {
    const e = this.epochs.get(epoch)!;
    if (e.status !== EpochStatus.Posted) throw new Revert("NotPosted");
    if (this.time < e.postedAt + VETO) throw new Revert("VetoWindowOpen");
    this.pendingBurn -= e.feesBurned; this.pendingRefund -= e.totalRefund;
    this.totalEscrow -= e.feesBurned + e.totalRefund;
    e.finalizedAt = this.time; e.status = EpochStatus.Finalized;
    return this.tx("finalize", epoch);
  }
  /** Applies one claim to the given state copies; throws Revert like _claim. */
  private claimOne(epoch: bigint, x: ClaimEntry, e: OnChainEpoch, flags: Map<string, number>, refunded: Map<Address, bigint>) {
    if (e.status !== EpochStatus.Finalized) throw new Revert("NotFinalized");
    if (processProof(leafOfMainnet(epoch, x.account, x.laneA, x.laneB, x.refund), x.proof) !== e.root) throw new Revert(`InvalidProof(${epoch}, ${x.account})`);
    const bad = this.badAccounts.get(x.account);
    if (bad) throw new Revert(bad);
    const k = `${epoch}:${x.account}`;
    let f = flags.get(k) ?? 0;
    let paid = false;
    if (x.laneA > 0n && !(f & FLAG_A_CLAIMED)) { f |= FLAG_A_CLAIMED; e.mintedA += x.laneA; paid = true; }
    if (x.laneB > 0n && this.time >= e.finalizedAt + VEST && !(f & (FLAG_B_CLAIMED | FLAG_B_VOID))) { f |= FLAG_B_CLAIMED; e.mintedB += x.laneB; paid = true; }
    if (x.refund > 0n && !(f & FLAG_R_CLAIMED)) {
      f |= FLAG_R_CLAIMED; e.refunded += x.refund; paid = true;
      if (e.refunded > e.totalRefund) throw new Revert(`RefundCapExceeded(${epoch})`);
      const to = (refunded.get(x.account) ?? 0n) + x.refund;
      if (to > (this.escrowOf.get(x.account) ?? 0n)) throw new Revert(`RefundExceedsDeposits(${x.account}, ${to}, ${this.escrowOf.get(x.account) ?? 0n})`);
      refunded.set(x.account, to);
    }
    if (!paid) throw new Revert(`NothingToClaim(${epoch}, ${x.account})`);
    if (e.mintedA > e.totalLaneA || e.mintedB > e.totalLaneB) throw new Revert(`MintCapExceeded(${epoch})`);
    flags.set(k, f);
  }
  /** claimFor is atomic: any failing entry reverts the batch. */
  async claimFor(epoch: bigint, entries: ClaimEntry[]) {
    this.beforeClaim?.();
    if (this.sendsFail) throw new Error("nonce too low");
    if (entries.length > this.maxBatch) throw new Error("out of gas");
    const e = { ...this.epochs.get(epoch)! };
    const flags = new Map(this.flags), refunded = new Map(this.refundedTo);
    for (const x of entries) this.claimOne(epoch, x, e, flags, refunded);
    this.epochs.set(epoch, e); this.flags = flags; this.refundedTo = refunded;
    return this.tx("claimFor", { epoch, accounts: entries.map((x) => x.account), refunds: entries.map((x) => x.refund) });
  }
  async simulateClaim(epoch: bigint, entry: ClaimEntry) {
    try {
      this.claimOne(epoch, entry, { ...this.epochs.get(epoch)! }, new Map(this.flags), new Map(this.refundedTo));
      return null;
    } catch (err) {
      if (err instanceof Revert) return err.message;
      throw err;
    }
  }
}

// ---- mock API ----
class MockApi implements Api {
  payloads = new Map<number, EpochPayload>();
  calls: string[] = [];
  closeQueue: EpochPayload[] = [];
  down = false;
  async close() { if (this.down) throw new Error("API 502"); this.calls.push("close"); const out = this.closeQueue; this.closeQueue = []; for (const p of out) this.payloads.set(p.epoch, p); return out; }
  async list(status: "closed" | "posted") { if (this.down) throw new Error("API 502"); return [...this.payloads.values()].filter((p) => p.status === status); }
  async posted(epoch: number, root: Hex, txHash: Hex) {
    this.calls.push(`posted:${epoch}:${txHash}`);
    const p = this.payloads.get(epoch)!; if (p.root !== root) throw new Error("root mismatch"); p.status = "posted";
  }
  async settled(epoch: number, txHash: Hex) { this.calls.push(`settled:${epoch}:${txHash}`); this.payloads.get(epoch)!.status = "settled"; }
  async vetoed(epoch: number, reason: string, txHash?: Hex) {
    if (this.down) throw new Error("API 502");
    this.calls.push(`vetoed:${epoch}:${txHash ?? "-"}:${reason}`);
    const p = this.payloads.get(epoch); if (p) p.status = "closed";
  }
}

type L = { account: Address; laneAUcld: number; laneBUcld: number; refundUcld?: number };
function payload(epoch: number, leaves: L[], status = "closed"): EpochPayload {
  const root = leaves.length ? buildTree(BigInt(epoch), leaves, "mainnet").root : zeroHash;
  const sum = (f: (l: L) => number) => leaves.reduce((s, l) => s + f(l), 0);
  const sumA = sum((l) => l.laneAUcld), sumB = sum((l) => l.laneBUcld), sumR = sum((l) => l.refundUcld ?? 0);
  const fees = Math.ceil(sumA / 0.95) + 100;
  return {
    epoch, root, leaves, totalLaneAUcld: sumA, totalLaneBUcld: sumB, treasuryUcld: Math.ceil(fees * 0.03) + 1, feesBurnedUcld: fees,
    totalRefundUcld: sumR, status, chainId: 8453,
  };
}
const postArgs = (p: EpochPayload): PostArgs => ({
  epoch: BigInt(p.epoch), root: p.root, totalLaneA: BigInt(p.totalLaneAUcld) * W, totalLaneB: BigInt(p.totalLaneBUcld) * W,
  treasuryAmount: BigInt(p.treasuryUcld) * W, feesBurned: BigInt(p.feesBurnedUcld) * W, totalRefund: BigInt(p.totalRefundUcld ?? 0) * W,
});

const A = addr("a"), B = addr("b"), C = addr("c"), U = addr("user"), V = addr("user2");
const E = 1000;

function world() {
  const chain = new MockMainnet(BigInt(E + 1) * EPOCH_SECONDS + 10n);
  chain.deposit(U, 1_000_000n);
  chain.deposit(V, 1_000_000n);
  chain.deposit(addr("payer"), 50_000_000n); // the escrow that fees are burned from
  const api = new MockApi();
  const logs: string[] = [];
  const state = {};
  const deps: Deps = { kind: "mainnet", api, chain, log: (m) => logs.push(m), claimChunk: 3, watch: { state, minBalanceWei: 10n ** 15n } };
  return { chain, api, deps, logs, state };
}
const alerts = (logs: string[], kind?: string) => logs.filter((l) => l.startsWith(`KEEPER_ALERT ${kind ?? ""}`));

describe("mainnet refunds", () => {
  it("posts the refund total, claims refunds (incl. refund-only leaves) right after finalize, lane B after vest, then settles", async () => {
    const { chain, api, deps, logs } = world();
    chain.deposit(B, 5n); // B is a provider that also bought credits
    api.closeQueue = [payload(E, [
      { account: A, laneAUcld: 1_000_000, laneBUcld: 50_000 },
      { account: B, laneAUcld: 2_000_000, laneBUcld: 0, refundUcld: 5 },
      { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 400 },
      { account: V, laneAUcld: 0, laneBUcld: 0, refundUcld: 7 },
    ])];
    let r = await runOnce(deps);
    expect(r.epochs).toEqual([{ epoch: E, action: "posted", txHash: expect.any(String) }]);
    expect(chain.txs[0].args.totalRefund).toBe(412n * W);
    expect(chain.pendingRefund).toBe(412n * W);

    r = await runOnce(deps); // veto window open; the watcher finds it consistent
    expect(r.epochs[0]).toMatchObject({ action: "waiting", reason: expect.stringMatching(/veto window/) });
    expect(r.alerts).toEqual([]);

    chain.time += VETO;
    r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "finalized", claims: 4, settled: false });
    expect(chain.flags.get(`${E}:${U}`)).toBe(FLAG_R_CLAIMED);
    expect(chain.flags.get(`${E}:${B}`)).toBe(FLAG_A_CLAIMED | FLAG_R_CLAIMED);
    expect(chain.refundedTo.get(U)).toBe(400n * W);
    expect((await chain.getEpoch(BigInt(E))).refunded).toBe(412n * W);

    r = await runOnce(deps); // only A's lane B is open, still vesting
    expect(r.epochs[0]).toMatchObject({ action: "waiting", reason: expect.stringMatching(/lane B vests/) });

    chain.time += VEST;
    r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "claimed", claims: 1, settled: true });
    expect(api.payloads.get(E)!.status).toBe("settled");
    expect(alerts(logs)).toEqual([]);
  });

  it("an epoch with refunds and lane A only settles right after finalize", async () => {
    const { chain, api, deps } = world();
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }, { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 3 }])];
    await runOnce(deps);
    chain.time += VETO;
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "finalized", claims: 2, settled: true });
    expect(api.payloads.get(E)!.status).toBe("settled");
  });

  it("a missing totalRefundUcld / refundUcld means 0 on mainnet", async () => {
    const { chain, api, deps } = world();
    const p = payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }]);
    delete p.totalRefundUcld;
    api.closeQueue = [p];
    expect((await runOnce(deps)).epochs[0]).toMatchObject({ action: "posted" });
    expect(chain.txs[0].args.totalRefund).toBe(0n);
  });

  it("skips (no tx) when the leaves' refunds do not sum to the total, or fees + refunds exceed free escrow", async () => {
    const { chain, api, deps } = world();
    const p = payload(E, [{ account: U, laneAUcld: 10, laneBUcld: 0, refundUcld: 4 }]);
    p.totalRefundUcld = 5;
    api.closeQueue = [p];
    expect((await runOnce(deps)).epochs[0]).toMatchObject({ action: "skipped", reason: expect.stringMatching(/refunds 4000000000000 != total refund 5000000000000/) });
    p.totalRefundUcld = 4;
    chain.pendingRefund = chain.totalEscrow - 1n; // nearly all escrow already reserved
    expect((await runOnce(deps)).epochs[0]).toMatchObject({ action: "skipped", reason: expect.stringMatching(/fees \d+ \+ refunds 4000000000000 exceed free escrow/) });
    expect(chain.txs).toEqual([]);
  });

  it("v2 (any chain but 8453) refuses a payload with refunds and never posts it", async () => {
    const { chain, api, logs } = world();
    const v2deps: Deps = { api, chain, log: (m) => logs.push(m) };
    const withTotal = payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }]);
    withTotal.totalRefundUcld = 2;
    expect(await processEpoch(v2deps, withTotal)).toMatchObject({ action: "skipped", reason: expect.stringMatching(/refunds are not supported by the v2/) });
    const withLeaf = payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0, refundUcld: 2 }]);
    withLeaf.totalRefundUcld = 0;
    expect(await processEpoch(v2deps, withLeaf)).toMatchObject({ action: "skipped", reason: expect.stringMatching(/refunds are not supported by the v2/) });
    expect(chain.txs).toEqual([]);
  });
});

describe("mainnet pause", () => {
  it("does not post while paused (logs it, waits), posts on the first pass after unpause; finalize and claims continue", async () => {
    const { chain, api, deps, logs } = world();
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])];
    await runOnce(deps);
    chain.isPaused = true;
    api.closeQueue = [payload(E + 1, [{ account: B, laneAUcld: 10, laneBUcld: 0 }])];
    chain.time += VETO + EPOCH_SECONDS;
    const r = await runOnce(deps);
    expect(r.epochs.find((e) => e.epoch === E)).toMatchObject({ action: "finalized", settled: true }); // finalize + claims are not paused
    expect(r.epochs.find((e) => e.epoch === E + 1)).toMatchObject({ action: "waiting", reason: expect.stringMatching(/paused/) });
    expect(logs.some((l) => /epoch 1001: settlement paused by the guardian, not posting/.test(l))).toBe(true);
    expect(chain.txs.filter((t) => t.fn === "postEpoch")).toHaveLength(1);
    chain.isPaused = false;
    expect((await runOnce(deps)).epochs[0]).toMatchObject({ epoch: E + 1, action: "posted" });
  });
});

describe("claim batch fallback", () => {
  async function finalizedWith(bad: Address, reason: string) {
    const w = world();
    const leaves = [A, B, C, U].map((account, i) => ({ account, laneAUcld: 10 + i, laneBUcld: 0, refundUcld: account === U ? 5 : 0 }));
    w.api.closeQueue = [payload(E, leaves)];
    await runOnce(w.deps);
    w.chain.time += VETO;
    w.chain.badAccounts.set(bad, reason);
    return w;
  }

  it("a reverting batch is re-checked entry by entry: the bad leaf is skipped and reported, the rest are claimed, no /settled", async () => {
    const { chain, api, deps, logs } = await finalizedWith(B, `RefundExceedsDeposits(${B}, 5, 0)`);
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "finalized", claims: 3, settled: false, failed: [{ account: B, reason: expect.stringMatching(/RefundExceedsDeposits/) }] });
    expect(chain.flags.get(`${E}:${A}`)).toBe(FLAG_A_CLAIMED);
    expect(chain.flags.get(`${E}:${C}`)).toBe(FLAG_A_CLAIMED);
    expect(chain.flags.get(`${E}:${U}`)).toBe(FLAG_A_CLAIMED | FLAG_R_CLAIMED);
    expect(chain.flags.get(`${E}:${B}`)).toBeUndefined();
    expect(logs.some((l) => l.startsWith(`KEEPER_ALERT claim-failed: epoch ${E} account ${B} skipped: RefundExceedsDeposits`))).toBe(true);
    expect(r.alerts).toContainEqual({ kind: "claim-failed", epoch: E, message: expect.stringContaining(B) });
    expect(api.calls.some((c) => c.startsWith("settled:"))).toBe(false);
    expect(api.calls.some((c) => c.startsWith("vetoed:"))).toBe(false);
    expect(stuckEpochs(r)).toEqual([{ epoch: E, reason: expect.stringContaining(B) }]);

    // next pass: only the bad leaf is left and still fails; once it is claimable the epoch settles
    const r2 = await runOnce(deps);
    expect(r2.epochs[0]).toMatchObject({ action: "claimed", claims: 0, settled: false, failed: [{ account: B }] });
    chain.badAccounts.clear();
    const r3 = await runOnce(deps);
    expect(r3.epochs[0]).toMatchObject({ action: "claimed", claims: 1, settled: true });
    expect(api.payloads.get(E)!.status).toBe("settled");
  });

  it("a batch too big for one transaction (every entry passes alone) is halved and retried", async () => {
    const { chain, api, deps, logs } = await finalizedWith(addr("nobody"), "x");
    chain.maxBatch = 1; // chunk is 3: [A,B,C] fails -> [A,B] fails -> [A], [B]; [C]; then [U]
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "finalized", claims: 4, settled: true });
    expect(r.epochs[0]).not.toHaveProperty("failed");
    expect(chain.txs.filter((t) => t.fn === "claimFor").map((t) => t.args.accounts.length)).toEqual([1, 1, 1, 1]);
    expect(api.payloads.get(E)!.status).toBe("settled");
    expect(alerts(logs)).toEqual([]);
  });

  it("a send that fails although every entry passes alone (nonce, RPC) is an epoch error: in /health and alerts", async () => {
    const { chain, deps, logs } = await finalizedWith(addr("nobody"), "x");
    chain.sendsFail = true;
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "error", error: "nonce too low" });
    expect(chain.flags.size).toBe(0);
    expect(stuckEpochs(r)).toEqual([{ epoch: E, reason: "nonce too low" }]);
    expect(r.alerts).toContainEqual({ kind: "epoch-error", epoch: E, message: `epoch ${E}: nonce too low` });
    expect(alerts(logs, "epoch-error")).toHaveLength(1);
  });

  it("an entry claimed meanwhile (NothingToClaim alone) counts as claimed: no alert, the epoch settles", async () => {
    const { chain, api, deps, logs } = await finalizedWith(addr("nobody"), "x");
    chain.beforeClaim = () => {
      chain.flags.set(`${E}:${U}`, FLAG_A_CLAIMED | FLAG_R_CLAIMED); // U claimed for itself between our read and send
      chain.beforeClaim = null;
    };
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "finalized", claims: 3, settled: true });
    expect(r.epochs[0]).not.toHaveProperty("failed");
    expect(alerts(logs)).toEqual([]);
    expect(api.payloads.get(E)!.status).toBe("settled");
  });

  it("mainnet claims 100 leaves per transaction by default (the refund leg makes leaves heavier)", async () => {
    const w = world();
    const { claimChunk: _c, ...rest } = w.deps;
    const deps = rest as Deps;
    w.api.closeQueue = [payload(E, Array.from({ length: 150 }, (_, i) => ({ account: addr(`p${i}`), laneAUcld: 10 + i, laneBUcld: 0 })))];
    await runOnce(deps);
    w.chain.time += VETO;
    await runOnce(deps);
    expect(w.chain.txs.filter((t) => t.fn === "claimFor").map((t) => t.args.accounts.length)).toEqual([100, 50]);
  });
});

describe("H3 guardian watcher", () => {
  /** API epoch E posted by the keeper; returns the world inside the veto window. */
  async function posted(leaves: L[] = [{ account: A, laneAUcld: 100, laneBUcld: 20 }, { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 30 }]) {
    const w = world();
    w.api.closeQueue = [payload(E, leaves)];
    await runOnce(w.deps);
    return w;
  }
  const vetoCalls = (api: MockApi) => api.calls.filter((c) => c.startsWith("vetoed:"));

  it("no veto and no alert when the posted epoch matches the API", async () => {
    const { chain, api, deps, logs } = await posted();
    for (let i = 0; i < 3; i++) {
      const r = await runOnce(deps);
      expect(r.alerts).toEqual([]);
    }
    expect(chain.txs.map((t) => t.fn)).toEqual(["postEpoch"]);
    expect(vetoCalls(api)).toEqual([]);
    expect(alerts(logs)).toEqual([]);
  });

  it("root mismatch (e.g. a leaked poster key posted its own root): vetoes, reports /vetoed with the tx, then the keeper re-posts the API's root", async () => {
    const w = world();
    const good = payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 0 }]);
    const evil = payload(E, [{ account: addr("thief"), laneAUcld: 100, laneBUcld: 0 }]);
    w.api.payloads.set(E, good);
    w.chain.foreignPost(postArgs(evil));
    const r = await runOnce(w.deps);
    expect(r.epochs[0]).toMatchObject({ action: "vetoed", reason: expect.stringMatching(/root mismatch/), txHash: expect.any(String) });
    expect(w.chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Vetoed);
    expect(vetoCalls(w.api)).toEqual([expect.stringMatching(new RegExp(`^vetoed:${E}:0x[0-9a-f]{64}:watcher: root mismatch`))]);
    expect(alerts(w.logs, "veto:")).toHaveLength(1);
    const r2 = await runOnce(w.deps);
    expect(r2.epochs[0]).toMatchObject({ action: "posted" });
    expect(w.chain.epochs.get(BigInt(E))!.root).toBe(good.root);
  });

  it("vetoes an epoch posted on-chain that the API does not have", async () => {
    const w = world();
    w.chain.foreignPost(postArgs(payload(E, [{ account: addr("thief"), laneAUcld: 100, laneBUcld: 0 }])));
    const r = await runOnce(w.deps);
    expect(r.epochs).toEqual([]);
    expect(w.chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Vetoed);
    expect(r.alerts).toContainEqual({ kind: "veto", epoch: E, message: expect.stringMatching(/API has no closed or posted epoch/) });
  });

  it.each(["totalLaneA", "totalLaneB", "treasuryAmount", "feesBurned", "totalRefund"] as const)(
    "vetoes when the on-chain %s differs from the API's (same root)",
    async (field) => {
      const w = world();
      const p = payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 20 }, { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 30 }]);
      w.api.payloads.set(E, p);
      w.chain.foreignPost({ ...postArgs(p), [field]: postArgs(p)[field] + 1n });
      const r = await runOnce(w.deps);
      expect(r.epochs[0]).toMatchObject({ action: "vetoed", reason: `totals mismatch: ${field} on-chain ${postArgs(p)[field] + 1n}, API ${postArgs(p)[field]}` });
      expect(vetoCalls(w.api)).toHaveLength(1);
    },
  );

  it.each([
    ["lane A", "totalLaneAUcld", "totalLaneA"],
    ["lane B", "totalLaneBUcld", "totalLaneB"],
    ["refund", "totalRefundUcld", "totalRefund"],
  ] as const)("vetoes when the leaves' %s does not sum to the totals (API and chain agree on the totals)", async (name, apiField, chainField) => {
    const w = world();
    const p = payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 20 }, { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 30 }]);
    (p as any)[apiField] = Number(p[apiField]) + 1;
    w.api.payloads.set(E, p);
    w.chain.foreignPost(postArgs(p));
    const r = await runOnce(w.deps);
    expect(r.epochs[0]).toMatchObject({ action: "vetoed", reason: expect.stringMatching(new RegExp(`^leaf sums mismatch: ${name} leaves sum to \\d+, on-chain total ${postArgs(p)[chainField]}`)) });
  });

  it("vetoes when an account's refunds would pass its deposits (escrowOf)", async () => {
    const w = world();
    const p = payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 0, refundUcld: 1 }]); // A never deposited
    w.api.payloads.set(E, p);
    w.chain.foreignPost(postArgs(p));
    const r = await runOnce(w.deps);
    expect(r.epochs[0]).toMatchObject({ action: "vetoed", reason: `refunds for ${A} would reach ${W}, above its deposits 0 (escrowOf)` });
  });

  it("counts already-paid refunds and unclaimed refunds of epochs posted earlier", async () => {
    const w = world(); // U deposited 1,000,000 µCLD
    w.chain.refundedTo.set(U, 600_000n * W);
    const first = payload(E - 1, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 300_000 }]);
    w.api.payloads.set(E - 1, first);
    w.chain.foreignPost(postArgs(first));
    expect((await runOnce(w.deps)).epochs[0]).toMatchObject({ action: "waiting" }); // 600k + 300k <= 1M: fine
    w.chain.time += 100n;
    const second = payload(E, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 100_001 }]);
    w.api.payloads.set(E, second);
    w.chain.foreignPost(postArgs(second));
    const r = await runOnce(w.deps);
    expect(r.epochs.find((e) => e.epoch === E)).toMatchObject({ action: "vetoed", reason: expect.stringMatching(/would reach 1000001000000000000, above its deposits 1000000000000000000/) });
    expect(w.chain.epochs.get(BigInt(E - 1))!.status).toBe(EpochStatus.Posted); // the earlier one is fine
  });

  it("an earlier epoch whose refund was already claimed is not counted twice", async () => {
    const w = world();
    const first = payload(E - 1, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 900_000 }]);
    w.api.closeQueue = [first];
    w.chain.time = BigInt(E) * EPOCH_SECONDS + 10n;
    await runOnce(w.deps); // posted
    w.chain.time += VETO;
    await runOnce(w.deps); // finalized, refund claimed: refundedTo(U) = 900k, but listed until the API drops it
    expect(w.chain.refundedTo.get(U)).toBe(900_000n * W);
    w.api.payloads.get(E - 1)!.status = "posted";
    const second = payload(E, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 100_000 }]);
    w.api.payloads.set(E, second);
    w.chain.foreignPost(postArgs(second));
    const r = await runOnce(w.deps);
    expect(r.epochs.find((e) => e.epoch === E)).toMatchObject({ action: "waiting" });
    expect(vetoCalls(w.api)).toEqual([]);
  });

  it("leaves an epoch alone once its veto window has closed (veto would revert)", async () => {
    const w = world();
    w.chain.foreignPost(postArgs(payload(E, [{ account: addr("thief"), laneAUcld: 100, laneBUcld: 0 }])));
    w.chain.time += VETO;
    const r = await runOnce(w.deps);
    expect(w.chain.txs.filter((t) => t.fn === "veto")).toEqual([]);
    expect(r.alerts!.filter((a) => a.kind === "veto")).toEqual([]);
  });

  it("a failed veto raises veto-failed", async () => {
    const w = world();
    w.chain.vetoFails = true;
    w.chain.foreignPost(postArgs(payload(E, [{ account: addr("thief"), laneAUcld: 100, laneBUcld: 0 }])));
    const r = await runOnce(w.deps);
    expect(r.alerts).toContainEqual({ kind: "veto-failed", epoch: E, message: expect.stringMatching(/could not veto epoch 1000/) });
    expect(vetoCalls(w.api)).toEqual([]);
  });
});

describe("watcher alerts", () => {
  it("low poster and vetoer balance", async () => {
    const { chain, deps, logs } = world();
    chain.posterBalance = 10n ** 14n;
    chain.vetoerBalance = 0n;
    const r = await runOnce(deps);
    expect(r.alerts!.map((a) => a.kind)).toEqual(["low-balance", "low-balance"]);
    expect(alerts(logs, "low-balance: poster balance 0.0001 ETH is below 0.001 ETH")).toHaveLength(1);
    expect(alerts(logs, "low-balance: vetoer balance 0 ETH")).toHaveLength(1);
  });

  it("keeper late: an epoch not posted more than 2 epoch lengths after it ended", async () => {
    const { chain, api, deps } = world();
    chain.isPaused = true; // the keeper runs but cannot post
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])];
    const late = (r: Awaited<ReturnType<typeof runOnce>>) => r.alerts!.filter((a) => a.kind === "late");
    const first = await runOnce(deps);
    expect(first.alerts!.map((a) => a.kind)).toEqual(["paused"]);
    expect(late(first)).toEqual([]);
    chain.time = BigInt(E + 3) * EPOCH_SECONDS + 1n;
    const r = await runOnce(deps);
    expect(late(r)).toEqual([{ kind: "late", epoch: E, message: expect.stringMatching(/epoch 1000 ended at \d+ and is still not posted/) }]);
  });

  it("foreign poster transaction: the nonce moved by more than the keeper's own transactions", async () => {
    const { chain, api, deps } = world();
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])];
    expect((await runOnce(deps)).alerts).toEqual([]); // baseline; the keeper posts (its own tx)
    chain.time += VETO;
    expect((await runOnce(deps)).alerts).toEqual([]); // finalize + claim: still its own
    chain.nonce++; // someone else used the key
    const r = await runOnce(deps);
    expect(r.alerts).toEqual([{ kind: "foreign-tx", message: expect.stringMatching(/poster nonce is \d+, the keeper expected \d+/) }]);
    expect((await runOnce(deps)).alerts).toEqual([]); // reported once
  });

  it("a watcher failure is an alert and does not stop the settlement pass", async () => {
    const { chain, api, deps } = world();
    chain.getPosterNonce = async () => { throw new Error("rpc down"); };
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])];
    const r = await runOnce(deps);
    expect(r.alerts).toEqual([{ kind: "watcher-error", message: "poster nonce: rpc down" }]);
    expect(r.epochs[0]).toMatchObject({ action: "posted" });
  });

  it("a watcher failure after the nonce read keeps the nonce baseline: the keeper's own post is not reported as foreign", async () => {
    const { chain, api, deps } = world();
    expect((await runOnce(deps)).alerts).toEqual([]); // baseline
    const real = chain.getEpochs.bind(chain);
    chain.getEpochs = async () => { throw new Error("multicall failed"); };
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])];
    const r = await runOnce(deps);
    expect(r.alerts).toEqual([{ kind: "watcher-error", message: "cannot read the epochs on-chain: multicall failed" }]);
    expect(r.epochs[0]).toMatchObject({ action: "posted" });
    chain.getEpochs = real;
    expect((await runOnce(deps)).alerts).toEqual([]);
  });
});

describe("watcher without the API (fail closed)", () => {
  /** Epoch E posted by the keeper and consistent; then the API goes down. */
  async function postedThenApiDown() {
    const w = world();
    w.api.closeQueue = [payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 0 }])];
    await runOnce(w.deps);
    w.api.down = true;
    return w;
  }
  const kinds = (logs: string[]) => alerts(logs).map((l) => l.split(":")[0].replace("KEEPER_ALERT ", ""));

  it("runs its chain checks before the API, alerts, and vetoes an in-window epoch left unverified for 3 passes", async () => {
    const { chain, deps, logs } = await postedThenApiDown();
    for (let i = 1; i <= 2; i++) {
      await expect(runOnce(deps)).rejects.toThrow(/API 502/); // the settlement part still needs the API
      expect(chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Posted);
    }
    expect(kinds(logs)).toEqual(["api-unreachable", "unverified", "api-unreachable", "unverified"]);
    await expect(runOnce(deps)).rejects.toThrow(/API 502/);
    expect(chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Vetoed);
    expect(alerts(logs, "veto-unverified: vetoed epoch 1000: unverified for 3 pass(es)")).toHaveLength(1);
    expect(logs.some((l) => /\/vetoed failed after the veto/.test(l))).toBe(true);
  });

  it("vetoes at once when less than a quarter of the veto window is left", async () => {
    const { chain, deps, logs } = await postedThenApiDown();
    chain.time += (VETO * 3n) / 4n;
    await expect(runOnce(deps)).rejects.toThrow(/API 502/);
    expect(chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Vetoed);
    expect(alerts(logs, "veto-unverified")).toHaveLength(1);
  });

  it("the count restarts once the epoch is verified again", async () => {
    const { chain, api, deps } = await postedThenApiDown();
    await expect(runOnce(deps)).rejects.toThrow();
    await expect(runOnce(deps)).rejects.toThrow();
    api.down = false;
    expect((await runOnce(deps)).alerts).toEqual([]);
    api.down = true;
    await expect(runOnce(deps)).rejects.toThrow();
    await expect(runOnce(deps)).rejects.toThrow();
    expect(chain.epochs.get(BigInt(E))!.status).toBe(EpochStatus.Posted);
  });

  it("a read failing for one epoch leaves it unverified without stopping the checks of the others", async () => {
    const w = world();
    const refundEpoch = payload(E - 1, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 5 }]);
    const evil = payload(E, [{ account: addr("thief"), laneAUcld: 100, laneBUcld: 0 }]);
    w.api.payloads.set(E - 1, refundEpoch);
    w.api.payloads.set(E, payload(E, [{ account: A, laneAUcld: 100, laneBUcld: 0 }]));
    w.chain.foreignPost(postArgs(refundEpoch));
    w.chain.foreignPost(postArgs(evil));
    w.chain.getAccountEscrow = async () => { throw new Error("rpc timeout"); };
    const r = await runOnce(w.deps);
    expect(r.alerts).toContainEqual({ kind: "unverified", epoch: E - 1, message: expect.stringMatching(/could not be checked \(1\/3\): rpc timeout/) });
    expect(r.epochs.find((e) => e.epoch === E)).toMatchObject({ action: "vetoed", reason: expect.stringMatching(/root mismatch/) });
    expect(w.chain.epochs.get(BigInt(E - 1))!.status).toBe(EpochStatus.Posted);
  });

  it("retries a read that fails once", async () => {
    const { chain, deps } = world();
    const real = chain.getEpochs.bind(chain);
    let calls = 0;
    chain.getEpochs = async (x) => { if (calls++ === 0) throw new Error("flaky"); return real(x); };
    expect((await runOnce(deps)).alerts).toEqual([]);
  });

  it("an API answering for another chain counts as unverifiable, and the keeper acts on nothing", async () => {
    const { chain, api, deps } = world();
    api.closeQueue = [{ ...payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }]), chainId: 84532 }];
    const r = await runOnce(deps);
    expect(r.epochs).toEqual([]);
    expect(r.alerts!.map((a) => a.kind)).toEqual(["chain-mismatch"]);
    expect(r.alerts![0].message).toMatch(/is for chain 84532, but this keeper runs chain 8453: not acting/);
    expect(chain.txs).toEqual([]);
  });
});

describe("payload chainId", () => {
  it("mainnet refuses payloads without a chainId; v2 accepts them, but refuses another chain's", async () => {
    const w = world();
    const p = payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }]);
    delete p.chainId;
    w.api.closeQueue = [p];
    const r = await runOnce(w.deps);
    expect(r.epochs).toEqual([]);
    expect(r.alerts).toContainEqual({ kind: "chain-mismatch", message: expect.stringMatching(/has no chainId \(required on chain 8453\)/) });

    const v2: Deps = { api: w.api, chain: w.chain, log: () => {}, chainId: 84532 };
    w.api.payloads.get(E)!.chainId = undefined;
    expect((await runOnce(v2)).alerts).toEqual([]); // absent is fine on testnet (it then posts with the v2 path)
    const v2b = world();
    v2b.api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0 }])]; // chainId 8453
    const r2 = await runOnce({ api: v2b.api, chain: v2b.chain, log: () => {}, chainId: 84532 });
    expect(r2.epochs).toEqual([]);
    expect(r2.alerts![0]).toMatchObject({ kind: "chain-mismatch" });
    expect(v2b.chain.txs).toEqual([]);
  });

  it("the API client applies a response-level chainId to each epoch", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ chainId: 8453, epochs: [{ epoch: 1 }, { epoch: 2, chainId: 84532 }] }))) as unknown as typeof fetch;
    const got = await createApi("https://api.example", "k", fetchFn).list("closed");
    expect(got.map((e) => e.chainId)).toEqual([8453, 84532]);
  });
});

describe("roles and code", () => {
  it("alerts role-missing for a vetoer or poster without its role, and for a settlement with no code", async () => {
    const { chain, deps } = world();
    chain.roles = { hasCode: true, poster: false, vetoer: false };
    const r = await runOnce(deps);
    expect(r.alerts!.filter((a) => a.kind === "role-missing").map((a) => a.message)).toEqual([
      expect.stringMatching(/vetoer key does not hold VETOER_ROLE: the watcher cannot veto/),
      expect.stringMatching(/poster key does not hold POSTER_ROLE/),
    ]);
    chain.roles = { hasCode: false, poster: false, vetoer: false };
    expect((await runOnce(deps)).alerts).toEqual([{ kind: "role-missing", message: expect.stringMatching(/no contract code/) }]);
  });
});

describe("refunds over deposits (shared by keeper and watcher)", () => {
  it("the keeper does not post an epoch whose refund would pass the account's deposits, and alerts", async () => {
    const { chain, api, deps } = world();
    api.closeQueue = [payload(E, [{ account: A, laneAUcld: 10, laneBUcld: 0, refundUcld: 1 }])]; // A never deposited
    const r = await runOnce(deps);
    expect(r.epochs[0]).toMatchObject({ action: "skipped", reason: expect.stringMatching(/^refunds over deposits: refunds for 0x/) });
    expect(r.alerts).toContainEqual({ kind: "refund-blocked", epoch: E, message: expect.stringMatching(/not posted/) });
    expect(stuckEpochs(r)).toHaveLength(1);
    expect(chain.txs).toEqual([]);
  });

  it("the keeper counts another live epoch's unclaimed refunds", async () => {
    const { chain, api, deps } = world(); // U deposited 1,000,000 µCLD
    const first = payload(E - 1, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 600_000 }]);
    api.payloads.set(E - 1, { ...first, status: "posted" });
    chain.foreignPost(postArgs(first));
    api.closeQueue = [payload(E, [{ account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 400_001 }])];
    const r = await runOnce(deps);
    expect(r.epochs.find((e) => e.epoch === E)).toMatchObject({ action: "skipped", reason: expect.stringMatching(/refunds over deposits/) });
  });

  it("duplicate leaves of one account add up (the watcher vetoes)", async () => {
    const w = world();
    const p = payload(E, [
      { account: U, laneAUcld: 0, laneBUcld: 0, refundUcld: 600_000 },
      { account: getAddress(U.toLowerCase()), laneAUcld: 1, laneBUcld: 0, refundUcld: 600_000 },
    ]);
    w.api.payloads.set(E, p);
    w.chain.foreignPost(postArgs(p));
    const r = await runOnce(w.deps);
    expect(r.epochs[0]).toMatchObject({ action: "vetoed", reason: expect.stringMatching(/would reach 1200000000000000000/) });
  });
});

describe("health", () => {
  it("parkedEpochs lists vetoed epochs waiting for a new root", () => {
    expect(parkedEpochs({ startedAt: "", finishedAt: "", closedNow: 0, epochs: [
      { epoch: 1, action: "marked-vetoed" }, { epoch: 2, action: "skipped", reason: "vetoed all-clawed epoch: the guardian's decision stands" },
      { epoch: 3, action: "posted", txHash: zeroHash },
    ] })).toEqual([1, 2]);
  });

  it("the public view keeps status and counts only; the full one needs the internal key", () => {
    const full = {
      ok: false, now: "t", chainId: 8453, contract: "CloudanaSettlementMainnet", settlement: "0x1", posterBalanceEth: "0.1",
      unsettledEpochs: 2, stuckEpochs: 1, stuckReason: "claim failing for 0xabc", parkedEpochs: 0, alerts: 3, lastError: "boom",
      lastRun: { epochs: [] }, healthError: "rpc", oldestUnsettledAgeSeconds: 5,
    };
    expect(publicHealth(full)).toEqual({
      ok: false, now: "t", chainId: 8453, contract: "CloudanaSettlementMainnet", unsettledEpochs: 2, oldestUnsettledAgeSeconds: 5,
      stuckEpochs: 1, parkedEpochs: 0, alerts: 3,
    });
    expect(isInternal("secret-value", "secret-value")).toBe(true);
    expect(isInternal("secret-valuf", "secret-value")).toBe(false);
    expect(isInternal("secret", "secret-value")).toBe(false);
    expect(isInternal(null, "secret-value")).toBe(false);
    expect(isInternal("x", undefined)).toBe(false);
  });
});
