// Works through payments from the listener. A payment that fails (RPC down, bond used up) is kept and
// retried, and the saved scan position never moves past it, so a restart finds it again.
import type { Outcome, Payment } from "./orders.ts";

export interface SeenPayment extends Payment {
  height: number;
}

export function createInbox(deps: {
  handle: (payment: Payment) => Promise<Outcome>;
  saveCursor: (nextHeight: number) => void;
  log: (message: string) => void;
}) {
  const { handle, saveCursor, log } = deps;
  const unresolved = new Map<string, SeenPayment>();
  let scannedTo: number | null = null;

  async function payment(p: SeenPayment) {
    const key = `${p.txid}:${p.output}`;
    try {
      const outcome = await handle(p);
      unresolved.delete(key);
      log(`zcash ${p.txid} ${outcome.status}${outcome.status === "funded" ? ` ${outcome.txHash}` : ""}`);
    } catch (error) {
      unresolved.set(key, p);
      log(`${key.slice(0, 12)}… failed, will retry: ${(error as Error).message}`);
    }
  }

  function save() {
    if (scannedTo === null) return;
    saveCursor(Math.min(scannedTo + 1, ...[...unresolved.values()].map((p) => p.height)));
  }

  return {
    payment,
    scanned(height: number) {
      scannedTo = height;
      save();
    },
    async retry() {
      if (unresolved.size === 0) return;
      for (const p of [...unresolved.values()]) await payment(p);
      save();
    },
  };
}
