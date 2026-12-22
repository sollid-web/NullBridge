// Starts the user's local client from environment variables. See README.md for the list.
import { isAddress } from "ethers";
import { toMicroUsd } from "../shared/quote.ts";
import { createClientServer } from "./server.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See README.md.`);
  return value;
}
const { env } = process;
const pool = required("POOL");
const relayer = required("RELAYER_ADDRESS");
if (!isAddress(pool) || !isAddress(relayer)) throw new Error("POOL and RELAYER_ADDRESS must be addresses.");
const demo = Boolean(env.SIMULATOR_URL);
if (env.DEMO_ZEC_USD && !demo) throw new Error("DEMO_ZEC_USD only works together with SIMULATOR_URL.");
const port = Number(env.CLIENT_PORT ?? 4173);

createClientServer({
  config: {
    chainId: Number(required("CHAIN_ID")),
    rpcUrl: required("RPC_URL"),
    explorerUrl: env.EXPLORER_URL,
    pool,
    relayer,
    relayerFeeBps: 100,
    zcashAddress: required("SOLVER_ZCASH_ADDRESS"),
    confirmations: demo ? 1 : 10,
    routeName: env.ROUTE_NAME ?? "Nym",
    demo,
  },
  relayerUrl: required("RELAYER_URL"),
  socksUrl: env.SOCKS_URL ?? "socks5h://127.0.0.1:1080",
  timeoutMs: Number(env.SUBMIT_TIMEOUT_MS ?? 20_000),
  simulatorUrl: env.SIMULATOR_URL,
  pinnedPrice: env.DEMO_ZEC_USD ? toMicroUsd(Number(env.DEMO_ZEC_USD)) : undefined,
}).listen(port, "127.0.0.1", () => console.log(`[client] open http://localhost:${port}`));
