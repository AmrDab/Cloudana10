/**
 * Vectors computed independently with @openzeppelin/merkle-tree (StandardMerkleTree.of(values,
 * ["uint256","address","uint256","uint256","uint256"])). contract/test/mainnet/settlement.test.ts pins the same leaf
 * against CloudanaSettlementMainnet.leafOf.
 */
import { describe, it, expect } from "vitest";
import { epochRootMainnet, leafHashMainnet, UCLD_TO_WEI } from "../src/services/epoch-merkle.js";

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

describe("settlement mainnet leaves (with refund)", () => {
  it("double-hashes abi.encode(epoch, account, laneAWei, laneBWei, refundWei)", () => {
    const got = leaves.map((l) =>
      leafHashMainnet(EPOCH, l.account, BigInt(l.laneAUcld) * UCLD_TO_WEI, BigInt(l.laneBUcld) * UCLD_TO_WEI, BigInt(l.refundUcld) * UCLD_TO_WEI),
    );
    expect(got).toEqual(OZ.leaf);
  });

  it("builds the same root as OZ StandardMerkleTree for 1, 2 and 3 leaves, in any input order", () => {
    expect(epochRootMainnet(EPOCH, leaves.slice(0, 1))).toBe(OZ.root1);
    expect(epochRootMainnet(EPOCH, leaves.slice(0, 2))).toBe(OZ.root2);
    expect(epochRootMainnet(EPOCH, leaves)).toBe(OZ.root3);
    expect(epochRootMainnet(EPOCH, [...leaves].reverse())).toBe(OZ.root3);
  });
});
