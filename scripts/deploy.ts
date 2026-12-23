// Deploys the bridge contracts. As a command:
//   RPC_URL=... PRIVATE_KEY=0x... [USDT=0x...] node scripts/deploy.ts [--dry-run]
// --dry-run checks everything and sends nothing.
// Without USDT set, it deploys a mintable MockUSDT (testnets only). If SOLVER_PRIVATE_KEY and
// RELAYER_PRIVATE_KEY are set too, it then gives both accounts gas and the solver test USDT, so only the
// deployer needs a faucet.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeAddress, Contract, ContractFactory, JsonRpcProvider, NonceManager, parseEther, Wallet, type Signer } from "ethers";
import { deployDryRun, report, topUps } from "../solver/preflight.ts";

const OUT = join(import.meta.dirname, "../contracts/out");

async function deploy(signer: Signer, name: string, args: unknown[] = [], libraries: Record<string, string> = {}) {
  const { abi, bytecode } = JSON.parse(readFileSync(join(OUT, `${name}.sol/${name}.json`), "utf8"));
  let code: string = bytecode.object;
  for (const file of Object.values<Record<string, { start: number; length: number }[]>>(bytecode.linkReferences)) {
    for (const [library, places] of Object.entries(file)) {
      for (const { start, length } of places) {
        const at = 2 + start * 2;
        code = code.slice(0, at) + libraries[library].slice(2).toLowerCase() + code.slice(at + length * 2);
      }
    }
  }
  const contract = await new ContractFactory(abi, code, signer).deploy(...args);
  await contract.waitForDeployment();
  return { address: await contract.getAddress(), txHash: contract.deploymentTransaction()!.hash };
}

export interface Deployment {
  pool: string;
  usdt: string;
  poolTx: string;
}

export async function deployBridge(
  signer: Signer,
  options: { usdt?: string; reserveWindow?: number; respondWindow?: number } = {},
): Promise<Deployment> {
  const { reserveWindow = 7200, respondWindow = 3600 } = options;
  const usdt = options.usdt ?? (await deploy(signer, "MockUSDT")).address;
  const { address: PoseidonT3 } = await deploy(signer, "PoseidonT3");
  const { address: verifier } = await deploy(signer, "HonkVerifier");
  const pool = await deploy(signer, "ZecShieldedPool", [verifier, usdt, reserveWindow, respondWindow], { PoseidonT3 });
  return { pool: pool.address, usdt, poolTx: pool.txHash };
}

/** Testnet only: everything the solver and relayer need, paid by the deployer. */
async function fundTestAccounts(signer: Signer, usdt: string, solver: string, relayer: string) {
  for (const { to, value } of await topUps(signer.provider!, [solver, relayer])) {
    await (await signer.sendTransaction({ to, value })).wait();
  }
  const token = new Contract(usdt, ["function mint(address,uint256)"], signer);
  await (await token.mint(solver, parseEther("50000"))).wait();
}

if (import.meta.main) {
  if (process.argv.includes("--dry-run")) {
    process.exit(report(await deployDryRun(process.env)));
  }
  const { RPC_URL, PRIVATE_KEY, USDT, SOLVER_PRIVATE_KEY, RELAYER_PRIVATE_KEY } = process.env;
  if (!RPC_URL || !PRIVATE_KEY) throw new Error("Set RPC_URL and PRIVATE_KEY.");
  const provider = new JsonRpcProvider(RPC_URL);
  const { chainId } = await provider.getNetwork();
  if (process.env.CHAIN_ID && String(chainId) !== process.env.CHAIN_ID) {
    throw new Error(`RPC_URL is chain ${chainId}, but CHAIN_ID is ${process.env.CHAIN_ID}.`);
  }
  if (chainId === 56n && !USDT) throw new Error("Set USDT: MockUSDT must never be used on BNB Chain mainnet.");
  const signer = new NonceManager(new Wallet(PRIVATE_KEY, provider));
  const deployment = await deployBridge(signer, { usdt: USDT });
  console.log(JSON.stringify({ chainId: Number(chainId), ...deployment }, null, 2));
  if (!USDT && SOLVER_PRIVATE_KEY && RELAYER_PRIVATE_KEY) {
    await fundTestAccounts(signer, deployment.usdt, computeAddress(SOLVER_PRIVATE_KEY), computeAddress(RELAYER_PRIVATE_KEY));
    console.error("Gave the solver and relayer gas, and the solver 50,000 test USDT.");
  }
  console.error(`Now set POOL=${deployment.pool} in .env.testnet`);
  provider.destroy();
}
