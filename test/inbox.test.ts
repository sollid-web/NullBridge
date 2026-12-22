import { test } from "node:test";
import assert from "node:assert/strict";
import { createInbox } from "../solver/inbox.ts";
import { solverConfig } from "../solver/config.ts";
import type { Outcome, Payment } from "../solver/orders.ts";

const pay = (txid: string, height: number) => ({ txid, output: "ironwood:0", zatoshis: 1n, memo: "", height });

function setup(failing: Set<string>) {
  const cursors: number[] = [];
  const handled: string[] = [];
  const inbox = createInbox({
    handle: async (p: Payment): Promise<Outcome> => {
      if (failing.has(p.txid)) throw new Error("rpc down");
      handled.push(p.txid);
      return { status: "not-an-order" };
    },
    saveCursor: (h) => cursors.push(h),
    log: () => {},
  });
  return { inbox, cursors, handled };
}

test("one failing payment does not block others, and is not skipped after a restart", async () => {
  const failing = new Set(["a"]);
  const { inbox, cursors, handled } = setup(failing);
  await inbox.payment(pay("a", 10));
  await inbox.payment(pay("b", 11));
  inbox.scanned(20);
  assert.deepEqual(handled, ["b"]);
  assert.deepEqual(cursors, [10], "a restart must rescan from the unresolved payment");
  failing.clear();
  await inbox.retry();
  assert.deepEqual(handled, ["b", "a"]);
  assert.deepEqual(cursors, [10, 21]);
});

test("ten confirmations by default, one in demo mode", () => {
  assert.equal(solverConfig([], {}, 97n).confirmations, 10);
  assert.equal(solverConfig(["--demo-mode"], {}, 97n).confirmations, 1);
});

test("demo mode is refused on BNB Chain mainnet", () => {
  assert.throws(() => solverConfig(["--demo-mode"], {}, 56n), /mainnet/);
});

test("a pinned price only works in demo mode", () => {
  assert.equal(solverConfig(["--demo-mode"], { DEMO_ZEC_USD: "600" }, 97n).pinnedPrice, 600_000_000n);
  assert.throws(() => solverConfig([], { DEMO_ZEC_USD: "600" }, 97n), /only.*demo/i);
});
