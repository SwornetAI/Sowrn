// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";
import {ISemaphoreGroups} from "@semaphore-protocol/contracts/interfaces/ISemaphoreGroups.sol";

/// The parts of SeedLock that CanonVote reads.
interface IHolderLock {
    function semaphore() external view returns (ISemaphore);
    function groupId() external view returns (uint256);
    function rootDuration() external view returns (uint256);
}

/// @title CanonVote
/// @notice Anonymous weekly vote on what Seed reads next.
///
/// Round r lasts `roundLength` seconds from `start + r * roundLength`.
/// Texts proposed during round r form the ballot of round r + 1, so a ballot
/// never changes while it is being voted on.
///
/// Every proposal and vote carries a Semaphore proof of membership in the
/// SeedLock holder group. The proof's scope fixes the action and the round,
/// so each identity proposes at most once and votes at most once per round;
/// its message fixes what is proposed or voted for, so whoever submits the
/// transaction (a relayer, usually) cannot change it. Nothing links a
/// proposal or vote to a wallet.
///
/// Every proof of round r must use the group root recorded by the round's
/// first action. Tokens withdrawn during the round and locked again under
/// new identities are not in that root, so they cannot vote twice. The
/// constructor checks that SeedLock keeps replaced roots valid for at least
/// `roundLength`, so the pinned root stays usable for the whole round.
///
/// A proposal's id covers its content hash, URI and title. Sending the same
/// hash first with other metadata adds a second entry; it does not block the
/// original.
///
/// Nullifiers are stored here and proofs are only verified (a view call),
/// so nobody can spend a pending vote's nullifier by sending its proof to
/// Semaphore directly.
///
/// The tally is advisory input to training: the publisher still has to check
/// that a winning text is public domain before it is trained on and archived.
contract CanonVote {
    struct Proposal {
        uint64 ballot;
        bytes32 contentHash;
        uint32 votes;
    }

    ISemaphore public immutable semaphore;
    uint256 public immutable groupId;
    uint64 public immutable start;
    uint64 public immutable roundLength;

    uint256 public constant MAX_URI = 256;
    uint256 public constant MAX_TITLE = 120;

    mapping(uint256 => Proposal) public proposals;
    mapping(uint64 => uint256[]) private ballots;
    mapping(uint64 => uint256) public roundRoot;
    mapping(uint256 => bool) public nullifierUsed;

    event Proposed(uint64 indexed ballot, uint256 indexed proposalId, bytes32 contentHash, string uri, string title);
    event Voted(uint64 indexed ballot, uint256 indexed proposalId, uint32 votes);
    event RoundRoot(uint64 indexed round, uint256 root);

    error NotStarted();
    error BadScope();
    error BadMessage();
    error AlreadyProposed();
    error NotOnBallot();
    error TooLong();
    error BadRound();
    error WrongRoot();
    error NullifierUsed();
    error InvalidProof();
    error ZeroAddress();

    constructor(IHolderLock lock_, uint64 start_, uint64 roundLength_) {
        if (address(lock_) == address(0)) revert ZeroAddress();
        if (roundLength_ == 0 || lock_.rootDuration() < roundLength_) revert BadRound();
        semaphore = lock_.semaphore();
        groupId = lock_.groupId();
        start = start_;
        roundLength = roundLength_;
    }

    function currentRound() public view returns (uint64) {
        if (block.timestamp < start) revert NotStarted();
        return uint64((block.timestamp - start) / roundLength);
    }

    function proposeScope(uint64 round) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), "propose", round)));
    }

    function voteScope(uint64 round) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), "vote", round)));
    }

    function proposalMessage(bytes32 contentHash, string calldata uri, string calldata title) public pure returns (uint256) {
        return uint256(keccak256(abi.encode(contentHash, uri, title)));
    }

    /// @param message proposalMessage(contentHash, uri, title)
    function proposalId(uint64 ballotRound, uint256 message) public pure returns (uint256) {
        return uint256(keccak256(abi.encode(ballotRound, message)));
    }

    /// @notice Put a text on next round's ballot. `contentHash` is the sha256
    /// of the exact UTF-8 text that would be trained on; `uri` says where to
    /// fetch it.
    function propose(
        bytes32 contentHash,
        string calldata uri,
        string calldata title,
        ISemaphore.SemaphoreProof calldata proof
    ) external returns (uint256 id) {
        if (bytes(uri).length > MAX_URI || bytes(title).length > MAX_TITLE) revert TooLong();
        uint64 round = currentRound();
        if (proof.scope != proposeScope(round)) revert BadScope();
        uint256 message = proposalMessage(contentHash, uri, title);
        if (proof.message != message) revert BadMessage();
        uint64 next = round + 1;
        id = proposalId(next, message);
        if (proposals[id].ballot != 0) revert AlreadyProposed();
        _useProof(round, proof);
        proposals[id] = Proposal({ballot: next, contentHash: contentHash, votes: 0});
        ballots[next].push(id);
        emit Proposed(next, id, contentHash, uri, title);
    }

    /// @notice Vote for one text on the current round's ballot.
    function vote(uint256 id, ISemaphore.SemaphoreProof calldata proof) external {
        uint64 round = currentRound();
        Proposal storage p = proposals[id];
        if (p.ballot != round || round == 0) revert NotOnBallot();
        if (proof.scope != voteScope(round)) revert BadScope();
        if (proof.message != id) revert BadMessage();
        _useProof(round, proof);
        p.votes += 1;
        emit Voted(round, id, p.votes);
    }

    function ballotLength(uint64 round) external view returns (uint256) {
        return ballots[round].length;
    }

    /// @notice Up to `limit` proposal ids of a ballot, starting at `offset`.
    function ballot(uint64 round, uint256 offset, uint256 limit) external view returns (uint256[] memory ids) {
        uint256[] storage all = ballots[round];
        if (offset >= all.length) return ids;
        uint256 n = all.length - offset;
        if (n > limit) n = limit;
        ids = new uint256[](n);
        for (uint256 i = 0; i < n; i++) ids[i] = all[offset + i];
    }

    /// Pin the round's root on its first action, then check the proof against it.
    function _useProof(uint64 round, ISemaphore.SemaphoreProof calldata proof) private {
        uint256 root = roundRoot[round];
        if (root == 0) {
            root = ISemaphoreGroups(address(semaphore)).getMerkleTreeRoot(groupId);
            roundRoot[round] = root;
            emit RoundRoot(round, root);
        }
        if (proof.merkleTreeRoot != root) revert WrongRoot();
        if (nullifierUsed[proof.nullifier]) revert NullifierUsed();
        if (!semaphore.verifyProof(groupId, proof)) revert InvalidProof();
        nullifierUsed[proof.nullifier] = true;
    }
}
