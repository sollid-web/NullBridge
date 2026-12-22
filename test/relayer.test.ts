// The whole BNB side with nothing faked: Zcash payment handler, real proof, SOCKS5, relayer, chain.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Wallet } from "ethers";
import { claimHashOf, commitmentOf, createNote, encodeMemo, payoutHashOf } from "../shared/note.ts";
import { fetchLeaves, GAS_STIPEND } from "../shared/pool.ts";
import { proveWithdrawal } from "../shared/prove.ts";
import { quoteZatoshis } from "../shared/quote.ts";
import { createSolver } from "../solver/orders.ts";
import { createRelayer } from "../solver/relayer.ts";
import { submit, type Transport } from "../client/submit.ts";
import { startSocksProxy } from "../scripts/socks-proxy.ts";
import { startChain, usd } from "./chain.ts";

const circuit = JSON.parse(readFileSync(new URL("../shared/circuit.json", import.meta.url), "utf8"));
const CHAIN_ID = 31337n;
const FEE = usd(1);
const submitWithdrawal = (transport: Transport, payload: object) => submit<{ txHash: string }>(transport, "/withdraw", payload);

let chain: Awaited<ReturnType<typeof startChain>>;
let relayerWallet: Awaited<ReturnType<Awaited<ReturnType<typeof startChain>>["account"]>>;
let relayer: Server;
let solver: ReturnType<typeof createSolver>;
let relayerUrl: string;
let proxy: Awaited<ReturnType<typeof startSocksProxy>>;

before(async () => {
  chain = await startChain();
  relayerWallet = await chain.account();
  solver = createSolver({
    pool: chain.pool, address: chain.solver.address, txRefKey: "k", zecPrice: async () => 600_000_000n, seesZcash: () => true,
  });
  relayer = createRelayer({
    pool: chain.pool.connect(relayerWallet) as never, address: relayerWallet.address, minFeeBps: 100n, reserve: solver.reserve,
  });
  await new Promise<void>((r) => relayer.listen(0, "127.0.0.1", r));
  relayerUrl = `http://127.0.0.1:${(relayer.address() as AddressInfo).port}`;
  proxy = await startSocksProxy(0);
});
after(() => { relayer.closeAllConnections(); relayer.close(); proxy.close(); chain.stop(); });

async function fundedWithdrawal(fee = FEE, relayerAddress = relayerWallet.address, gasStipend = GAS_STIPEND) {
  const note = createNote(100);
  const recipient = Wallet.createRandom().address; // brand new and empty
  await submit(transport(), "/reserve", { commitment: `${commitmentOf(note)}`, tier: 100, claimHash: claimHashOf(note) });
  const outcome = await solver.handlePayment({
    txid: randomBytes(32).toString("hex"), output: "ironwood:0", zatoshis: quoteZatoshis(100, 600_000_000n),
    memo: encodeMemo(commitmentOf(note)),
  });
  assert.equal(outcome.status, "funded");
  const proof = await proveWithdrawal(circuit, {
    note, leaves: await fetchLeaves(chain.pool), chainId: CHAIN_ID,
    payoutHash: payoutHashOf(CHAIN_ID, chain.poolAddress, recipient, relayerAddress, fee, gasStipend),
  });
  return {
    recipient,
    payload: {
      proof: proof.proof, root: `${proof.root}`, nullifierHash: `${proof.nullifierHash}`, tier: 100, recipient,
      relayer: relayerAddress, fee: `${fee}`, gasStipend: `${gasStipend}`,
    },
  };
}
const transport = () => ({ relayerUrl, socksUrl: proxy.url, timeoutMs: 15_000, allowDirect: false });

test("reservation, Zcash payment, then USDT and gas in a fresh wallet, all over SOCKS5", async () => {
  const { recipient, payload } = await fundedWithdrawal();
  const result = await submitWithdrawal(transport(), payload);
  assert.equal(result.route, "socks5");
  assert.equal(await chain.usdt.balanceOf(recipient), usd(99));
  assert.equal(await chain.usdt.balanceOf(relayerWallet.address), FEE);
  assert.equal(await chain.provider.getBalance(recipient), GAS_STIPEND);

  const again = await submitWithdrawal(transport(), payload);
  assert.equal(again.txHash, result.txHash, "a retry gets the same transaction, not a second one");
  assert.equal(await chain.usdt.balanceOf(recipient), usd(99));
  assert.equal(await chain.provider.getBalance(recipient), GAS_STIPEND);
});

test("a relayer that restarted reports an already withdrawn note", async () => {
  const { payload } = await fundedWithdrawal();
  await submitWithdrawal(transport(), payload);
  const restarted = createRelayer({ pool: chain.pool.connect(relayerWallet) as never, address: relayerWallet.address, minFeeBps: 100n, reserve: solver.reserve });
  await new Promise<void>((r) => restarted.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(restarted.address() as AddressInfo).port}`;
  await assert.rejects(submitWithdrawal({ ...transport(), relayerUrl: url }, payload), /already withdrawn/i);
  restarted.closeAllConnections();
  restarted.close();
});

test("a spent note sent to a different wallet is refused, not answered with the old transaction", async () => {
  const { payload } = await fundedWithdrawal();
  await submitWithdrawal(transport(), payload);
  await assert.rejects(
    submitWithdrawal(transport(), { ...payload, recipient: Wallet.createRandom().address }), /already withdrawn/i);
});

test("a tampered recipient is refused without spending gas", async () => {
  const { payload } = await fundedWithdrawal();
  const nonce = await chain.provider.getTransactionCount(relayerWallet.address);
  await assert.rejects(
    submitWithdrawal(transport(), { ...payload, recipient: Wallet.createRandom().address }), /proof is not valid/i);
  assert.equal(await chain.provider.getTransactionCount(relayerWallet.address), nonce);
});

test("refuses jobs that do not pay this relayer enough", async () => {
  const cheap = await fundedWithdrawal(usd(0.5));
  await assert.rejects(submitWithdrawal(transport(), cheap.payload), /fee is too low/i);
  const other = await fundedWithdrawal(FEE, Wallet.createRandom().address);
  await assert.rejects(submitWithdrawal(transport(), other.payload), /different relayer/i);
});

test("the relayer pays one fixed stipend, so nobody can drain its BNB or stand out by their amount", async () => {
  const greedy = await fundedWithdrawal(FEE, relayerWallet.address, 10n ** 18n);
  await assert.rejects(submitWithdrawal(transport(), greedy.payload), /gas stipend/i);
});

test("malformed requests get a plain error", async () => {
  await assert.rejects(submit(transport(), "/reserve", { commitment: "1", tier: 2500, claimHash: "0x" + "11".repeat(32) }), /malformed/i);
  await assert.rejects(submit(transport(), "/reserve", { commitment: "x" }), /malformed/i);
  await assert.rejects(submitWithdrawal(transport(), { hello: 1 }), /malformed/i);
});
