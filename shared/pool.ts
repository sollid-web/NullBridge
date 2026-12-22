// Deploys and reads ZecShieldedPool. Artifacts come from `forge build`.
import { Contract, Interface, type ContractRunner } from "ethers";

export const POOL_ABI = [
  "function acceptOrder(bytes32 txRef, uint256 commitment, uint256 tier, address refundTo) returns (bytes32)",
  "function depositFromSolver(bytes32 orderId) returns (uint32)",
  "function slashLateSolver(bytes32 orderId)",
  "function claimCompensation(address refundTo)",
  "function compensation(address) view returns (uint256)",
  "function postBond(uint256 amount)",
  "function bond(address) view returns (uint256)",
  "function lockedBond(address) view returns (uint256)",
  "function orderIdOf(address solver, bytes32 txRef, uint256 commitment) pure returns (bytes32)",
  "function orders(bytes32) view returns (address solver, uint64 deadline, uint16 tier, uint8 status, address refundTo, uint256 commitment)",
  "function orderFor(address solver, uint256 commitment) view returns (bytes32)",
  "function slashGrace() view returns (uint64)",
  "function withdraw(bytes proof, uint256 root, uint256 nullifierHash, uint256 exitTier, address recipient, address relayer, uint256 fee)",
  "function payoutHash(address recipient, address relayer, uint256 fee) view returns (uint256)",
  "function nullifierSpent(uint256) view returns (bool)",
  "function isKnownRoot(uint256) view returns (bool)",
  "function nextIndex() view returns (uint32)",
  "function getLeaves(uint256 from, uint256 count) view returns (uint256[])",
  "function deposits(uint256 tier) view returns (uint256)",
  "function withdrawals(uint256 tier) view returns (uint256)",
  "function unit() view returns (uint256)",
  "function usdt() view returns (address)",
  "function verifier() view returns (address)",
  "error BadTier()", "error BadAddress()", "error NotAField()", "error OrderExists()", "error CommitmentReused()",
  "error InsufficientBond()", "error OrderNotOpen()", "error NotSolver()", "error TooEarly()", "error NothingOwed()",
  "error UnknownRoot()", "error NullifierSpent()", "error FeeTooHigh()", "error InvalidProof()",
];

export const OrderStatus = { None: 0, Accepted: 1, Funded: 2, FundedLate: 3, Slashed: 4 } as const;

export const poolAt = (address: string, runner: ContractRunner) => new Contract(address, POOL_ABI, runner);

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

const errors = new Interface(POOL_ABI);

/** Name of the pool error behind a failed call, or null if it failed for another reason. */
export function revertName(error: unknown): string | null {
  const { data, info } = error as { data?: string; info?: { error?: { data?: string } } };
  const raw = data ?? info?.error?.data;
  return raw ? (errors.parseError(raw)?.name ?? null) : null;
}
