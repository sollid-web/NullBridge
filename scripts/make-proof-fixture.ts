// Generates a real proof for contracts/test/RealProof.t.sol and for the preflight checks. The pool address is deterministic there
// (first contract deployed by DEPLOYER), so the payout hash can be computed here.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, getCreateAddress, toBeHex } from "ethers";
import { commitmentOf, leafOf, payoutHashOf, type Note } from "../shared/note.ts";
import { proveWithdrawal } from "../shared/prove.ts";

const ROOT = join(import.meta.dirname, "..");
const circuit = JSON.parse(readFileSync(join(ROOT, "shared/circuit.json"), "utf8"));

const DEPLOYER = getAddress("0x00000000000000000000000000000000000d3910");
const RECIPIENT = getAddress("0x000000000000000000000000000000000000beef");
const RELAYER = getAddress("0x000000000000000000000000000000000000fee5");
const chainId = 31337n;
const fee = 5n * 10n ** 18n;
const gasStipend = 5n * 10n ** 14n;
const pool = getCreateAddress({ from: DEPLOYER, nonce: 0 });

const notes: Note[] = [
  { tier: 100, nullifier: 11n, secret: 12n },
  { tier: 500, nullifier: 21n, secret: 22n }, // the one being withdrawn
  { tier: 100, nullifier: 31n, secret: 32n },
];
const started = performance.now();
const payoutHash = payoutHashOf(chainId, pool, RECIPIENT, RELAYER, fee, gasStipend);
const { proof, root, nullifierHash } = await proveWithdrawal(circuit, {
  note: notes[1],
  leaves: notes.map((n) => leafOf(commitmentOf(n), n.tier)),
  payoutHash,
  chainId,
});
console.log(`proof: ${(proof.length - 2) / 2} bytes in ${Math.round(performance.now() - started)} ms`);
writeFileSync(
  join(ROOT, "contracts/test/fixtures/withdrawal.json"),
  JSON.stringify(
    {
      deployer: DEPLOYER, recipient: RECIPIENT, relayer: RELAYER, fee: toBeHex(fee, 32),
      gasStipend: toBeHex(gasStipend, 32), root: toBeHex(root, 32),
      nullifierHash: toBeHex(nullifierHash, 32),
      publicInputs: [root, nullifierHash, payoutHash, 500n, chainId].map((n) => toBeHex(n, 32)), commitments: notes.map((n) => toBeHex(commitmentOf(n), 32)), proof,
    }, null, 2) + "\n");
