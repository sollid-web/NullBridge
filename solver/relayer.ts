// The solver's public door: takes reservations, and submits withdrawals for wallets that have no gas.
// It cannot steal or redirect a withdrawal: recipient, relayer, fee and gas stipend are all bound into
// the proof.
import { createServer, type IncomingMessage } from "node:http";
import { getAddress, type Contract } from "ethers";
import { TIERS } from "../shared/note.ts";
import { GAS_STIPEND, revertName } from "../shared/pool.ts";
import { Refusal, type ReservationRequest } from "./orders.ts";
import { serial } from "./serial.ts";

const MAX_BODY = 64 * 1024; // a proof is about 17 KB as hex
const WITHDRAW_GAS_LIMIT = 2_500_000n; // so a recipient contract cannot burn the relayer's gas

const MESSAGES: Record<string, string> = {
  NullifierSpent: "This note was already withdrawn.",
  UnknownRoot: "The proof is out of date. Create a new one.",
  BadTier: "Unsupported amount.",
  FeeTooHigh: "The relayer fee is above the pool's limit.",
  StipendRefused: "This address is a contract that does not accept BNB. Use another wallet.",
};

type Json = Record<string, any>;

async function readBody<T>(req: IncomingMessage, parse: (body: Json) => T): Promise<T> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Refusal("Malformed request.");
  }
  try {
    return parse(JSON.parse(body));
  } catch {
    throw new Refusal("Malformed request.");
  }
}

function parseWithdrawal({ proof, root, nullifierHash, tier, recipient, relayer, fee, gasStipend }: Json) {
  if (!/^0x([0-9a-f]{2})+$/i.test(proof)) throw new Error("proof");
  return {
    proof: proof as string, root: BigInt(root), nullifierHash: BigInt(nullifierHash), tier: BigInt(tier),
    recipient: getAddress(recipient), relayer: getAddress(relayer), fee: BigInt(fee), gasStipend: BigInt(gasStipend),
  };
}

function parseReservation({ commitment, tier, claimHash }: Json): ReservationRequest {
  if (!TIERS.includes(tier) || !/^0x[0-9a-f]{64}$/.test(claimHash)) throw new Error("reservation");
  return { commitment: BigInt(commitment), tier, claimHash };
}

export function createRelayer(options: {
  pool: Contract; // connected to the relayer's own wallet
  address: string;
  minFeeBps: bigint;
  reserve: (request: ReservationRequest) => Promise<{ txHash?: string }>;
  log?: (message: string) => void;
}) {
  const { pool, address, minFeeBps, reserve, log = () => {} } = options;
  const inOrder = serial();
  const sent = new Map<string, Promise<string>>(); // one entry per exact payout, so retries are harmless

  async function relay(job: ReturnType<typeof parseWithdrawal>): Promise<string> {
    const args = [job.proof, job.root, job.nullifierHash, job.tier, job.recipient, job.relayer, job.fee,
      { value: job.gasStipend, gasLimit: WITHDRAW_GAS_LIMIT }] as const;
    try {
      await pool.withdraw.staticCall(...args); // a doomed withdrawal costs the relayer nothing
    } catch (error) {
      if ((error as { code?: string }).code !== "CALL_EXCEPTION") throw error;
      throw new Refusal(MESSAGES[revertName(error) ?? ""] ?? "The proof is not valid for this payout.");
    }
    const receipt = await (await pool.withdraw(...args)).wait();
    log(`withdrawn ${receipt.hash}`);
    return receipt.hash;
  }

  return createServer(async (req, res) => {
    const answer = (status: number, body: object) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (req.method === "POST" && req.url === "/reserve") {
        const reservation = await reserve(await readBody(req, parseReservation));
        if (reservation.txHash) log(`reserved ${reservation.txHash}`);
        return answer(200, reservation);
      }
      if (req.method !== "POST" || req.url !== "/withdraw") return answer(404, { error: "Not found." });
      const job = await readBody(req, parseWithdrawal);
      if (job.relayer !== address) throw new Refusal("This withdrawal names a different relayer.");
      if (job.fee * 10_000n < job.tier * (await pool.unit()) * minFeeBps) throw new Refusal("The relayer fee is too low.");
      if (job.gasStipend !== GAS_STIPEND) throw new Refusal("Unexpected gas stipend. Reload the app.");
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
      if (error instanceof Refusal) return answer(400, { error: error.message });
      console.error("request failed:", error);
      answer(502, { error: "The solver could not do this right now. Try again." });
    }
  });
}
