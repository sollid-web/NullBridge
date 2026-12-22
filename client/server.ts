// Runs on the user's own machine. Serves the app and sends the withdrawal through SOCKS5, which a
// browser cannot do by itself. It never sees the note: proofs are made in the browser.
import { createReadStream, existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { extname, join, normalize } from "node:path";
import { quoteZatoshis } from "../shared/quote.ts";
import { agreePrice } from "../solver/price.ts";
import { TIERS } from "../shared/note.ts";
import { submit } from "./submit.ts";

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
  const { config, relayerUrl, socksUrl, timeoutMs, simulatorUrl, pinnedPrice } = options;

  async function api(req: IncomingMessage, path: string): Promise<object | null> {
    if (req.method === "GET" && path === "/api/config") return config;
    if (req.method === "GET" && path === "/api/quote") {
      const price = pinnedPrice ?? (await agreePrice());
      return Object.fromEntries(TIERS.map((tier) => [tier, `${quoteZatoshis(tier, price)}`]));
    }
    if (req.method === "POST" && (path === "/api/reserve" || path === "/api/withdraw")) {
      const { allowDirect, payload } = await readJson(req);
      const target = path === "/api/reserve" ? "/reserve" : "/withdraw";
      return submit({ relayerUrl, socksUrl, timeoutMs, allowDirect: allowDirect === true }, target, payload);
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
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
}
