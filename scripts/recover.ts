// Collects a user's compensation when a solver confirmed their payment but never funded the note.
//   RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>
// PRIVATE_KEY only pays gas and can be anyone's. The money goes to the compensation address in the order.
import { formatEther, JsonRpcProvider, Wallet, type Contract } from "ethers";
import { commitmentOf, decodeNote, type Note } from "../shared/note.ts";
import { OrderStatus, poolAt } from "../shared/pool.ts";

export async function recoverFromBond(pool: Contract, solver: string, note: Note): Promise<string> {
  const orderId: string = await pool.orderFor(solver, commitmentOf(note));
  const order = await pool.orders(orderId);
  const status = Number(order.status);
  if (status === OrderStatus.None) return "The solver has not confirmed this payment, so its bond does not cover it yet.";

  if (status === OrderStatus.Accepted) {
    const slashableAfter = Number(order.deadline + (await pool.slashGrace()));
    const now = (await pool.runner!.provider!.getBlock("latest"))!.timestamp;
    if (now <= slashableAfter) return `The solver still has until ${new Date(slashableAfter * 1000).toISOString()} to fund it.`;
    await (await pool.slashLateSolver(orderId)).wait();
  }
  const owed: bigint = await pool.compensation(order.refundTo);
  if (owed > 0n) {
    await (await pool.claimCompensation(order.refundTo)).wait();
    return `${Number(formatEther(owed))} USDT paid to ${order.refundTo}.`;
  }
  return status === OrderStatus.Slashed
    ? "This order's compensation has already been paid."
    : "Nothing to recover: this note is funded and ready to withdraw.";
}

if (import.meta.main) {
  const { RPC_URL, POOL, SOLVER, PRIVATE_KEY } = process.env;
  const noteText = process.argv[2];
  if (!RPC_URL || !POOL || !SOLVER || !PRIVATE_KEY || !noteText) {
    throw new Error("Usage: RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>");
  }
  const provider = new JsonRpcProvider(RPC_URL);
  console.log(await recoverFromBond(poolAt(POOL, new Wallet(PRIVATE_KEY, provider)), SOLVER, decodeNote(noteText)));
  provider.destroy();
}
