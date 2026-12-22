import { test } from "node:test";
import assert from "node:assert/strict";
import { agreePrice } from "../solver/price.ts";
import { coversTier, quoteZatoshis, toMicroUsd } from "../shared/quote.ts";

const ok = (usd: number) => async () => usd;
const down = async () => { throw new Error("offline"); };

test("uses the lowest price when sources agree, so the solver is never overcharged", async () => {
  assert.equal(await agreePrice([ok(612), ok(610), ok(614)]), toMicroUsd(610));
});

test("tolerates a failing source while two still agree", async () => {
  assert.equal(await agreePrice([down, ok(612), ok(610)]), toMicroUsd(610));
});

test("refuses to price with fewer than two sources", async () => {
  await assert.rejects(agreePrice([down, down, ok(612)]), /Only 1 price source/);
});

test("refuses to price when sources differ by more than 3%", async () => {
  await assert.rejects(agreePrice([ok(612), ok(500)]), /disagree/);
});

test("ignores nonsense prices", async () => {
  await assert.rejects(agreePrice([ok(0), ok(NaN), ok(612)]), /Only 1 price source/);
});

test("the quoted amount still covers the tier after a 0.9% price drop, not after a 2% drop", () => {
  for (const tier of [100, 500, 2500]) {
    const zatoshis = quoteZatoshis(tier, toMicroUsd(612.5));
    assert.ok(coversTier(zatoshis, tier, toMicroUsd(612.5 * 0.991)));
    assert.ok(!coversTier(zatoshis, tier, toMicroUsd(612.5 * 0.98)));
  }
});
