// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";

/// Append-only Poseidon Merkle tree that remembers its last 30 roots, so a proof stays valid
/// while other deposits land. Same design as Tornado Cash's contract of this name, with
/// Poseidon in place of MiMC so that nodes equal the Noir circuit's bn254::hash_2.
contract MerkleTreeWithHistory {
    uint256 internal constant FIELD_SIZE =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint32 public constant TREE_DEPTH = 20;
    uint32 public constant ROOT_HISTORY_SIZE = 30;
    /// keccak256("nullbridge") % FIELD_SIZE. Nobody knows a commitment that hashes to it.
    uint256 public constant ZERO_VALUE = uint256(keccak256("nullbridge")) % FIELD_SIZE;

    uint256[TREE_DEPTH] public zeros;
    uint256[TREE_DEPTH] internal filledSubtrees;
    uint256[ROOT_HISTORY_SIZE] internal roots;
    uint32 internal currentRootIndex;
    uint32 public nextIndex;
    uint256[] internal leaves;

    error TreeFull();

    constructor() {
        uint256 node = ZERO_VALUE;
        for (uint256 i = 0; i < TREE_DEPTH; i++) {
            zeros[i] = node;
            filledSubtrees[i] = node;
            node = PoseidonT3.hash([node, node]);
        }
        roots[0] = node;
    }

    function _insert(uint256 leaf) internal returns (uint32 index) {
        index = nextIndex;
        if (index >= uint32(1) << TREE_DEPTH) revert TreeFull();
        uint256 node = leaf;
        uint32 position = index;
        for (uint256 i = 0; i < TREE_DEPTH; i++) {
            if (position & 1 == 0) {
                filledSubtrees[i] = node;
                node = PoseidonT3.hash([node, zeros[i]]);
            } else {
                node = PoseidonT3.hash([filledSubtrees[i], node]);
            }
            position >>= 1;
        }
        currentRootIndex = (currentRootIndex + 1) % ROOT_HISTORY_SIZE;
        roots[currentRootIndex] = node;
        nextIndex = index + 1;
        leaves.push(leaf);
    }

    /// Lets wallets rebuild the tree with plain calls; public BNB nodes restrict eth_getLogs.
    /// Wallets fetch every leaf, so the request says nothing about which one is theirs.
    function getLeaves(uint256 from, uint256 count) external view returns (uint256[] memory page) {
        uint256 total = leaves.length;
        if (from >= total) return page;
        page = new uint256[](count < total - from ? count : total - from);
        for (uint256 i = 0; i < page.length; i++) {
            page[i] = leaves[from + i];
        }
    }

    function getLastRoot() public view returns (uint256) {
        return roots[currentRootIndex];
    }

    function isKnownRoot(uint256 root) public view returns (bool) {
        if (root == 0) return false; // unset history slots are zero
        for (uint256 i = 0; i < ROOT_HISTORY_SIZE; i++) {
            if (roots[i] == root) return true;
        }
        return false;
    }
}
