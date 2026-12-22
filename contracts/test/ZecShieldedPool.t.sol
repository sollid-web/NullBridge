// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
import {ZecShieldedPool} from "../src/ZecShieldedPool.sol";
import {MockUSDT} from "../src/MockUSDT.sol";
import {IVerifier} from "../src/IVerifier.sol";

/// Accepts one exact (proof, public inputs) pair, so these tests see precisely which public
/// inputs the pool builds. RealProof.t.sol covers the generated UltraHonk verifier.
contract ExactVerifier is IVerifier {
    bytes32 internal accepted;

    function accept(bytes calldata proof, bytes32[] calldata inputs) external {
        accepted = keccak256(abi.encode(proof, inputs));
    }

    function verify(bytes calldata proof, bytes32[] calldata inputs) external view returns (bool) {
        return keccak256(abi.encode(proof, inputs)) == accepted;
    }
}

contract ZecShieldedPoolTest is Test {
    uint256 constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint64 constant FILL = 30 minutes;
    uint64 constant GRACE = 30 minutes;
    bytes constant PROOF = hex"c0ffee";

    ZecShieldedPool pool;
    MockUSDT usdt;
    ExactVerifier verifier;
    address solver = makeAddr("solver");
    address refundTo = makeAddr("refundTo");
    address recipient = makeAddr("recipient");
    address relayer = makeAddr("relayer");
    address attacker = makeAddr("attacker");

    function setUp() public {
        usdt = new MockUSDT();
        verifier = new ExactVerifier();
        pool = new ZecShieldedPool(verifier, usdt, FILL, GRACE);
        usdt.mint(solver, 100_000e18);
        vm.startPrank(solver);
        usdt.approve(address(pool), type(uint256).max);
        pool.postBond(10_000e18);
        vm.stopPrank();
    }

    function _accept(bytes32 txRef, uint256 commitment, uint256 tier) internal returns (bytes32) {
        vm.prank(solver);
        return pool.acceptOrder(txRef, commitment, tier, refundTo);
    }

    function _fund(bytes32 id) internal {
        vm.prank(solver);
        pool.depositFromSolver(id);
    }

    function _fundedNote(uint256 commitment, uint256 tier) internal returns (uint256 root) {
        _fund(_accept(bytes32(commitment), commitment, tier));
        return pool.getLastRoot();
    }

    function _allowProof(uint256 root, uint256 nullifierHash, uint256 payout, uint256 tier) internal {
        bytes32[] memory inputs = new bytes32[](5);
        inputs[0] = bytes32(root);
        inputs[1] = bytes32(nullifierHash);
        inputs[2] = bytes32(payout);
        inputs[3] = bytes32(tier);
        inputs[4] = bytes32(block.chainid);
        verifier.accept(PROOF, inputs);
    }

    // ---- deposits ----

    function test_depositInsertsLeafBoundToTheTierActuallyPaid() public {
        uint256 before = usdt.balanceOf(address(pool));
        uint256 root = _fundedNote(77, 500);
        assertEq(usdt.balanceOf(address(pool)) - before, 500e18);
        uint256 node = PoseidonT3.hash([uint256(77), uint256(500)]);
        for (uint256 i = 0; i < 20; i++) node = PoseidonT3.hash([node, pool.zeros(i)]);
        assertEq(root, node);
        assertEq(pool.deposits(500), 1);
    }

    function test_leavesCanBeReadInPagesWithoutEventLogs() public {
        for (uint256 i = 1; i <= 3; i++) _fundedNote(i, 100);
        uint256[] memory page = pool.getLeaves(1, 10);
        assertEq(page.length, 2);
        assertEq(page[0], PoseidonT3.hash([uint256(2), uint256(100)]));
        assertEq(page[1], PoseidonT3.hash([uint256(3), uint256(100)]));
        assertEq(pool.getLeaves(3, 10).length, 0);
    }

    function test_rejectsWrongTier() public {
        uint256[4] memory bad = [uint256(0), 101, 2501, 100e18];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.prank(solver);
            vm.expectRevert(ZecShieldedPool.BadTier.selector);
            pool.acceptOrder("tx", 1, bad[i], refundTo);
        }
    }

    function test_rejectsCommitmentOutsideTheField() public {
        vm.startPrank(solver);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.acceptOrder("tx", P, 100, refundTo);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.acceptOrder("tx", 0, 100, refundTo);
    }

    function test_rejectsZeroRefundAddress() public {
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.BadAddress.selector);
        pool.acceptOrder("tx", 1, 100, address(0));
    }

    function test_sameZcashPaymentCannotBeAcceptedTwice() public {
        _accept("tx", 1, 100);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderExists.selector);
        pool.acceptOrder("tx", 1, 100, refundTo);
    }

    function test_solverCannotFundTheSameCommitmentForTwoPayments() public {
        _accept("tx1", 1, 100);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.CommitmentReused.selector);
        pool.acceptOrder("tx2", 1, 100, refundTo);
    }

    function test_anotherSolverCannotBlockAnOrderByCopyingItsCommitment() public {
        usdt.mint(attacker, 1_000e18);
        vm.startPrank(attacker);
        usdt.approve(address(pool), type(uint256).max);
        pool.postBond(1_000e18);
        pool.acceptOrder("tx", 1, 100, attacker);
        vm.stopPrank();
        _fund(_accept("tx", 1, 100));
        assertEq(pool.deposits(100), 1);
    }

    function test_orderCannotBeFundedTwice() public {
        bytes32 id = _accept("tx", 1, 100);
        _fund(id);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.depositFromSolver(id);
    }

    function test_userCanFindTheirOrderFromTheSolverAndCommitment() public {
        assertEq(pool.orderFor(solver, 1), bytes32(0));
        bytes32 id = _accept("tx", 1, 100);
        assertEq(pool.orderFor(solver, 1), id);
    }

    function test_onlyTheAcceptingSolverCanFund() public {
        bytes32 id = _accept("tx", 1, 100);
        vm.prank(attacker);
        vm.expectRevert(ZecShieldedPool.NotSolver.selector);
        pool.depositFromSolver(id);
    }

    // ---- bonds ----

    function test_cannotAcceptBeyondFreeBond() public {
        for (uint256 i = 1; i <= 3; i++) _accept(bytes32(i), i, 2500); // locks 8,250 of 10,000
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.InsufficientBond.selector);
        pool.acceptOrder("tx4", 4, 2500, refundTo);
    }

    function test_lockedBondCannotBeWithdrawnUntilTheOrderIsFunded() public {
        bytes32 id = _accept("tx", 1, 2500);
        assertEq(pool.lockedBond(solver), 2750e18);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.InsufficientBond.selector);
        pool.withdrawBond(7_250e18 + 1);
        _fund(id);
        uint256 before = usdt.balanceOf(solver);
        vm.prank(solver);
        pool.withdrawBond(10_000e18);
        assertEq(usdt.balanceOf(solver) - before, 10_000e18);
    }

    // ---- slashing ----

    function test_cannotSlashBeforeTheGracePeriodEnds() public {
        bytes32 id = _accept("tx", 1, 500);
        vm.warp(block.timestamp + FILL + GRACE);
        vm.expectRevert(ZecShieldedPool.TooEarly.selector);
        pool.slashLateSolver(id);
    }

    function test_cannotSlashAFundedOrder() public {
        bytes32 id = _accept("tx", 1, 500);
        _fund(id);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.slashLateSolver(id);
    }

    function test_nonFundingPaysTheUserInFullPlusPenaltyExactlyOnce() public {
        bytes32 id = _accept("tx", 1, 500);
        vm.warp(block.timestamp + FILL + GRACE + 1);
        vm.prank(attacker); // anyone may trigger it; only refundTo gains
        pool.slashLateSolver(id);
        assertEq(pool.bond(solver), 9_450e18);
        assertEq(pool.lockedBond(solver), 0);

        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.slashLateSolver(id);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.depositFromSolver(id);

        vm.prank(attacker);
        pool.claimCompensation(refundTo);
        assertEq(usdt.balanceOf(refundTo), 550e18);
        assertEq(usdt.balanceOf(attacker), 0);
        vm.expectRevert(ZecShieldedPool.NothingOwed.selector);
        pool.claimCompensation(refundTo);
        assertEq(usdt.balanceOf(address(pool)), pool.bond(solver));
    }

    function test_lateFundingPaysOnlyThePenaltyAndCannotAlsoBeSlashed() public {
        bytes32 id = _accept("tx", 1, 500);
        vm.warp(block.timestamp + FILL + 1);
        _fund(id);
        assertEq(pool.compensation(refundTo), 50e18);
        assertEq(pool.bond(solver), 9_950e18);
        assertEq(pool.lockedBond(solver), 0);
        assertEq(pool.deposits(500), 1);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.slashLateSolver(id);
        assertEq(usdt.balanceOf(address(pool)), 9_950e18 + 50e18 + 500e18);
    }

    function test_fundingAtTheDeadlineIsOnTime() public {
        bytes32 id = _accept("tx", 1, 500);
        vm.warp(block.timestamp + FILL);
        _fund(id);
        assertEq(pool.compensation(refundTo), 0);
        assertEq(pool.bond(solver), 10_000e18);
    }

    function test_cannotSlashAnOrderThatDoesNotExist() public {
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.slashLateSolver("nope");
    }

    // ---- withdrawals ----

    function test_withdrawPaysRecipientAndRelayer() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 5e18), 500);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 5e18);
        assertEq(usdt.balanceOf(recipient), 495e18);
        assertEq(usdt.balanceOf(relayer), 5e18);
        assertEq(pool.withdrawals(500), 1);
    }

    function test_doubleSpendReverts() public {
        uint256 root = _fundedNote(77, 500);
        _fundedNote(78, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0), 500);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.NullifierSpent.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
    }

    function test_doubleSpendWithAliasedNullifierReverts() public {
        // 9 and 9 + P are the same field element, so the verifier could treat them alike.
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9 + P, pool.payoutHash(recipient, relayer, 0), 500);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.withdraw(PROOF, root, 9 + P, 500, recipient, relayer, 0);
    }

    function test_mevRecipientSwapReverts() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 5e18), 500);
        vm.startPrank(attacker);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, attacker, relayer, 5e18);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, attacker, 5e18);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 6e18);
    }

    function test_exitTierIsPassedToTheVerifierAndMustBeSupported() public {
        uint256 root = _fundedNote(77, 100);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0), 100);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 2500, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.BadTier.selector);
        pool.withdraw(PROOF, root, 9, 101, recipient, relayer, 0);
    }

    function test_proofForAnotherChainReverts() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0), 500);
        vm.chainId(56);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
    }

    function test_payoutHashIsUniquePerPoolAndChain() public {
        ZecShieldedPool other = new ZecShieldedPool(verifier, usdt, FILL, GRACE);
        uint256 here = pool.payoutHash(recipient, relayer, 0);
        assertTrue(here != other.payoutHash(recipient, relayer, 0));
        vm.chainId(56);
        assertTrue(here != pool.payoutHash(recipient, relayer, 0));
    }

    function test_feeIsCappedAndRecipientRequired() public {
        uint256 root = _fundedNote(77, 500);
        vm.expectRevert(ZecShieldedPool.FeeTooHigh.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 25e18 + 1);
        vm.expectRevert(ZecShieldedPool.BadAddress.selector);
        pool.withdraw(PROOF, root, 9, 500, address(0), relayer, 0);
    }

    function test_rootStaysValidFor29LaterDepositsThenExpires() public {
        uint256 root = _fundedNote(1, 100);
        for (uint256 i = 2; i <= 30; i++) _fundedNote(i, 100);
        assertTrue(pool.isKnownRoot(root));
        _fundedNote(31, 100);
        assertFalse(pool.isKnownRoot(root));
        vm.expectRevert(ZecShieldedPool.UnknownRoot.selector);
        pool.withdraw(PROOF, root, 9, 100, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.UnknownRoot.selector);
        pool.withdraw(PROOF, 0, 9, 100, recipient, relayer, 0);
    }
}
