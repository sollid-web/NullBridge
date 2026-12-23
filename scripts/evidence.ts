// Turns a solver log into the README's table of public transactions, checking each one on-chain first.
//   npm run testnet:evidence -- solver.log
import { readFileSync } from "node:fs";
import { Interface, JsonRpcProvider, type Provider } from "ethers";
import { paymentRef } from "../solver/orders.ts";

const EVENTS = new Interface([
  "event OrderReserved(bytes32 indexed orderId, address indexed solver, uint256 indexed commitment, uint256 tier, uint64 zatoshis)",
  "event OrderFunded(bytes32 indexed orderId, bytes32 txRef)",
  "event Withdrawal(uint256 indexed nullifierHash, uint256 tier, address indexed recipient, address relayer, uint256 fee, uint256 gasStipend)",
]);
const STEPS = ["Reservation", "Zcash payment", "Deposit", "Withdrawal"] as const;

export interface Row {
  step: (typeof STEPS)[number];
  hash: string;
  checked: string;
}

/** Only reports what the chain confirms. The last complete run in the log wins. */
export async function evidence(provider: Provider, pool: string, solverKey: string, log: string) {
  const bnbHashes = new Set(log.match(/0x[0-9a-f]{64}\b/g));
  const zcashTxids = new Set(log.match(/(?<![0-9a-fx])[0-9a-f]{64}\b/g));
  const reserved = new Map<string, Row>();
  const rows = new Map<Row["step"], Row>();
  for (const hash of bnbHashes) {
    const receipt = await provider.getTransactionReceipt(hash);
    for (const entry of receipt?.logs ?? []) {
      if (entry.address.toLowerCase() !== pool.toLowerCase()) continue;
      const event = EVENTS.parseLog(entry);
      if (event?.name === "OrderReserved") {
        reserved.set(event.args.orderId, { step: "Reservation", hash, checked: `The solver locked its bond for ${event.args.tier} USDT` });
      } else if (event?.name === "OrderFunded") {
        const { orderId, txRef } = event.args;
        rows.clear();
        if (reserved.has(orderId)) rows.set("Reservation", reserved.get(orderId)!);
        for (const txid of zcashTxids) {
          for (const poolName of ["ironwood", "orchard"]) for (let i = 0; i < 16; i++) {
            if (paymentRef(solverKey, { txid, output: `${poolName}:${i}` }) !== txRef) continue;
            rows.set("Zcash payment", { step: "Zcash payment", hash: txid, checked: `Its keyed hash is the payment reference in the deposit (${poolName} pool)` });
          }
        }
        rows.set("Deposit", { step: "Deposit", hash, checked: "Same order as the reservation" });
      } else if (event?.name === "Withdrawal") {
        rows.set("Withdrawal", { step: "Withdrawal", hash, checked: `${event.args.tier} USDT note, proof accepted. The chain does not say which deposit it was` });
      }
    }
  }
  return {
    rows: STEPS.flatMap((step) => rows.get(step) ?? []),
    missing: STEPS.filter((step) => !rows.has(step)),
  };
}

if (import.meta.main) {
  const { RPC_URL, POOL, SOLVER_PRIVATE_KEY } = process.env;
  const file = process.argv[2];
  if (!RPC_URL || !POOL || !SOLVER_PRIVATE_KEY || !file) throw new Error("Usage: npm run testnet:evidence -- solver.log");
  const provider = new JsonRpcProvider(RPC_URL);
  const { rows, missing } = await evidence(provider, POOL, SOLVER_PRIVATE_KEY, readFileSync(file, "utf8"));
  const bsc = "https://testnet.bscscan.com";
  const link = ({ step, hash }: Row) => step === "Zcash payment"
    ? `[${hash.slice(0, 10)}…](https://testnet.zcashexplorer.app/transactions/${hash})` : `[${hash.slice(0, 10)}…](${bsc}/tx/${hash})`;
  console.log(`| Step | Public transaction | Checked |\n| --- | --- | --- |\n| Pool | [${POOL.slice(0, 10)}…](${bsc}/address/${POOL}) | |`);
  for (const row of rows) console.log(`| ${row.step} | ${link(row)} | ${row.checked} |`);
  if (missing.length) console.error(`\nNot found in ${file}: ${missing.join(", ")}`);
  provider.destroy();
  process.exit(missing.length ? 1 : 0);
}
