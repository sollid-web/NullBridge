import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { commitmentOf, createNote } from "../shared/note.ts";
import { poolAt } from "../shared/pool.ts";
import { recoverFromBond } from "../scripts/recover.ts";
import { startChain, usd } from "./chain.ts";

let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain({ fillWindow: 600, slashGrace: 600 }); });
after(() => chain.stop());

test("a user whose solver vanished gets tier plus 10% from the bond, using only their note", async () => {
  const note = createNote(500);
  const refundTo = Wallet.createRandom().address;
  const user = poolAt(chain.poolAddress, await chain.account());
  const recover = () => recoverFromBond(user, chain.solver.address, note);

  assert.match(await recover(), /has not confirmed/);
  await (await chain.pool.acceptOrder("0x" + "11".repeat(32), commitmentOf(note), 500, refundTo)).wait();
  assert.match(await recover(), /still has until/);
  await chain.warp(1201);
  assert.match(await recover(), /550 USDT paid/);
  assert.equal(await chain.usdt.balanceOf(refundTo), usd(550));
  assert.match(await recover(), /already been paid/);
});

test("a funded order has nothing to recover", async () => {
  const note = createNote(100);
  await (await chain.pool.acceptOrder("0x" + "22".repeat(32), commitmentOf(note), 100, chain.solver.address)).wait();
  await (await chain.pool.depositFromSolver(await chain.pool.orderFor(chain.solver.address, commitmentOf(note)))).wait();
  assert.match(await recoverFromBond(chain.pool, chain.solver.address, note), /note is funded/);
});
