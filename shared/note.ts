// Notes, memos and the Merkle tree. Runs in the browser, the solver and the tests.
// Every hash here must match circuits/src/main.nr and contracts/src/ZecShieldedPool.sol.
import { poseidon2, poseidon3 } from "poseidon-lite";
import { AbiCoder, keccak256, toUtf8Bytes } from "ethers";

export const FIELD_SIZE = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const TREE_DEPTH = 20;
/** Only two amounts, on purpose: every extra tier splits the crowd a withdrawal hides in. */
export const TIERS = [100, 500] as const;
export type Tier = (typeof TIERS)[number];

const DOMAIN_COMMITMENT = 0x4e42434f4d4d4954n; // "NBCOMMIT"
const DOMAIN_NULLIFIER = 0x4e424e554c4c4946n; // "NBNULLIF"
const ZERO_VALUE = BigInt(keccak256(toUtf8Bytes("nullbridge"))) % FIELD_SIZE;

/** Whoever holds these two numbers can withdraw the money. */
export interface Note {
  tier: Tier;
  nullifier: bigint;
  secret: bigint;
}

const hex64 = (value: bigint) => value.toString(16).padStart(64, "0");
const toTier = (value: string) => TIERS.find((t) => String(t) === value);

function randomField(): bigint {
  // 31 bytes is always below the field size, so there is no modulo bias.
  const bytes = crypto.getRandomValues(new Uint8Array(31));
  return bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n);
}

export function createNote(tier: Tier): Note {
  return { tier, nullifier: randomField(), secret: randomField() };
}

export const commitmentOf = (note: Note) => poseidon3([DOMAIN_COMMITMENT, note.nullifier, note.secret]);
export const leafOf = (commitment: bigint, tier: number) => poseidon2([commitment, BigInt(tier)]);
export const nullifierHashOf = (note: Note, chainId: bigint) =>
  poseidon3([DOMAIN_NULLIFIER, note.nullifier, chainId]);

const checksum = (body: string) => keccak256(toUtf8Bytes(body)).slice(2, 10);

export function encodeNote(note: Note): string {
  const body = `nullbridge-${note.tier}-${hex64(note.nullifier)}${hex64(note.secret)}`;
  return `${body}-${checksum(body)}`;
}

export function decodeNote(text: string): Note {
  const m = /^(nullbridge-(\d+)-([0-9a-f]{64})([0-9a-f]{64}))-([0-9a-f]{8})$/.exec(text.trim());
  const tier = m && toTier(m[2]);
  if (!m || !tier || checksum(m[1]) !== m[5]) throw new Error("This is not a valid NullBridge note.");
  return { tier, nullifier: BigInt("0x" + m[3]), secret: BigInt("0x" + m[4]) };
}

/** The Zcash memo holds the commitment and nothing else. The amount is agreed on-chain beforehand. */
export const encodeMemo = (commitment: bigint) => `NB2:${hex64(commitment)}`;

export function parseMemo(memo: string): bigint | null {
  const m = /^NB2:([0-9a-f]{64})$/.exec(memo.replace(/\0+$/, "").trim());
  const commitment = m ? BigInt("0x" + m[1]) : 0n;
  return commitment === 0n || commitment >= FIELD_SIZE ? null : commitment;
}

/**
 * Proves to the pool that "I paid" comes from the note's owner. Revealing it says nothing about the
 * note's own secrets, so the later withdrawal stays unlinkable.
 */
export const claimSecretOf = (note: Note) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(["string", "uint256", "uint256"], ["NBCLAIM", note.nullifier, note.secret]));
export const claimHashOf = (note: Note) => keccak256(claimSecretOf(note));

/** Rebuilds the pool's tree from all leaves in insertion order and returns one leaf's path. */
export function merklePath(leaves: bigint[], index: number): { root: bigint; siblings: bigint[] } {
  let level = leaves;
  let zero = ZERO_VALUE;
  let position = index;
  const siblings: bigint[] = [];
  for (let depth = 0; depth < TREE_DEPTH; depth++) {
    siblings.push(level[position ^ 1] ?? zero);
    const next: bigint[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(poseidon2([level[i], level[i + 1] ?? zero]));
    zero = poseidon2([zero, zero]);
    level = next;
    position >>= 1;
  }
  return { root: level[0] ?? zero, siblings };
}

/** Must equal ZecShieldedPool.payoutHash. */
export function payoutHashOf(
  chainId: bigint, pool: string, recipient: string, relayer: string, fee: bigint, gasStipend: bigint,
): bigint {
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ["uint256", "address", "address", "address", "uint256", "uint256"],
    [chainId, pool, recipient, relayer, fee, gasStipend]);
  return BigInt(keccak256(encoded)) % FIELD_SIZE;
}
