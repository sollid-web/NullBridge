// For a user who paid a solver and got nothing.
//   RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>
// First run: files the claim "I paid". The solver then has a fixed time to pay or to answer.
// Second run, after that time: if the solver stayed silent, its bond funds your note inside the pool.
// No address of yours is recorded. PRIVATE_KEY only pays gas and can be anyone's, so don't use a wallet
// you want to keep apart from this deposit.
import { JsonRpcProvider, type Contract, type ContractTransactionResponse } from "ethers";
import { claimSecretOf, commitmentOf, decodeNote, type Note } from "../shared/note.ts";
import { orderOf, OrderStatus, poolAt } from "../shared/pool.ts";
import { SteadyWallet } from "../solver/wallet.ts";

export async function recover(pool: Contract, solver: string, note: Note): Promise<string> {
  const provider = pool.runner!.provider!;
  if ((await provider.getCode(pool.target)) === "0x") {
    throw new Error(`No NullBridge pool at ${pool.target}. Check POOL and RPC_URL.`);
  }
  const read = () => orderOf(pool, solver, commitmentOf(note));

  /** Moves the order on from `from`. If someone else did it first, that is just as good. */
  async function advance(from: number, send: () => Promise<ContractTransactionResponse>) {
    try {
      await (await send()).wait();
    } catch (error) {
      const { code } = error as { code?: string };
      if (code === "INSUFFICIENT_FUNDS") throw new Error("The account behind PRIVATE_KEY needs a little BNB for gas.");
      if (code !== "CALL_EXCEPTION" || (await read()).status === from) throw error;
    }
  }

  let order = await read();
  if (order.status === OrderStatus.Reserved) {
    await advance(OrderStatus.Reserved, () => pool.claimPaid(order.id, claimSecretOf(note)));
    order = await read();
  }
  if (order.status === OrderStatus.Claimed && (await provider.getBlock("latest"))!.timestamp > order.deadline) {
    await advance(OrderStatus.Claimed, () => pool.fundFromBond(order.id));
    order = await read();
  }

  switch (order.status) {
    case OrderStatus.Claimed:
      return `Your claim is on-chain. The solver has until ${new Date(order.deadline * 1000).toISOString()} to answer. Run this again after that.`;
    case OrderStatus.BondFunded:
      return "The solver did not answer, so its bond has funded your note. Open the app with your note and withdraw.";
    case OrderStatus.Funded:
      return "The solver has funded your note. It is ready to withdraw.";
    case OrderStatus.Denied:
      return "The solver says it was not paid. BNB Chain cannot see Zcash, so the contract cannot settle this.\n"
        + "Keep your Zcash transaction id. The on-chain reservation shows what the solver agreed to.";
    case OrderStatus.Released:
      return "The reservation has ended and the bond no longer covers it. If you did pay, contact the solver: it can still fund this note.";
    default:
      return "No reservation for this note at this solver. Check SOLVER. If you have not paid yet, don't.";
  }
}

if (import.meta.main) {
  const { RPC_URL, POOL, SOLVER, PRIVATE_KEY } = process.env;
  const noteText = process.argv[2];
  if (!RPC_URL || !POOL || !SOLVER || !PRIVATE_KEY || !noteText) {
    throw new Error("Usage: RPC_URL=... POOL=0x... SOLVER=0x... PRIVATE_KEY=0x... node scripts/recover.ts <note>");
  }
  const provider = new JsonRpcProvider(RPC_URL, undefined, { cacheTimeout: -1 });
  console.log(await recover(poolAt(POOL, new SteadyWallet(PRIVATE_KEY, provider)), SOLVER, decodeNote(noteText)));
  provider.destroy();
}
