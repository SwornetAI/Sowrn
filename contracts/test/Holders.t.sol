// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";
import {SeedLock} from "../contracts/SeedLock.sol";
import {CanonVote, IHolderLock} from "../contracts/CanonVote.sol";
import {StealthPayout} from "../contracts/StealthPayout.sol";
import {MockSemaphore} from "../contracts/mocks/MockSemaphore.sol";
import {MockToken} from "../contracts/mocks/MockToken.sol";
import {MockFeeToken} from "../contracts/mocks/MockFeeToken.sol";

interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
    function warp(uint256) external;
    function deal(address, uint256) external;
    function expectEmit(bool, bool, bool, bool, address) external;
}

contract HoldersTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    uint256 constant UNIT = 1000e18;
    uint64 constant WEEK = 7 days;
    uint64 constant T0 = 1_800_000_000;

    MockToken token;
    MockSemaphore sem;
    SeedLock lockC;
    CanonVote vote;
    StealthPayout payout;

    function setUp() public {
        vm.warp(T0);
        token = new MockToken();
        sem = new MockSemaphore();
        lockC = new SeedLock(IERC20(address(token)), ISemaphore(address(sem)), UNIT, WEEK, 365 days, WEEK);
        vote = new CanonVote(IHolderLock(address(lockC)), T0, WEEK);
        payout = new StealthPayout();
        token.mint(ALICE, 100 * UNIT);
        token.mint(BOB, 100 * UNIT);
    }

    function _cs(uint256 seed, uint256 n) internal pure returns (uint256[] memory cs) {
        cs = new uint256[](n);
        for (uint256 i = 0; i < n; i++) cs[i] = uint256(keccak256(abi.encode(seed, i)));
    }

    function _lock(address who, uint32 units, uint256 seed) internal returns (uint256 id) {
        vm.startPrank(who);
        token.approve(address(lockC), uint256(units) * UNIT);
        id = lockC.lock(units, WEEK, _cs(seed, units));
        vm.stopPrank();
    }

    /// A proof against the group's live root.
    function _proof(uint256 scope, uint256 message, uint256 nullifier) internal view returns (ISemaphore.SemaphoreProof memory p) {
        p = _proofAt(sem.getMerkleTreeRoot(lockC.groupId()), scope, message, nullifier);
    }

    function _proofAt(uint256 root, uint256 scope, uint256 message, uint256 nullifier) internal pure returns (ISemaphore.SemaphoreProof memory p) {
        p.merkleTreeDepth = 16;
        p.merkleTreeRoot = root;
        p.nullifier = nullifier;
        p.message = message;
        p.scope = scope;
        p.points[0] = 1;
    }

    // ---- SeedLock ----

    function testLockAddsOneMemberPerUnit() public {
        uint256 id = _lock(ALICE, 3, 1);
        require(sem.size(lockC.groupId()) == 3, "members");
        require(lockC.totalUnits() == 3, "units");
        require(token.balanceOf(address(lockC)) == 3 * UNIT, "held");
        (address owner, uint64 unlockAt, uint32 units, bool withdrawn) = lockC.locks(id);
        require(owner == ALICE && unlockAt == T0 + WEEK && units == 3 && !withdrawn, "record");
        require(lockC.commitmentsOf(id).length == 3, "commitments");
    }

    function testLockRejectsBadInput() public {
        vm.startPrank(ALICE);
        token.approve(address(lockC), 100 * UNIT);
        vm.expectRevert(abi.encodeWithSelector(SeedLock.BadUnits.selector));
        lockC.lock(0, WEEK, new uint256[](0));
        vm.expectRevert(abi.encodeWithSelector(SeedLock.BadUnits.selector));
        lockC.lock(33, WEEK, _cs(1, 33));
        vm.expectRevert(abi.encodeWithSelector(SeedLock.BadDuration.selector));
        lockC.lock(1, WEEK - 1, _cs(1, 1));
        vm.expectRevert(abi.encodeWithSelector(SeedLock.CommitmentCountMismatch.selector));
        lockC.lock(2, WEEK, _cs(1, 1));
        vm.stopPrank();
    }

    function testCannotWithdrawEarlyOrForSomeoneElse() public {
        uint256 id = _lock(ALICE, 1, 1);
        uint256[][] memory sib = new uint256[][](1);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(SeedLock.StillLocked.selector));
        lockC.withdraw(id, sib);
        vm.warp(T0 + WEEK);
        vm.prank(BOB);
        vm.expectRevert(abi.encodeWithSelector(SeedLock.NotOwner.selector));
        lockC.withdraw(id, sib);
    }

    function testWithdrawLeavesGroupAndReturnsTokens() public {
        uint256 id = _lock(ALICE, 2, 1);
        vm.warp(T0 + WEEK);
        uint256[][] memory sib = new uint256[][](2);
        vm.prank(ALICE);
        lockC.withdraw(id, sib);
        require(sem.size(lockC.groupId()) == 0, "left group");
        require(token.balanceOf(ALICE) == 100 * UNIT, "refunded");
        require(lockC.totalUnits() == 0, "units");
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(SeedLock.AlreadyWithdrawn.selector));
        lockC.withdraw(id, sib);
    }

    function testExtendOnlyLater() public {
        uint256 id = _lock(ALICE, 1, 1);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(SeedLock.BadDuration.selector));
        lockC.extend(id, T0 + WEEK);
        vm.prank(ALICE);
        lockC.extend(id, T0 + 2 * WEEK);
        (, uint64 unlockAt,,) = lockC.locks(id);
        require(unlockAt == T0 + 2 * WEEK, "extended");
    }

    // ---- CanonVote ----

    bytes32 constant TEXT = keccak256("some public-domain text");

    function _propose(uint256 nullifier) internal returns (uint256 id) {
        uint64 r = vote.currentRound();
        id = vote.propose(TEXT, "https://example.org/t.txt", "A text",
            _proof(vote.proposeScope(r), vote.proposalMessage(TEXT, "https://example.org/t.txt", "A text"), nullifier));
    }

    function testProposalLandsOnNextBallotAndCollectsVotes() public {
        _lock(ALICE, 2, 1);
        uint256 id = _propose(11);
        require(vote.ballotLength(1) == 1 && vote.ballot(1, 0, 10)[0] == id, "ballot");

        // Not votable during the round it was proposed in.
        uint256 vs0 = vote.voteScope(0);
        ISemaphore.SemaphoreProof memory bad1 = _proof(vs0, id, 21);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.NotOnBallot.selector));
        vote.vote(id, bad1);

        vm.warp(T0 + WEEK);
        uint256 vs = vote.voteScope(1);
        vote.vote(id, _proof(vs, id, 21));
        vote.vote(id, _proof(vs, id, 22));
        (,, uint32 votes) = vote.proposals(id);
        require(votes == 2, "votes");

        // The same identity (same nullifier) cannot vote twice.
        ISemaphore.SemaphoreProof memory bad2 = _proof(vs, id, 21);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.NullifierUsed.selector));
        vote.vote(id, bad2);

        // Next round the ballot is closed.
        vm.warp(T0 + 2 * WEEK);
        uint256 vs2 = vote.voteScope(2);
        ISemaphore.SemaphoreProof memory bad3 = _proof(vs2, id, 23);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.NotOnBallot.selector));
        vote.vote(id, bad3);
    }

    function testProofIsBoundToScopeAndMessage() public {
        _lock(ALICE, 1, 1);
        uint64 r = vote.currentRound();
        uint256 msg_ = vote.proposalMessage(TEXT, "u", "t");
        uint256 wrongScope = vote.voteScope(r);
        ISemaphore.SemaphoreProof memory bad4 = _proof(wrongScope, msg_, 1);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.BadScope.selector));
        vote.propose(TEXT, "u", "t", bad4);
        // A relayer swapping the title breaks the message binding.
        uint256 ps = vote.proposeScope(r);
        ISemaphore.SemaphoreProof memory bad5 = _proof(ps, msg_, 1);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.BadMessage.selector));
        vote.propose(TEXT, "u", "other title", bad5);
    }

    function testNoDuplicateProposalOnABallot() public {
        _lock(ALICE, 2, 1);
        _propose(11);
        uint64 r = vote.currentRound();
        uint256 ps = vote.proposeScope(r);
        uint256 m = vote.proposalMessage(TEXT, "https://example.org/t.txt", "A text");
        ISemaphore.SemaphoreProof memory bad6 = _proof(ps, m, 12);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.AlreadyProposed.selector));
        vote.propose(TEXT, "https://example.org/t.txt", "A text", bad6);
    }

    function testSameHashWithOtherMetadataDoesNotBlockTheOriginal() public {
        _lock(ALICE, 2, 1);
        uint64 r = vote.currentRound();
        uint256 ps = vote.proposeScope(r);
        // Someone proposes the same text first, under a misleading title.
        vote.propose(TEXT, "https://example.org/t.txt", "Fake", _proof(ps, vote.proposalMessage(TEXT, "https://example.org/t.txt", "Fake"), 21));
        uint256 id = _propose(22);
        require(vote.ballotLength(1) == 2, "both on the ballot");
        require(vote.ballot(1, 1, 10)[0] == id, "original listed");
        require(vote.ballot(1, 0, 1).length == 1 && vote.ballot(1, 5, 10).length == 0, "pagination");
    }

    function testVoteNeedsRootsValidForAWholeRound() public {
        SeedLock shortRoots = new SeedLock(IERC20(address(token)), ISemaphore(address(sem)), UNIT, WEEK, 365 days, 1 hours);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.BadRound.selector));
        new CanonVote(IHolderLock(address(shortRoots)), T0, WEEK);
        CanonVote ok = new CanonVote(IHolderLock(address(lockC)), T0, WEEK);
        require(address(ok.semaphore()) == address(sem) && ok.groupId() == lockC.groupId(), "read from SeedLock");
    }

    function testNobodyLockedMeansNoProposal() public {
        uint256 ps = vote.proposeScope(0);
        uint256 m = vote.proposalMessage(TEXT, "u", "t");
        ISemaphore.SemaphoreProof memory bad7 = _proof(ps, m, 1);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.InvalidProof.selector));
        vote.propose(TEXT, "u", "t", bad7);
    }

    function testRelockedTokensCannotVoteTwiceInOneRound() public {
        uint256 lockId = _lock(ALICE, 1, 1);
        uint256 id = _propose(11);
        vm.warp(T0 + WEEK);
        uint256 vs = vote.voteScope(1);
        uint256 roundRootBefore = sem.getMerkleTreeRoot(lockC.groupId());
        vote.vote(id, _proof(vs, id, 21));
        require(vote.roundRoot(1) == roundRootBefore, "root pinned");

        // Withdraw and lock the same tokens again under a new identity.
        vm.prank(ALICE);
        lockC.withdraw(lockId, new uint256[][](1));
        _lock(ALICE, 1, 2);
        ISemaphore.SemaphoreProof memory bad8 = _proof(vs, id, 22);
        vm.expectRevert(abi.encodeWithSelector(CanonVote.WrongRoot.selector));
        vote.vote(id, bad8);
    }

    function testProofSentToSemaphoreDirectlyDoesNotBlockTheVote() public {
        _lock(ALICE, 1, 1);
        uint256 id = _propose(11);
        vm.warp(T0 + WEEK);
        ISemaphore.SemaphoreProof memory p = _proof(vote.voteScope(1), id, 21);
        sem.validateProof(lockC.groupId(), p);
        vote.vote(id, p);
        (,, uint32 votes) = vote.proposals(id);
        require(votes == 1, "counted");
    }

    // ---- StealthPayout ----

    function _pay(address to, uint256 amount) internal pure returns (StealthPayout.Payment memory p) {
        p.stealthAddress = to;
        p.amount = amount;
        p.ephemeralPubKey = new bytes(33);
        p.ephemeralPubKey[0] = 0x02;
        p.viewTag = 0x7f;
    }

    function testPaysEthToEachStealthAddress() public {
        StealthPayout.Payment[] memory ps = new StealthPayout.Payment[](2);
        ps[0] = _pay(address(0x5001), 1 ether);
        ps[1] = _pay(address(0x5002), 2 ether);
        vm.deal(address(this), 3 ether);
        payout.payETH{value: 3 ether}(ps);
        require(address(0x5001).balance == 1 ether && address(0x5002).balance == 2 ether, "paid");
        require(address(payout).balance == 0, "holds nothing");
    }

    function testEthTotalMustMatch() public {
        StealthPayout.Payment[] memory ps = new StealthPayout.Payment[](1);
        ps[0] = _pay(address(0x5001), 1 ether);
        vm.deal(address(this), 2 ether);
        vm.expectRevert(abi.encodeWithSelector(StealthPayout.BadValue.selector));
        payout.payETH{value: 2 ether}(ps);
    }

    function testPaysTokenWithGas() public {
        StealthPayout.Payment[] memory ps = new StealthPayout.Payment[](2);
        ps[0] = _pay(address(0x5001), 5 * UNIT);
        ps[1] = _pay(address(0x5002), 7 * UNIT);
        token.mint(address(this), 12 * UNIT);
        token.approve(address(payout), 12 * UNIT);
        vm.deal(address(this), 0.002 ether);
        payout.payToken{value: 0.002 ether}(IERC20(address(token)), ps, 0.001 ether);
        require(token.balanceOf(address(0x5001)) == 5 * UNIT && token.balanceOf(address(0x5002)) == 7 * UNIT, "tokens");
        require(address(0x5002).balance == 0.001 ether, "gas");
    }

    event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata);

    function testAnnouncesWhatAFeeTokenDelivered() public {
        MockFeeToken fee = new MockFeeToken();
        StealthPayout.Payment[] memory ps = new StealthPayout.Payment[](1);
        ps[0] = _pay(address(0x5003), 100 * UNIT);
        fee.mint(address(this), 100 * UNIT);
        fee.approve(address(payout), 100 * UNIT);
        vm.expectEmit(true, true, true, true, address(payout));
        emit Announcement(1, address(0x5003), address(this), ps[0].ephemeralPubKey,
            abi.encodePacked(bytes1(0x7f), bytes4(0xa9059cbb), address(fee), 99 * UNIT));
        payout.payToken(IERC20(address(fee)), ps, 0);
    }

    function testLockRefusesFeeOnTransferTokens() public {
        MockFeeToken fee = new MockFeeToken();
        SeedLock feeLock = new SeedLock(IERC20(address(fee)), ISemaphore(address(sem)), UNIT, WEEK, 365 days, WEEK);
        fee.mint(address(this), UNIT);
        fee.approve(address(feeLock), UNIT);
        uint256[] memory cs = new uint256[](1);
        cs[0] = 777;
        vm.expectRevert(abi.encodeWithSelector(SeedLock.TransferShortfall.selector));
        feeLock.lock(1, WEEK, cs);
    }

    function testRejectsBadEphemeralKey() public {
        StealthPayout.Payment[] memory ps = new StealthPayout.Payment[](1);
        ps[0] = _pay(address(0x5001), 1);
        ps[0].ephemeralPubKey = new bytes(32);
        vm.deal(address(this), 1);
        vm.expectRevert(abi.encodeWithSelector(StealthPayout.BadKey.selector));
        payout.payETH{value: 1}(ps);
    }
}
