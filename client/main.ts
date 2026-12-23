// Starts the user's local client from environment variables. See README.md for the list.
// --strict-nym (or REQUIRE_MIXNET=true) forbids every connection outside the SOCKS5 proxy.
import { getAddress, isAddress } from "ethers";
import { mixnetRequired, solverConfig } from "../solver/config.ts";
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
const chainId = Number(required("CHAIN_ID"));
// The same rules as the solver, so both always agree on price and confirmations.
const { confirmations, pinnedPrice } = solverConfig([], env, BigInt(chainId));
const EXPLORERS: Record<number, string> = { 97: "https://testnet.bscscan.com" };
const requireMixnet = mixnetRequired(process.argv, env);
const port = Number(env.CLIENT_PORT ?? 4173);

createClientServer({
  config: {
    chainId,
    rpcUrl: required("RPC_URL"),
    explorerUrl: env.EXPLORER_URL ?? EXPLORERS[chainId],
    pool,
    solver: getAddress(required("SOLVER_ADDRESS")),
    relayer,
    relayerFeeBps: 100,
    zcashAddress: required("SOLVER_ZCASH_ADDRESS"),
    confirmations,
    requireMixnet,
    routeName: env.ROUTE_NAME ?? "Nym",
    fixedPrice: pinnedPrice !== undefined,
    simulator: Boolean(env.SIMULATOR_URL),
  },
  relayerUrl: required("RELAYER_URL"),
  socksUrl: env.SOCKS_URL ?? "socks5h://127.0.0.1:1080",
  timeoutMs: Number(env.SUBMIT_TIMEOUT_MS ?? 20_000),
  simulatorUrl: env.SIMULATOR_URL,
  pinnedPrice,
}).listen(port, "127.0.0.1", () => console.log(`[client] open http://localhost:${port}${requireMixnet ? " (strict: nothing leaves outside the proxy)" : ""}`));
