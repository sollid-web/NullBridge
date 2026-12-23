import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createTcp, type AddressInfo } from "node:net";
import { startSocksProxy } from "../scripts/socks-proxy.ts";
import { submit, type Transport } from "../client/submit.ts";

const payload = { nullifierHash: "0x1" };
const submitWithdrawal = (transport: Transport, body: object) => submit<{ txHash: string }>(transport, "/withdraw", body);
let relayer: Server;
let relayerUrl: string;
let received: unknown[] = [];
let reply = { status: 200, body: { txHash: "0xabc" } as object };
let proxy: Awaited<ReturnType<typeof startSocksProxy>>;

before(async () => {
  relayer = createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      received.push(JSON.parse(body));
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => relayer.listen(0, "127.0.0.1", r));
  relayerUrl = `http://localhost:${(relayer.address() as AddressInfo).port}`;
  proxy = await startSocksProxy(0);
});
after(() => { relayer.closeAllConnections(); relayer.close(); proxy.close(); });
beforeEach(() => { received = []; proxy.destinations.length = 0; reply = { status: 200, body: { txHash: "0xabc" } }; });

const base = () => ({ relayerUrl, socksUrl: proxy.url, timeoutMs: 2_000, allowDirect: true });

test("goes through the SOCKS5 proxy, which also resolves the relayer's name", async () => {
  const result = await submitWithdrawal(base(), payload);
  assert.deepEqual(result, { txHash: "0xabc", route: "socks5" });
  assert.deepEqual(received, [payload]);
  assert.match(proxy.destinations[0], /^localhost:/, "a local DNS lookup would leak the relayer's name");
});

test("falls back to a direct request when the proxy is down, and says why", async () => {
  const result = await submitWithdrawal({ ...base(), socksUrl: "socks5h://127.0.0.1:1" }, payload);
  assert.equal(result.route, "direct");
  assert.match(result.fallbackReason!, /ECONNREFUSED/);
  assert.deepEqual(received, [payload]);
});

test("falls back at the timeout when the proxy accepts but never answers", async () => {
  const blackHole = createTcp(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => blackHole.once("listening", r));
  const started = performance.now();
  const result = await submitWithdrawal(
    { ...base(), socksUrl: `socks5h://127.0.0.1:${(blackHole.address() as AddressInfo).port}`, timeoutMs: 400 }, payload);
  const elapsed = performance.now() - started;
  blackHole.close();
  assert.equal(result.route, "direct");
  assert.match(result.fallbackReason!, /no answer within 400 ms/);
  assert.ok(elapsed >= 390 && elapsed < 1_500, `took ${elapsed} ms`);
});

test("never sends directly when the user has not allowed it", async () => {
  await assert.rejects(
    submitWithdrawal({ ...base(), socksUrl: "socks5h://127.0.0.1:1", allowDirect: false }, payload),
    /private route is not working.*Nothing was sent directly/);
  assert.deepEqual(received, []);
});

test("a relayer's refusal is final: it is not retried over the direct route", async () => {
  reply = { status: 400, body: { error: "This note was already withdrawn." } };
  await assert.rejects(submitWithdrawal(base(), payload), /already withdrawn/);
  assert.equal(received.length, 1);
});

test("when no route reaches the solver, the message says that and not just a network code", async () => {
  await assert.rejects(
    submitWithdrawal({ ...base(), relayerUrl: "http://127.0.0.1:1", socksUrl: "socks5h://127.0.0.1:1" }, payload),
    /The solver can't be reached \(.*ECONNREFUSED.*\)\. Try again later\./);
});
