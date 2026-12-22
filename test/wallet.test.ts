import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { JsonRpcProvider, Wallet } from "ethers";
import { SteadyWallet } from "../solver/wallet.ts";
import { startChain } from "./chain.ts";

let chain: Awaited<ReturnType<typeof startChain>>;
before(async () => { chain = await startChain(); });
after(() => chain.stop());

/** A public RPC node that is behind: it keeps answering with the first transaction count it saw. */
class LaggingProvider extends JsonRpcProvider {
  first?: number;
  async getTransactionCount(address: string, block?: string) {
    return (this.first ??= await super.getTransactionCount(address, block));
  }
}
async function sender(Kind: typeof Wallet) {
  const provider = new LaggingProvider(chain.rpcUrl, undefined, { pollingInterval: 50 });
  const { privateKey } = await chain.account();
  return { wallet: new Kind(privateKey, provider), stop: () => provider.destroy() };
}
const to = Wallet.createRandom().address;

test("the problem: a plain wallet reuses a nonce when the node is behind", async () => {
  const { wallet, stop } = await sender(Wallet);
  await (await wallet.sendTransaction({ to })).wait();
  await assert.rejects(wallet.sendTransaction({ to }), { code: "NONCE_EXPIRED" });
  stop();
});

test("transactions sent in a row go through even when the node is behind", async () => {
  const { wallet, stop } = await sender(SteadyWallet);
  for (let i = 0; i < 3; i++) assert.equal((await (await wallet.sendTransaction({ to })).wait())!.status, 1);
  stop();
});

test("a transaction that reverts before sending leaves no gap", async () => {
  const { wallet, stop } = await sender(SteadyWallet);
  await (await wallet.sendTransaction({ to })).wait();
  await assert.rejects(wallet.sendTransaction({ to: chain.poolAddress, data: "0xdeadbeef" }), { code: "CALL_EXCEPTION" });
  const sent = await wallet.sendTransaction({ to });
  assert.equal(sent.nonce, 1);
  assert.equal((await sent.wait())!.status, 1);
  stop();
});
