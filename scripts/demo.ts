// One command, whole bridge, on this machine: npm run demo
// A local BNB-style chain, the real contracts, the real solver, relayer and client, and test money.
// Ctrl-C stops everything.
// npm run demo -- --strict-nym forbids every connection outside the SOCKS5 proxy.
// FORK_URL=<BNB testnet RPC> runs the same thing on a private copy of the live chain 97.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, parseEther, Wallet } from "ethers";
import { claimHashOf, commitmentOf, createNote, type Tier } from "../shared/note.ts";
import { poolAt } from "../shared/pool.ts";
import { deployBridge } from "./deploy.ts";
import { startSocksProxy } from "./socks-proxy.ts";

const ROOT = join(import.meta.dirname, "..");
const STATE = join(ROOT, ".demo");
const LISTENER = join(ROOT, "orchard-listener/target/release/orchard-listener");
const RPC_URL = "http://127.0.0.1:8545";
const SEED: Record<Tier, number> = { 100: 23, 500: 12 };

for (const [path, command] of [
  [LISTENER, "npm run build:listener"],
  [join(ROOT, "contracts/out/ZecShieldedPool.sol"), "npm run build:contracts"],
  [join(ROOT, "web/dist/index.html"), "npm run build:web"],
]) {
  if (!existsSync(path)) {
    console.error(`Missing ${path}\nRun: ${command}`);
    process.exit(1);
  }
}

const children: ChildProcess[] = [];
const stopAll = () => children.forEach((child) => child.kill());
process.on("exit", stopAll);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

function start(script: string, args: string[], env: Record<string, string> = {}, stdio: "ignore" | "inherit" = "inherit") {
  const child = spawn(process.execPath, [join(ROOT, script), ...args], { env: { ...process.env, ...env }, stdio });
  child.on("exit", (code) => {
    if (code) {
      console.error(`${script} stopped with code ${code}`);
      process.exit(1);
    }
  });
  children.push(child);
}

// The Zcash key is kept between runs so the address stays the same. The chain starts fresh.
mkdirSync(STATE, { recursive: true });
rmSync(join(STATE, "cursor"), { force: true });
const keyFile = join(STATE, "zcash-key.json");
if (!existsSync(keyFile)) writeFileSync(keyFile, execFileSync(LISTENER, ["keygen"]), { mode: 0o600 });
const zcash = JSON.parse(readFileSync(keyFile, "utf8"));

start("node_modules/@foundry-rs/anvil/bin.mjs", ["--port", "8545", ...(process.env.FORK_URL ? ["--fork-url", process.env.FORK_URL] : [])], {}, "ignore");
const chainId = process.env.FORK_URL ? 97 : 31337;
const provider = new JsonRpcProvider(RPC_URL, chainId, { staticNetwork: true, cacheTimeout: -1, pollingInterval: 50 });
for (let i = 0; ; i++) {
  if (await provider.getBlockNumber().then(() => true, () => false)) break;
  if (i > 150) throw new Error("The local chain did not start. Is port 8545 in use?");
  await new Promise((r) => setTimeout(r, 100));
}

const key = (name: string) => "0x" + createHash("sha256").update(`nullbridge demo ${name}`).digest("hex");
const [deployer, solver, relayer] = ["deployer", "solver", "relayer"].map((name) => new Wallet(key(name), provider));
for (const { address } of [deployer, solver, relayer]) await provider.send("anvil_setBalance", [address, "0x3635c9adc5dea00000"]);

const { pool: poolAddress, usdt: usdtAddress } = await deployBridge(new NonceManager(deployer));
const solverQueue = new NonceManager(solver);
const usdt = new Contract(usdtAddress, ["function mint(address,uint256)", "function approve(address,uint256)"], solverQueue);
const pool = poolAt(poolAddress, solverQueue);
await (await usdt.mint(solver.address, parseEther("1000000"))).wait();
await (await usdt.approve(poolAddress, 2n ** 256n - 1n)).wait();
await (await pool.postBond(parseEther("20000"))).wait();
for (const [tier, count] of Object.entries(SEED)) {
  for (let i = 0; i < count; i++) {
    const note = createNote(Number(tier) as Tier);
    const commitment = commitmentOf(note);
    await (await pool.reserveOrder(commitment, tier, 1n, claimHashOf(note))).wait();
    await (await pool.depositFromSolver(await pool.orderIdOf(solver.address, commitment), randomBytes(32))).wait();
  }
}
console.log(`[demo] contracts deployed on chain ${chainId}, pool ${poolAddress}, seeded deposits ${JSON.stringify(SEED)}`);
provider.destroy();

const socksUrl = process.env.SOCKS_URL ?? (await startSocksProxy(0)).url;
start("solver/main.ts", [], {
  DEMO_MODE: "1", CHAIN_ID: String(chainId), SIMULATOR_PORT: "8788",
  RPC_URL, POOL: poolAddress, SOLVER_PRIVATE_KEY: solver.privateKey, RELAYER_PRIVATE_KEY: relayer.privateKey,
  SOLVER_UIVK: zcash.uivk, SOLVER_CURSOR: join(STATE, "cursor"),
});
start("client/main.ts", process.argv.slice(2), {
  RPC_URL, POOL: poolAddress, CHAIN_ID: String(chainId), DEMO_MODE: "1", SOLVER_ADDRESS: solver.address, RELAYER_ADDRESS: relayer.address, RELAYER_URL: "http://127.0.0.1:8787",
  SOLVER_ZCASH_ADDRESS: zcash.address, SIMULATOR_URL: "http://127.0.0.1:8788", SOCKS_URL: socksUrl,
  ROUTE_NAME: process.env.ROUTE_NAME ?? (process.env.SOCKS_URL ? "your SOCKS5 proxy" : "the local test proxy"),
  SUBMIT_TIMEOUT_MS: process.env.SUBMIT_TIMEOUT_MS ?? "20000",
});
