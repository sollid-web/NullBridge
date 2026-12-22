// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";

/// driven by parity/parity.test.ts, which passes the output of the Noir circuit in PARITY_NOIR_H2.
/// Without that variable it falls back to the circomlib reference vector for poseidon(1, 2).
contract PoseidonParityTest is Test {
    function test_solidityPoseidonMatchesNoir() public view {
        uint256 a = vm.envOr("PARITY_A", uint256(1));
        uint256 b = vm.envOr("PARITY_B", uint256(2));
        uint256 expected = vm.envOr(
            "PARITY_NOIR_H2", uint256(0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a)
        );
        assertEq(PoseidonT3.hash([a, b]), expected);
    }
}
