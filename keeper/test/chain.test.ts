/**
 * chain.ts against a stubbed JSON-RPC endpoint (no network): the mainnet epochs() field order, the claimFor encoding
 * per contract, and decoded reverts for the batch fallback.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData, encodeErrorResult, encodeFunctionResult, getAddress, keccak256, toHex, type Hex,
} from "viem";
import { generatePrivateKey } from "viem/accounts";
import { settlementAbi, settlementMainnetAbi } from "../src/abi";
import { createChain, createMainnetChain, type ClaimEntry } from "../src/chain";

const addr = (tag: string) => getAddress("0x" + keccak256(toHex(tag)).slice(26));
const settlement = addr("settlement");
const entry: ClaimEntry = { account: addr("u"), laneA: 1n, laneB: 2n, refund: 3n, proof: [keccak256(toHex("p"))] };

/** Answers eth_call with `onCall(data)`; returns the calldata seen. */
function stubRpc(chainId: number, onCall: (data: Hex) => { result?: Hex; revert?: Hex }) {
  const calls: Hex[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const req = JSON.parse(init.body);
    const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body }), { headers: { "content-type": "application/json" } });
    if (req.method === "eth_chainId") return reply({ result: toHex(chainId) });
    if (req.method === "eth_call") {
      const data = req.params[0].data as Hex;
      calls.push(data);
      const r = onCall(data);
      return r.revert ? reply({ error: { code: 3, message: "execution reverted", data: r.revert } }) : reply({ result: r.result });
    }
    return reply({ error: { code: -32601, message: `unexpected ${req.method}` } });
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

const opts = (chainId: number) => ({ rpcUrl: "http://rpc.test", chainId, settlement, posterKey: generatePrivateKey() });

describe("chain.ts (stubbed RPC)", () => {
  it("mainnet: reads epochs() in the mainnet field order", async () => {
    const values = [keccak256(toHex("root")), 1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n, 1] as const;
    stubRpc(8453, () => ({ result: encodeFunctionResult({ abi: settlementMainnetAbi, functionName: "epochs", result: values }) }));
    const c = createMainnetChain({ ...opts(8453), vetoerKey: generatePrivateKey() });
    expect(await c.getEpoch(1000n)).toEqual({
      root: values[0], totalLaneA: 1n, totalLaneB: 2n, treasuryAmount: 3n, feesBurned: 4n, totalRefund: 5n, mintedA: 6n, mintedB: 7n,
      refunded: 8n, postedAt: 9n, finalizedAt: 10n, status: 1,
    });
  });

  it("v2: reads the 10-field epochs() with zero refunds", async () => {
    const values = [keccak256(toHex("root")), 1n, 2n, 3n, 4n, 6n, 7n, 9n, 10n, 3] as const;
    stubRpc(84532, () => ({ result: encodeFunctionResult({ abi: settlementAbi, functionName: "epochs", result: values }) }));
    expect(await createChain(opts(84532)).getEpoch(1000n)).toMatchObject({ totalRefund: 0n, refunded: 0n, mintedA: 6n, finalizedAt: 10n, status: 3 });
  });

  it("mainnet claimFor carries refunds (6 args); simulateClaim decodes a revert", async () => {
    const calls = stubRpc(8453, () => ({
      revert: encodeErrorResult({ abi: settlementMainnetAbi, errorName: "RefundExceedsDeposits", args: [entry.account, 5n, 3n] }),
    }));
    const c = createMainnetChain({ ...opts(8453), vetoerKey: generatePrivateKey() });
    expect(await c.simulateClaim(1000n, entry)).toBe(`RefundExceedsDeposits(${entry.account}, 5, 3)`);
    const { functionName, args } = decodeFunctionData({ abi: settlementMainnetAbi, data: calls[0] });
    expect(functionName).toBe("claimFor");
    expect(args).toEqual([1000n, [entry.account], [1n], [2n], [3n], [entry.proof]]);
  });

  it("v2 claimFor keeps its 5 args; simulateClaim returns null when the claim would succeed", async () => {
    const calls = stubRpc(84532, () => ({ result: "0x" }));
    expect(await createChain(opts(84532)).simulateClaim(1000n, { ...entry, refund: 0n })).toBeNull();
    const { args } = decodeFunctionData({ abi: settlementAbi, data: calls[0] });
    expect(args).toEqual([1000n, [entry.account], [1n], [2n], [entry.proof]]);
  });

  it("simulateClaim rethrows a failure that is not a revert (RPC down)", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("connect ECONNREFUSED"); });
    await expect(createChain(opts(84532)).simulateClaim(1000n, entry)).rejects.toThrow();
  });

  it("checkChainId refuses an RPC for another chain", async () => {
    stubRpc(84532, () => ({ result: "0x" }));
    await expect(createMainnetChain({ ...opts(8453), vetoerKey: generatePrivateKey() }).checkChainId()).rejects.toThrow(/RPC reports chain 84532, but CHAIN_ID is 8453/);
  });
});
