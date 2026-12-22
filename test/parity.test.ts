// Gate for everything else: Noir, Solidity and JS must agree on Poseidon BN254 bit for bit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { poseidon2, poseidon3 } from "poseidon-lite";

const ROOT = join(import.meta.dirname, "..");
const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const rand = () => BigInt("0x" + randomBytes(32).toString("hex")) % P;

function noirHashes(a: bigint, b: bigint, c: bigint): bigint[] {
  const cwd = join(ROOT, "parity");
  writeFileSync(join(cwd, "Prover.toml"), `a = "${a}"\nb = "${b}"\nc = "${c}"\n`);
  const out = execFileSync("nargo", ["execute"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const line = out.split("\n").find((l) => l.includes("Circuit output"));
  assert.ok(line, `nargo printed no circuit output:\n${out}`);
  return [...line.matchAll(/0x[0-9a-f]+/gi)].map((m) => BigInt(m[0]));
}

for (const [name, a, b, c] of [
  ["small inputs", 1n, 2n, 3n],
  ["random field elements", rand(), rand(), rand()],
  ["largest field elements", P - 1n, P - 2n, P - 3n],
] as const) {
  test(`Poseidon parity Noir = Solidity = JS: ${name}`, () => {
    const [h2, h3] = noirHashes(a, b, c);
    assert.equal(h2, poseidon2([a, b]), "Noir hash_2 vs poseidon-lite");
    assert.equal(h3, poseidon3([a, b, c]), "Noir hash_3 vs poseidon-lite");
    execFileSync(
      process.execPath,
      [join(ROOT, "node_modules/@foundry-rs/forge/bin.mjs"), "test", "--match-contract", "PoseidonParityTest"],
      {
        cwd: join(ROOT, "contracts"),
        stdio: "pipe",
        env: { ...process.env, PARITY_A: `${a}`, PARITY_B: `${b}`, PARITY_NOIR_H2: `${h2}` },
      },
    );
  });
}
