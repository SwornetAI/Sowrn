// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title SeedArchive
/// @notice Stores model files as calldata. The bytes live in the
/// transaction input, which is the cheapest permanent storage on a
/// rollup; the contract hashes them with the sha256 precompile and logs
/// the result, so a reader can find each piece with eth_getLogs, fetch the
/// transaction input and check it against the manifest without trusting
/// anyone. Anyone may publish: a wrong piece simply fails verification.
contract SeedArchive {
    event PiecePublished(
        bytes32 indexed manifest, uint32 indexed index, bytes32 indexed sha256Hash, uint32 length, address publisher
    );

    error EmptyPiece();
    error PieceTooLarge(uint256 length);

    uint256 public constant MAX_PIECE = 128 * 1024;

    /// @param manifest the model id the piece belongs to
    /// @param index the piece position in the manifest (chunk index; manifest and tokenizer use reserved indexes)
    function publish(bytes32 manifest, uint32 index, bytes calldata data) external returns (bytes32 hash) {
        if (data.length == 0) revert EmptyPiece();
        if (data.length > MAX_PIECE) revert PieceTooLarge(data.length);
        hash = sha256(data);
        emit PiecePublished(manifest, index, hash, uint32(data.length), msg.sender);
    }
}
