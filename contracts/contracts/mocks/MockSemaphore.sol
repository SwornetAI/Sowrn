// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";

/// @notice Test double for Semaphore: real group admin and nullifier rules,
/// fake proof check (a proof is valid when points[0] == 1 and its root is the
/// group's current root or an earlier one). The root changes on every
/// membership change. For SeedLock/CanonVote logic tests only; the real
/// verifier runs in scripts/rehearse-holders.mjs.
contract MockSemaphore {
    uint256 public groupCounter;
    mapping(uint256 => address) public admin;
    mapping(uint256 => uint256) public rootDuration;
    mapping(uint256 => mapping(uint256 => bool)) public member;
    mapping(uint256 => uint256) public size;
    mapping(uint256 => uint256) private version;
    mapping(uint256 => mapping(uint256 => bool)) public pastRoot;
    mapping(uint256 => mapping(uint256 => bool)) public nullifierUsed;

    error NotAdmin();
    error Exists();
    error Missing();
    error UsedNullifier();
    error BadProof();

    function createGroup(address admin_, uint256 duration) external returns (uint256 id) {
        id = groupCounter++;
        admin[id] = admin_;
        rootDuration[id] = duration;
    }

    function getMerkleTreeRoot(uint256 groupId) public view returns (uint256) {
        return size[groupId] == 0 ? 0 : uint256(keccak256(abi.encode(groupId, version[groupId])));
    }

    function addMembers(uint256 groupId, uint256[] calldata cs) external {
        if (admin[groupId] != msg.sender) revert NotAdmin();
        for (uint256 i = 0; i < cs.length; i++) {
            if (member[groupId][cs[i]]) revert Exists();
            member[groupId][cs[i]] = true;
        }
        _changed(groupId);
        size[groupId] += cs.length;
    }

    function removeMember(uint256 groupId, uint256 c, uint256[] calldata) external {
        if (admin[groupId] != msg.sender) revert NotAdmin();
        if (!member[groupId][c]) revert Missing();
        member[groupId][c] = false;
        _changed(groupId);
        size[groupId] -= 1;
    }

    function verifyProof(uint256 groupId, ISemaphore.SemaphoreProof calldata proof) public view returns (bool) {
        if (size[groupId] == 0 || proof.points[0] != 1) return false;
        return proof.merkleTreeRoot == getMerkleTreeRoot(groupId) || pastRoot[groupId][proof.merkleTreeRoot];
    }

    function validateProof(uint256 groupId, ISemaphore.SemaphoreProof calldata proof) external {
        if (nullifierUsed[groupId][proof.nullifier]) revert UsedNullifier();
        if (!verifyProof(groupId, proof)) revert BadProof();
        nullifierUsed[groupId][proof.nullifier] = true;
    }

    function _changed(uint256 groupId) private {
        uint256 old = getMerkleTreeRoot(groupId);
        if (old != 0) pastRoot[groupId][old] = true;
        version[groupId]++;
    }
}
