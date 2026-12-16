// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface ICLDMainnet is IERC20 {
    function mint(address to, uint256 amount) external;
    function burn(uint256 amount) external;
}

/**
 * @title CloudanaSettlementMainnet
 * @notice Per-epoch settlement for Base mainnet. CloudanaSettlementV2's logic plus the M0 decisions (2026-12-16):
 *         1. Lane-B subsidy: 4% of the GENESIS supply (100M CLD) per year, halving every 4 years, floor 1%.
 *         3. Pause: the guardian pauses deposits and epoch posting; veto, finalize, claims and refunds stay open.
 *            Only DEFAULT_ADMIN (the timelock) unpauses.
 *         4. Refunds: unspent escrow goes back as a third amount in the epoch leaf, through the same claim path:
 *              leaf = keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB, refund))))
 *            Reserved at post, released by veto, taken out of escrow at finalize, paid by transfer (never minted)
 *            right after finalize. An account's refunds never exceed what was deposited for it.
 *         5. VETOER_ROLE: may only veto (a hot key for the watcher). GUARDIAN_ROLE may veto, claw lane B and pause,
 *            and is VETOER_ROLE's admin, so it can revoke or replace the vetoer instantly.
 *         Unchanged from V2: escrowed fees burned at finalize; treasury share minted at finalize to `treasury`;
 *         providers lazily minted from the root (lane A after finalize, lane B after `finalizedAt + vestBSeconds`
 *         unless clawed). Post-time invariants:
 *           treasuryAmount >= 3% of feesBurned; totalLaneA + treasuryAmount <= 98% of feesBurned;
 *           totalLaneB <= allowance(epoch); feesBurned + totalRefund <= free escrow.
 *         Accounting identity (no one sends CLD here except through deposit):
 *           cld.balanceOf(this) == totalEscrow + refundsOwed
 *           pendingBurn + pendingRefund <= totalEscrow
 */
contract CloudanaSettlementMainnet is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for ICLDMainnet;

    bytes32 public constant POSTER_ROLE = keccak256("POSTER_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    bytes32 public constant VETOER_ROLE = keccak256("VETOER_ROLE");

    // Subsidy schedule (M0.1): % of the fixed genesis supply, not of the current supply.
    uint256 public constant GENESIS_SUPPLY = 100_000_000 ether;
    uint256 public constant INITIAL_RATE_BPS = 400;
    uint256 public constant FLOOR_RATE_BPS = 100;
    uint256 public constant HALVING_YEARS = 4;
    uint256 public constant YEAR = 365 days;
    // Fee-split enforcement.
    uint256 public constant LANE_A_MAX_BPS = 9800;
    uint256 public constant TREASURY_MIN_BPS = 300;

    // Per (epoch, account) flags.
    uint8 public constant FLAG_A_CLAIMED = 1;
    uint8 public constant FLAG_B_CLAIMED = 2;
    uint8 public constant FLAG_B_VOID = 4;
    uint8 public constant FLAG_R_CLAIMED = 8;

    enum Status { None, Posted, Vetoed, Finalized }

    struct Epoch {
        bytes32 root;
        uint256 totalLaneA;
        uint256 totalLaneB;
        uint256 treasuryAmount;
        uint256 feesBurned;
        uint256 totalRefund;
        uint256 mintedA;
        uint256 mintedB;
        uint256 refunded;
        uint64 postedAt;
        uint64 finalizedAt;
        Status status;
    }

    ICLDMainnet public immutable cld;
    address public immutable treasury;
    uint256 public immutable epochSeconds;
    uint256 public immutable vetoDelaySeconds;
    uint256 public immutable vestBSeconds;
    uint256 public immutable genesisTimestamp;
    /// @notice First postable epoch: the epoch containing genesisTimestamp.
    uint256 public immutable genesisEpoch;

    /// @notice Total CLD ever deposited for each user (not decremented on burn); caps the refunds the user can receive.
    mapping(address => uint256) public escrowOf;
    /// @notice Refunds paid to each user so far (always <= escrowOf).
    mapping(address => uint256) public refundedTo;
    /// @notice CLD held by this contract that is neither burned nor finalized as a refund.
    uint256 public totalEscrow;
    /// @notice Fees committed by posted-but-not-finalized epochs.
    uint256 public pendingBurn;
    /// @notice Refunds committed by posted-but-not-finalized epochs.
    uint256 public pendingRefund;
    /// @notice Refunds of finalized epochs not yet claimed (held here, outside totalEscrow).
    uint256 public refundsOwed;

    mapping(uint256 => Epoch) public epochs;
    /// @notice epoch => account => FLAG_* bitmask.
    mapping(uint256 => mapping(address => uint8)) public laneFlags;
    /// @notice Lane-B committed by live (posted or finalized) epochs; released on veto.
    uint256 public totalSubsidyCommitted;
    /// @notice Lane-B committed per schedule year (year of the epoch's start); capped by annualSubsidyCap.
    mapping(uint256 => uint256) public subsidyByYear;

    event Deposited(address indexed from, address indexed user, uint256 amount);
    event EpochPosted(
        uint256 indexed epoch,
        bytes32 root,
        uint256 totalLaneA,
        uint256 totalLaneB,
        uint256 treasuryAmount,
        uint256 feesBurned,
        uint256 totalRefund
    );
    event EpochVetoed(uint256 indexed epoch, address vetoer);
    event EpochFinalized(uint256 indexed epoch, uint256 feesBurned, uint256 treasuryAmount, uint256 totalRefund);
    /// @notice Amounts paid by this claim (a part already claimed, not yet vested, or void contributes 0).
    event Claimed(uint256 indexed epoch, address indexed account, uint256 laneA, uint256 laneB, uint256 refund);
    event LaneBClawed(uint256 indexed epoch, address indexed account, uint256 laneB, address guardian);

    error AlreadyPosted(uint256 epoch);
    error TreasuryBelowMin(uint256 treasuryAmount, uint256 feesBurned);
    error LaneAExceedsFees(uint256 laneAPlusTreasury, uint256 feesBurned);
    error LaneBExceedsAllowance(uint256 totalLaneB, uint256 allowance);
    /// @dev `needed` is feesBurned + totalRefund; `available` is totalEscrow - pendingBurn - pendingRefund.
    error FeesExceedEscrow(uint256 needed, uint256 available);
    error NotPosted(uint256 epoch);
    error VetoWindowClosed(uint256 epoch);
    error VetoWindowOpen(uint256 epoch);
    error NotFinalized(uint256 epoch);
    error InvalidProof(uint256 epoch, address account);
    error NothingToClaim(uint256 epoch, address account);
    error MintCapExceeded(uint256 epoch);
    error RefundCapExceeded(uint256 epoch);
    error RefundExceedsDeposits(address account, uint256 refunded, uint256 deposited);
    error LaneBVested(uint256 epoch);
    error LaneBAlreadySettled(uint256 epoch, address account);
    error LengthMismatch();
    error ZeroAmount();
    error ZeroAddress();
    error EpochBeforeGenesis(uint256 epoch, uint256 genesisEpoch);
    error EpochNotElapsed(uint256 epoch, uint256 endsAt);
    error GenesisOutOfRange(uint256 genesisTimestamp, uint256 nowTimestamp);

    constructor(
        address _cld,
        address _treasury,
        address admin,
        address poster,
        address guardian,
        address vetoer,
        uint256 _epochSeconds,
        uint256 _vetoDelaySeconds,
        uint256 _vestBSeconds,
        uint256 _genesisTimestamp
    ) {
        require(_epochSeconds > 0, "epochSeconds=0");
        if (
            _cld == address(0) || _treasury == address(0) || admin == address(0) || poster == address(0)
                || guardian == address(0) || vetoer == address(0)
        ) revert ZeroAddress();
        // Genesis is immutable and starts the subsidy years: no more than a day in the past (a past genesis would let
        // the poster post old epochs at once), no more than a year ahead (catches milliseconds and typos).
        if (_genesisTimestamp + 1 days < block.timestamp || _genesisTimestamp > block.timestamp + 365 days) {
            revert GenesisOutOfRange(_genesisTimestamp, block.timestamp);
        }
        cld = ICLDMainnet(_cld);
        treasury = _treasury;
        epochSeconds = _epochSeconds;
        vetoDelaySeconds = _vetoDelaySeconds;
        vestBSeconds = _vestBSeconds;
        genesisTimestamp = _genesisTimestamp;
        genesisEpoch = _genesisTimestamp / _epochSeconds;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(POSTER_ROLE, poster);
        _grantRole(GUARDIAN_ROLE, guardian);
        _grantRole(VETOER_ROLE, vetoer);
        // The guardian (Safe) revokes or replaces a leaked vetoer key at once, without the 48 h timelock.
        _setRoleAdmin(VETOER_ROLE, GUARDIAN_ROLE);
    }

    // ---- Pause (M0.3) ----

    /// @notice Guardian stops deposits and epoch posting. Veto, finalize, claims and refunds keep working.
    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    /// @notice Only DEFAULT_ADMIN (the timelock) resumes.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ---- Escrow (pooled; unspent escrow goes back as refund leaves) ----

    /// @notice Escrow CLD backing the caller's credits.
    function deposit(uint256 amount) external {
        depositFor(msg.sender, amount);
    }

    /// @notice Escrow CLD (pulled from the caller) backing `user`'s credits.
    function depositFor(address user, uint256 amount) public nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        escrowOf[user] += amount;
        totalEscrow += amount;
        cld.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, user, amount);
    }

    // ---- Schedule (M0.1) ----

    /// @notice Annual lane-B rate (bps of genesis supply) at timestamp `t`: 4% for years 0-3, 2% for 4-7, 1% from 8.
    function rateBpsAt(uint256 t) public view returns (uint256) {
        uint256 yearsElapsed = t > genesisTimestamp ? (t - genesisTimestamp) / YEAR : 0;
        uint256 halvings = yearsElapsed / HALVING_YEARS;
        if (halvings >= 8) return FLOOR_RATE_BPS;
        uint256 rate = INITIAL_RATE_BPS >> halvings;
        return rate < FLOOR_RATE_BPS ? FLOOR_RATE_BPS : rate;
    }

    /// @notice Schedule year of `epoch` (by its start), as counted by rateBpsAt.
    function yearOf(uint256 epoch) public view returns (uint256) {
        uint256 t = epoch * epochSeconds;
        return t > genesisTimestamp ? (t - genesisTimestamp) / YEAR : 0;
    }

    /// @notice The schedule's annual lane-B total for `epoch`'s year (fixed: a share of GENESIS_SUPPLY).
    function annualSubsidyCap(uint256 epoch) public view returns (uint256) {
        return (GENESIS_SUPPLY * rateBpsAt(epoch * epochSeconds)) / 10_000;
    }

    /// @notice Lane-B cap for `epoch`: its pro-rata share of the annual total, limited to what is left of its year.
    function allowance(uint256 epoch) public view returns (uint256) {
        uint256 annual = annualSubsidyCap(epoch);
        uint256 perEpoch = (annual * epochSeconds) / YEAR;
        uint256 used = subsidyByYear[yearOf(epoch)];
        uint256 left = annual > used ? annual - used : 0;
        return perEpoch < left ? perEpoch : left;
    }

    // ---- Epoch lifecycle ----

    /// @notice Post a fully elapsed epoch (genesisEpoch onward). A vetoed epoch may be re-posted with a corrected root.
    function postEpoch(
        uint256 epoch,
        bytes32 root,
        uint256 totalLaneA,
        uint256 totalLaneB,
        uint256 treasuryAmount,
        uint256 feesBurned,
        uint256 totalRefund
    ) external onlyRole(POSTER_ROLE) whenNotPaused {
        Epoch storage e = epochs[epoch];
        if (e.status != Status.None && e.status != Status.Vetoed) revert AlreadyPosted(epoch);
        if (epoch < genesisEpoch) revert EpochBeforeGenesis(epoch, genesisEpoch);
        uint256 endsAt = (epoch + 1) * epochSeconds;
        if (endsAt > block.timestamp) revert EpochNotElapsed(epoch, endsAt);
        if (treasuryAmount * 10_000 < feesBurned * TREASURY_MIN_BPS) revert TreasuryBelowMin(treasuryAmount, feesBurned);
        if ((totalLaneA + treasuryAmount) * 10_000 > feesBurned * LANE_A_MAX_BPS) {
            revert LaneAExceedsFees(totalLaneA + treasuryAmount, feesBurned);
        }
        uint256 cap = allowance(epoch);
        if (totalLaneB > cap) revert LaneBExceedsAllowance(totalLaneB, cap);
        uint256 available = totalEscrow - pendingBurn - pendingRefund;
        if (feesBurned + totalRefund > available) revert FeesExceedEscrow(feesBurned + totalRefund, available);

        pendingBurn += feesBurned;
        pendingRefund += totalRefund;
        subsidyByYear[yearOf(epoch)] += totalLaneB;
        totalSubsidyCommitted += totalLaneB;
        e.root = root;
        e.totalLaneA = totalLaneA;
        e.totalLaneB = totalLaneB;
        e.treasuryAmount = treasuryAmount;
        e.feesBurned = feesBurned;
        e.totalRefund = totalRefund;
        e.postedAt = uint64(block.timestamp);
        e.status = Status.Posted;
        emit EpochPosted(epoch, root, totalLaneA, totalLaneB, treasuryAmount, feesBurned, totalRefund);
    }

    /// @notice Guardian or vetoer cancels a posted epoch within the veto window; its commitments are released.
    function veto(uint256 epoch) external {
        if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(VETOER_ROLE, msg.sender)) {
            revert AccessControlUnauthorizedAccount(msg.sender, VETOER_ROLE);
        }
        Epoch storage e = epochs[epoch];
        if (e.status != Status.Posted) revert NotPosted(epoch);
        if (block.timestamp >= e.postedAt + vetoDelaySeconds) revert VetoWindowClosed(epoch);
        pendingBurn -= e.feesBurned;
        pendingRefund -= e.totalRefund;
        subsidyByYear[yearOf(epoch)] -= e.totalLaneB;
        totalSubsidyCommitted -= e.totalLaneB;
        e.status = Status.Vetoed;
        emit EpochVetoed(epoch, msg.sender);
    }

    /// @notice Anyone, after the veto window: burn the epoch's fees, mint the treasury share, set its refunds aside,
    ///         open lane-A and refund claims. The token's net ceiling can never block the treasury mint here: the burn
    ///         of `fees` just before credits the ceiling by `fees`, and the treasury share is at most 98% of it.
    function finalize(uint256 epoch) external nonReentrant {
        Epoch storage e = epochs[epoch];
        if (e.status != Status.Posted) revert NotPosted(epoch);
        if (block.timestamp < e.postedAt + vetoDelaySeconds) revert VetoWindowOpen(epoch);
        uint256 fees = e.feesBurned;
        uint256 toTreasury = e.treasuryAmount;
        uint256 refund = e.totalRefund;
        pendingBurn -= fees;
        pendingRefund -= refund;
        totalEscrow -= fees + refund;
        refundsOwed += refund;
        e.finalizedAt = uint64(block.timestamp);
        e.status = Status.Finalized;
        if (fees > 0) cld.burn(fees);
        if (toTreasury > 0) cld.mint(treasury, toTreasury);
        emit EpochFinalized(epoch, fees, toTreasury, refund);
    }

    /// @notice Timestamp from which `epoch`'s lane B is claimable (0 if not finalized).
    function laneBVestsAt(uint256 epoch) public view returns (uint256) {
        uint64 f = epochs[epoch].finalizedAt;
        return f == 0 ? 0 : uint256(f) + vestBSeconds;
    }

    // ---- Claims (lazy mint for lanes A and B; transfer for refunds) ----

    /// @notice OZ StandardMerkleTree leaf for (epoch, account, laneA, laneB, refund).
    function leafOf(uint256 epoch, address account, uint256 laneA, uint256 laneB, uint256 refund)
        public
        pure
        returns (bytes32)
    {
        return keccak256(bytes.concat(keccak256(abi.encode(epoch, account, laneA, laneB, refund))));
    }

    /// @notice Pay what is currently claimable for `account` in `epoch` (lane A and refund after finalize, lane B
    ///         after vest). Reverts if nothing is claimable right now.
    function claim(
        uint256 epoch,
        address account,
        uint256 laneA,
        uint256 laneB,
        uint256 refund,
        bytes32[] calldata proof
    ) external nonReentrant {
        _claim(epoch, account, laneA, laneB, refund, proof);
    }

    /// @notice Batch claim on behalf of many accounts (keeper). Every entry must have something claimable.
    function claimFor(
        uint256 epoch,
        address[] calldata accounts,
        uint256[] calldata laneAs,
        uint256[] calldata laneBs,
        uint256[] calldata refunds,
        bytes32[][] calldata proofs
    ) external nonReentrant {
        uint256 n = accounts.length;
        if (n != laneAs.length || n != laneBs.length || n != refunds.length || n != proofs.length) {
            revert LengthMismatch();
        }
        for (uint256 i = 0; i < n; i++) {
            _claim(epoch, accounts[i], laneAs[i], laneBs[i], refunds[i], proofs[i]);
        }
    }

    /// @notice Guardian voids `account`'s lane B for a finalized epoch before it vests. Never minted afterwards.
    ///         Lane A and the refund are not touched.
    function clawLaneB(
        uint256 epoch,
        address account,
        uint256 laneA,
        uint256 laneB,
        uint256 refund,
        bytes32[] calldata proof
    ) external onlyRole(GUARDIAN_ROLE) {
        Epoch storage e = epochs[epoch];
        if (e.status != Status.Finalized) revert NotFinalized(epoch);
        if (block.timestamp >= uint256(e.finalizedAt) + vestBSeconds) revert LaneBVested(epoch);
        if (!MerkleProof.verifyCalldata(proof, e.root, leafOf(epoch, account, laneA, laneB, refund))) {
            revert InvalidProof(epoch, account);
        }
        uint8 flags = laneFlags[epoch][account];
        if (flags & (FLAG_B_CLAIMED | FLAG_B_VOID) != 0) revert LaneBAlreadySettled(epoch, account);
        laneFlags[epoch][account] = flags | FLAG_B_VOID;
        emit LaneBClawed(epoch, account, laneB, msg.sender);
    }

    function _claim(
        uint256 epoch,
        address account,
        uint256 laneA,
        uint256 laneB,
        uint256 refund,
        bytes32[] calldata proof
    ) internal {
        Epoch storage e = epochs[epoch];
        if (e.status != Status.Finalized) revert NotFinalized(epoch);
        if (!MerkleProof.verifyCalldata(proof, e.root, leafOf(epoch, account, laneA, laneB, refund))) {
            revert InvalidProof(epoch, account);
        }
        uint8 flags = laneFlags[epoch][account];
        uint256 payA = 0;
        uint256 payB = 0;
        uint256 payR = 0;
        if (laneA > 0 && flags & FLAG_A_CLAIMED == 0) {
            payA = laneA;
            flags |= FLAG_A_CLAIMED;
        }
        if (
            laneB > 0 && flags & (FLAG_B_CLAIMED | FLAG_B_VOID) == 0
                && block.timestamp >= uint256(e.finalizedAt) + vestBSeconds
        ) {
            payB = laneB;
            flags |= FLAG_B_CLAIMED;
        }
        if (refund > 0 && flags & FLAG_R_CLAIMED == 0) {
            payR = refund;
            flags |= FLAG_R_CLAIMED;
        }
        if (payA == 0 && payB == 0 && payR == 0) revert NothingToClaim(epoch, account);
        laneFlags[epoch][account] = flags;
        if (payA > 0) {
            e.mintedA += payA;
            if (e.mintedA > e.totalLaneA) revert MintCapExceeded(epoch);
        }
        if (payB > 0) {
            e.mintedB += payB;
            if (e.mintedB > e.totalLaneB) revert MintCapExceeded(epoch);
        }
        if (payR > 0) {
            e.refunded += payR;
            if (e.refunded > e.totalRefund) revert RefundCapExceeded(epoch);
            uint256 paidTo = refundedTo[account] + payR;
            if (paidTo > escrowOf[account]) revert RefundExceedsDeposits(account, paidTo, escrowOf[account]);
            refundedTo[account] = paidTo;
            refundsOwed -= payR;
        }
        if (payA + payB > 0) cld.mint(account, payA + payB);
        if (payR > 0) cld.safeTransfer(account, payR);
        emit Claimed(epoch, account, payA, payB, payR);
    }
}
