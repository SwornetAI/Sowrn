// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ReceiptAnchor
/// @notice Proves that a Seed answer existed at a point in time without
/// revealing it. A receipt commitment is sha256 of the canonical receipt,
/// which includes a random salt. Users can anchor one commitment, or a
/// relayer can anchor a Merkle root of many, so individual users never
/// have to sign anything that links their wallet to an answer.
contract ReceiptAnchor {
    /// commitment or root => timestamp of first anchoring
    mapping(bytes32 => uint64) public anchoredAt;

    event Anchored(bytes32 indexed commitment);
    event RootAnchored(bytes32 indexed root, uint32 leaves);

    error Zero();

    function anchor(bytes32 commitment) external {
        if (commitment == bytes32(0)) revert Zero();
        if (anchoredAt[commitment] == 0) anchoredAt[commitment] = uint64(block.timestamp);
        emit Anchored(commitment);
    }

    function anchorRoot(bytes32 root, uint32 leaves) external {
        if (root == bytes32(0)) revert Zero();
        if (anchoredAt[root] == 0) anchoredAt[root] = uint64(block.timestamp);
        emit RootAnchored(root, leaves);
    }

    /// @notice Merkle proof with sorted pairs and sha256, matching the
    /// app's tree builder. Returns the anchoring time, or 0 if unproven.
    function provenAt(bytes32 leaf, bytes32[] calldata proof, bytes32 root) external view returns (uint64) {
        bytes32 h = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            h = h < p ? sha256(abi.encodePacked(h, p)) : sha256(abi.encodePacked(p, h));
        }
        if (h != root) return 0;
        return anchoredAt[root];
    }
}
