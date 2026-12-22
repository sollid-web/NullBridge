// Deploys the bridge contracts. As a command:
//   RPC_URL=... PRIVATE_KEY=0x... [USDT=0x...] node scripts/deploy.ts [--dry-run]
// --dry-run checks everything and sends nothing.
// Without USDT set, it deploys a mintable MockUSDT (testnets only).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ContractFactory, JsonRpcProvider, NonceManager, Wallet, type Signer } from "ethers";
import { deployDryRun, report } from "../solver/preflight.ts";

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
  return contract.getAddress();
}

export interface Deployment {
  pool: string;
  usdt: string;
}

export async function deployBridge(
  signer: Signer,
  options: { usdt?: string; reserveWindow?: number; respondWindow?: number } = {},
): Promise<Deployment> {
  const { reserveWindow = 7200, respondWindow = 3600 } = options;
  const usdt = options.usdt ?? (await deploy(signer, "MockUSDT"));
  const PoseidonT3 = await deploy(signer, "PoseidonT3");
  const verifier = await deploy(signer, "HonkVerifier");
  const pool = await deploy(signer, "ZecShieldedPool", [verifier, usdt, reserveWindow, respondWindow], { PoseidonT3 });
  return { pool, usdt };
}

if (import.meta.main) {
  if (process.argv.includes("--dry-run")) {
    process.exit(report(await deployDryRun(process.env)));
  }
  const { RPC_URL, PRIVATE_KEY, USDT } = process.env;
  if (!RPC_URL || !PRIVATE_KEY) throw new Error("Set RPC_URL and PRIVATE_KEY.");
  const provider = new JsonRpcProvider(RPC_URL);
  const { chainId } = await provider.getNetwork();
  if (process.env.CHAIN_ID && String(chainId) !== process.env.CHAIN_ID) {
    throw new Error(`RPC_URL is chain ${chainId}, but CHAIN_ID is ${process.env.CHAIN_ID}.`);
  }
  if (chainId === 56n && !USDT) throw new Error("Set USDT: MockUSDT must never be used on BNB Chain mainnet.");
  const deployment = await deployBridge(new NonceManager(new Wallet(PRIVATE_KEY, provider)), { usdt: USDT });
  console.log(JSON.stringify({ chainId: Number(chainId), ...deployment }, null, 2));
  provider.destroy();
}
