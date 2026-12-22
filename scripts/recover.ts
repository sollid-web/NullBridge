// Collects a user's compensation when a solver confirmed their payment but never funded the note.
//   RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>
// PRIVATE_KEY only pays gas and can be anyone's. The money goes to the compensation address in the order.
import { formatEther, JsonRpcProvider, type Contract, type ContractTransactionResponse } from "ethers";
import { commitmentOf, decodeNote, type Note } from "../shared/note.ts";
import { OrderStatus, poolAt } from "../shared/pool.ts";
import { SteadyWallet } from "../solver/wallet.ts";

/** Sends a transaction anyone may send. Returns false if someone else got there first. */
async function trySend(send: () => Promise<ContractTransactionResponse>, stillNeeded: () => Promise<boolean>) {
  try {
    await (await send()).wait();
    return true;
  } catch (error) {
    const { code } = error as { code?: string };
    if (code === "INSUFFICIENT_FUNDS") throw new Error("The account behind PRIVATE_KEY needs a little BNB for gas.");
    if (code === "CALL_EXCEPTION" && !(await stillNeeded())) return false;
    throw error;
  }
}

export async function recoverFromBond(pool: Contract, solver: string, note: Note): Promise<string> {
  if ((await pool.runner!.provider!.getCode(pool.target)) === "0x") {
    throw new Error(`No NullBridge pool at ${pool.target}. Check POOL and RPC_URL.`);
  }
  const orderId: string = await pool.orderFor(solver, commitmentOf(note));
  const status = async () => Number((await pool.orders(orderId)).status);
  const order = await pool.orders(orderId);

  if ((await status()) === OrderStatus.None) {
    return "The solver has not confirmed this payment, so its bond does not cover it. Check SOLVER if you expected otherwise.";
  }
  if ((await status()) === OrderStatus.Accepted) {
    const slashableAfter = Number(order.deadline + (await pool.slashGrace()));
    const now = (await pool.runner!.provider!.getBlock("latest"))!.timestamp;
    if (now <= slashableAfter) return `The solver still has until ${new Date(slashableAfter * 1000).toISOString()} to fund it.`;
    await trySend(() => pool.slashLateSolver(orderId), async () => (await status()) === OrderStatus.Accepted);
  }
  const owed = (): Promise<bigint> => pool.compensation(order.refundTo);
  const amount = await owed();
  if (amount > 0n && (await trySend(() => pool.claimCompensation(order.refundTo), async () => (await owed()) > 0n))) {
    return `${Number(formatEther(amount))} USDT paid to ${order.refundTo}.`;
  }
  return (await status()) === OrderStatus.Slashed
    ? "This order's compensation has already been paid."
    : "Nothing to recover: this note is funded and ready to withdraw.";
}

if (import.meta.main) {
  const { RPC_URL, POOL, SOLVER, PRIVATE_KEY } = process.env;
  const noteText = process.argv[2];
  if (!RPC_URL || !POOL || !SOLVER || !PRIVATE_KEY || !noteText) {
    throw new Error("Usage: RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>");
  }
  const provider = new JsonRpcProvider(RPC_URL, undefined, { cacheTimeout: -1 });
  console.log(await recoverFromBond(poolAt(POOL, new SteadyWallet(PRIVATE_KEY, provider)), SOLVER, decodeNote(noteText)));
  provider.destroy();
}
