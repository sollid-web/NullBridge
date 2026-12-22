import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { Wallet, type Contract } from "ethers";
import {
  claimHashOf, claimSecretOf, commitmentOf, createNote, encodeNote, leafOf, payoutHashOf, type Note, type Tier,
} from "../shared/note.ts";
import { fetchLeaves, poolAt, revertName } from "../shared/pool.ts";
import { proveWithdrawal } from "../shared/prove.ts";
import { recover } from "../scripts/recover.ts";
import { startChain, usd } from "./chain.ts";

const RESPOND = 600;
let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain({ reserveWindow: 1200, respondWindow: RESPOND }); });
after(() => chain.stop());

const idOf = (note: Note): Promise<string> => chain.pool.orderIdOf(chain.solver.address, commitmentOf(note));
async function reserved(tier: Tier) {
  const note = createNote(tier);
  await (await chain.pool.reserveOrder(commitmentOf(note), tier, 84_000_000n, claimHashOf(note))).wait();
  return note;
}
const user = async () => poolAt(chain.poolAddress, await chain.account());
const reverts = async (call: Promise<unknown>) => call.then(() => "no revert", (error) => revertName(error));

test("silent solver: claim, wait, and the bond funds a note that really withdraws", async () => {
  const note = await reserved(500);
  const pool = await user();
  assert.match(await recover(pool, chain.solver.address, note), /has until .* to answer/);
  assert.match(await recover(pool, chain.solver.address, note), /has until .* to answer/, "running it again is harmless");
  const bond = await chain.pool.bond(chain.solver.address);
  await chain.warp(RESPOND + 1);
  assert.match(await recover(pool, chain.solver.address, note), /bond has funded your note/);
  assert.equal(bond - (await chain.pool.bond(chain.solver.address)), usd(550));

  // Nothing about the user was published: the only trace is an ordinary leaf. Spend it with a real proof.
  const leaves = await fetchLeaves(chain.pool);
  assert.ok(leaves.includes(leafOf(commitmentOf(note), 500)));
  const recipient = Wallet.createRandom().address;
  const relayer = await chain.account();
  const circuit = JSON.parse(readFileSync(new URL("../shared/circuit.json", import.meta.url), "utf8"));
  const { proof, root, nullifierHash } = await proveWithdrawal(circuit, {
    note, leaves, chainId: 31337n, payoutHash: payoutHashOf(31337n, chain.poolAddress, recipient, relayer.address, 0n, 7n),
  });
  await (await poolAt(chain.poolAddress, relayer).withdraw(proof, root, nullifierHash, 500, recipient, relayer.address, 0n, { value: 7n })).wait();
  assert.equal(await chain.usdt.balanceOf(recipient), usd(500));
  assert.equal(await chain.provider.getBalance(recipient), 7n);
});

test("the deployed contract itself refuses early, repeated, forged and replayed recovery", async () => {
  const note = await reserved(100);
  const id = await idOf(note);
  const settle = () => reverts(chain.pool.fundFromBond.staticCall(id));
  assert.equal(await settle(), "OrderNotOpen", "nobody claimed yet");
  assert.equal(await reverts(chain.pool.claimPaid.staticCall(id, claimSecretOf(createNote(100)))), "WrongClaimSecret");
  await (await chain.pool.claimPaid(id, claimSecretOf(note))).wait();
  assert.equal(await settle(), "TooEarly");
  assert.equal(await reverts(chain.pool.claimPaid.staticCall(id, claimSecretOf(note))), "OrderNotOpen", "double claim");
  await chain.warp(RESPOND + 1);
  assert.equal(await reverts(chain.pool.denyPayment.staticCall(id)), "TooLate");
  assert.equal(await settle(), "no revert");
  await (await chain.pool.fundFromBond(id)).wait();
  assert.equal(await settle(), "OrderNotOpen", "double payout");
  assert.equal(await reverts(chain.pool.claimPaid.staticCall(id, claimSecretOf(note))), "OrderNotOpen", "replayed claim");
  assert.equal(await reverts(chain.pool.depositFromSolver.staticCall(id, "0x" + "01".repeat(32))), "OrderNotOpen");
  assert.equal(await reverts(chain.pool.reserveOrder.staticCall(commitmentOf(note), 100, 1n, claimHashOf(note))), "OrderExists", "replayed order");
});

test("three people settling one order at once: the bond pays once and everyone gets a clear answer", async () => {
  const note = await reserved(100);
  await recover(await user(), chain.solver.address, note);
  await chain.warp(RESPOND + 1);
  const deposits = await chain.pool.deposits(100);
  const bond = await chain.pool.bond(chain.solver.address);
  const people: Contract[] = await Promise.all([user(), user(), user()]);
  const answers = await Promise.all(people.map((pool) => recover(pool, chain.solver.address, note)));
  for (const answer of answers) assert.match(answer, /bond has funded your note/);
  assert.equal((await chain.pool.deposits(100)) - deposits, 1n);
  assert.equal(bond - (await chain.pool.bond(chain.solver.address)), usd(110));
});

test("says what happened when the solver funded, denied or released", async () => {
  const pool = await user();
  const funded = await reserved(100);
  await (await chain.pool.depositFromSolver(await idOf(funded), "0x" + "77".repeat(32))).wait();
  assert.match(await recover(pool, chain.solver.address, funded), /ready to withdraw/);

  const denied = await reserved(100);
  await recover(pool, chain.solver.address, denied);
  await (await chain.pool.denyPayment(await idOf(denied))).wait();
  assert.match(await recover(pool, chain.solver.address, denied), /says it was not paid.*cannot settle/s);

  const released = await reserved(100);
  await chain.warp(1201);
  await (await chain.pool.releaseReservation(await idOf(released))).wait();
  assert.match(await recover(pool, chain.solver.address, released), /reservation has ended/);
  assert.match(await recover(pool, chain.solver.address, createNote(100)), /No reservation/);
});

test("a wrong pool address and an empty gas account are explained", async () => {
  const note = await reserved(100);
  await assert.rejects(recover(poolAt(Wallet.createRandom().address, chain.solver), chain.solver.address, note), /No NullBridge pool/);
  const broke = poolAt(chain.poolAddress, Wallet.createRandom(chain.provider));
  await assert.rejects(recover(broke, chain.solver.address, note), /needs a little BNB/);
});

test("the recover command works from a shell with only the note", async () => {
  const note = await reserved(500);
  const env = {
    ...process.env, RPC_URL: chain.rpcUrl, POOL: chain.poolAddress, SOLVER: chain.solver.address,
    PRIVATE_KEY: (await chain.account()).privateKey,
  };
  const run = async () => (await promisify(execFile)(process.execPath, ["scripts/recover.ts", encodeNote(note)], { env })).stdout;
  assert.match(await run(), /has until/);
  await chain.warp(RESPOND + 1);
  assert.match(await run(), /bond has funded your note/);
});
