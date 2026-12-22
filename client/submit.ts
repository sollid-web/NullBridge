// Split transport. Chain reads go over plain HTTPS and reveal nothing about the note. The withdrawal
// itself goes to the relayer through a SOCKS5 proxy (nym-socks5-client on port 1080, or Tor on 9050),
// so the relayer does not learn the user's IP address.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { SocksProxyAgent } from "socks-proxy-agent";

export interface Transport {
  relayerUrl: string;
  socksUrl: string; // use socks5h:// so the proxy, not this machine, resolves the relayer's name
  timeoutMs: number; // hard limit for each route
  allowDirect: boolean; // whether to fall back to a direct request, which shows the relayer the user's IP
}

export interface Submission {
  txHash: string;
  route: "socks5" | "direct";
  fallbackReason?: string;
}

/** The relayer answered and said no. Another route would get the same answer. */
class Refused extends Error {}

function post(url: URL, body: string, timeoutMs: number, agent?: SocksProxyAgent): Promise<string> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(body) };
    const req = send(url, { method: "POST", agent, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk)).on("error", reject).on("end", () => {
        clearTimeout(timer);
        try {
          const answer = JSON.parse(text);
          if (res.statusCode === 200) resolve(answer.txHash);
          else reject(new Refused(answer.error));
        } catch {
          reject(new Error(`relayer answered ${res.statusCode} without JSON`));
        }
      });
    });
    // Reject here rather than through req: while the proxy is connecting, req reports nothing.
    const timer = setTimeout(() => {
      reject(new Error(`no answer within ${timeoutMs} ms`));
      req.destroy();
    }, timeoutMs);
    req.on("error", (error) => { clearTimeout(timer); reject(error); });
    req.end(body);
  });
}

/**
 * Sending twice is safe if the first request got through but its answer did not: the relayer
 * returns the same transaction for the same nullifier.
 */
export async function submitWithdrawal(transport: Transport, payload: object): Promise<Submission> {
  const { relayerUrl, socksUrl, timeoutMs, allowDirect } = transport;
  const url = new URL("/withdraw", relayerUrl);
  const body = JSON.stringify(payload);
  try {
    return { txHash: await post(url, body, timeoutMs, new SocksProxyAgent(socksUrl, { timeout: timeoutMs })), route: "socks5" };
  } catch (error) {
    if (error instanceof Refused) throw error;
    const fallbackReason = (error as Error).message;
    if (!allowDirect) throw new Error(`The private route is unavailable (${fallbackReason}). Nothing was sent.`);
    return { txHash: await post(url, body, timeoutMs), route: "direct", fallbackReason };
  }
}
