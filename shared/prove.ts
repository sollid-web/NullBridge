// Builds the UltraHonk withdrawal proof. Runs in the browser and in Node; secrets never leave the process.
import { Noir, type CompiledCircuit } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { commitmentOf, leafOf, merklePath, nullifierHashOf, type Note } from "./note.ts";

export interface WithdrawalProof {
  proof: string;
  root: bigint;
  nullifierHash: bigint;
}

export async function proveWithdrawal(
  circuit: CompiledCircuit,
  input: { note: Note; leaves: bigint[]; payoutHash: bigint; chainId: bigint },
): Promise<WithdrawalProof> {
  const { note, leaves, payoutHash, chainId } = input;
  const leafIndex = leaves.indexOf(leafOf(commitmentOf(note), note.tier));
  if (leafIndex < 0) throw new Error("This note has not been funded yet.");
  const { root, siblings } = merklePath(leaves, leafIndex);
  const nullifierHash = nullifierHashOf(note, chainId);
  const { witness } = await new Noir(circuit).execute({
    root: `${root}`,
    nullifier_hash: `${nullifierHash}`,
    payout_hash: `${payoutHash}`,
    exit_tier: `${note.tier}`,
    chain_id: `${chainId}`,
    secret: `${note.secret}`,
    nullifier: `${note.nullifier}`,
    leaf_index: `${leafIndex}`,
    siblings: siblings.map(String),
  });
  const api = await Barretenberg.new();
  try {
    const { proof } = await new UltraHonkBackend(circuit.bytecode, api).generateProof(witness, { verifierTarget: "evm" });
    const hex = Array.from(proof, (b) => b.toString(16).padStart(2, "0")).join("");
    return { proof: `0x${hex}`, root, nullifierHash };
  } finally {
    await api.destroy();
  }
}
