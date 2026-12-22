import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { commitmentOf, createNote, encodeMemo, type Tier } from "../shared/note.ts";
import { OrderStatus } from "../shared/pool.ts";
import { quoteZatoshis, toMicroUsd } from "../shared/quote.ts";
import { createOrderHandler, type Payment } from "../solver/orders.ts";
import { startChain, usd } from "./chain.ts";

const PRICE = toMicroUsd(612.5);
const REFUND = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain(); });
after(() => chain.stop());

const handler = (zecPrice = async () => PRICE) =>
  createOrderHandler({ pool: chain.pool, solver: chain.solver.address, txRefKey: "test-key", zecPrice });

function payment(tier: Tier, overrides: Partial<Payment> = {}): Payment {
  const memo = encodeMemo({ tier, commitment: commitmentOf(createNote(tier)), refundTo: REFUND });
  return { txid: randomBytes(32).toString("hex"), output: "ironwood:0", zatoshis: quoteZatoshis(tier, PRICE), memo, ...overrides };
}

test("a paid order is accepted and funded", async () => {
  const before = await chain.pool.deposits(500);
  const result = await handler()(payment(500));
  assert.equal(result.status, "funded");
  assert.equal((await chain.pool.orders(result.orderId)).status, BigInt(OrderStatus.Funded));
  assert.equal(await chain.pool.deposits(500), before + 1n);
});

test("the same payment delivered twice, even at once, is funded once", async () => {
  const handle = handler();
  const p = payment(100);
  const before = await chain.usdt.balanceOf(chain.solver.address);
  const results = await Promise.all([handle(p), handle(p), handle(p)]);
  assert.deepEqual(results.map((r) => r.status), ["funded", "already-funded", "already-funded"]);
  assert.equal(before - (await chain.usdt.balanceOf(chain.solver.address)), usd(100));
  // A restarted solver has no memory of its own; the chain is the record.
  assert.equal((await handler()(p)).status, "already-funded");
});

test("a solver that crashed between accepting and funding finishes the order, whatever the price does", async () => {
  const crashing = createOrderHandler({
    pool: chain.pool, solver: chain.solver.address, txRefKey: "test-key", zecPrice: async () => PRICE,
    onAccepted: () => { throw new Error("crash"); },
  });
  const p = payment(100);
  await assert.rejects(crashing(p), /crash/);
  const noPrice = handler(async () => { throw new Error("oracle down"); });
  assert.equal((await noPrice(p)).status, "funded");
});

test("two payments with one commitment: the second is refused, not double funded", async () => {
  const handle = handler();
  const first = payment(100);
  await handle(first);
  assert.equal((await handle({ ...first, txid: randomBytes(32).toString("hex") })).status, "duplicate-commitment");
});

test("a payment below the tier plus 2% is refused before anything is locked", async () => {
  const locked = await chain.pool.lockedBond(chain.solver.address);
  const exactlyTier = (100n * 10n ** 14n) / PRICE;
  const result = await handler()(payment(100, { zatoshis: exactlyTier }));
  assert.equal(result.status, "underpaid");
  assert.equal(await chain.pool.lockedBond(chain.solver.address), locked);
});

test("the buffer boundary is exactly 2%", async () => {
  // At $1 per ZEC, tier 100 needs exactly 102 ZEC.
  const handle = handler(async () => 1_000_000n);
  assert.equal((await handle(payment(100, { zatoshis: 102n * 10n ** 8n - 1n }))).status, "underpaid");
  assert.equal((await handle(payment(100, { zatoshis: 102n * 10n ** 8n }))).status, "funded");
});

test("nothing is accepted while the price is unavailable", async () => {
  const p = payment(100);
  await assert.rejects(handler(async () => { throw new Error("oracle down"); })(p), /oracle down/);
  assert.equal((await handler()(p)).status, "funded", "and it can be retried");
});

test("payments without a valid memo are ignored", async () => {
  assert.equal((await handler()(payment(100, { memo: "thanks" }))).status, "not-an-order");
});

test("the Zcash txid is not published on BNB Chain", async () => {
  const p = payment(100);
  const result = await handler()(p);
  assert.ok(result.status === "funded");
  const receipt = await chain.provider.send("eth_getTransactionByHash", [result.txHash]);
  const block = await chain.provider.send("eth_getBlockByNumber", ["latest", true]);
  assert.ok(!JSON.stringify([receipt, block]).includes(p.txid));
});
