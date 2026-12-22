import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type Order, createNote, commitmentOf, leafOf, nullifierHashOf, encodeNote, decodeNote, encodeMemo, parseMemo, merklePath, FIELD_SIZE,
} from "../shared/note.ts";
import { poseidon2 } from "poseidon-lite";

const REFUND = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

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

test("the memo round-trips and fits in a 512 byte Zcash memo", () => {
  const order: Order = { tier: 2500, commitment: commitmentOf(createNote(2500)), refundTo: REFUND };
  const memo = encodeMemo(order);
  assert.ok(Buffer.byteLength(memo) <= 512);
  assert.deepEqual(parseMemo(memo), order);
  assert.deepEqual(parseMemo(memo + "\0".repeat(100)), order, "Zcash pads memos with zero bytes");
});

test("memos that are not valid orders are ignored", () => {
  const c = commitmentOf(createNote(100)).toString(16).padStart(64, "0");
  assert.equal(parseMemo("thanks for lunch"), null);
  assert.equal(parseMemo(`NB1:101:${c}:${REFUND}`), null, "unsupported tier");
  assert.equal(parseMemo(`NB1:100:${FIELD_SIZE.toString(16)}:${REFUND}`), null, "commitment outside the field");
  assert.equal(parseMemo(`NB1:100:${"0".repeat(64)}:${REFUND}`), null, "zero commitment");
  assert.equal(parseMemo(`NB1:100:${c}:0x${"0".repeat(40)}`), null, "zero refund address");
  assert.equal(parseMemo(`NB1:100:${c}:0x1234`), null, "malformed refund address");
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
