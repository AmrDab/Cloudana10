import { describe, expect, it } from "vitest";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { getAddress, keccak256, toEventSelector, toFunctionSelector, toHex, type AbiEvent, type AbiFunction } from "viem";
import { settlementAbi, settlementKindFor, settlementMainnetAbi } from "../src/abi";
import { buildTree, leafOfMainnet, processProof, sumLanes, toWei, UCLD_TO_WEI } from "../src/tree";

const addr = (tag: string) => getAddress("0x" + keccak256(toHex(tag)).slice(26));

// Copied from client/api/tests/epoch-merkle-mainnet.test.ts (computed there with @openzeppelin/merkle-tree;
// contract/test/mainnet/settlement.test.ts pins the same leaf against CloudanaSettlementMainnet.leafOf).
const EPOCH = 498_000;
const leaves = [
  { account: "0x00000000000000000000000000000000000000a1", laneAUcld: 950, laneBUcld: 250, refundUcld: 40 },
  { account: "0x00000000000000000000000000000000000000a2", laneAUcld: 1900, laneBUcld: 0, refundUcld: 0 },
  { account: "0x00000000000000000000000000000000000000a3", laneAUcld: 0, laneBUcld: 0, refundUcld: 7 },
];
const OZ = {
  leaf: [
    "0xb7eb6dc833b9038eb017c46c93498122225562c096f55a612c25132543f9d330",
    "0x1a3a617b8597383b299b5059b03a1eced3dd40c2a96bd2d1bfebbbb0a1f1df37",
    "0x5d2b9c64022d149bd954bc8d228a7c1f3af8768c0fae6916802ada8eb3a2dde8",
  ],
  root1: "0xb7eb6dc833b9038eb017c46c93498122225562c096f55a612c25132543f9d330",
  root2: "0x70e68fec5878ae32fbdea52aeb6e375829a3b327ed8b9cfa28dc04478de3f34a",
  root3: "0xdcdddcf5746a0b96986c6373501030e5440b647ef35b9be2ed815619caf79001",
};

describe("mainnet tree: the API's epochRootMainnet vectors", () => {
  it("leaf = double hash of abi.encode(epoch, account, laneAWei, laneBWei, refundWei)", () => {
    const got = leaves.map((l) => leafOfMainnet(BigInt(EPOCH), getAddress(l.account), toWei(l.laneAUcld), toWei(l.laneBUcld), toWei(l.refundUcld)));
    expect(got).toEqual(OZ.leaf);
    expect(buildTree(BigInt(EPOCH), leaves, "mainnet").leafHashes).toEqual(OZ.leaf);
  });

  it("roots for 1, 2 and 3 leaves, in any input order", () => {
    expect(buildTree(BigInt(EPOCH), leaves.slice(0, 1), "mainnet").root).toBe(OZ.root1);
    expect(buildTree(BigInt(EPOCH), leaves.slice(0, 2), "mainnet").root).toBe(OZ.root2);
    expect(buildTree(BigInt(EPOCH), leaves, "mainnet").root).toBe(OZ.root3);
    expect(buildTree(BigInt(EPOCH), [...leaves].reverse(), "mainnet").root).toBe(OZ.root3);
  });

  it("a missing refundUcld means 0", () => {
    const noField = leaves.slice(1, 2).map(({ refundUcld: _r, ...l }) => l);
    expect(buildTree(BigInt(EPOCH), noField, "mainnet").leafHashes).toEqual([OZ.leaf[1]]);
  });

  it("sums refunds with the lanes", () => {
    expect(sumLanes(buildTree(BigInt(EPOCH), leaves, "mainnet").leaves)).toEqual({ laneA: 2850n * UCLD_TO_WEI, laneB: 250n * UCLD_TO_WEI, refund: 47n * UCLD_TO_WEI });
  });
});

describe("mainnet tree: matches @openzeppelin/merkle-tree (5 fields) for arbitrary leaf sets", () => {
  for (const n of [1, 2, 5, 33]) {
    it(`${n} leaves`, () => {
      const epoch = 777n + BigInt(n);
      const ls = Array.from({ length: n }, (_, i) => ({
        account: addr(`m-${n}-${i}`), laneAUcld: String((i * 7919) % 100_003), laneBUcld: i % 3 ? 0 : 17 * i, refundUcld: i % 2 ? 31 * i : 0,
      }));
      const ours = buildTree(epoch, ls, "mainnet");
      const oz = StandardMerkleTree.of(
        ls.map((l) => [epoch, l.account, toWei(l.laneAUcld), toWei(l.laneBUcld), toWei(l.refundUcld)]),
        ["uint256", "address", "uint256", "uint256", "uint256"],
      );
      expect(ours.root).toBe(oz.root);
      for (const [i, v] of oz.entries()) {
        expect(ours.leafHashes[i]).toBe(oz.leafHash(v));
        expect(ours.proofs[i]).toEqual(oz.getProof(i));
        expect(processProof(ours.leafHashes[i], ours.proofs[i])).toBe(oz.root);
      }
    });
  }
});

describe("v2 tree is unchanged", () => {
  it("refuses a non-zero refund (the v2 leaf has no field for it) and ignores a zero one", () => {
    const l = { account: addr("v"), laneAUcld: 5, laneBUcld: 1 };
    expect(() => buildTree(1n, [{ ...l, refundUcld: 3 }])).toThrow(/not supported by the v2/);
    expect(buildTree(1n, [{ ...l, refundUcld: 0 }]).root).toBe(buildTree(1n, [l]).root);
    expect(buildTree(1n, [l]).root).not.toBe(buildTree(1n, [l], "mainnet").root);
  });
});

describe("chain selection and ABI", () => {
  it("only Base mainnet (8453) runs the mainnet contract", () => {
    expect(settlementKindFor(8453)).toBe("mainnet");
    expect(settlementKindFor(84532)).toBe("v2");
    expect(settlementKindFor(31337)).toBe("v2");
  });

  // Signatures copied from contract/contracts/mainnet/CloudanaSettlementMainnet.sol: a typo in the hand-written ABI
  // would change the selector or topic and every call would revert / every log lookup would miss.
  const fn = (abi: readonly unknown[], name: string) =>
    (abi as readonly (AbiFunction | AbiEvent)[]).find((x) => x.type === "function" && x.name === name) as AbiFunction;
  const ev = (abi: readonly unknown[], name: string) =>
    (abi as readonly (AbiFunction | AbiEvent)[]).find((x) => x.type === "event" && x.name === name) as AbiEvent;
  it.each([
    ["postEpoch", "postEpoch(uint256,bytes32,uint256,uint256,uint256,uint256,uint256)"],
    ["claimFor", "claimFor(uint256,address[],uint256[],uint256[],uint256[],bytes32[][])"],
    ["veto", "veto(uint256)"],
    ["finalize", "finalize(uint256)"],
    ["epochs", "epochs(uint256)"],
    ["escrowOf", "escrowOf(address)"],
    ["refundedTo", "refundedTo(address)"],
    ["pendingRefund", "pendingRefund()"],
    ["paused", "paused()"],
  ])("mainnet %s selector", (name, sig) => {
    expect(toFunctionSelector(fn(settlementMainnetAbi, name))).toBe(toFunctionSelector(sig));
  });
  it.each([
    ["EpochPosted", "EpochPosted(uint256,bytes32,uint256,uint256,uint256,uint256,uint256)"],
    ["Claimed", "Claimed(uint256,address,uint256,uint256,uint256)"],
    ["EpochFinalized", "EpochFinalized(uint256,uint256,uint256,uint256)"],
    ["EpochVetoed", "EpochVetoed(uint256,address)"],
  ])("mainnet %s topic", (name, sig) => {
    expect(toEventSelector(ev(settlementMainnetAbi, name))).toBe(toEventSelector(sig));
  });
  it("mainnet epochs() returns 12 fields, refund after fees and refunded after mintedB", () => {
    expect(fn(settlementMainnetAbi, "epochs").outputs.map((o) => o.name)).toEqual([
      "root", "totalLaneA", "totalLaneB", "treasuryAmount", "feesBurned", "totalRefund", "mintedA", "mintedB", "refunded", "postedAt", "finalizedAt", "status",
    ]);
    expect(fn(settlementAbi, "epochs").outputs).toHaveLength(10);
  });
});
