// Creates .env.testnet with fresh throwaway keys: npm run testnet:init
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Wallet } from "ethers";
import { LISTENER } from "../solver/preflight.ts";

const ROOT = join(import.meta.dirname, "..");
const target = process.argv[2] ?? join(ROOT, ".env.testnet");
if (existsSync(target)) throw new Error(`${target} already exists. It may hold keys with money, so it was left alone.`);
if (!existsSync(LISTENER)) throw new Error("Build the Zcash listener first: npm run build:listener");

const zcash = JSON.parse(execFileSync(LISTENER, ["keygen"], { encoding: "utf8" }));
const [deployer, solver, relayer] = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
const values: Record<string, string> = {
  PRIVATE_KEY: deployer.privateKey, SOLVER_PRIVATE_KEY: solver.privateKey, RELAYER_PRIVATE_KEY: relayer.privateKey,
  SOLVER_ADDRESS: solver.address, RELAYER_ADDRESS: relayer.address,
  SOLVER_UIVK: zcash.uivk, SOLVER_ZCASH_ADDRESS: zcash.address, SOLVER_ZCASH_SEED: zcash.spendingSeed,
};
let text = readFileSync(join(ROOT, ".env.testnet.example"), "utf8");
for (const [name, value] of Object.entries(values)) {
  const line = new RegExp(`^${name}=$`, "m");
  if (!line.test(text)) throw new Error(`.env.testnet.example has no empty ${name}.`);
  text = text.replace(line, `${name}=${value}`);
}
writeFileSync(target, text, { mode: 0o600, flag: "wx" });
console.log(`Wrote ${target}. It holds private keys: test money only, never commit it.

Send 0.1 tBNB to the deployer. Deploying passes some on to the solver and the relayer.
  ${deployer.address}

Next: npm run testnet:deploy:check`);
