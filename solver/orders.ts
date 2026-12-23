// The solver's side of an order: promise first, then fund.
//
//   reserve        locks bond for a note and fixes the ZEC amount, before the user pays
//   handlePayment  turns a confirmed Zcash payment into a funded note
//   housekeeping   answers false claims and frees the bond of unused reservations
//
// There is no local order database. The order's status on-chain is the record, so handling the same
// payment again after a retry, a rescan or a crash can never fund it twice.
import { createHmac } from "node:crypto";
import type { Contract } from "ethers";
import { parseMemo, type Tier } from "../shared/note.ts";
import { orderOf, OrderStatus, revertName } from "../shared/pool.ts";
import { coversTier, quoteZatoshis } from "../shared/quote.ts";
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
  | { status: "already-funded" | "not-an-order" }
  | { status: "no-reservation" | "underpaid" | "paid-twice" | "settled-from-bond" }; // needs a person to look at it

export interface ReservationRequest {
  commitment: bigint;
  tier: Tier;
  claimHash: string;
}

/** A "no" with a reason the user should see. */
export class Refusal extends Error {}

export interface SolverDeps {
  pool: Contract; // connected to the solver's wallet
  address: string;
  txRefKey: string; // keeps Zcash txids off BNB Chain; must stay the same across restarts
  zecPrice: () => Promise<bigint>; // micro-dollars per ZEC; must throw if unsure
  seesZcash: (since: number) => boolean; // was the listener up to date at some point after this Unix time?
}

const PAGE = 100;

/** A keyed hash: publishing the txid itself would link the two chains. */
export const paymentRef = (key: string, { txid, output }: Pick<Payment, "txid" | "output">) =>
  "0x" + createHmac("sha256", key).update(`${txid}:${output}`).digest("hex");

export function createSolver(deps: SolverDeps) {
  const { pool, address, txRefKey, zecPrice, seesZcash } = deps;
  const inOrder = serial(); // everything below sends from one wallet
  const owed = new Set<bigint>(); // paid in full, but funding failed so far
  let firstOpen = 0;

  async function reserve({ commitment, tier, claimHash }: ReservationRequest): Promise<{ orderId: string; txHash?: string }> {
    const zatoshis = quoteZatoshis(tier, await zecPrice());
    return inOrder(async () => {
      const order = await orderOf(pool, address, commitment);
      if (order.status === OrderStatus.None) {
        try {
          const receipt = await (await pool.reserveOrder(commitment, tier, zatoshis, claimHash)).wait();
          return { orderId: order.id, txHash: receipt.hash as string };
        } catch (error) {
          if (revertName(error) !== "InsufficientBond") throw error;
          throw new Refusal("All of the solver's bond is in use. Try again later. Nothing was paid.");
        }
      } else if (order.claimHash !== claimHash) throw new Refusal("This note is already reserved.");
      return { orderId: order.id };
    });
  }

  async function handlePayment(payment: Payment): Promise<Outcome> {
    const commitment = parseMemo(payment.memo);
    if (commitment === null) return { status: "not-an-order" };

    const txRef = paymentRef(txRefKey, payment);
    const order = await orderOf(pool, address, commitment);
    if (order.status === OrderStatus.None) return { status: "no-reservation" };
    if (order.status === OrderStatus.BondFunded) return { status: "settled-from-bond" };
    if (order.status === OrderStatus.Funded) {
      return { status: (await pool.paymentUsed(address, txRef)) ? "already-funded" : "paid-twice" };
    }

    // An open order keeps its agreed amount, whatever the price does. After that, today's price counts.
    const open = order.status === OrderStatus.Reserved || order.status === OrderStatus.Claimed;
    const enough = open ? payment.zatoshis >= order.zatoshis : coversTier(payment.zatoshis, order.tier, await zecPrice());
    if (!enough) return { status: "underpaid" };

    owed.add(commitment);
    const receipt = await (await pool.depositFromSolver(order.id, txRef)).wait();
    owed.delete(commitment);
    return { status: "funded", orderId: order.id, txHash: receipt.hash };
  }

  async function housekeeping() {
    const now = (await pool.runner!.provider!.getBlock("latest"))!.timestamp;
    const respondWindow = Number(await pool.respondWindow());
    const isOpen = (status: number) => status === OrderStatus.Reserved || status === OrderStatus.Claimed;
    for (let index = firstOpen, allClosed = true; ; ) {
      const page = await pool.getOrders(address, index, PAGE);
      for (const { status, deadline, commitment } of page) {
        index++;
        if (allClosed && !isOpen(Number(status))) firstOpen = index;
        else allClosed = false;
        if (Number(status) === OrderStatus.Reserved && now > Number(deadline)) {
          await (await pool.releaseReservation(await pool.orderIdOf(address, commitment))).wait();
        }
        // Deny only when sure: half the time to answer has passed, so the payment had time to confirm,
        // the listener has been up to date since then, and no payment is waiting to be funded.
        const halfTime = Number(deadline) - respondWindow / 2;
        if (Number(status) === OrderStatus.Claimed && now > halfTime && now <= Number(deadline)
          && seesZcash(halfTime) && !owed.has(commitment)) {
          await (await pool.denyPayment(await pool.orderIdOf(address, commitment))).wait();
        }
      }
      if (page.length < PAGE) return;
    }
  }

  return {
    reserve,
    handlePayment: (payment: Payment) => inOrder(() => handlePayment(payment)),
    housekeeping: () => inOrder(housekeeping),
  };
}
