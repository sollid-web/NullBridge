import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Wallet, type Contract } from "ethers";
import { commitmentOf, createNote, encodeNote } from "../shared/note.ts";
import { poolAt, revertName } from "../shared/pool.ts";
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

const HASH = (n: number) => "0x" + n.toString(16).padStart(64, "0");
async function acceptedOrder(n: number, tier: 100 | 500) {
  const note = createNote(tier);
  const refundTo = Wallet.createRandom().address;
  await (await chain.pool.acceptOrder(HASH(n), commitmentOf(note), tier, refundTo)).wait();
  return { note, refundTo, id: await chain.pool.orderFor(chain.solver.address, commitmentOf(note)) as string };
}
const reverts = async (call: Promise<unknown>) => call.then(() => "no revert", (error) => revertName(error));

test("the deployed contract itself refuses every wrong slash and claim", async () => {
  const { id, refundTo } = await acceptedOrder(3, 100);
  const slash = () => reverts(chain.pool.slashLateSolver.staticCall(id));
  assert.equal(await slash(), "TooEarly");
  await chain.warp(601); // past the deadline, inside the grace period
  assert.equal(await slash(), "TooEarly");
  assert.equal(await reverts(chain.pool.claimCompensation.staticCall(refundTo)), "NothingOwed");
  await chain.warp(601);
  assert.equal(await slash(), "no revert");
  await (await chain.pool.slashLateSolver(id)).wait();
  assert.equal(await slash(), "OrderNotOpen");
  assert.equal(await reverts(chain.pool.depositFromSolver.staticCall(id)), "OrderNotOpen", "no late funding after a slash");
  assert.equal(await reverts(chain.pool.slashLateSolver.staticCall(HASH(999))), "OrderNotOpen", "unknown order");
});

test("two people recovering the same order at once: it is paid once and both get a clear answer", async () => {
  const { note, refundTo } = await acceptedOrder(4, 100);
  await chain.warp(1201);
  const people = await Promise.all([1, 2, 3].map(async () => poolAt(chain.poolAddress, await chain.account())));
  const answers = await Promise.all(people.map((p: Contract) => recoverFromBond(p, chain.solver.address, note)));
  assert.equal(await chain.usdt.balanceOf(refundTo), usd(110));
  for (const answer of answers) assert.match(answer, /110 USDT paid|already been paid/);
});

test("a late solver owes the penalty, which recovery collects while the note stays spendable", async () => {
  const { note, refundTo, id } = await acceptedOrder(5, 500);
  await chain.warp(601);
  await (await chain.pool.depositFromSolver(id)).wait();
  assert.match(await recoverFromBond(chain.pool, chain.solver.address, note), /50 USDT paid/);
  assert.equal(await chain.usdt.balanceOf(refundTo), usd(50));
  assert.match(await recoverFromBond(chain.pool, chain.solver.address, note), /note is funded/);
});

test("a wrong pool address and an empty gas account are explained", async () => {
  const { note } = await acceptedOrder(6, 100);
  const nowhere = poolAt(Wallet.createRandom().address, chain.solver);
  await assert.rejects(recoverFromBond(nowhere, chain.solver.address, note), /No NullBridge pool/);
  await chain.warp(1201);
  const broke = poolAt(chain.poolAddress, Wallet.createRandom(chain.provider));
  await assert.rejects(recoverFromBond(broke, chain.solver.address, note), /needs a little BNB/);
});

test("the recover command slashes and claims in one go", async () => {
  const { note, refundTo } = await acceptedOrder(7, 500);
  await chain.warp(1201);
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/recover.ts", encodeNote(note)], {
    env: {
      ...process.env, RPC_URL: chain.rpcUrl, POOL: chain.poolAddress, SOLVER: chain.solver.address,
      PRIVATE_KEY: (await chain.account()).privateKey,
    },
  });
  assert.match(stdout, /550 USDT paid/);
  assert.equal(await chain.usdt.balanceOf(refundTo), usd(550));
});
