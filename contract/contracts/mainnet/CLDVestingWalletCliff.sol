// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/finance/VestingWalletCliff.sol";
// Compiled here so the mainnet deploy script can use the stock OpenZeppelin contracts by name.
import "@openzeppelin/contracts/finance/VestingWallet.sol";
import "@openzeppelin/contracts/governance/TimelockController.sol";

/**
 * @title CLDVestingWalletCliff
 * @notice Stock OpenZeppelin VestingWalletCliff (5.4.0) made deployable; no logic of its own.
 *         Vested(t) = 0 before start + cliff, total * (t - start) / duration from the cliff until the end, total after.
 *         So at the cliff the share cliff/duration unlocks at once (Treasury: 6/48 = 12.5%; Team: 12/48 = 25%).
 */
contract CLDVestingWalletCliff is VestingWalletCliff {
    constructor(address beneficiary, uint64 startTimestamp, uint64 durationSeconds, uint64 cliffSeconds)
        VestingWallet(beneficiary, startTimestamp, durationSeconds)
        VestingWalletCliff(cliffSeconds)
    {}
}
