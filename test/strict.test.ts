// Strict mode (REQUIRE_MIXNET=true or --strict-nym): a dead proxy stops everything. Demo mode: it falls back.
// These tests run the user's real local server against a real SOCKS5 proxy and count who was contacted.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createTcp, type AddressInfo } from "node:net";
import { startSocksProxy } from "../scripts/socks-proxy.ts";
import { createClientServer, type ServerOptions } from "../client/server.ts";
import { mixnetRequired } from "../solver/config.ts";
import { agreePrice, exchanges } from "../solver/price.ts";

const DEAD = "socks5h://127.0.0.1:1";
const received: { solver: string[]; rpc: string[] } = { solver: [], rpc: [] };
const servers: Server[] = [];
let proxy: Awaited<ReturnType<typeof startSocksProxy>>;
let solverUrl: string;
let rpcUrl: string;

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}
const recorder = (log: string[], answer: object) => createHttp((req, res) => {
  log.push(req.url!);
  req.resume().on("end", () => res.end(JSON.stringify(answer)));
});
before(async () => {
  proxy = await startSocksProxy(0);
  solverUrl = await listen(recorder(received.solver, { txHash: "0xabc" }));
  rpcUrl = await listen(recorder(received.rpc, { jsonrpc: "2.0", id: 1, result: "0x61" }));
});
after(() => { proxy.close(); servers.forEach((s) => { s.closeAllConnections(); s.close(); }); });
beforeEach(() => { received.solver.length = 0; received.rpc.length = 0; proxy.destinations.length = 0; });

const app = (requireMixnet: boolean, socksUrl: string, options: Partial<ServerOptions> = {}) => listen(createClientServer({
  config: {
    chainId: 97, rpcUrl, explorerUrl: "https://testnet.bscscan.com", pool: "0x1", solver: "0x2", relayer: "0x3", relayerFeeBps: 100,
    zcashAddress: "utest1", confirmations: 1, routeName: "Nym", requireMixnet, fixedPrice: true, simulator: false,
  },
  relayerUrl: solverUrl, socksUrl, timeoutMs: 1_000, pinnedPrice: 600_000_000n, ...options,
}));
async function post(url: string, path: string, body: object) {
  const response = await fetch(url + path, { method: "POST", body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const RPC = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
const contacted = () => received.solver.length + received.rpc.length;

test("strict, proxy dead: reservation, withdrawal and chain reads all stop, and nobody is contacted", async () => {
  const url = await app(true, DEAD);
  for (const path of ["/api/reserve", "/api/withdraw"]) {
    // Even a page that asks for the fallback does not get it.
    const { status, body } = await post(url, path, { allowDirect: true, payload: {} });
    assert.equal(status, 400);
    assert.match(body.error, /^Nym is not working \(.*ECONNREFUSED.*\)\. Strict mode stopped here: nothing was sent directly\.$/);
  }
  const read = await post(url, "/api/rpc", RPC);
  assert.equal(read.status, 400);
  assert.match(read.body.error, /nothing was sent directly/);
  assert.equal(contacted(), 0);
});

test("strict, proxy silent: stops at the time limit without going direct", async () => {
  const blackHole = createTcp(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => blackHole.once("listening", r));
  const url = await app(true, `socks5h://127.0.0.1:${(blackHole.address() as AddressInfo).port}`, { timeoutMs: 300 });
  const { body } = await post(url, "/api/withdraw", { allowDirect: true, payload: {} });
  blackHole.close();
  assert.match(body.error, /no answer within 300 ms.*nothing was sent directly/);
  assert.equal(contacted(), 0);
});

test("strict, proxy up: solver and chain are reached through it, by name", async () => {
  const url = await app(true, proxy.url);
  assert.deepEqual((await post(url, "/api/withdraw", { payload: {} })).body, { txHash: "0xabc", route: "socks5" });
  assert.equal((await post(url, "/api/rpc", RPC)).body.result, "0x61");
  assert.equal(contacted(), 2);
  assert.deepEqual(proxy.destinations, [solverUrl, rpcUrl].map((u) => new URL(u).host));
});

test("demo mode, proxy dead: goes directly and says so, unless the user forbids it", async () => {
  const url = await app(false, DEAD);
  const allowed = await post(url, "/api/withdraw", { allowDirect: true, payload: {} });
  assert.equal(allowed.body.route, "direct");
  assert.match(allowed.body.fallbackReason, /ECONNREFUSED/);
  assert.equal(received.solver.length, 1);
  assert.equal((await post(url, "/api/withdraw", { allowDirect: false, payload: {} })).status, 400);
  assert.equal(received.solver.length, 1);
});

test("strict: the browser gets no outside address, and is told to refuse any connection except to this app", async () => {
  const strict = await fetch(`${await app(true, proxy.url)}/api/config`);
  const config = await strict.json();
  assert.equal(config.rpcUrl, "/api/rpc");
  assert.equal(config.explorerUrl, undefined, "a click on the explorer would connect directly");
  assert.ok(!JSON.stringify(config).includes(rpcUrl));
  assert.match(strict.headers.get("content-security-policy")!, /connect-src 'self'/);

  const demoUrl = await app(false, proxy.url);
  assert.equal((await (await fetch(`${demoUrl}/api/config`)).json()).rpcUrl, rpcUrl);
  assert.equal((await post(demoUrl, "/api/rpc", RPC)).status, 404);
});

test("strict: price lookups use the proxy too, and a dead one gives no price", async () => {
  const { status, body } = await (async () => {
    const response = await fetch(`${await app(true, DEAD, { pinnedPrice: undefined })}/api/quote`);
    return { status: response.status, body: await response.json() };
  })();
  assert.equal(status, 400);
  assert.match(body.error, /^Nym is not working \(.*ECONNREFUSED.*nothing was sent directly\.$/, "every price source must fail at the proxy");
  const asked: string[] = [];
  await assert.rejects(agreePrice(exchanges(async (url) => { asked.push(url); throw new Error("stop"); })));
  assert.equal(asked.length, exchanges(async () => 0).length, "no price source has a connection of its own");
});

test("the setting is explicit: a typo or a proxy that resolves names locally is refused", () => {
  assert.equal(mixnetRequired([], { REQUIRE_MIXNET: "true" }), true);
  assert.equal(mixnetRequired(["--strict-nym"], {}), true);
  assert.equal(mixnetRequired([], {}), false);
  assert.equal(mixnetRequired([], { REQUIRE_MIXNET: "false" }), false);
  assert.throws(() => mixnetRequired([], { REQUIRE_MIXNET: "ture" }), /REQUIRE_MIXNET must be true or false/);
  assert.throws(() => app(true, "socks5://127.0.0.1:1080"), /socks5h:/);
});
