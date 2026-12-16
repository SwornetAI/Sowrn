// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SeedRegistry} from "../contracts/SeedRegistry.sol";
import {SeedArchive} from "../contracts/SeedArchive.sol";
import {ReceiptAnchor} from "../contracts/ReceiptAnchor.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function warp(uint256) external;
}

contract SeedTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant PUBLISHER = address(0xBEEF);

    SeedRegistry reg;
    SeedArchive archive;
    ReceiptAnchor anchor;

    function setUp() public {
        reg = new SeedRegistry(PUBLISHER);
        archive = new SeedArchive();
        anchor = new ReceiptAnchor();
    }

    // ---- registry ----

    function testRegistersALineOfVersions() public {
        vm.prank(PUBLISHER);
        reg.register(bytes32(uint256(1)), bytes32(0), "v0.1");
        vm.prank(PUBLISHER);
        reg.register(bytes32(uint256(2)), bytes32(uint256(1)), "v0.2");
        require(reg.count() == 2, "count");
        require(reg.latest().manifest == bytes32(uint256(2)), "latest");
        require(reg.get(1).parent == bytes32(uint256(1)), "parent");
        require(reg.isRegistered(bytes32(uint256(1))), "registered");
    }

    function testOnlyPublisherRegisters() public {
        vm.expectRevert(abi.encodeWithSelector(SeedRegistry.NotPublisher.selector));
        reg.register(bytes32(uint256(1)), bytes32(0), "x");
    }

    function testFirstVersionHasNoParent() public {
        vm.prank(PUBLISHER);
        vm.expectRevert(abi.encodeWithSelector(SeedRegistry.UnknownParent.selector, bytes32(uint256(9))));
        reg.register(bytes32(uint256(1)), bytes32(uint256(9)), "x");
    }

    function testNoDuplicates() public {
        vm.prank(PUBLISHER);
        reg.register(bytes32(uint256(1)), bytes32(0), "a");
        vm.prank(PUBLISHER);
        vm.expectRevert(abi.encodeWithSelector(SeedRegistry.AlreadyRegistered.selector, bytes32(uint256(1))));
        reg.register(bytes32(uint256(1)), bytes32(uint256(1)), "b");
    }

    function testMustBuildOnLatest() public {
        vm.prank(PUBLISHER);
        reg.register(bytes32(uint256(1)), bytes32(0), "a");
        vm.prank(PUBLISHER);
        reg.register(bytes32(uint256(2)), bytes32(uint256(1)), "b");
        vm.prank(PUBLISHER);
        vm.expectRevert(abi.encodeWithSelector(SeedRegistry.ParentNotLatest.selector, bytes32(uint256(1))));
        reg.register(bytes32(uint256(3)), bytes32(uint256(1)), "fork");
    }

    // ---- archive ----

    function testArchiveHashesWithSha256() public {
        bytes memory data = "seed weights piece";
        bytes32 h = archive.publish(bytes32(uint256(1)), 0, data);
        require(h == sha256(data), "sha256");
    }

    function testArchiveRejectsEmpty() public {
        vm.expectRevert(abi.encodeWithSelector(SeedArchive.EmptyPiece.selector));
        archive.publish(bytes32(uint256(1)), 0, "");
    }

    // ---- receipts ----

    function testAnchorKeepsFirstTime() public {
        vm.warp(1000);
        anchor.anchor(bytes32(uint256(7)));
        vm.warp(2000);
        anchor.anchor(bytes32(uint256(7)));
        require(anchor.anchoredAt(bytes32(uint256(7))) == 1000, "first time");
    }

    function testMerkleProof() public {
        bytes32 a = sha256("receipt a");
        bytes32 b = sha256("receipt b");
        bytes32 c = sha256("receipt c");
        bytes32 ab = a < b ? sha256(abi.encodePacked(a, b)) : sha256(abi.encodePacked(b, a));
        bytes32 root = ab < c ? sha256(abi.encodePacked(ab, c)) : sha256(abi.encodePacked(c, ab));
        vm.warp(5000);
        anchor.anchorRoot(root, 3);
        bytes32[] memory proof = new bytes32[](2);
        proof[0] = b;
        proof[1] = c;
        require(anchor.provenAt(a, proof, root) == 5000, "proof a");
        proof[0] = c;
        require(anchor.provenAt(a, proof, root) == 0, "bad proof");
    }
}
