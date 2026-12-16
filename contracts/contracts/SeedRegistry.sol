// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title SeedRegistry
/// @notice Append-only list of Seed model versions. A version is the
/// sha256 of its canonical manifest. Versions can never be edited or
/// removed. There is no owner, pause switch or upgrade path; the only
/// privileged address is the publisher, fixed at deployment.
contract SeedRegistry {
    struct Version {
        bytes32 manifest; // sha256(canonical manifest json) = model id
        bytes32 parent; // previous version, or 0 for the first
        uint64 registeredAt;
        uint64 blockNumber;
        string uri; // where the manifest can be fetched, e.g. an archive tx or inscription id
    }

    address public immutable publisher;
    Version[] private versions;
    mapping(bytes32 => uint256) private indexPlusOne;

    event VersionRegistered(uint256 indexed index, bytes32 indexed manifest, bytes32 indexed parent, string uri);

    error NotPublisher();
    error ZeroManifest();
    error AlreadyRegistered(bytes32 manifest);
    error UnknownParent(bytes32 parent);
    error ParentNotLatest(bytes32 parent);
    error NoVersions();
    error OutOfRange(uint256 index);

    constructor(address publisher_) {
        publisher = publisher_;
    }

    /// @notice Register the next version. Each version must build on the
    /// latest one, so the history is a single line that anyone can walk.
    function register(bytes32 manifest, bytes32 parent, string calldata uri) external returns (uint256 index) {
        if (msg.sender != publisher) revert NotPublisher();
        if (manifest == bytes32(0)) revert ZeroManifest();
        if (indexPlusOne[manifest] != 0) revert AlreadyRegistered(manifest);
        uint256 n = versions.length;
        if (n == 0) {
            if (parent != bytes32(0)) revert UnknownParent(parent);
        } else {
            if (indexPlusOne[parent] == 0) revert UnknownParent(parent);
            if (versions[n - 1].manifest != parent) revert ParentNotLatest(parent);
        }
        versions.push(Version(manifest, parent, uint64(block.timestamp), uint64(block.number), uri));
        indexPlusOne[manifest] = n + 1;
        emit VersionRegistered(n, manifest, parent, uri);
        return n;
    }

    function count() external view returns (uint256) {
        return versions.length;
    }

    function get(uint256 index) external view returns (Version memory) {
        if (index >= versions.length) revert OutOfRange(index);
        return versions[index];
    }

    function latest() external view returns (Version memory) {
        if (versions.length == 0) revert NoVersions();
        return versions[versions.length - 1];
    }

    function isRegistered(bytes32 manifest) external view returns (bool) {
        return indexPlusOne[manifest] != 0;
    }
}
