// The solver: watches Zcash for payments, funds notes on BNB Chain, and relays withdrawals.
//   node solver/main.ts [--demo-mode] [--dry-run]
// --dry-run checks the whole setup and exits without sending a transaction.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Contract, JsonRpcProvider, parseEther } from "ethers";
import { poolAt } from "../shared/pool.ts";
import { solverConfig } from "./config.ts";
import { createInbox } from "./inbox.ts";
import { createSolver } from "./orders.ts";
import { agreePrice } from "./price.ts";
import { DEFAULT_LIGHTWALLETD, LISTENER, preflight, report } from "./preflight.ts";
import { createRelayer } from "./relayer.ts";
import { SteadyWallet } from "./wallet.ts";

if (process.argv.includes("--dry-run")) process.exit(report(await preflight(process.env)));

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See README.md.`);
  return value;
}
const log = (message: string) => console.log(`[solver] ${message}`);

const provider = new JsonRpcProvider(required("RPC_URL"), undefined, { pollingInterval: 500, cacheTimeout: -1 });
const { chainId } = await provider.getNetwork();
if (String(chainId) !== required("CHAIN_ID")) throw new Error(`RPC_URL is chain ${chainId}, but CHAIN_ID is ${process.env.CHAIN_ID}.`);
const { demo, confirmations, pinnedPrice } = solverConfig(process.argv, process.env, chainId);
const solver = new SteadyWallet(required("SOLVER_PRIVATE_KEY"), provider);
const relayerWallet = new SteadyWallet(required("RELAYER_PRIVATE_KEY"), provider);
if (solver.address === relayerWallet.address) throw new Error("Use different keys for the solver and the relayer.");
required("SOLVER_UIVK");
if (!existsSync(LISTENER)) throw new Error("Build the Zcash listener first: npm run build:listener");

const pool = poolAt(required("POOL"), solver);
const bondTarget = parseEther(process.env.SOLVER_BOND_USDT ?? "5500");
const usdt = new Contract(await pool.usdt(), [
  "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)",
], solver);
if ((await usdt.allowance(solver.address, pool.target)) < bondTarget * 100n) {
  await (await usdt.approve(pool.target, 2n ** 256n - 1n)).wait();
}
const bond: bigint = await pool.bond(solver.address);
if (bond < bondTarget) await (await pool.postBond(bondTarget - bond)).wait();

// Without this a signal skips the "exit" handlers, and the Zcash listener would keep running on its own.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

const cursorFile = process.env.SOLVER_CURSOR ?? ".solver-cursor";
let zcashSeenAt = 0; // Unix time at which the listener was last up to date
const orders = createSolver({
  pool, address: solver.address, txRefKey: solver.privateKey,
  zecPrice: async () => pinnedPrice ?? agreePrice(),
  seesZcash: (since) => zcashSeenAt > since,
});
const inbox = createInbox({
  handle: orders.handlePayment,
  saveCursor: (height) => writeFileSync(cursorFile, String(height)),
  log,
});
setInterval(() => void inbox.retry(), 15_000);
setInterval(() => void orders.housekeeping().catch((e: Error) => log(`housekeeping failed, will retry: ${e.message}`)), 15_000);

const toPayment = (line: { txid: string; output: string; height: number; zatoshis: string; memo: string }) => ({
  ...line, zatoshis: BigInt(line.zatoshis),
});

async function watchZcash() {
  const server = process.env.LIGHTWALLETD_URL ?? DEFAULT_LIGHTWALLETD;
  for (;;) {
    const from = existsSync(cursorFile) ? readFileSync(cursorFile, "utf8") : (process.env.ZCASH_FROM_HEIGHT ?? "tip");
    log(`watching Zcash testnet from block ${from}, ${confirmations} confirmation(s)`);
    const listener = spawn(
      LISTENER, ["scan", "--server", server, "--from", from, "--confirmations", String(confirmations)],
      { stdio: ["ignore", "pipe", "inherit"] });
    process.once("exit", () => listener.kill());
    for await (const text of createInterface({ input: listener.stdout })) {
      const line = JSON.parse(text);
      if (line.type === "payment") await inbox.payment(toPayment(line));
      else {
        inbox.scanned(line.height);
        if (line.tip - line.height <= confirmations) zcashSeenAt = Date.now() / 1000;
      }
    }
    log("lost the Zcash connection, retrying in 5 s");
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

/** Local demo only: encrypts a payment to the solver's real address and decrypts it again, without broadcasting. */
function startSimulator(port: number) {
  createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const { zatoshis, memo } = JSON.parse(body);
      const { stdout } = await promisify(execFile)(LISTENER, ["simulate", String(BigInt(zatoshis)), String(memo)]);
      const line = JSON.parse(stdout);
      log(`simulated Zcash payment ${line.txid.slice(0, 12)}…`);
      void inbox.payment(toPayment({ ...line, height: Number.MAX_SAFE_INTEGER }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ txid: line.txid }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: (error as Error).message }));
    }
  }).listen(port, "127.0.0.1");
}

const relayerPort = Number(process.env.RELAYER_PORT ?? 8787);
createRelayer({ pool: poolAt(required("POOL"), relayerWallet), address: relayerWallet.address, minFeeBps: 100n, reserve: orders.reserve, log })
  .listen(relayerPort, () => log(`relayer ${relayerWallet.address} listening on port ${relayerPort}`));
if (demo && process.env.SIMULATOR_PORT) startSimulator(Number(process.env.SIMULATOR_PORT));
log(`ready: solver ${solver.address}, pool ${pool.target}, chain ${chainId}${demo ? ", DEMO MODE" : ""}`);
await watchZcash();
