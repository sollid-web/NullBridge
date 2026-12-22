// NullBridge withdrawal circuit.
//
// Proves: "I know the secrets behind one of the leaves in the pool's Merkle tree, that leaf was
// funded with exactly `exit_tier` USDT, and this is its one and only nullifier", without
// revealing which leaf.
//
//   commitment     = H3(DOMAIN_COMMITMENT, nullifier, secret)      made by the user, sent in the Zcash memo
//   leaf           = H2(commitment, tier)                          hashed on-chain from the USDT really paid in
//   nullifier_hash = H3(DOMAIN_NULLIFIER, nullifier, chain_id)     burned on-chain at withdrawal
//
// PUBLIC INPUT ORDER IS CONSENSUS-CRITICAL. ZecShieldedPool.withdraw builds the same array:
//   [0] root  [1] nullifier_hash  [2] payout_hash  [3] exit_tier  [4] chain_id
use poseidon::poseidon::bn254::{hash_2, hash_3};

pub global TREE_DEPTH: u32 = 20;
global DOMAIN_COMMITMENT: Field = 0x4e42434f4d4d4954; // "NBCOMMIT"
global DOMAIN_NULLIFIER: Field = 0x4e424e554c4c4946; // "NBNULLIF"

fn main(
    root: pub Field,
    nullifier_hash: pub Field,
    payout_hash: pub Field,
    exit_tier: pub Field,
    chain_id: pub Field,
    secret: Field,
    nullifier: Field,
    leaf_index: Field,
    siblings: [Field; TREE_DEPTH],
) {
    let leaf = hash_2([compute_commitment(nullifier, secret), exit_tier]);
    assert(compute_merkle_root(leaf, leaf_index, siblings) == root, "note is not in the pool");
    assert(
        hash_3([DOMAIN_NULLIFIER, nullifier, chain_id]) == nullifier_hash,
        "wrong nullifier hash",
    );
    // payout_hash commits to (chain, pool, recipient, relayer, fee, gas stipend); the contract recomputes it.
    // As a public input it is bound by the proof transcript. The assert keeps it in the
    // constraint system and rules out the "no payout" value.
    assert(payout_hash != 0, "payout hash is zero");
}

fn compute_commitment(nullifier: Field, secret: Field) -> Field {
    hash_3([DOMAIN_COMMITMENT, nullifier, secret])
}

/// Walks from `leaf` to the root. Bit i of `leaf_index` is 1 when the node is a right child at
/// level i. to_le_bits also range-checks the index, so each leaf has a single valid path.
fn compute_merkle_root(leaf: Field, leaf_index: Field, siblings: [Field; TREE_DEPTH]) -> Field {
    let is_right: [bool; TREE_DEPTH] = leaf_index.to_le_bits();
    let mut node = leaf;
    for i in 0..TREE_DEPTH {
        let (left, right) = if is_right[i] {
            (siblings[i], node)
        } else {
            (node, siblings[i])
        };
        node = hash_2([left, right]);
    }
    node
}

global SECRET: Field = 111;
global NULLIFIER: Field = 222;
global CHAIN: Field = 97;
global TIER: Field = 500;
global PAYOUT: Field = 0xbeef;

fn sample_siblings() -> [Field; TREE_DEPTH] {
    let mut s = [0; TREE_DEPTH];
    for i in 0..TREE_DEPTH {
        s[i] = 1000 + i as Field;
    }
    s
}

// Independent root computation for index 5 = 0b101: right, left, right, then left all the way up.
fn sample_root() -> Field {
    let s = sample_siblings();
    let mut node = hash_2([compute_commitment(NULLIFIER, SECRET), TIER]);
    node = hash_2([s[0], node]);
    node = hash_2([node, s[1]]);
    node = hash_2([s[2], node]);
    for i in 3..TREE_DEPTH {
        node = hash_2([node, s[i]]);
    }
    node
}

fn sample_nullifier_hash() -> Field {
    hash_3([DOMAIN_NULLIFIER, NULLIFIER, CHAIN])
}

#[test]
fn accepts_valid_note() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        TIER,
        CHAIN,
        SECRET,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail_with = "note is not in the pool")]
fn rejects_wrong_leaf_index() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        TIER,
        CHAIN,
        SECRET,
        NULLIFIER,
        4,
        sample_siblings(),
    );
}

#[test(should_fail_with = "note is not in the pool")]
fn rejects_wrong_secret() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        TIER,
        CHAIN,
        SECRET + 1,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail_with = "note is not in the pool")]
fn rejects_exit_at_a_higher_tier_than_was_paid_in() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        2500,
        CHAIN,
        SECRET,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail_with = "wrong nullifier hash")]
fn rejects_second_nullifier_for_the_same_note() {
    main(
        sample_root(),
        sample_nullifier_hash() + 1,
        PAYOUT,
        TIER,
        CHAIN,
        SECRET,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail_with = "wrong nullifier hash")]
fn rejects_replay_on_another_chain() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        TIER,
        56,
        SECRET,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail_with = "payout hash is zero")]
fn rejects_zero_payout_hash() {
    main(
        sample_root(),
        sample_nullifier_hash(),
        0,
        TIER,
        CHAIN,
        SECRET,
        NULLIFIER,
        5,
        sample_siblings(),
    );
}

#[test(should_fail)]
fn rejects_leaf_index_outside_the_tree() {
    // Same low 20 bits as index 5, so without a range check it would pass.
    main(
        sample_root(),
        sample_nullifier_hash(),
        PAYOUT,
        TIER,
        CHAIN,
        SECRET,
        NULLIFIER,
        5 + 0x100000,
        sample_siblings(),
    );
}
