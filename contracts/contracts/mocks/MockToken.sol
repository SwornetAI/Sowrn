// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Stand-in for the Seed token until it launches. Local tests only.
contract MockToken is ERC20 {
    constructor() ERC20("Seed Test", "SEEDT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
