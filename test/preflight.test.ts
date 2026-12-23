import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { JsonRpcProvider, NonceManager, parseEther, Wallet } from "ethers";
import { startSocksProxy } from "../scripts/socks-proxy.ts";
import { deployBridge } from "../scripts/deploy.ts";
import { DEPLOY_GAS, deployDryRun, preflight, type Check } from "../solver/preflight.ts";
import { startChain } from "./chain.ts";

const ZCASH = "utest1solver";
let chain: Awaited<ReturnType<typeof startChain>>;
let relayer: Wallet;
let env: Record<string, string>;
before(async () => {
  chain = await startChain();
  const account = await chain.account();
  relayer = new Wallet(account.privateKey, chain.provider);
  env = {
    RPC_URL: chain.rpcUrl, CHAIN_ID: "31337", POOL: chain.poolAddress, SOLVER_PRIVATE_KEY: chain.solver.privateKey,
    RELAYER_PRIVATE_KEY: relayer.privateKey, RELAYER_ADDRESS: relayer.address, RELAYER_URL: "http://127.0.0.1:1",
    SOLVER_UIVK: "uivktest1", SOLVER_ZCASH_ADDRESS: ZCASH, SOLVER_BOND_USDT: "5500", SOCKS_URL: "socks5h://127.0.0.1:1",
  };
});
after(() => chain.stop());

// The two network services are passed in; everything on BNB Chain runs against the real contracts.
const services = { zcash: async () => ({ address: ZCASH, chain: "test", tip: 5 }), price: async () => 600_000_000n };
const run = (changes: Record<string, string | undefined> = {}, s = services) => preflight({ ...env, ...changes }, s);
const failures = (checks: Check[]) => checks.filter((c) => c.level === "fail").map((c) => `${c.name}: ${c.detail}`).join("\n");

test("a complete setup has no failures and sends no transactions", async () => {
  const before = await chain.provider.getBlockNumber();
  const checks = await run();
  assert.equal(failures(checks), "");
  assert.ok(checks.some((c) => c.name === "Verifier" && c.level === "pass"));
  assert.equal(await chain.provider.getBlockNumber(), before);
});

test("lists every missing setting at once", async () => {
  const text = failures(await preflight({}, services));
  for (const name of ["RPC_URL", "CHAIN_ID", "POOL", "SOLVER_PRIVATE_KEY", "RELAYER_PRIVATE_KEY", "SOLVER_UIVK"]) {
    assert.match(text, new RegExp(name));
  }
});

test("an unreachable RPC, a wrong chain and an address without a pool each fail", async () => {
  assert.match(failures(await run({ RPC_URL: "http://127.0.0.1:1" })), /RPC.*no answer/i);
  assert.match(failures(await run({ CHAIN_ID: "97" })), /is chain 31337, but CHAIN_ID is 97/);
  assert.match(failures(await run({ POOL: Wallet.createRandom().address })), /no contract/i);
});

test("accounts without gas fail with the faucet link", async () => {
  const text = failures(await run({ RELAYER_PRIVATE_KEY: Wallet.createRandom().privateKey, RELAYER_ADDRESS: undefined }));
  assert.match(text, /Relayer gas.*testnet-faucet/);
});

test("a bond that cannot cover the largest order fails, and so does a solver that cannot pay for it", async () => {
  assert.match(failures(await run({ SOLVER_BOND_USDT: "549" })), /at least 550 /);
  assert.equal(failures(await run({ SOLVER_BOND_USDT: "550" })), "");
  assert.match(failures(await run({ SOLVER_BOND_USDT: "200000" })), /Solver USDT.*needs 190500/);
});

test("a shared solver and relayer key, or a relayer address that is not the key's, fail", async () => {
  assert.match(failures(await run({ RELAYER_PRIVATE_KEY: chain.solver.privateKey })), /different keys/);
  assert.match(failures(await run({ RELAYER_ADDRESS: chain.solver.address })), /RELAYER_ADDRESS is not/);
  assert.match(failures(await run({ SOLVER_ADDRESS: relayer.address })), /SOLVER_ADDRESS is not/);
});

test("telling users to pay an address the solver cannot see fails", async () => {
  assert.match(failures(await run({ SOLVER_ZCASH_ADDRESS: "utest1other" })), /payments would be lost/);
});

test("Zcash mainnet, a dead Zcash server and missing prices fail", async () => {
  const down = async () => { throw new Error("offline"); };
  assert.match(failures(await run({}, { ...services, zcash: async () => ({ address: ZCASH, chain: "main", tip: 5 }) })), /need testnet/);
  assert.match(failures(await run({}, { ...services, zcash: down })), /Zcash.*offline/);
  assert.match(failures(await run({}, { ...services, price: down })), /Price.*offline/);
});

test("a dead SOCKS5 proxy is a warning, because withdrawals still work directly", async () => {
  const check = (await run()).find((c) => c.name === "Private route")!;
  assert.equal(check.level, "warn");
});

test("in strict mode a dead proxy, or a relayer that Nym cannot reach, is a failure", async () => {
  assert.match(failures(await run({ REQUIRE_MIXNET: "true" })), /Private route: .*ECONNREFUSED/);
  const proxy = await startSocksProxy(0);
  const strict = { REQUIRE_MIXNET: "true", SOCKS_URL: proxy.url };
  assert.match(failures(await run(strict)), /Private route: .*cannot reach a relayer at http:\/\/127/);
  const checks = await run({ ...strict, RELAYER_URL: "http://203.0.113.5:8787" });
  assert.equal(failures(checks), "");
  assert.match(checks.find((c) => c.name === "Private route")!.detail, /BNB Chain answered through it/);
  proxy.close();
});

test("one funded account is enough: deploying also funds the solver and relayer and mints test USDT", async () => {
  const [deployer, solver, relayer] = [await chain.account(), Wallet.createRandom(), Wallet.createRandom()];
  const env = { RPC_URL: chain.rpcUrl, PRIVATE_KEY: deployer.privateKey, SOLVER_PRIVATE_KEY: solver.privateKey, RELAYER_PRIVATE_KEY: relayer.privateKey };
  const setBalance = (wei: bigint) => chain.provider.send("anvil_setBalance", [deployer.address, "0x" + wei.toString(16)]);
  await setBalance(parseEther("0.06"));
  assert.match(failures(await deployDryRun(env)), /Deployer gas/, "the check includes what it passes on");
  await setBalance(parseEther("1"));
  assert.equal(failures(await deployDryRun(env)), "");
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/deploy.ts"], { env: { ...process.env, ...env } });
  const { pool, usdt, poolTx } = JSON.parse(stdout);
  assert.equal((await chain.provider.getTransactionReceipt(poolTx))!.contractAddress, pool);
  for (const { address } of [solver, relayer]) assert.equal(await chain.provider.getBalance(address), parseEther("0.03"));
  const checks = await run({ ...env, POOL: pool, RELAYER_ADDRESS: undefined });
  assert.equal(failures(checks), "", `solver holds enough of ${usdt}`);
});

test("a pool whose verifier is not built from our circuit fails", async () => {
  const verifier = await chain.pool.verifier();
  const code = await chain.provider.getCode(verifier);
  await chain.provider.send("anvil_setCode", [verifier, "0x60006000f3"]);
  assert.match(failures(await run()), /Verifier/);
  await chain.provider.send("anvil_setCode", [verifier, code]);
});

test("deploy dry run: passes when funded, fails without a key or without gas", async () => {
  const dryRun = (changes = {}) => deployDryRun({ RPC_URL: chain.rpcUrl, PRIVATE_KEY: relayer.privateKey, ...changes });
  assert.equal(failures(await dryRun()), "");
  const keyless = await dryRun({ PRIVATE_KEY: undefined });
  assert.match(failures(keyless), /PRIVATE_KEY/);
  assert.ok(keyless.some((c) => c.name === "Verifier" && c.level === "pass"), "the verifier check needs no key");
  assert.match(failures(await dryRun({ PRIVATE_KEY: Wallet.createRandom().privateKey })), /testnet-faucet/);
});

test("the gas check asks for what the wallet will reserve, so Ready means the deployment goes through", async () => {
  const { gasPrice, maxFeePerGas } = await chain.provider.getFeeData();
  const reserved = maxFeePerGas! > gasPrice! ? maxFeePerGas! : gasPrice!;
  const account = await chain.account();
  const dryRun = async (balance: bigint) => {
    await chain.provider.send("anvil_setBalance", [account.address, "0x" + balance.toString(16)]);
    return failures(await deployDryRun({ RPC_URL: chain.rpcUrl, PRIVATE_KEY: account.privateKey }));
  };
  assert.match(await dryRun((DEPLOY_GAS * reserved * 9n) / 10n), /Deployer gas/);
  assert.equal(await dryRun((DEPLOY_GAS * reserved * 11n) / 10n), "");
  await deployBridge(new NonceManager(account));
});

test("the deployment gas budget covers a real deployment", async () => {
  const provider: JsonRpcProvider = chain.provider;
  let used = 0n;
  for (let n = 1; n <= 4; n++) used += (await provider.getBlock(n))!.gasUsed; // the four contract creations
  assert.ok(used < DEPLOY_GAS && used * 2n > DEPLOY_GAS, `used ${used}, budget ${DEPLOY_GAS}`);
});
