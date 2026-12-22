// Prints the exact Poseidon instances the bridge uses so parity/parity.test.ts can
// compare them with Solidity (poseidon-solidity) and JS (poseidon-lite).
use poseidon::poseidon::bn254;

fn main(a: Field, b: Field, c: Field) -> pub [Field; 2] {
    [bn254::hash_2([a, b]), bn254::hash_3([a, b, c])]
}
