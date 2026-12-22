import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createNote, claimHashOf, claimSecretOf, commitmentOf, leafOf, nullifierHashOf, encodeNote, decodeNote, encodeMemo, parseMemo, merklePath, FIELD_SIZE, TIERS,
} from "../shared/note.ts";
import { keccak256 } from "ethers";
import { poseidon2 } from "poseidon-lite";

test("a note survives being saved and loaded", () => {
  const note = createNote(500);
  assert.deepEqual(decodeNote(encodeNote(note)), note);
});

test("a mistyped note is rejected instead of silently loading a different one", () => {
  const text = encodeNote(createNote(500));
  const last = text.at(-1) === "0" ? "1" : "0";
  assert.throws(() => decodeNote(text.slice(0, -1) + last), /not a valid NullBridge note/);
  assert.throws(() => decodeNote("hello"), /not a valid NullBridge note/);
});

test("notes are random and their hashes are domain separated", () => {
  const a = createNote(100);
  const b = createNote(100);
  assert.notEqual(commitmentOf(a), commitmentOf(b));
  assert.notEqual(commitmentOf(a), nullifierHashOf(a, 97n));
  assert.notEqual(nullifierHashOf(a, 97n), nullifierHashOf(a, 56n));
});

test("the memo carries only the commitment: no address, no amount", () => {
  const commitment = commitmentOf(createNote(500));
  const memo = encodeMemo(commitment);
  assert.equal(memo, `NB2:${commitment.toString(16).padStart(64, "0")}`);
  assert.equal(parseMemo(memo), commitment);
  assert.equal(parseMemo(memo + "\0".repeat(100)), commitment, "Zcash pads memos with zero bytes");
});

test("memos that are not valid orders are ignored", () => {
  assert.equal(parseMemo("thanks for lunch"), null);
  assert.equal(parseMemo(`NB2:${FIELD_SIZE.toString(16)}`), null, "commitment outside the field");
  assert.equal(parseMemo(`NB2:${"0".repeat(64)}`), null, "zero commitment");
  assert.equal(parseMemo("NB2:1234"), null, "too short");
});

test("the claim secret comes from the note alone and is different for every note", () => {
  const note = createNote(100);
  assert.equal(claimSecretOf(decodeNote(encodeNote(note))), claimSecretOf(note));
  assert.notEqual(claimSecretOf(createNote(100)), claimSecretOf(note));
  assert.equal(claimHashOf(note), keccak256(claimSecretOf(note)));
});

test("there are only two amounts, so the crowd is not split further", () => {
  assert.deepEqual([...TIERS], [100, 500]);
  assert.throws(() => decodeNote(encodeNote({ ...createNote(100), tier: 2500 as never })), /not a valid/);
});

test("every leaf's path hashes up to the same root", () => {
  const leaves = [1n, 2n, 3n, 4n, 5n].map((c) => leafOf(c, 100));
  const roots = leaves.map((leaf, index) => {
    const { root, siblings } = merklePath(leaves, index);
    assert.equal(siblings.length, 20);
    const walked = siblings.reduce(
      (node, s, level) => ((index >> level) & 1 ? poseidon2([s, node]) : poseidon2([node, s])), leaf);
    assert.equal(walked, root);
    return root;
  });
  assert.equal(new Set(roots).size, 1);
});
