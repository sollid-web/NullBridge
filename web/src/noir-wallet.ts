// Pays from the NoirWallet browser extension, through its official adapter.
import { NoirZcashWalletAdapter } from "@rhea-finance/zcash-wallet-adapter/noir-wallet";

// Testnet only, like the Zcash listener.
const wallet = new NoirZcashWalletAdapter({ network: "testnet", detectionTimeout: 1_000 });

/** Returns the Zcash transaction id. The extension asks the user to approve. */
export async function payWithNoirWallet(to: string, amount: string, memo: string): Promise<string> {
  if (!(await wallet.detect())) {
    throw new Error("NoirWallet isn't installed in this browser. Copy the details above into any Zcash wallet that can send a memo.");
  }
  await wallet.connect();
  return wallet.signAndSendTransaction({ to, amount, memo, fundingSource: "shielded" });
}
