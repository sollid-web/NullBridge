// Submits withdrawals for users whose new wallet has no gas. It cannot steal or redirect funds:
// recipient, relayer and fee are all bound into the proof.
import { createServer, type IncomingMessage } from "node:http";
import { getAddress, type Contract } from "ethers";
import { revertName } from "../shared/pool.ts";
import { serial } from "./serial.ts";

const MAX_BODY = 64 * 1024; // a proof is about 17 KB as hex

const MESSAGES: Record<string, string> = {
  NullifierSpent: "This note was already withdrawn.",
  UnknownRoot: "The proof is out of date. Create a new one.",
  BadTier: "Unsupported amount.",
  FeeTooHigh: "The relayer fee is above the pool's limit.",
};

class BadRequest extends Error {}

async function readJson(req: IncomingMessage) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new BadRequest("Malformed request.");
  }
  try {
    const { proof, root, nullifierHash, tier, recipient, relayer, fee } = JSON.parse(body);
    if (!/^0x([0-9a-f]{2})+$/i.test(proof)) throw new Error("proof");
    return {
      proof: proof as string, root: BigInt(root), nullifierHash: BigInt(nullifierHash), tier: BigInt(tier),
      recipient: getAddress(recipient), relayer: getAddress(relayer), fee: BigInt(fee),
    };
  } catch {
    throw new BadRequest("Malformed request.");
  }
}

export function createRelayer(options: { pool: Contract; address: string; minFeeBps: bigint }) {
  const { pool, address, minFeeBps } = options;
  const inOrder = serial();
  const sent = new Map<string, Promise<string>>(); // one entry per exact payout, so retries are harmless

  async function relay(job: Awaited<ReturnType<typeof readJson>>): Promise<string> {
    const args = [job.proof, job.root, job.nullifierHash, job.tier, job.recipient, job.relayer, job.fee] as const;
    try {
      await pool.withdraw.staticCall(...args); // a doomed withdrawal costs the relayer nothing
    } catch (error) {
      if ((error as { code?: string }).code !== "CALL_EXCEPTION") throw error;
      throw new BadRequest(MESSAGES[revertName(error) ?? ""] ?? "The proof is not valid for this payout.");
    }
    const receipt = await (await pool.withdraw(...args)).wait();
    return receipt.hash;
  }

  return createServer(async (req, res) => {
    const answer = (status: number, body: object) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (req.method !== "POST" || req.url !== "/withdraw") return answer(404, { error: "Not found." });
      const job = await readJson(req);
      if (job.relayer !== address) throw new BadRequest("This withdrawal names a different relayer.");
      if (job.fee * 10_000n < job.tier * (await pool.unit()) * minFeeBps) throw new BadRequest("The relayer fee is too low.");
      // The payout is part of the key: the same note sent elsewhere is a double spend, not a retry.
      const key = [job.nullifierHash, job.recipient, job.fee].join(":");
      let pending = sent.get(key);
      if (!pending) {
        pending = inOrder(() => relay(job));
        sent.set(key, pending);
        pending.catch(() => sent.delete(key));
      }
      answer(200, { txHash: await pending });
    } catch (error) {
      if (error instanceof BadRequest) return answer(400, { error: error.message });
      console.error("relay failed:", error);
      answer(502, { error: "The relayer could not reach BNB Chain. Try again." });
    }
  });
}
