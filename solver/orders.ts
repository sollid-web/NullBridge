// Turns a confirmed Zcash payment into a funded note on BNB Chain.
//
// There is no local order database. The order's status on-chain is the record, so handling the
// same (payment, commitment) again after a retry, a rescan or a crash can never fund it twice.
import { createHmac } from "node:crypto";
import type { Contract } from "ethers";
import { parseMemo } from "../shared/note.ts";
import { OrderStatus, revertName } from "../shared/pool.ts";
import { coversTier } from "../shared/quote.ts";
import { serial } from "./serial.ts";

/** One line from orchard-listener. `txid` and `output` together identify the payment. */
export interface Payment {
  txid: string;
  output: string;
  zatoshis: bigint;
  memo: string;
}

export type Outcome =
  | { status: "funded"; orderId: string; txHash: string }
  | { status: "already-funded" | "slashed"; orderId: string }
  | { status: "not-an-order" | "underpaid" | "duplicate-commitment"; orderId?: undefined };

export interface OrderDeps {
  pool: Contract; // connected to the solver's wallet
  solver: string;
  txRefKey: string; // keeps Zcash txids off BNB Chain; must stay the same across restarts
  zecPrice: () => Promise<bigint>; // micro-dollars per ZEC; must throw if unsure
  onAccepted?: (orderId: string) => void;
}

export function createOrderHandler(deps: OrderDeps) {
  const { pool, solver, txRefKey, zecPrice, onAccepted } = deps;
  const inOrder = serial();

  async function handleOrchardDeposit(payment: Payment): Promise<Outcome> {
    const order = parseMemo(payment.memo);
    if (!order) return { status: "not-an-order" };

    // A keyed hash: publishing the txid itself would link the two chains.
    const txRef = "0x" + createHmac("sha256", txRefKey).update(`${payment.txid}:${payment.output}`).digest("hex");
    const orderId: string = await pool.orderIdOf(solver, txRef, order.commitment);
    const status = Number((await pool.orders(orderId)).status);
    if (status === OrderStatus.Funded || status === OrderStatus.FundedLate) return { status: "already-funded", orderId };
    if (status === OrderStatus.Slashed) return { status: "slashed", orderId };

    if (status === OrderStatus.None) {
      if (!coversTier(payment.zatoshis, order.tier, await zecPrice())) return { status: "underpaid" };
      try {
        await (await pool.acceptOrder(txRef, order.commitment, order.tier, order.refundTo)).wait();
      } catch (error) {
        if (revertName(error) === "CommitmentReused") return { status: "duplicate-commitment" };
        throw error;
      }
      onAccepted?.(orderId);
    }

    // Accepted: the bond is at stake now, so fund it whatever the price has done since.
    const receipt = await (await pool.depositFromSolver(orderId)).wait();
    return { status: "funded", orderId, txHash: receipt.hash };
  }

  return (payment: Payment) => inOrder(() => handleOrchardDeposit(payment));
}
