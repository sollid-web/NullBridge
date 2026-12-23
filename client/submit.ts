// Transport for everything that leaves the user's machine. The reservation and the withdrawal go to the
// solver through a SOCKS5 proxy (nym-socks5-client on port 1080, or Tor on 9050), so it does not learn
// the user's IP address. In strict mode chain reads and price lookups use the same proxy (see server.ts).
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { SocksProxyAgent } from "socks-proxy-agent";

export interface Transport {
  relayerUrl: string;
  socksUrl: string; // use socks5h:// so the proxy, not this machine, resolves names
  timeoutMs: number; // hard limit for each route
  allowDirect: boolean; // whether to fall back to a direct request, which shows the user's IP
}

export interface Route {
  route: "socks5" | "direct";
  fallbackReason?: string;
}

/** What the withdrawal returns to the app. */
export type Submission = Route & { txHash: string };

/** The other side answered and said no. Another route would get the same answer. */
class Refused extends Error {}

/** One request, through the proxy if `socksUrl` is given. POST if there is a body. */
export function send(target: string | URL, options: { timeoutMs: number; socksUrl?: string; body?: string }): Promise<any> {
  const { timeoutMs, socksUrl, body } = options;
  const url = new URL(target);
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const agent = socksUrl ? new SocksProxyAgent(socksUrl, { timeout: timeoutMs }) : undefined;
    const headers: Record<string, string | number> = { "user-agent": "nullbridge" };
    if (body !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    const req = request(url, { method: body === undefined ? "GET" : "POST", agent, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk)).on("error", reject).on("end", () => {
        clearTimeout(timer);
        try {
          const answer = JSON.parse(text);
          if (res.statusCode === 200) resolve(answer);
          else reject(new Refused(typeof answer.error === "string" ? answer.error : `${url.host} answered ${res.statusCode}`));
        } catch {
          reject(new Error(`${url.host} answered ${res.statusCode} without JSON`));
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
 * Sending twice is safe if the first request got through but its answer did not: the solver answers a
 * repeated reservation or withdrawal the same way.
 */
export async function submit<T>(transport: Transport, path: "/reserve" | "/withdraw", payload: object): Promise<T & Route> {
  const { relayerUrl, socksUrl, timeoutMs, allowDirect } = transport;
  const url = new URL(path, relayerUrl);
  const body = JSON.stringify(payload);
  try {
    return { ...(await send(url, { timeoutMs, socksUrl, body })), route: "socks5" };
  } catch (error) {
    if (error instanceof Refused) throw error;
    const fallbackReason = (error as Error).message;
    if (!allowDirect) throw new Error(`The private route is not working (${fallbackReason}). Nothing was sent directly.`);
    const answer = await send(url, { timeoutMs, body }).catch((direct: Error) => {
      throw direct instanceof Refused ? direct : new Error(`The solver can't be reached (${direct.message}). Try again later.`);
    });
    return { ...answer, route: "direct", fallbackReason };
  }
}

/** Strict mode: through the proxy or not at all. There is no direct request in this function. */
export async function sendStrict(target: string | URL, transport: { socksUrl: string; timeoutMs: number; routeName: string }, body?: string) {
  const { socksUrl, timeoutMs, routeName } = transport;
  try {
    return await send(target, { timeoutMs, socksUrl, body });
  } catch (error) {
    if (error instanceof Refused) throw error;
    const name = routeName[0].toUpperCase() + routeName.slice(1);
    throw new Error(`${name} is not working (${(error as Error).message}). Strict mode stopped here: nothing was sent directly.`);
  }
}
