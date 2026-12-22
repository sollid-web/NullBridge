// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZecShieldedPool} from "../src/ZecShieldedPool.sol";
import {MockUSDT} from "../src/MockUSDT.sol";
import {HonkVerifier} from "../src/HonkVerifier.sol";
import {IVerifier} from "../src/IVerifier.sol";

/// A real UltraHonk proof, made by scripts/make-proof-fixture.ts, against the generated verifier.
contract RealProofTest is Test {
    string json = vm.readFile("test/fixtures/withdrawal.json");
    address recipient = vm.parseJsonAddress(json, ".recipient");
    address relayer = vm.parseJsonAddress(json, ".relayer");
    uint256 fee = vm.parseJsonUint(json, ".fee");
    uint256 stipend = vm.parseJsonUint(json, ".gasStipend");
    uint256 root = vm.parseJsonUint(json, ".root");
    uint256 nullifierHash = vm.parseJsonUint(json, ".nullifierHash");
    uint256[] commitments = vm.parseJsonUintArray(json, ".commitments");
    bytes proof = vm.parseJsonBytes(json, ".proof");

    MockUSDT usdt = new MockUSDT();
    HonkVerifier verifier = new HonkVerifier();
    ZecShieldedPool pool;
    address solver = makeAddr("solver");
    address attacker = makeAddr("attacker");

    function setUp() public {
        vm.chainId(31337);
        vm.prank(vm.parseJsonAddress(json, ".deployer"));
        pool = new ZecShieldedPool(IVerifier(address(verifier)), usdt, 2 hours, 1 hours);
        usdt.mint(solver, 10_000e18);
        vm.startPrank(solver);
        usdt.approve(address(pool), type(uint256).max);
        pool.postBond(4_000e18);
        uint256[3] memory tiers = [uint256(100), 500, 100];
        for (uint256 i = 0; i < 3; i++) {
            pool.depositFromSolver(pool.reserveOrder(commitments[i], tiers[i], 1, 0), bytes32(i));
        }
        vm.stopPrank();
        vm.deal(address(this), 1 ether);
        vm.deal(attacker, 1 ether);
    }

    function test_treeRootMatchesTheClientsTree() public view {
        assertEq(pool.getLastRoot(), root);
    }

    function test_realProofPaysOutOnceAndOnlyOnce() public {
        uint256 gasBefore = gasleft();
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, recipient, relayer, fee);
        emit log_named_uint("withdraw gas", gasBefore - gasleft());
        assertEq(usdt.balanceOf(recipient), 495e18);
        assertEq(usdt.balanceOf(relayer), 5e18);
        assertEq(recipient.balance, stipend);
        vm.expectRevert(ZecShieldedPool.NullifierSpent.selector);
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, recipient, relayer, fee);
    }

    function test_frontRunnerCannotRedirectTheRealProof() public {
        vm.startPrank(attacker);
        vm.expectRevert();
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, attacker, relayer, fee);
        vm.expectRevert();
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, recipient, attacker, fee);
        vm.expectRevert(); // withholding the recipient's gas money breaks the proof too
        pool.withdraw(proof, root, nullifierHash, 500, recipient, relayer, fee);
        // Copying the transaction unchanged only pays the original recipient.
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, recipient, relayer, fee);
        assertEq(usdt.balanceOf(attacker), 0);
        assertEq(usdt.balanceOf(recipient), 495e18);
    }

    function test_realProofCannotExitAtAnotherTierOrChain() public {
        vm.expectRevert();
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 100, recipient, relayer, fee);
        vm.chainId(56);
        vm.expectRevert();
        pool.withdraw{value: stipend}(proof, root, nullifierHash, 500, recipient, relayer, fee);
    }

    /// No public input is free: changing any one of the five breaks the proof.
    function test_everyPublicInputIsBoundByTheProof() public view {
        bytes32[] memory inputs = new bytes32[](5);
        inputs[0] = bytes32(root);
        inputs[1] = bytes32(nullifierHash);
        inputs[2] = bytes32(pool.payoutHash(recipient, relayer, fee, stipend));
        inputs[3] = bytes32(uint256(500));
        inputs[4] = bytes32(uint256(31337));
        assertTrue(verifier.verify(proof, inputs));
        for (uint256 i = 0; i < 5; i++) {
            bytes32 original = inputs[i];
            inputs[i] = bytes32(uint256(original) ^ 1);
            try verifier.verify(proof, inputs) returns (bool ok) {
                assertFalse(ok);
            } catch {}
            inputs[i] = original;
        }
    }
}
