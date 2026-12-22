import { Wallet, type TransactionRequest } from "ethers";

/**
 * A wallet for sending transactions one after another. A node that is a block behind reports an old
 * transaction count, and a plain wallet would then reuse a nonce. This one never goes backwards, and
 * never skips a nonce when a transaction fails before it is sent.
 */
export class SteadyWallet extends Wallet {
  #next = 0;

  async getNonce(block?: string): Promise<number> {
    return Math.max(await super.getNonce(block), this.#next);
  }

  async sendTransaction(tx: TransactionRequest) {
    const sent = await super.sendTransaction(tx);
    this.#next = sent.nonce + 1;
    return sent;
  }
}
