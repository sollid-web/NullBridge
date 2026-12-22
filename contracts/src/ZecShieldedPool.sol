// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
import {MerkleTreeWithHistory} from "./MerkleTreeWithHistory.sol";
import {IVerifier} from "./IVerifier.sol";

/// Shielded USDT pool with fixed tiers, filled by bonded solvers who are paid in shielded ZEC.
///
/// A solver locks its bond for a note BEFORE the user sends any ZEC. Then:
///
///   Reserved -> Funded                    the solver saw the ZEC and paid the pool
///            -> Released                  nobody claimed to have paid; the reservation ran out
///            -> Claimed -> Funded         the user says "I paid", and the solver pays the pool
///                       -> BondFunded     the solver stayed silent: its bond pays the pool
///                       -> Denied         the solver answered, in public, that it was not paid
///
/// The bond always ends up behind the user's note inside the pool, never at an address, so
/// recovery reveals nothing about who the user is.
///
/// Trust boundary: BNB Chain cannot see Zcash. The bond punishes silence. It cannot settle who is
/// right when a solver denies a payment that the user really made.
contract ZecShieldedPool is MerkleTreeWithHistory, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Reserved,
        Claimed,
        Denied,
        Released,
        Funded,
        BondFunded
    }

    struct Order {
        address solver;
        uint64 deadline; // Reserved: may be released after this. Claimed: the solver must answer by this.
        uint16 tier;
        Status status;
        uint64 zatoshis; // the ZEC amount the solver agreed to
        uint256 commitment;
        bytes32 claimHash; // hash of a secret that only the note's owner can derive
    }

    uint256 public constant PENALTY_BPS = 1_000; // 10% of the tier
    uint256 public constant MAX_RELAYER_FEE_BPS = 500; // 5% of the tier

    IVerifier public immutable verifier;
    IERC20 public immutable usdt;
    uint256 public immutable unit; // one whole USDT
    uint64 public immutable reserveWindow; // how long a reservation holds the solver's bond
    uint64 public immutable respondWindow; // time a solver has to answer "I paid"

    mapping(address solver => uint256) public bond;
    mapping(address solver => uint256) public lockedBond;
    mapping(bytes32 orderId => Order) public orders;
    mapping(address solver => bytes32[]) internal orderIds;
    mapping(address solver => mapping(bytes32 txRef => bool)) public paymentUsed;
    mapping(uint256 nullifierHash => bool) public nullifierSpent;
    mapping(uint256 tier => uint256) public deposits;
    mapping(uint256 tier => uint256) public withdrawals;

    event BondChanged(address indexed solver, uint256 bond);
    event OrderReserved(
        bytes32 indexed orderId, address indexed solver, uint256 indexed commitment, uint256 tier, uint64 zatoshis
    );
    event OrderFunded(bytes32 indexed orderId, bytes32 txRef);
    event PaymentClaimed(bytes32 indexed orderId, uint64 respondBy);
    event PaymentDenied(bytes32 indexed orderId);
    event ReservationReleased(bytes32 indexed orderId);
    event OrderBondFunded(bytes32 indexed orderId, address indexed solver, address caller, uint256 reward);
    event Deposit(uint256 indexed commitment, uint256 indexed tier, uint32 leafIndex, uint256 leaf, uint256 root);
    event Withdrawal(
        uint256 indexed nullifierHash,
        uint256 indexed tier,
        address recipient,
        address relayer,
        uint256 fee,
        uint256 gasStipend
    );

    error BadTier();
    error BadAddress();
    error NotAField();
    error OrderExists();
    error PaymentReused();
    error WrongClaimSecret();
    error InsufficientBond();
    error OrderNotOpen();
    error NotSolver();
    error TooEarly();
    error TooLate();
    error UnknownRoot();
    error NullifierSpent();
    error FeeTooHigh();
    error InvalidProof();
    error StipendRefused();

    constructor(IVerifier verifier_, IERC20Metadata usdt_, uint64 reserveWindow_, uint64 respondWindow_) {
        verifier = verifier_;
        usdt = usdt_;
        unit = 10 ** usdt_.decimals();
        reserveWindow = reserveWindow_;
        respondWindow = respondWindow_;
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

    /// Keyed by solver, so nobody can block an honest solver by copying its commitment.
    function orderIdOf(address solver, uint256 commitment) public pure returns (bytes32) {
        return keccak256(abi.encode(solver, commitment));
    }

    /// Bond locked per order: the note's value plus the penalty for making someone else settle it.
    function bondFor(uint256 tier) public view returns (uint256) {
        return tier * unit + _penalty(tier);
    }

    /// Reads a solver's orders, oldest first, without event logs.
    function getOrders(address solver, uint256 from, uint256 count) external view returns (Order[] memory page) {
        uint256 total = orderIds[solver].length;
        if (from >= total) return page;
        if (count > total - from) count = total - from;
        page = new Order[](count);
        for (uint256 i = 0; i < count; i++) {
            page[i] = orders[orderIds[solver][from + i]];
        }
    }

    /// Step 1, before any ZEC moves: the solver promises to fund this note for `zatoshis`.
    /// One commitment, one order: two notes with one commitment would share a nullifier.
    function reserveOrder(uint256 commitment, uint256 tier, uint64 zatoshis, bytes32 claimHash)
        external
        returns (bytes32 orderId)
    {
        _requireTier(tier);
        if (commitment == 0 || commitment >= FIELD_SIZE) revert NotAField();
        orderId = orderIdOf(msg.sender, commitment);
        if (orders[orderId].status != Status.None) revert OrderExists();

        lockedBond[msg.sender] += bondFor(tier);
        if (lockedBond[msg.sender] > bond[msg.sender]) revert InsufficientBond();

        uint64 deadline = uint64(block.timestamp) + reserveWindow;
        orders[orderId] = Order(msg.sender, deadline, uint16(tier), Status.Reserved, zatoshis, commitment, claimHash);
        orderIds[msg.sender].push(orderId);
        emit OrderReserved(orderId, msg.sender, commitment, tier, zatoshis);
    }

    /// Step 2: the solver saw the ZEC and pays the tier into the pool. Also allowed after a denial or
    /// a release, so a payment that arrives late can still be honoured.
    /// @param txRef keyed hash of the Zcash payment. Only the solver can link it to a transaction.
    function depositFromSolver(bytes32 orderId, bytes32 txRef) external nonReentrant returns (uint32 leafIndex) {
        Order storage order = orders[orderId];
        Status status = order.status;
        if (status == Status.None || status == Status.Funded || status == Status.BondFunded) revert OrderNotOpen();
        if (order.solver != msg.sender) revert NotSolver();
        if (paymentUsed[msg.sender][txRef]) revert PaymentReused();
        paymentUsed[msg.sender][txRef] = true;

        uint256 tier = order.tier;
        if (status == Status.Reserved || status == Status.Claimed) lockedBond[msg.sender] -= bondFor(tier);
        order.status = Status.Funded;
        emit OrderFunded(orderId, txRef);
        leafIndex = _insertNote(order.commitment, tier);
        usdt.safeTransferFrom(msg.sender, address(this), tier * unit);
    }

    /// The user says "I paid". Anyone may send this for them: knowing `claimSecret` is the proof that
    /// it comes from the note's owner, and copying it from the mempool changes nothing.
    function claimPaid(bytes32 orderId, bytes32 claimSecret) external {
        Order storage order = orders[orderId];
        if (order.status != Status.Reserved) revert OrderNotOpen();
        if (keccak256(abi.encode(claimSecret)) != order.claimHash) revert WrongClaimSecret();
        order.status = Status.Claimed;
        order.deadline = uint64(block.timestamp) + respondWindow;
        emit PaymentClaimed(orderId, order.deadline);
    }

    /// The solver's public answer to a claim it says is false. This is where trust remains.
    function denyPayment(bytes32 orderId) external {
        Order storage order = orders[orderId];
        if (order.status != Status.Claimed) revert OrderNotOpen();
        if (order.solver != msg.sender) revert NotSolver();
        if (block.timestamp > order.deadline) revert TooLate();
        order.status = Status.Denied;
        lockedBond[msg.sender] -= bondFor(order.tier);
        emit PaymentDenied(orderId);
    }

    /// The solver frees its bond after a reservation that nobody claimed to have paid.
    function releaseReservation(bytes32 orderId) external {
        Order storage order = orders[orderId];
        if (order.status != Status.Reserved) revert OrderNotOpen();
        if (order.solver != msg.sender) revert NotSolver();
        if (block.timestamp <= order.deadline) revert TooEarly();
        order.status = Status.Released;
        lockedBond[msg.sender] -= bondFor(order.tier);
        emit ReservationReleased(orderId);
    }

    /// A solver that never answered a claim pays for the note out of its bond. Anyone may call this
    /// and earns the penalty, so the user does not have to show up with a wallet of their own.
    function fundFromBond(bytes32 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        if (order.status != Status.Claimed) revert OrderNotOpen();
        if (block.timestamp <= order.deadline) revert TooEarly();
        order.status = Status.BondFunded;
        uint256 tier = order.tier;
        uint256 reward = _penalty(tier);
        lockedBond[order.solver] -= bondFor(tier);
        bond[order.solver] -= bondFor(tier);
        emit OrderBondFunded(orderId, order.solver, msg.sender, reward);
        _insertNote(order.commitment, tier);
        usdt.safeTransfer(msg.sender, reward);
    }

    // ------------------------------------------------------------------ withdrawals

    /// Binds a proof to one payout on one pool on one chain, so a copied transaction can only pay
    /// the original recipient and relayer, with the original gas stipend.
    function payoutHash(address recipient, address relayer, uint256 fee, uint256 gasStipend)
        public
        view
        returns (uint256)
    {
        return uint256(keccak256(abi.encode(block.chainid, address(this), recipient, relayer, fee, gasStipend)))
            % FIELD_SIZE;
    }

    /// The BNB sent along (`msg.value`) is the recipient's gas stipend. The relayer pays it and is
    /// repaid by `fee`, so a brand new wallet can act without being funded from a linked one.
    function withdraw(
        bytes calldata proof,
        uint256 root,
        uint256 nullifierHash,
        uint256 exitTier,
        address recipient,
        address relayer,
        uint256 fee
    ) external payable nonReentrant {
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
        publicInputs[2] = bytes32(payoutHash(recipient, relayer, fee, msg.value));
        publicInputs[3] = bytes32(exitTier);
        publicInputs[4] = bytes32(block.chainid);
        if (!verifier.verify(proof, publicInputs)) revert InvalidProof();

        nullifierSpent[nullifierHash] = true;
        withdrawals[exitTier]++;
        emit Withdrawal(nullifierHash, exitTier, recipient, relayer, fee, msg.value);
        usdt.safeTransfer(recipient, amount - fee);
        if (fee > 0) usdt.safeTransfer(relayer, fee);
        if (msg.value > 0) {
            (bool ok,) = recipient.call{value: msg.value}("");
            if (!ok) revert StipendRefused();
        }
    }

    // ------------------------------------------------------------------ internals

    function _requireTier(uint256 tier) internal pure {
        if (tier != 100 && tier != 500) revert BadTier();
    }

    function _penalty(uint256 tier) internal view returns (uint256) {
        return tier * unit * PENALTY_BPS / 10_000;
    }

    /// The tier is hashed in here, from the amount really paid, so a note can never be withdrawn at
    /// a higher tier than it was funded with.
    function _insertNote(uint256 commitment, uint256 tier) internal returns (uint32 leafIndex) {
        uint256 leaf = PoseidonT3.hash([commitment, tier]);
        leafIndex = _insert(leaf);
        deposits[tier]++;
        emit Deposit(commitment, tier, leafIndex, leaf, getLastRoot());
    }
}
