import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { claimHashOf, claimSecretOf, commitmentOf, createNote, encodeMemo, type Note, type Tier } from "../shared/note.ts";
import { OrderStatus, orderOf } from "../shared/pool.ts";
import { quoteZatoshis, toMicroUsd } from "../shared/quote.ts";
import { createSolver, type Payment } from "../solver/orders.ts";
import { startChain, usd } from "./chain.ts";

const PRICE = toMicroUsd(612.5);
const RESERVE = 7200;
const RESPOND = 3600;
let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain({ reserveWindow: RESERVE, respondWindow: RESPOND }); });
after(() => chain.stop());

const solverAt = (zecPrice = async () => PRICE, seesZcash: (since: number) => boolean = () => true) =>
  createSolver({ pool: chain.pool, address: chain.solver.address, txRefKey: "test-key", zecPrice, seesZcash });
const down = async () => { throw new Error("oracle down"); };
const requestFor = (note: Note) => ({ commitment: commitmentOf(note), tier: note.tier, claimHash: claimHashOf(note) });
const paymentFor = (note: Note, overrides: Partial<Payment> = {}): Payment => ({
  txid: randomBytes(32).toString("hex"), output: "ironwood:0", zatoshis: quoteZatoshis(note.tier, PRICE),
  memo: encodeMemo(commitmentOf(note)), ...overrides,
});
const orderFor = (note: Note) => orderOf(chain.pool, chain.solver.address, commitmentOf(note));
async function reserved(tier: Tier = 100) {
  const note = createNote(tier);
  await solverAt().reserve(requestFor(note));
  return note;
}

test("a reservation locks the bond and fixes the ZEC amount before anything is paid", async () => {
  const locked = await chain.pool.lockedBond(chain.solver.address);
  const order = await orderFor(await reserved(500));
  assert.equal(order.status, OrderStatus.Reserved);
  assert.equal(order.zatoshis, quoteZatoshis(500, PRICE));
  assert.equal((await chain.pool.lockedBond(chain.solver.address)) - locked, usd(550));
});

test("asking twice for the same reservation is harmless", async () => {
  const note = createNote(100);
  const solver = solverAt();
  await Promise.all([solver.reserve(requestFor(note)), solver.reserve(requestFor(note))]);
  await solverAt().reserve(requestFor(note)); // also after a restart
  await assert.rejects(
    solver.reserve({ ...requestFor(note), claimHash: "0x" + "ab".repeat(32) }), /already reserved/i,
    "a stranger cannot take over a reservation");
});

test("a reserved and paid note is funded", async () => {
  const note = await reserved(500);
  const result = await solverAt().handlePayment(paymentFor(note));
  assert.equal(result.status, "funded");
  assert.equal((await orderFor(note)).status, OrderStatus.Funded);
});

test("the same payment delivered twice, even at once, is funded once", async () => {
  const solver = solverAt();
  const p = paymentFor(await reserved());
  const before = await chain.usdt.balanceOf(chain.solver.address);
  const results = await Promise.all([solver.handlePayment(p), solver.handlePayment(p), solver.handlePayment(p)]);
  assert.deepEqual(results.map((r) => r.status), ["funded", "already-funded", "already-funded"]);
  assert.equal(before - (await chain.usdt.balanceOf(chain.solver.address)), usd(100));
  // A restarted solver has no memory of its own; the chain is the record.
  assert.equal((await solverAt().handlePayment(p)).status, "already-funded");
});

test("a second payment for a funded note is reported, not lost in silence", async () => {
  const note = await reserved();
  await solverAt().handlePayment(paymentFor(note));
  assert.equal((await solverAt().handlePayment(paymentFor(note))).status, "paid-twice");
});

test("the agreed amount holds even if ZEC falls or the price feed is down", async () => {
  const crash = async () => PRICE / 2n;
  assert.equal((await solverAt(crash).handlePayment(paymentFor(await reserved()))).status, "funded");
  assert.equal((await solverAt(down).handlePayment(paymentFor(await reserved()))).status, "funded");
});

test("one zatoshi less than agreed is not funded", async () => {
  const note = await reserved();
  const short = quoteZatoshis(100, PRICE) - 1n;
  assert.equal((await solverAt(async () => PRICE / 2n).handlePayment(paymentFor(note, { zatoshis: short }))).status, "underpaid");
});

test("nothing is reserved while the price is unavailable or the bond is used up", async () => {
  await assert.rejects(solverAt(down).reserve(requestFor(createNote(100))), /oracle down/);
  const other = await startChain();
  const broke = createSolver({
    pool: other.pool, address: other.solver.address, txRefKey: "k", zecPrice: async () => PRICE, seesZcash: () => true });
  await (await other.pool.withdrawBond(usd(9_950))).wait();
  await assert.rejects(broke.reserve(requestFor(createNote(500))), /bond is in use/i);
  other.stop();
});

test("payments without a memo or a reservation are reported", async () => {
  assert.equal((await solverAt().handlePayment(paymentFor(createNote(100), { memo: "thanks" }))).status, "not-an-order");
  assert.equal((await solverAt().handlePayment(paymentFor(createNote(100)))).status, "no-reservation");
});

test("the Zcash txid is not published on BNB Chain", async () => {
  const p = paymentFor(await reserved());
  const result = await solverAt().handlePayment(p);
  assert.ok(result.status === "funded");
  const receipt = await chain.provider.getTransactionReceipt(result.txHash);
  const block = await chain.provider.send("eth_getBlockByNumber", ["latest", true]);
  assert.ok(!JSON.stringify([receipt, block]).includes(p.txid));
});

// ---- housekeeping: the honest solver answers false claims and frees unused bond ----

const claim = async (note: Note) =>
  (await chain.pool.claimPaid(await chain.pool.orderIdOf(chain.solver.address, commitmentOf(note)), claimSecretOf(note))).wait();

test("a false claim is denied in time, but not before the payment had time to confirm", async () => {
  const note = await reserved();
  await claim(note);
  await solverAt().housekeeping();
  assert.equal((await orderFor(note)).status, OrderStatus.Claimed);
  await chain.warp(RESPOND / 2 + 1);
  await solverAt().housekeeping();
  assert.equal((await orderFor(note)).status, OrderStatus.Denied);
});

test("a solver that lost sight of Zcash never denies: it does not know", async () => {
  const note = await reserved();
  await claim(note);
  await chain.warp(RESPOND / 2 + 1);
  await solverAt(undefined, () => false).housekeeping();
  assert.equal((await orderFor(note)).status, OrderStatus.Claimed);
});

test("a solver that saw the payment but could not fund it yet does not deny it", async () => {
  const note = await reserved();
  await claim(note);
  const solver = solverAt();
  await (await chain.usdt.connect(chain.solver) as typeof chain.usdt).approve(chain.poolAddress, 0n).then((tx: { wait(): unknown }) => tx.wait());
  await assert.rejects(solver.handlePayment(paymentFor(note)));
  await chain.warp(RESPOND / 2 + 1);
  await solver.housekeeping();
  assert.equal((await orderFor(note)).status, OrderStatus.Claimed);
  await (await chain.usdt.connect(chain.solver) as typeof chain.usdt).approve(chain.poolAddress, 2n ** 256n - 1n).then((tx: { wait(): unknown }) => tx.wait());
  assert.equal((await solver.handlePayment(paymentFor(note))).status, "funded");
});

test("unused reservations are released after they expire, and a late payment is still honoured", async () => {
  const note = await reserved();
  const solver = solverAt();
  await chain.warp(RESERVE + 1);
  await solver.housekeeping();
  assert.equal((await orderFor(note)).status, OrderStatus.Released);
  const orders = await chain.pool.getOrders(chain.solver.address, 0, 100);
  assert.ok(orders.every((order: { status: bigint }) => Number(order.status) !== OrderStatus.Reserved), "no unused bond stays locked");
  // The old quote has expired, so a late payment must be worth the tier at today's price.
  assert.equal((await solverAt(async () => PRICE / 2n).handlePayment(paymentFor(note))).status, "underpaid");
  assert.equal((await solver.handlePayment(paymentFor(note))).status, "funded");
});
