// Runs on the user's own machine. Serves the app and sends the withdrawal through SOCKS5, which a
// browser cannot do by itself. It never sees the note: proofs are made in the browser.
//
// Strict mode (config.requireMixnet): chain reads and price lookups go through the proxy as well, a dead
// proxy stops everything, and a content security policy makes the browser refuse other connections.
import { createReadStream, existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { extname, join, normalize } from "node:path";
import { quoteZatoshis } from "../shared/quote.ts";
import { agreePrice, exchanges } from "../solver/price.ts";
import { TIERS } from "../shared/note.ts";
import { sendStrict, submit } from "./submit.ts";

const DIST = join(import.meta.dirname, "../web/dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".wasm": "application/wasm", ".woff2": "font/woff2", ".json": "application/json", ".gz": "application/gzip",
};

/** Public settings, sent to the browser as they are. */
export interface ClientConfig {
  chainId: number;
  rpcUrl: string;
  explorerUrl?: string;
  pool: string;
  solver: string; // whose bond must be locked before the user pays
  relayer: string;
  relayerFeeBps: number;
  zcashAddress: string;
  confirmations: number;
  requireMixnet: boolean; // strict mode: through the proxy or not at all
  routeName: string; // what the SOCKS5 proxy is, for example "Nym" or "Tor"
  fixedPrice: boolean; // the ZEC price is made up; demo mode only
  simulator: boolean; // offers a simulated Zcash payment; local demo only
}

export interface ServerOptions {
  config: ClientConfig;
  relayerUrl: string;
  socksUrl: string;
  timeoutMs: number;
  simulatorUrl?: string; // local demo only
  pinnedPrice?: bigint; // demo mode only
}

async function readJson(req: IncomingMessage) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body);
}

export function createClientServer(options: ServerOptions) {
  const { relayerUrl, socksUrl, timeoutMs, simulatorUrl, pinnedPrice } = options;
  const strict = options.config.requireMixnet;
  // socks5:// would look names up on this machine, which tells the local network where we connect.
  if (strict && !socksUrl.startsWith("socks5h://")) throw new Error(`Strict mode needs a socks5h:// proxy, not ${socksUrl}.`);
  const route = { socksUrl, timeoutMs, routeName: options.config.routeName };
  async function price(): Promise<bigint> {
    if (!strict) return agreePrice();
    let stopped: Error | undefined;
    const get = (url: string) => sendStrict(url, route).catch((error) => { stopped = error; throw error; });
    return agreePrice(exchanges(get)).catch((error) => { throw stopped ?? error; });
  }
  // Opening the block explorer would be a direct connection, so strict mode shows plain hashes.
  const config: ClientConfig = strict ? { ...options.config, rpcUrl: "/api/rpc", explorerUrl: undefined } : options.config;

  async function api(req: IncomingMessage, path: string): Promise<object | null> {
    if (req.method === "GET" && path === "/api/config") return config;
    if (req.method === "GET" && path === "/api/quote") {
      const zecPrice = pinnedPrice ?? (await price());
      return Object.fromEntries(TIERS.map((tier) => [tier, `${quoteZatoshis(tier, zecPrice)}`]));
    }
    if (req.method === "POST" && (path === "/api/reserve" || path === "/api/withdraw")) {
      const { allowDirect, payload } = await readJson(req);
      const target = path === "/api/reserve" ? "/reserve" : "/withdraw";
      if (strict) return { ...(await sendStrict(new URL(target, relayerUrl), route, JSON.stringify(payload))), route: "socks5" };
      return submit({ relayerUrl, socksUrl, timeoutMs, allowDirect: allowDirect === true }, target, payload);
    }
    if (req.method === "POST" && path === "/api/rpc" && strict) {
      return sendStrict(options.config.rpcUrl, route, JSON.stringify(await readJson(req)));
    }
    if (req.method === "POST" && path === "/api/simulate-payment" && simulatorUrl) {
      const response = await fetch(simulatorUrl, { method: "POST", body: JSON.stringify(await readJson(req)) });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error);
      return answer;
    }
    return null;
  }

  return createServer(async (req, res) => {
    // Cross-origin isolation gives the prover threads.
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (strict) {
      res.setHeader("Content-Security-Policy", "connect-src 'self' data: blob:; img-src 'self' data:; font-src 'self' data:; frame-src 'none'; form-action 'self'");
      res.setHeader("X-DNS-Prefetch-Control", "off");
    }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/api/")) {
      const send = (status: number, body: object) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      try {
        const answer = await api(req, path);
        return answer ? send(200, answer) : send(404, { error: "Not found." });
      } catch (error) {
        return send(400, { error: (error as Error).message });
      }
    }
    const file = join(DIST, normalize(path === "/" ? "/index.html" : path));
    if (!file.startsWith(DIST) || !existsSync(file)) return res.writeHead(404).end("Not found");
    // The prover asks for the first part of its setup file.
    const end = /^bytes=0-(\d+)$/.exec(req.headers.range ?? "")?.[1];
    res.writeHead(end ? 206 : 200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file, end ? { end: Number(end) } : {}).pipe(res);
  });
}
