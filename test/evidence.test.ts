import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Wallet } from "ethers";
import { claimHashOf, commitmentOf, createNote, payoutHashOf } from "../shared/note.ts";
import { fetchLeaves } from "../shared/pool.ts";
import { proveWithdrawal } from "../shared/prove.ts";
import { evidence } from "../scripts/evidence.ts";
import { paymentRef } from "../solver/orders.ts";
import { startChain } from "./chain.ts";

let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain(); });
after(() => chain.stop());

async function fundedRun(txid: string) {
  const note = createNote(100);
  const reserve = await (await chain.pool.reserveOrder(commitmentOf(note), 100, 1n, claimHashOf(note))).wait();
  const id = await chain.pool.orderIdOf(chain.solver.address, commitmentOf(note));
  const deposit = await (await chain.pool.depositFromSolver(id, paymentRef(chain.solver.privateKey, { txid, output: "ironwood:1" }))).wait();
  return { note, reserve: reserve.hash as string, deposit: deposit.hash as string };
}
const check = (log: string) => evidence(chain.provider, chain.poolAddress, chain.solver.privateKey, log);

test("finds the whole run in a solver log and proves which Zcash payment the deposit answered", async () => {
  const txid = randomBytes(32).toString("hex");
  const { note, reserve, deposit } = await fundedRun(txid);
  const log = `[solver] reserved ${reserve}\n[solver] zcash ${txid} funded ${deposit}\n`;
  assert.deepEqual((await check(log)).missing, ["Withdrawal"]);

  const recipient = Wallet.createRandom().address;
  const circuit = JSON.parse(readFileSync(new URL("../shared/circuit.json", import.meta.url), "utf8"));
  const { proof, root, nullifierHash } = await proveWithdrawal(circuit, {
    note, leaves: await fetchLeaves(chain.pool), chainId: 31337n,
    payoutHash: payoutHashOf(31337n, chain.poolAddress, recipient, chain.solver.address, 0n, 7n),
  });
  const { hash } = await (await chain.pool.withdraw(proof, root, nullifierHash, 100, recipient, chain.solver.address, 0n, { value: 7n })).wait();
  const { rows, missing } = await check(`${log}[solver] withdrawn ${hash}\n`);
  assert.deepEqual(rows.map((r) => [r.step, r.hash]), [["Reservation", reserve], ["Zcash payment", txid], ["Deposit", deposit], ["Withdrawal", hash]]);
  assert.deepEqual(missing, []);
  assert.match(rows[0].checked, /for 100 USDT$/);
  assert.match(rows[3].checked, /^100 USDT note, proof accepted\. It names no deposit$/);
});

test("never vouches for a Zcash payment that does not match, or for hashes from elsewhere", async () => {
  const { reserve, deposit } = await fundedRun(randomBytes(32).toString("hex"));
  const wrong = await check(`${reserve} ${deposit} ${randomBytes(32).toString("hex")}`);
  assert.deepEqual(wrong.missing, ["Zcash payment", "Withdrawal"]);
  const foreign = (await chain.provider.getBlock(1))!.transactions[0];
  assert.deepEqual((await check(`${foreign} 0x${"ab".repeat(32)}`)).rows, []);
});
