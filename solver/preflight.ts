// Checks a whole setup without sending a transaction. Every problem is listed, not just the first.
//   npm run testnet:check         before running the solver, relayer and client
//   npm run testnet:deploy:check  before deploying
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { computeAddress, Contract, formatEther, Interface, JsonRpcProvider, parseEther, type Provider } from "ethers";
import { send } from "../client/submit.ts";
import { GAS_STIPEND, poolAt } from "../shared/pool.ts";
import { TIERS } from "../shared/note.ts";
import { mixnetRequired, solverConfig } from "./config.ts";
import { agreePrice } from "./price.ts";

const ROOT = join(import.meta.dirname, "..");
export const LISTENER = join(ROOT, "orchard-listener/target/release/orchard-listener");
export const DEFAULT_LIGHTWALLETD = "https://testnet.zec.rocks:443";
const BNB_FAUCET = "https://www.bnbchain.org/en/testnet-faucet";
/** What deploying all four contracts costs: measured at 11.0M, plus some margin. */
export const DEPLOY_GAS = 13_000_000n;
const ORDER_GAS = 1_200_000n; // reserveOrder and depositFromSolver together
const WITHDRAW_GAS = 1_600_000n;
const RESERVE = 10n; // transactions each account should be able to pay for
const TEST_GAS = parseEther("0.03"); // what deploying to a testnet leaves the solver and relayer with
const LARGEST_TIER = TIERS[TIERS.length - 1];

type Env = Record<string, string | undefined>;
export interface Check {
  level: "pass" | "warn" | "fail";
  name: string;
  detail: string;
}
export interface Services {
  zcash: (server: string, uivk: string) => Promise<{ address: string; chain: string; tip: number }>;
  price: () => Promise<bigint>;
}

const liveServices: Services = {
  zcash: async (server, uivk) => {
    if (!existsSync(LISTENER)) throw new Error("the Zcash listener is not built. Run: npm run build:listener");
    const { stdout } = await promisify(execFile)(LISTENER, ["check", "--server", server], {
      env: { ...process.env, SOLVER_UIVK: uivk }, timeout: 30_000,
    }).catch((error) => { throw new Error((error.stderr || error.message).trim().split("\n")[0]); });
    return JSON.parse(stdout);
  },
  price: () => agreePrice(),
};

/** Runs checks one by one. A check returns its detail, or throws to fail. */
function checklist() {
  const checks: Check[] = [];
  const add = (level: Check["level"], name: string, detail: string) => void checks.push({ level, name, detail });
  return {
    checks,
    add,
    async run(name: string, check: () => Promise<string>) {
      try {
        add("pass", name, await check());
      } catch (error) {
        add("fail", name, (error as Error).message);
      }
    },
    require(env: Env, names: string[]) {
      const missing = names.filter((name) => !env[name]);
      if (missing.length) add("fail", "Settings", `missing ${missing.join(", ")}. See .env.testnet.example`);
      return missing.length === 0;
    },
  };
}

async function openRpc(url: string) {
  const probe = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  }).then((r) => r.json()).catch(() => null);
  if (!probe?.result) return null;
  const chainId = BigInt(probe.result);
  return { chainId, provider: new JsonRpcProvider(url, chainId, { staticNetwork: true }) };
}

const VERIFY = new Interface(["function verify(bytes proof, bytes32[] publicInputs) view returns (bool)"]);

/** Asks the chain to run a verifier on our real sample proof, then on the same proof for a higher tier. */
async function checkVerifier(call: (data: string) => Promise<string>) {
  const { proof, publicInputs } = JSON.parse(readFileSync(join(ROOT, "contracts/test/fixtures/withdrawal.json"), "utf8"));
  const verify = async (inputs: string[]) => {
    try {
      return BigInt(await call(VERIFY.encodeFunctionData("verify", [proof, inputs]))) === 1n;
    } catch {
      return false;
    }
  };
  if (!(await verify(publicInputs))) throw new Error("the verifier rejects a valid proof. It was not built from circuits/src/main.nr");
  const wrongTier = publicInputs.with(3, "0x" + (2500).toString(16).padStart(64, "0"));
  if (await verify(wrongTier)) throw new Error("the verifier accepts a proof for the wrong tier");
  return "accepts our sample proof and rejects it for another tier";
}

async function checkGas(provider: Provider, address: string, gas: bigint, extra = 0n) {
  // Wallets reserve the maximum fee up front, which can be several times the current gas price.
  const { gasPrice, maxFeePerGas } = await provider.getFeeData();
  const price = [gasPrice ?? 0n, maxFeePerGas ?? 0n].reduce((a, b) => (a > b ? a : b));
  const needed = gas * price + extra;
  const balance = await provider.getBalance(address);
  const detail = `${address} has ${formatEther(balance)} BNB, needs ${formatEther(needed)}`;
  if (balance < needed) throw new Error(`${detail}. Faucet: ${BNB_FAUCET}`);
  return detail;
}

/** What each account is missing up to TEST_GAS. */
export async function topUps(provider: Provider, accounts: string[]) {
  const balances = await Promise.all(accounts.map((account) => provider.getBalance(account)));
  return accounts.map((to, i) => ({ to, value: TEST_GAS - balances[i] })).filter(({ value }) => value > 0n);
}

function reachable(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port), timeout: 3_000 });
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.on("connect", () => finish(true)).on("error", () => finish(false)).on("timeout", () => finish(false));
  });
}

export async function preflight(env: Env, services: Services = liveServices): Promise<Check[]> {
  const { checks, add, run, require } = checklist();
  const complete = require(env, [
    "RPC_URL", "CHAIN_ID", "POOL", "SOLVER_PRIVATE_KEY", "RELAYER_PRIVATE_KEY", "SOLVER_UIVK", "SOLVER_ZCASH_ADDRESS", "RELAYER_URL",
  ]);
  if (!complete) return checks;

  // Off-chain services
  await run("Zcash", async () => {
    const server = env.LIGHTWALLETD_URL ?? DEFAULT_LIGHTWALLETD;
    const { address, chain, tip } = await services.zcash(server, env.SOLVER_UIVK!);
    if (chain !== "test") throw new Error(`${server} serves "${chain}", need testnet`);
    if (address !== env.SOLVER_ZCASH_ADDRESS) {
      throw new Error("SOLVER_ZCASH_ADDRESS does not belong to SOLVER_UIVK, so payments would be lost");
    }
    return `${server} at block ${tip}, watching ${address.slice(0, 20)}…`;
  });
  await run("Price", async () => {
    const { pinnedPrice } = solverConfig([], env, BigInt(env.CHAIN_ID!));
    if (pinnedPrice) return `pinned at $${Number(pinnedPrice) / 1e6} per ZEC (demo mode)`;
    return `$${Number(await services.price()) / 1e6} per ZEC, exchanges agree`;
  });
  const socksUrl = env.SOCKS_URL ?? "socks5h://127.0.0.1:1080";
  const localRelayer = /^(localhost|127\.)/.test(new URL(env.RELAYER_URL!).hostname)
    && `Nym and Tor cannot reach a relayer at ${env.RELAYER_URL}`;
  if (mixnetRequired(process.argv, env)) {
    await run("Private route", async () => {
      const started = performance.now();
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
      await send(env.RPC_URL!, { socksUrl, timeoutMs: 30_000, body }).catch((error: Error) => {
        throw new Error(`strict mode, but ${socksUrl} does not work (${error.message})`);
      });
      if (localRelayer) throw new Error(`strict mode, but ${localRelayer}`);
      return `strict mode. BNB Chain answered through it in ${((performance.now() - started) / 1000).toFixed(1)} s`;
    });
  } else if (!(await reachable(socksUrl))) {
    add("warn", "Private route", `nothing is listening at ${socksUrl}. Withdrawals would go directly and show the relayer the user's IP`);
  } else if (localRelayer) add("warn", "Private route", `${socksUrl} is up, but ${localRelayer}`);
  else add("pass", "Private route", `${socksUrl} is up`);

  // BNB Chain
  const rpc = await openRpc(env.RPC_URL!);
  if (!rpc) {
    add("fail", "RPC", `no answer from ${env.RPC_URL}`);
    return checks;
  }
  const { provider, chainId } = rpc;
  try {
    if (String(chainId) !== env.CHAIN_ID) {
      add("fail", "RPC", `${env.RPC_URL} is chain ${chainId}, but CHAIN_ID is ${env.CHAIN_ID}`);
      return checks;
    }
    add("pass", "RPC", `chain ${chainId}`);
    const solver = computeAddress(env.SOLVER_PRIVATE_KEY!);
    const relayer = computeAddress(env.RELAYER_PRIVATE_KEY!);
    await run("Accounts", async () => {
      if (solver === relayer) throw new Error("use different keys for the solver and the relayer");
      if (env.RELAYER_ADDRESS && env.RELAYER_ADDRESS !== relayer) {
        throw new Error(`RELAYER_ADDRESS is not the address of RELAYER_PRIVATE_KEY (${relayer})`);
      }
      if (env.SOLVER_ADDRESS && env.SOLVER_ADDRESS !== solver) {
        throw new Error(`SOLVER_ADDRESS is not the address of SOLVER_PRIVATE_KEY (${solver})`);
      }
      return `solver ${solver}, relayer ${relayer}`;
    });
    await run("Solver gas", () => checkGas(provider, solver, ORDER_GAS * RESERVE));
    await run("Relayer gas", () => checkGas(provider, relayer, WITHDRAW_GAS * RESERVE, GAS_STIPEND * RESERVE));
    if ((await provider.getCode(env.POOL!)) === "0x") {
      add("fail", "Pool", `no contract at ${env.POOL}. Deploy first: npm run testnet:deploy`);
      return checks;
    }
    const pool = poolAt(env.POOL!, provider);
    await run("Verifier", async () => {
      const verifier: string = await pool.verifier();
      return checkVerifier((data) => provider.call({ to: verifier, data }));
    });
    const target = parseEther(env.SOLVER_BOND_USDT ?? "5500");
    const largestBond = (parseEther(String(LARGEST_TIER)) * 110n) / 100n; // tier plus the 10% penalty
    await run("Solver bond", async () => {
      if (target < largestBond) {
        throw new Error(`SOLVER_BOND_USDT must be at least ${formatEther(largestBond).replace(/\.0$/, "")} to accept a ${LARGEST_TIER} USDT order`);
      }
      return `${formatEther(await pool.bond(solver))} USDT posted, target ${formatEther(target)}`;
    });
    await run("Solver USDT", async () => {
      const usdt = new Contract(await pool.usdt(), [
        "function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)",
      ], provider);
      if ((await usdt.decimals()) !== 18n) throw new Error("the pool's token does not have 18 decimals");
      const bond: bigint = await pool.bond(solver);
      const needed = (target > bond ? target - bond : 0n) + parseEther(String(LARGEST_TIER));
      const balance: bigint = await usdt.balanceOf(solver);
      const detail = `has ${formatEther(balance)}, needs ${formatEther(needed)} for the bond and one ${LARGEST_TIER} USDT order`;
      if (balance < needed) throw new Error(`${detail}. The test token at ${usdt.target} has a public mint(address,uint256)`);
      return detail;
    });
  } finally {
    provider.destroy();
  }
  return checks;
}

/** Before deploying: is the RPC right, does this chain run our verifier, and can the deployer pay? */
export async function deployDryRun(env: Env): Promise<Check[]> {
  const { checks, add, run, require } = checklist();
  require(env, ["RPC_URL", "PRIVATE_KEY"]);
  if (!env.RPC_URL) return checks;
  const rpc = await openRpc(env.RPC_URL!);
  if (!rpc) {
    add("fail", "RPC", `no answer from ${env.RPC_URL}`);
    return checks;
  }
  const { provider, chainId } = rpc;
  if (env.CHAIN_ID && String(chainId) !== env.CHAIN_ID) add("fail", "RPC", `is chain ${chainId}, but CHAIN_ID is ${env.CHAIN_ID}`);
  else add("pass", "RPC", `chain ${chainId}`);
  await run("Verifier", () => {
    // The node runs the bytecode as if it were already deployed at an unused address.
    const { deployedBytecode } = JSON.parse(readFileSync(join(ROOT, "contracts/out/HonkVerifier.sol/HonkVerifier.json"), "utf8"));
    const to = "0x00000000000000000000000000000000000fe001";
    return checkVerifier((data) => provider.send("eth_call", [{ to, data }, "latest", { [to]: { code: deployedBytecode.object } }]));
  });
  const passedOn = !env.USDT && env.SOLVER_PRIVATE_KEY && env.RELAYER_PRIVATE_KEY
    ? (await topUps(provider, [env.SOLVER_PRIVATE_KEY, env.RELAYER_PRIVATE_KEY].map((key) => computeAddress(key)))).reduce((sum, { value }) => sum + value, 0n)
    : 0n;
  if (env.PRIVATE_KEY) await run("Deployer gas", () => checkGas(provider, computeAddress(env.PRIVATE_KEY!), DEPLOY_GAS, passedOn));
  provider.destroy();
  return checks;
}

/** Prints the result and returns the exit code: 1 if anything failed. */
export function report(checks: Check[]): number {
  const label = { pass: "ok  ", warn: "WARN", fail: "FAIL" };
  for (const { level, name, detail } of checks) console.log(`${label[level]} ${name}: ${detail}`);
  const failed = checks.filter((c) => c.level === "fail").length;
  console.log(failed ? `\nNot ready: ${failed} problem(s). No transaction was sent.` : "\nReady. No transaction was sent.");
  return failed ? 1 : 0;
}
