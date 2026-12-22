// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
import {MerkleTreeWithHistory} from "./MerkleTreeWithHistory.sol";
import {IVerifier} from "./IVerifier.sol";

/// Shielded USDT pool with fixed tiers, filled by bonded solvers who were paid in shielded ZEC.
///
/// Order lifecycle (one order per solver + Zcash payment + commitment):
///
///   None -> Accepted -> Funded       paid in by the deadline
///                    -> FundedLate   paid in after the deadline; the user is owed the penalty
///                    -> Slashed      never paid in; the user is owed tier + penalty from the bond
///
/// The three end states are final and exclusive, so an order pays out at most once.
///
/// Trust boundary: BNB Chain cannot see Zcash. The bond protects a user from the moment the
/// solver accepts their payment on-chain, not between sending ZEC and that acceptance.
contract ZecShieldedPool is MerkleTreeWithHistory, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Accepted,
        Funded,
        FundedLate,
        Slashed
    }

    struct Order {
        address solver;
        uint64 deadline;
        uint16 tier;
        Status status;
        address refundTo;
        uint256 commitment;
    }

    uint256 public constant PENALTY_BPS = 1_000; // 10% of the tier
    uint256 public constant MAX_RELAYER_FEE_BPS = 500; // 5% of the tier

    IVerifier public immutable verifier;
    IERC20 public immutable usdt;
    uint256 public immutable unit; // one whole USDT
    uint64 public immutable fillWindow; // time a solver has to fund an accepted order
    uint64 public immutable slashGrace; // extra time in which late funding is still possible

    mapping(address solver => uint256) public bond;
    mapping(address solver => uint256) public lockedBond;
    mapping(bytes32 orderId => Order) public orders;
    /// How a user finds their order. Keyed by solver so that nobody can block an honest solver by
    /// copying its commitment.
    mapping(address solver => mapping(uint256 commitment => bytes32 orderId)) public orderFor;
    mapping(address refundTo => uint256) public compensation;
    mapping(uint256 nullifierHash => bool) public nullifierSpent;
    mapping(uint256 tier => uint256) public deposits;
    mapping(uint256 tier => uint256) public withdrawals;

    event BondChanged(address indexed solver, uint256 bond);
    event OrderAccepted(
        bytes32 indexed orderId, address indexed solver, uint256 indexed commitment, uint256 tier, uint64 deadline
    );
    event Deposit(uint256 indexed commitment, uint256 indexed tier, uint32 leafIndex, uint256 leaf, uint256 root);
    event SolverPenalized(bytes32 indexed orderId, address indexed solver, address indexed refundTo, uint256 amount);
    event CompensationClaimed(address indexed refundTo, uint256 amount);
    event Withdrawal(
        uint256 indexed nullifierHash, uint256 indexed tier, address recipient, address relayer, uint256 fee
    );

    error BadTier();
    error BadAddress();
    error NotAField();
    error OrderExists();
    error CommitmentReused();
    error InsufficientBond();
    error OrderNotOpen();
    error NotSolver();
    error TooEarly();
    error NothingOwed();
    error UnknownRoot();
    error NullifierSpent();
    error FeeTooHigh();
    error InvalidProof();

    constructor(IVerifier verifier_, IERC20Metadata usdt_, uint64 fillWindow_, uint64 slashGrace_) {
        verifier = verifier_;
        usdt = usdt_;
        unit = 10 ** usdt_.decimals();
        fillWindow = fillWindow_;
        slashGrace = slashGrace_;
    }

    // ------------------------------------------------------------------ solver bond

    function postBond(uint256 amount) external nonReentrant {
        bond[msg.sender] += amount;
        emit BondChanged(msg.sender, bond[msg.sender]);
        usdt.safeTransferFrom(msg.sender, address(this), amount);
    }

    function withdrawBond(uint256 amount) external nonReentrant {
        if (amount > bond[msg.sender] - lockedBond[msg.sender]) revert InsufficientBond();
        bond[msg.sender] -= amount;
        emit BondChanged(msg.sender, bond[msg.sender]);
        usdt.safeTransfer(msg.sender, amount);
    }

    // ------------------------------------------------------------------ orders

    function orderIdOf(address solver, bytes32 txRef, uint256 commitment) public pure returns (bytes32) {
        return keccak256(abi.encode(solver, txRef, commitment));
    }

    /// Bond locked per order: enough to make the user whole and pay the penalty.
    function bondFor(uint256 tier) public view returns (uint256) {
        return tier * unit + _penalty(tier);
    }

    /// A solver confirms it received a Zcash payment. From here its bond covers the user.
    /// @param txRef opaque reference to the Zcash payment, unique per payment
    /// @param refundTo address from the user's memo that is owed any compensation
    function acceptOrder(bytes32 txRef, uint256 commitment, uint256 tier, address refundTo)
        external
        returns (bytes32 orderId)
    {
        _requireTier(tier);
        if (commitment == 0 || commitment >= FIELD_SIZE) revert NotAField();
        if (refundTo == address(0)) revert BadAddress();

        orderId = orderIdOf(msg.sender, txRef, commitment);
        if (orders[orderId].status != Status.None) revert OrderExists();

        // Two notes with one commitment share a nullifier, so the second could never be spent.
        if (orderFor[msg.sender][commitment] != 0) revert CommitmentReused();
        orderFor[msg.sender][commitment] = orderId;

        lockedBond[msg.sender] += bondFor(tier);
        if (lockedBond[msg.sender] > bond[msg.sender]) revert InsufficientBond();

        uint64 deadline = uint64(block.timestamp) + fillWindow;
        orders[orderId] = Order(msg.sender, deadline, uint16(tier), Status.Accepted, refundTo, commitment);
        emit OrderAccepted(orderId, msg.sender, commitment, tier, deadline);
    }

    /// The solver pays the tier into the pool and the user's note becomes spendable.
    function depositFromSolver(bytes32 orderId) external nonReentrant returns (uint32 leafIndex) {
        Order storage order = orders[orderId];
        if (order.status != Status.Accepted) revert OrderNotOpen();
        if (order.solver != msg.sender) revert NotSolver();
        uint256 tier = order.tier;

        lockedBond[msg.sender] -= bondFor(tier);
        if (block.timestamp > order.deadline) {
            order.status = Status.FundedLate;
            _penalize(orderId, order, _penalty(tier));
        } else {
            order.status = Status.Funded;
        }

        // The tier is hashed in here, from the amount really paid, so a note can never be
        // withdrawn at a higher tier than it was funded with.
        uint256 leaf = PoseidonT3.hash([order.commitment, tier]);
        leafIndex = _insert(leaf);
        deposits[tier]++;
        emit Deposit(order.commitment, tier, leafIndex, leaf, getLastRoot());
        usdt.safeTransferFrom(msg.sender, address(this), tier * unit);
    }

    /// Anyone may slash a solver that never funded an accepted order. Only the order's refundTo gains.
    function slashLateSolver(bytes32 orderId) external {
        Order storage order = orders[orderId];
        if (order.status != Status.Accepted) revert OrderNotOpen();
        if (block.timestamp <= uint256(order.deadline) + slashGrace) revert TooEarly();
        order.status = Status.Slashed;
        uint256 amount = bondFor(order.tier);
        lockedBond[order.solver] -= amount;
        _penalize(orderId, order, amount);
    }

    /// Pays out what `refundTo` is owed. Callable by anyone, always pays `refundTo`.
    function claimCompensation(address refundTo) external nonReentrant {
        uint256 amount = compensation[refundTo];
        if (amount == 0) revert NothingOwed();
        compensation[refundTo] = 0;
        emit CompensationClaimed(refundTo, amount);
        usdt.safeTransfer(refundTo, amount);
    }

    // ------------------------------------------------------------------ withdrawals

    /// Binds a proof to one payout on one pool on one chain, so a copied transaction can only pay
    /// the original recipient and relayer.
    function payoutHash(address recipient, address relayer, uint256 fee) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), recipient, relayer, fee))) % FIELD_SIZE;
    }

    function withdraw(
        bytes calldata proof,
        uint256 root,
        uint256 nullifierHash,
        uint256 exitTier,
        address recipient,
        address relayer,
        uint256 fee
    ) external nonReentrant {
        _requireTier(exitTier);
        if (recipient == address(0)) revert BadAddress();
        uint256 amount = exitTier * unit;
        if (fee > amount * MAX_RELAYER_FEE_BPS / 10_000) revert FeeTooHigh();
        // n and n + FIELD_SIZE are one field element but two mapping keys: reject the alias.
        if (nullifierHash >= FIELD_SIZE) revert NotAField();
        if (nullifierSpent[nullifierHash]) revert NullifierSpent();
        if (!isKnownRoot(root)) revert UnknownRoot();

        // Same order as main() in circuits/src/main.nr.
        bytes32[] memory publicInputs = new bytes32[](5);
        publicInputs[0] = bytes32(root);
        publicInputs[1] = bytes32(nullifierHash);
        publicInputs[2] = bytes32(payoutHash(recipient, relayer, fee));
        publicInputs[3] = bytes32(exitTier);
        publicInputs[4] = bytes32(block.chainid);
        if (!verifier.verify(proof, publicInputs)) revert InvalidProof();

        nullifierSpent[nullifierHash] = true;
        withdrawals[exitTier]++;
        emit Withdrawal(nullifierHash, exitTier, recipient, relayer, fee);
        usdt.safeTransfer(recipient, amount - fee);
        if (fee > 0) usdt.safeTransfer(relayer, fee);
    }

    // ------------------------------------------------------------------ internals

    function _requireTier(uint256 tier) internal pure {
        if (tier != 100 && tier != 500 && tier != 2500) revert BadTier();
    }

    function _penalty(uint256 tier) internal view returns (uint256) {
        return tier * unit * PENALTY_BPS / 10_000;
    }

    /// Moves `amount` from the solver's bond to the user. Credited, not sent, so a refundTo
    /// address that cannot receive USDT can never block the solver or the slash.
    function _penalize(bytes32 orderId, Order storage order, uint256 amount) internal {
        bond[order.solver] -= amount;
        compensation[order.refundTo] += amount;
        emit SolverPenalized(orderId, order.solver, order.refundTo, amount);
    }
}
