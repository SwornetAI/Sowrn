// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";

/// @title SeedLock
/// @notice Holders lock the Seed token for a while and, in exchange, join an
/// anonymous Semaphore group. One "unit" of tokens buys one membership
/// (one identity commitment), so a holder's weight is the number of units
/// they lock, and every vote or pass they later prove reveals only "some
/// member of this group", never which wallet.
///
/// Members leave the group only when their lock is withdrawn, so a proof
/// against the live root means "tokens are locked right now". Old roots
/// stay valid for `rootDuration` after they are replaced, which lets
/// CanonVote check every vote of a round against the root it recorded at
/// the start of that round.
///
/// Withdrawing needs the Merkle siblings of each commitment, which any client
/// rebuilds from this group's MemberAdded/MemberRemoved events. A lock or
/// withdrawal mined in between changes them and the withdrawal reverts; the
/// client then rebuilds them and tries again.
///
/// Only plain ERC-20 tokens work: fee-on-transfer tokens are refused at lock
/// time, and a rebasing token could leave the last withdrawals short.
contract SeedLock is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Lock {
        address owner;
        uint64 unlockAt;
        uint32 units;
        bool withdrawn;
    }

    IERC20 public immutable token;
    ISemaphore public immutable semaphore;
    uint256 public immutable groupId;
    /// Tokens per membership, in the token's base units.
    uint256 public immutable unit;
    uint64 public immutable minDuration;
    uint64 public immutable maxDuration;
    /// Seconds a replaced group root stays valid for proofs.
    uint256 public immutable rootDuration;
    uint32 public constant MAX_UNITS_PER_LOCK = 32;

    Lock[] public locks;
    /// Commitments of each lock, in the order they joined the group.
    mapping(uint256 => uint256[]) private lockCommitments;
    uint256 public totalUnits;

    event Locked(uint256 indexed lockId, address indexed owner, uint32 units, uint64 unlockAt, uint256[] commitments);
    event Extended(uint256 indexed lockId, uint64 unlockAt);
    event Withdrawn(uint256 indexed lockId, address indexed owner, uint32 units);

    error BadUnits();
    error BadDuration();
    error CommitmentCountMismatch();
    error NotOwner();
    error StillLocked();
    error AlreadyWithdrawn();
    error TransferShortfall();
    error SiblingsCountMismatch();
    error ZeroAddress();

    constructor(
        IERC20 token_,
        ISemaphore semaphore_,
        uint256 unit_,
        uint64 minDuration_,
        uint64 maxDuration_,
        uint256 rootDuration_
    ) {
        if (address(token_) == address(0) || address(semaphore_) == address(0)) revert ZeroAddress();
        if (unit_ == 0 || minDuration_ == 0 || maxDuration_ < minDuration_ || rootDuration_ == 0) revert BadDuration();
        token = token_;
        semaphore = semaphore_;
        unit = unit_;
        minDuration = minDuration_;
        maxDuration = maxDuration_;
        rootDuration = rootDuration_;
        groupId = semaphore_.createGroup(address(this), rootDuration_);
    }

    /// @notice Lock `units * unit` tokens for `duration` seconds and add one
    /// identity commitment per unit to the holder group.
    function lock(uint32 units, uint64 duration, uint256[] calldata commitments)
        external
        nonReentrant
        returns (uint256 lockId)
    {
        if (units == 0 || units > MAX_UNITS_PER_LOCK) revert BadUnits();
        if (duration < minDuration || duration > maxDuration) revert BadDuration();
        if (commitments.length != units) revert CommitmentCountMismatch();

        uint256 amount = uint256(units) * unit;
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        // Fee-on-transfer tokens would leave the lock under-collateralised.
        if (token.balanceOf(address(this)) - before != amount) revert TransferShortfall();

        lockId = locks.length;
        uint64 unlockAt = uint64(block.timestamp) + duration;
        locks.push(Lock({owner: msg.sender, unlockAt: unlockAt, units: units, withdrawn: false}));
        lockCommitments[lockId] = commitments;
        totalUnits += units;
        semaphore.addMembers(groupId, commitments);
        emit Locked(lockId, msg.sender, units, unlockAt, commitments);
    }

    /// @notice Push the unlock time later. It can never move earlier.
    function extend(uint256 lockId, uint64 unlockAt) external {
        Lock storage l = locks[lockId];
        if (l.owner != msg.sender) revert NotOwner();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (unlockAt <= l.unlockAt || unlockAt > uint64(block.timestamp) + maxDuration) revert BadDuration();
        l.unlockAt = unlockAt;
        emit Extended(lockId, unlockAt);
    }

    /// @notice After the unlock time, leave the group and take the tokens back.
    /// @param siblings Merkle siblings for each commitment of the lock, in
    /// order, each computed on the tree as it is after the previous removal.
    function withdraw(uint256 lockId, uint256[][] calldata siblings) external nonReentrant {
        Lock storage l = locks[lockId];
        if (l.owner != msg.sender) revert NotOwner();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (block.timestamp < l.unlockAt) revert StillLocked();
        uint256[] storage cs = lockCommitments[lockId];
        if (siblings.length != cs.length) revert SiblingsCountMismatch();

        l.withdrawn = true;
        totalUnits -= l.units;
        for (uint256 i = 0; i < cs.length; i++) {
            semaphore.removeMember(groupId, cs[i], siblings[i]);
        }
        token.safeTransfer(msg.sender, uint256(l.units) * unit);
        emit Withdrawn(lockId, msg.sender, l.units);
    }

    function lockCount() external view returns (uint256) {
        return locks.length;
    }

    function commitmentsOf(uint256 lockId) external view returns (uint256[] memory) {
        return lockCommitments[lockId];
    }
}
