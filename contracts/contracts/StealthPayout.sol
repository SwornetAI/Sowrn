// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title StealthPayout
/// @notice Pays Grow rewards to one-time stealth addresses and announces
/// each payment in the ERC-5564 format (scheme 1: secp256k1 with view tags),
/// so a contributor finds their payments by scanning with a viewing key and
/// no payment links to their other wallets or to each other.
///
/// Anyone can pay through it; it holds nothing between calls.
///
/// Announcements come from this contract, not the canonical ERC-5564
/// Announcer, so a wallet must scan this address. Every announcement names
/// the payer as `caller`, so payments from one payer can be grouped; the
/// recipients stay unlinkable.
contract StealthPayout is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Payment {
        address stealthAddress;
        uint256 amount;
        bytes ephemeralPubKey; // 33-byte compressed secp256k1 point
        bytes1 viewTag;
    }

    uint256 public constant SCHEME_ID = 1;
    uint256 public constant MAX_BATCH = 200;
    address private constant ETH_TOKEN = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    /// Same signature as ERC5564Announcer's event, so standard scanners work.
    event Announcement(
        uint256 indexed schemeId,
        address indexed stealthAddress,
        address indexed caller,
        bytes ephemeralPubKey,
        bytes metadata
    );

    error BadBatch();
    error BadValue();
    error BadKey();
    error SendFailed();

    /// @notice Pay ETH to each stealth address. msg.value must equal the sum.
    function payETH(Payment[] calldata payments) external payable nonReentrant {
        uint256 n = payments.length;
        if (n == 0 || n > MAX_BATCH) revert BadBatch();
        uint256 total;
        for (uint256 i = 0; i < n; i++) {
            _checkPayment(payments[i]);
            total += payments[i].amount;
        }
        if (total != msg.value) revert BadValue();
        for (uint256 i = 0; i < n; i++) {
            Payment calldata p = payments[i];
            _send(p.stealthAddress, p.amount);
            _announce(p, abi.encodePacked(p.viewTag, bytes4(0xeeeeeeee), ETH_TOKEN, p.amount));
        }
    }

    /// @notice Pay `token` from the caller to each stealth address, plus
    /// `gasEach` wei of ETH so the recipient can move the tokens on.
    function payToken(IERC20 token, Payment[] calldata payments, uint256 gasEach) external payable nonReentrant {
        uint256 n = payments.length;
        if (n == 0 || n > MAX_BATCH) revert BadBatch();
        if (msg.value != gasEach * n) revert BadValue();
        for (uint256 i = 0; i < n; i++) _checkPayment(payments[i]);
        for (uint256 i = 0; i < n; i++) {
            Payment calldata p = payments[i];
            // Announce what arrived, which is less than p.amount for a
            // fee-on-transfer token.
            uint256 before = token.balanceOf(p.stealthAddress);
            token.safeTransferFrom(msg.sender, p.stealthAddress, p.amount);
            uint256 received = token.balanceOf(p.stealthAddress) - before;
            if (gasEach > 0) _send(p.stealthAddress, gasEach);
            _announce(p, abi.encodePacked(p.viewTag, bytes4(0xa9059cbb), address(token), received));
        }
    }

    /// Checked for the whole batch before anything is sent.
    function _checkPayment(Payment calldata p) private pure {
        bytes calldata k = p.ephemeralPubKey;
        if (k.length != 33 || (k[0] != 0x02 && k[0] != 0x03) || p.stealthAddress == address(0)) revert BadKey();
    }

    function _announce(Payment calldata p, bytes memory metadata) private {
        emit Announcement(SCHEME_ID, p.stealthAddress, msg.sender, p.ephemeralPubKey, metadata);
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
    }
}
