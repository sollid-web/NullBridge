// Deploys and reads ZecShieldedPool. Artifacts come from `forge build`.
import { Contract, Interface, type ContractRunner } from "ethers";

export const POOL_ABI = [
  "function reserveOrder(uint256 commitment, uint256 tier, uint64 zatoshis, bytes32 claimHash) returns (bytes32)",
  "function depositFromSolver(bytes32 orderId, bytes32 txRef) returns (uint32)",
  "function claimPaid(bytes32 orderId, bytes32 claimSecret)",
  "function denyPayment(bytes32 orderId)",
  "function releaseReservation(bytes32 orderId)",
  "function fundFromBond(bytes32 orderId)",
  "function postBond(uint256 amount)",
  "function bond(address) view returns (uint256)",
  "function lockedBond(address) view returns (uint256)",
  "function withdrawBond(uint256 amount)",
  "function orderIdOf(address solver, uint256 commitment) pure returns (bytes32)",
  "function orders(bytes32) view returns (address solver, uint64 deadline, uint16 tier, uint8 status, uint64 zatoshis, uint256 commitment, bytes32 claimHash)",
  "function getOrders(address solver, uint256 from, uint256 count) view returns (tuple(address solver, uint64 deadline, uint16 tier, uint8 status, uint64 zatoshis, uint256 commitment, bytes32 claimHash)[])",
  "function paymentUsed(address solver, bytes32 txRef) view returns (bool)",
  "function reserveWindow() view returns (uint64)",
  "function respondWindow() view returns (uint64)",
  "function withdraw(bytes proof, uint256 root, uint256 nullifierHash, uint256 exitTier, address recipient, address relayer, uint256 fee) payable",
  "function payoutHash(address recipient, address relayer, uint256 fee, uint256 gasStipend) view returns (uint256)",
  "function nullifierSpent(uint256) view returns (bool)",
  "function isKnownRoot(uint256) view returns (bool)",
  "function nextIndex() view returns (uint32)",
  "function getLeaves(uint256 from, uint256 count) view returns (uint256[])",
  "function deposits(uint256 tier) view returns (uint256)",
  "function withdrawals(uint256 tier) view returns (uint256)",
  "function unit() view returns (uint256)",
  "function usdt() view returns (address)",
  "function verifier() view returns (address)",
  "error BadTier()", "error BadAddress()", "error NotAField()", "error OrderExists()", "error PaymentReused()", "error WrongClaimSecret()",
  "error InsufficientBond()", "error OrderNotOpen()", "error NotSolver()", "error TooEarly()", "error TooLate()",
  "error UnknownRoot()", "error NullifierSpent()", "error FeeTooHigh()", "error InvalidProof()", "error StipendRefused()",
];

export const OrderStatus = { None: 0, Reserved: 1, Claimed: 2, Denied: 3, Released: 4, Funded: 5, BondFunded: 6 } as const;

/** BNB every withdrawal brings to the new wallet. One amount for everyone, so it identifies nobody. */
export const GAS_STIPEND = 500_000_000_000_000n; // 0.0005 BNB

export const poolAt = (address: string, runner: ContractRunner) => new Contract(address, POOL_ABI, runner);

/** The order one solver holds for one note. Status None if there is none. */
export async function orderOf(pool: Contract, solver: string, commitment: bigint) {
  const id: string = await pool.orderIdOf(solver, commitment);
  const { status, tier, deadline, zatoshis, claimHash } = await pool.orders(id);
  return {
    id, status: Number(status), tier: Number(tier), deadline: Number(deadline),
    zatoshis: zatoshis as bigint, claimHash: claimHash as string,
  };
}

const PAGE = 500;

/** Every leaf in the pool, in insertion order. */
export async function fetchLeaves(pool: Contract): Promise<bigint[]> {
  const leaves: bigint[] = [];
  for (;;) {
    const page: bigint[] = await pool.getLeaves(leaves.length, PAGE);
    leaves.push(...page);
    if (page.length < PAGE) return leaves;
  }
}

/**
 * One solver's order for a note, found in the full list. Asking the node for this one note would tell
 * the node which deposit belongs to this computer.
 */
export async function findOrder(pool: Contract, solver: string, commitment: bigint) {
  for (let from = 0; ; from += PAGE) {
    const page = await pool.getOrders(solver, from, PAGE);
    for (const order of page) {
      if (order.commitment !== commitment) continue;
      return {
        status: Number(order.status), tier: Number(order.tier), deadline: Number(order.deadline),
        zatoshis: order.zatoshis as bigint, claimHash: order.claimHash as string,
      };
    }
    if (page.length < PAGE) return null;
  }
}

const errors = new Interface(POOL_ABI);

/** Name of the pool error behind a failed call, or null if it failed for another reason. */
export function revertName(error: unknown): string | null {
  const { data, info } = error as { data?: string; info?: { error?: { data?: string } } };
  const raw = data ?? info?.error?.data;
  return raw ? (errors.parseError(raw)?.name ?? null) : null;
}
