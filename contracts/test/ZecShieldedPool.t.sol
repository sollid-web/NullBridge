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

/// Reenters the pool when it receives its gas stipend.
contract ReentrantRecipient {
    bytes internal again;
    bool public blocked;

    function arm(bytes calldata call_) external {
        again = call_;
    }

    receive() external payable {
        (bool ok,) = msg.sender.call(again);
        blocked = !ok;
    }
}

contract ZecShieldedPoolTest is Test {
    uint256 constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint64 constant RESERVE = 2 hours;
    uint64 constant RESPOND = 1 hours;
    uint64 constant ZATOSHIS = 84_000_000;
    bytes constant PROOF = hex"c0ffee";
    bytes32 constant CLAIM_SECRET = "only the note's owner knows this";

    ZecShieldedPool pool;
    MockUSDT usdt;
    ExactVerifier verifier;
    address solver = makeAddr("solver");
    address recipient = makeAddr("recipient");
    address relayer = makeAddr("relayer");
    address attacker = makeAddr("attacker");
    address keeper = makeAddr("keeper");

    function setUp() public {
        usdt = new MockUSDT();
        verifier = new ExactVerifier();
        pool = new ZecShieldedPool(verifier, usdt, RESERVE, RESPOND);
        usdt.mint(solver, 100_000e18);
        vm.deal(relayer, 1 ether);
        vm.startPrank(solver);
        usdt.approve(address(pool), type(uint256).max);
        pool.postBond(10_000e18);
        vm.stopPrank();
    }

    function _reserve(uint256 commitment, uint256 tier) internal returns (bytes32) {
        vm.prank(solver);
        return pool.reserveOrder(commitment, tier, ZATOSHIS, keccak256(abi.encode(CLAIM_SECRET)));
    }

    function _fund(bytes32 id, bytes32 txRef) internal {
        vm.prank(solver);
        pool.depositFromSolver(id, txRef);
    }

    function _claimed(uint256 commitment, uint256 tier) internal returns (bytes32 id) {
        id = _reserve(commitment, tier);
        pool.claimPaid(id, CLAIM_SECRET);
    }

    function _fundedNote(uint256 commitment, uint256 tier) internal returns (uint256 root) {
        _fund(_reserve(commitment, tier), bytes32(commitment));
        return pool.getLastRoot();
    }

    function _status(bytes32 id) internal view returns (ZecShieldedPool.Status status) {
        (,,, status,,,) = pool.orders(id);
    }

    /// Every USDT in the pool is either bond or backs an unspent note.
    function _assertSolvent() internal view {
        uint256 notes = (pool.deposits(100) - pool.withdrawals(100)) * 100e18
            + (pool.deposits(500) - pool.withdrawals(500)) * 500e18;
        assertEq(usdt.balanceOf(address(pool)), pool.bond(solver) + pool.bond(attacker) + notes);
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

    // ---- reservations: the bond is locked before the user sends any ZEC ----

    function test_reservingLocksTheBondAndRecordsTheQuote() public {
        bytes32 id = _reserve(77, 500);
        assertEq(id, pool.orderIdOf(solver, 77));
        assertEq(pool.lockedBond(solver), 550e18);
        (address by, uint64 deadline, uint16 tier,, uint64 zatoshis, uint256 commitment, bytes32 claimHash) =
            pool.orders(id);
        assertEq(by, solver);
        assertEq(deadline, block.timestamp + RESERVE);
        assertEq(tier, 500);
        assertEq(zatoshis, ZATOSHIS);
        assertEq(commitment, 77);
        assertEq(claimHash, keccak256(abi.encode(CLAIM_SECRET)));
        assertEq(pool.deposits(500), 0, "a reservation is not a deposit");
    }

    function test_onlyTwoTiersExist() public {
        uint256[5] memory bad = [uint256(0), 101, 1000, 2500, 100e18];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.prank(solver);
            vm.expectRevert(ZecShieldedPool.BadTier.selector);
            pool.reserveOrder(1, bad[i], ZATOSHIS, 0);
        }
    }

    function test_rejectsCommitmentOutsideTheField() public {
        vm.startPrank(solver);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.reserveOrder(P, 100, ZATOSHIS, 0);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.reserveOrder(0, 100, ZATOSHIS, 0);
    }

    function test_aCommitmentCanBeReservedOnlyOncePerSolver() public {
        bytes32 id = _reserve(1, 100);
        _expectNoSecondReservation();
        _fund(id, "tx");
        _expectNoSecondReservation();
    }

    function _expectNoSecondReservation() internal {
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderExists.selector);
        pool.reserveOrder(1, 500, ZATOSHIS, 0);
    }

    function test_cannotReserveBeyondFreeBond() public {
        // 18 orders lock 9,900 of 10,000
        for (uint256 i = 1; i <= 18; i++) {
            _reserve(i, 500);
        }
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.InsufficientBond.selector);
        pool.reserveOrder(19, 500, ZATOSHIS, 0);
    }

    function test_anotherSolverCannotBlockAnOrderByCopyingItsCommitment() public {
        usdt.mint(attacker, 1_000e18);
        vm.startPrank(attacker);
        usdt.approve(address(pool), type(uint256).max);
        pool.postBond(1_000e18);
        pool.reserveOrder(1, 100, ZATOSHIS, 0);
        vm.stopPrank();
        _fund(_reserve(1, 100), "tx");
        assertEq(pool.deposits(100), 1);
        _assertSolvent();
    }

    function test_reservedBondCannotBeWithdrawn() public {
        bytes32 id = _reserve(1, 500);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.InsufficientBond.selector);
        pool.withdrawBond(9_450e18 + 1);
        _fund(id, "tx");
        vm.prank(solver);
        pool.withdrawBond(10_000e18);
        assertEq(pool.bond(solver), 0);
    }

    function test_solverOrdersCanBeReadInPagesWithoutEventLogs() public {
        for (uint256 i = 1; i <= 3; i++) {
            _reserve(i, 100);
        }
        ZecShieldedPool.Order[] memory page = pool.getOrders(solver, 1, 10);
        assertEq(page.length, 2);
        assertEq(page[0].commitment, 2);
        assertEq(page[1].commitment, 3);
        assertEq(pool.getOrders(solver, 3, 10).length, 0);
        assertEq(pool.getOrders(solver, 9, 10).length, 0);
    }

    // ---- funding ----

    function test_depositInsertsLeafBoundToTheTierActuallyPaid() public {
        uint256 before = usdt.balanceOf(address(pool));
        uint256 root = _fundedNote(77, 500);
        assertEq(usdt.balanceOf(address(pool)) - before, 500e18);
        uint256 node = PoseidonT3.hash([uint256(77), uint256(500)]);
        for (uint256 i = 0; i < 20; i++) {
            node = PoseidonT3.hash([node, pool.zeros(i)]);
        }
        assertEq(root, node);
        assertEq(pool.deposits(500), 1);
        assertEq(pool.lockedBond(solver), 0);
    }

    function test_leavesCanBeReadInPagesWithoutEventLogs() public {
        for (uint256 i = 1; i <= 3; i++) {
            _fundedNote(i, 100);
        }
        uint256[] memory page = pool.getLeaves(1, 10);
        assertEq(page.length, 2);
        assertEq(page[0], PoseidonT3.hash([uint256(2), uint256(100)]));
        assertEq(page[1], PoseidonT3.hash([uint256(3), uint256(100)]));
        assertEq(pool.getLeaves(3, 10).length, 0);
    }

    function test_orderCannotBeFundedTwice() public {
        bytes32 id = _reserve(1, 100);
        _fund(id, "tx");
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.depositFromSolver(id, "tx2");
    }

    function test_oneZcashPaymentCannotFundTwoOrders() public {
        _fund(_reserve(1, 100), "tx");
        bytes32 second = _reserve(2, 100);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.PaymentReused.selector);
        pool.depositFromSolver(second, "tx");
    }

    function test_onlyTheReservingSolverCanFundAndOnlyRealOrders() public {
        bytes32 id = _reserve(1, 100);
        vm.prank(attacker);
        vm.expectRevert(ZecShieldedPool.NotSolver.selector);
        pool.depositFromSolver(id, "tx");
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.depositFromSolver("nope", "tx");
    }

    // ---- a silent solver: its bond funds the note, and no address is involved ----

    function test_silentSolverTimesOutAndItsBondFundsTheNote() public {
        bytes32 id = _claimed(77, 500);
        vm.warp(block.timestamp + RESPOND + 1);
        vm.prank(keeper); // anyone may finish it, and is paid the penalty for doing so
        pool.fundFromBond(id);

        assertEq(pool.bond(solver), 9_450e18);
        assertEq(pool.lockedBond(solver), 0);
        assertEq(usdt.balanceOf(keeper), 50e18);
        assertEq(pool.deposits(500), 1);
        assertEq(pool.getLeaves(0, 1)[0], PoseidonT3.hash([uint256(77), uint256(500)]));
        _assertSolvent();

        // It is an ordinary note now, spent like any other.
        uint256 root = pool.getLastRoot();
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 5e18, 0), 500);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 5e18);
        assertEq(usdt.balanceOf(recipient), 495e18);
        _assertSolvent();
    }

    function test_bondPaysOnlyOnceAndNeverOnTopOfAPayment() public {
        bytes32 id = _claimed(1, 500);
        vm.warp(block.timestamp + RESPOND + 1);
        pool.fundFromBond(id);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.fundFromBond(id);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.claimPaid(id, CLAIM_SECRET);
        vm.startPrank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.depositFromSolver(id, "tx");
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.denyPayment(id);
        vm.stopPrank();
        assertEq(pool.deposits(500), 1);

        bytes32 paid = _reserve(2, 500);
        _fund(paid, "tx");
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.claimPaid(paid, CLAIM_SECRET);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.fundFromBond(paid);
        _assertSolvent();
    }

    function test_bondCannotBeTakenBeforeTheSolversTimeIsUp() public {
        bytes32 id = _reserve(1, 500);
        vm.warp(block.timestamp + RESERVE + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.fundFromBond(id); // nobody claimed to have paid
        pool.claimPaid(id, CLAIM_SECRET);
        vm.warp(block.timestamp + RESPOND);
        vm.expectRevert(ZecShieldedPool.TooEarly.selector);
        pool.fundFromBond(id);
    }

    function test_onlyTheNotesOwnerCanClaimAndOnlyOnce() public {
        bytes32 id = _reserve(1, 500);
        vm.expectRevert(ZecShieldedPool.WrongClaimSecret.selector);
        pool.claimPaid(id, "a guess");
        pool.claimPaid(id, CLAIM_SECRET);
        // Repeating a claim must not restart the solver's clock.
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.claimPaid(id, CLAIM_SECRET);
    }

    function test_aCopiedClaimDoesNotOpenAnotherOrder() public {
        _claimed(1, 500);
        vm.prank(solver);
        bytes32 other = pool.reserveOrder(2, 500, ZATOSHIS, keccak256("another note"));
        vm.expectRevert(ZecShieldedPool.WrongClaimSecret.selector);
        pool.claimPaid(other, CLAIM_SECRET);
    }

    function test_solverCanFundAfterAClaimAndKeepsItsBond() public {
        bytes32 id = _claimed(1, 500);
        _fund(id, "tx");
        assertEq(pool.bond(solver), 10_000e18);
        assertEq(pool.lockedBond(solver), 0);
        _assertSolvent();
    }

    function test_solverCanDenyAFalseClaimInTime() public {
        bytes32 id = _claimed(1, 500);
        vm.prank(attacker);
        vm.expectRevert(ZecShieldedPool.NotSolver.selector);
        pool.denyPayment(id);
        vm.prank(solver);
        pool.denyPayment(id);
        assertEq(pool.bond(solver), 10_000e18);
        assertEq(pool.lockedBond(solver), 0);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.fundFromBond(id);
        assertEq(pool.deposits(500), 0);
    }

    function test_denialIsRefusedWithoutAClaimAndAfterTheDeadline() public {
        bytes32 id = _reserve(1, 500);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.denyPayment(id);
        pool.claimPaid(id, CLAIM_SECRET);
        vm.warp(block.timestamp + RESPOND + 1);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.TooLate.selector);
        pool.denyPayment(id);
    }

    function test_unusedReservationIsReleasedOnlyBySolverAndOnlyAfterItExpires() public {
        bytes32 id = _reserve(1, 500);
        vm.warp(block.timestamp + RESERVE);
        vm.startPrank(solver);
        vm.expectRevert(ZecShieldedPool.TooEarly.selector);
        pool.releaseReservation(id);
        vm.warp(block.timestamp + 1);
        vm.stopPrank();
        vm.prank(attacker);
        vm.expectRevert(ZecShieldedPool.NotSolver.selector);
        pool.releaseReservation(id);
        vm.startPrank(solver);
        pool.releaseReservation(id);
        assertEq(pool.lockedBond(solver), 0);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.releaseReservation(id);
        vm.stopPrank();
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.claimPaid(id, CLAIM_SECRET);
    }

    function test_solverCannotReleaseItsWayOutOfAClaim() public {
        bytes32 id = _reserve(1, 500);
        vm.warp(block.timestamp + RESERVE);
        pool.claimPaid(id, CLAIM_SECRET);
        vm.warp(block.timestamp + 1);
        vm.prank(solver);
        vm.expectRevert(ZecShieldedPool.OrderNotOpen.selector);
        pool.releaseReservation(id);
    }

    function test_aLatePaymentCanStillBeFundedAfterReleaseOrDenial() public {
        bytes32 released = _reserve(1, 100);
        bytes32 denied = _claimed(2, 100);
        vm.prank(solver);
        pool.denyPayment(denied);
        vm.warp(block.timestamp + RESERVE + 1);
        vm.prank(solver);
        pool.releaseReservation(released);
        bytes32 open = _reserve(3, 500);
        _fund(released, "tx1");
        _fund(denied, "tx2");
        assertEq(pool.deposits(100), 2);
        assertEq(pool.lockedBond(solver), 550e18, "the open order's bond stays locked");
        assertTrue(_status(open) == ZecShieldedPool.Status.Reserved);
        _assertSolvent();
    }

    // ---- withdrawals ----

    function test_withdrawPaysRecipientAndRelayer() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 5e18, 0), 500);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 5e18);
        assertEq(usdt.balanceOf(recipient), 495e18);
        assertEq(usdt.balanceOf(relayer), 5e18);
        assertEq(pool.withdrawals(500), 1);
    }

    // ---- the gas stipend: a new wallet can act at once ----

    uint256 constant STIPEND = 0.0005 ether;

    function _noteWithStipend(address to) internal returns (uint256 root) {
        root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(to, relayer, 5e18, STIPEND), 500);
    }

    function test_aFreshWalletReceivesGasAndCanSpendItsUsdt() public {
        uint256 root = _noteWithStipend(recipient);
        vm.prank(relayer);
        pool.withdraw{value: STIPEND}(PROOF, root, 9, 500, recipient, relayer, 5e18);
        assertEq(recipient.balance, STIPEND);
        assertEq(usdt.balanceOf(recipient), 495e18);
        assertEq(address(pool).balance, 0, "the pool never holds BNB");
        vm.prank(recipient);
        usdt.transfer(keeper, 495e18);
        assertEq(usdt.balanceOf(keeper), 495e18);
    }

    function test_relayerCannotKeepOrShrinkTheStipend() public {
        uint256 root = _noteWithStipend(recipient);
        vm.startPrank(relayer);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 5e18);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw{value: STIPEND - 1}(PROOF, root, 9, 500, recipient, relayer, 5e18);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw{value: STIPEND + 1}(PROOF, root, 9, 500, recipient, relayer, 5e18);
    }

    function test_aRecipientThatRefusesBnbKeepsItsNote() public {
        uint256 root = _noteWithStipend(address(usdt)); // has no receive function
        vm.prank(relayer);
        vm.expectRevert(ZecShieldedPool.StipendRefused.selector);
        pool.withdraw{value: STIPEND}(PROOF, root, 9, 500, address(usdt), relayer, 5e18);
        assertFalse(pool.nullifierSpent(9));
        assertEq(relayer.balance, 1 ether);
    }

    function test_reenteringThroughTheStipendGainsNothing() public {
        ReentrantRecipient evil = new ReentrantRecipient();
        uint256 root = _noteWithStipend(address(evil));
        evil.arm(abi.encodeCall(pool.withdraw, (PROOF, root, 9, 500, address(evil), relayer, 5e18)));
        vm.prank(relayer);
        pool.withdraw{value: STIPEND}(PROOF, root, 9, 500, address(evil), relayer, 5e18);
        assertTrue(evil.blocked());
        assertEq(usdt.balanceOf(address(evil)), 495e18);
        _assertSolvent();
    }

    function test_doubleSpendReverts() public {
        uint256 root = _fundedNote(77, 500);
        _fundedNote(78, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0, 0), 500);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.NullifierSpent.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
    }

    function test_doubleSpendWithAliasedNullifierReverts() public {
        // 9 and 9 + P are the same field element, so the verifier could treat them alike.
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9 + P, pool.payoutHash(recipient, relayer, 0, 0), 500);
        vm.expectRevert(ZecShieldedPool.NotAField.selector);
        pool.withdraw(PROOF, root, 9 + P, 500, recipient, relayer, 0);
    }

    function test_mevRecipientSwapReverts() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 5e18, 0), 500);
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
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0, 0), 100);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.BadTier.selector);
        pool.withdraw(PROOF, root, 9, 101, recipient, relayer, 0);
    }

    function test_proofForAnotherChainReverts() public {
        uint256 root = _fundedNote(77, 500);
        _allowProof(root, 9, pool.payoutHash(recipient, relayer, 0, 0), 500);
        vm.chainId(56);
        vm.expectRevert(ZecShieldedPool.InvalidProof.selector);
        pool.withdraw(PROOF, root, 9, 500, recipient, relayer, 0);
    }

    function test_payoutHashIsUniquePerPoolAndChain() public {
        ZecShieldedPool other = new ZecShieldedPool(verifier, usdt, RESERVE, RESPOND);
        uint256 here = pool.payoutHash(recipient, relayer, 0, 0);
        assertTrue(here != other.payoutHash(recipient, relayer, 0, 0));
        vm.chainId(56);
        assertTrue(here != pool.payoutHash(recipient, relayer, 0, 0));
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
        for (uint256 i = 2; i <= 30; i++) {
            _fundedNote(i, 100);
        }
        assertTrue(pool.isKnownRoot(root));
        _fundedNote(31, 100);
        assertFalse(pool.isKnownRoot(root));
        vm.expectRevert(ZecShieldedPool.UnknownRoot.selector);
        pool.withdraw(PROOF, root, 9, 100, recipient, relayer, 0);
        vm.expectRevert(ZecShieldedPool.UnknownRoot.selector);
        pool.withdraw(PROOF, 0, 9, 100, recipient, relayer, 0);
    }
}
