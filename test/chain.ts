// A real local chain with the real contracts, for tests.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, parseEther, type HDNodeWallet, Wallet } from "ethers";
import { deployBridge } from "../scripts/deploy.ts";
import { poolAt } from "../shared/pool.ts";

const ANVIL = join(import.meta.dirname, "../node_modules/@foundry-rs/anvil/bin.mjs");
export const usd = (n: number) => parseEther(String(n));

export async function startChain(options: { reserveWindow?: number; respondWindow?: number } = {}) {
  const anvil = spawn(process.execPath, [ANVIL, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<string>((resolve, reject) => {
    let log = "";
    anvil.stdout.on("data", (chunk) => {
      log += chunk;
      const m = /Listening on 127\.0\.0\.1:(\d+)/.exec(log);
      if (m) resolve(m[1]);
    });
    anvil.on("exit", (code) => reject(new Error(`anvil exited with ${code}`)));
  });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const provider = new JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1, pollingInterval: 50 });
  const account = async (): Promise<HDNodeWallet> => {
    const wallet = Wallet.createRandom(provider);
    await provider.send("anvil_setBalance", [wallet.address, "0x3635c9adc5dea00000"]);
    return wallet;
  };
  const deployer = new NonceManager(await account());
  const { pool: poolAddress, usdt: usdtAddress } = await deployBridge(deployer, options);
  const usdt = new Contract(
    usdtAddress,
    ["function mint(address,uint256)", "function approve(address,uint256)", "function balanceOf(address) view returns (uint256)"],
    deployer,
  );
  const solver = await account();
  await (await usdt.mint(solver.address, usd(100_000))).wait();
  await (await (usdt.connect(solver) as Contract).approve(poolAddress, 2n ** 256n - 1n)).wait();
  await (await poolAt(poolAddress, solver).postBond(usd(10_000))).wait();
  return {
    rpcUrl, provider, poolAddress, usdt, solver, account,
    pool: poolAt(poolAddress, solver),
    warp: async (seconds: number) => {
      await provider.send("evm_increaseTime", [seconds]);
      await provider.send("evm_mine", []);
    },
    stop: () => {
      provider.destroy();
      anvil.removeAllListeners("exit");
      anvil.kill();
    },
  };
}
