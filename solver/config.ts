import { toMicroUsd } from "../shared/quote.ts";

const BNB_MAINNET = 56n;

/** Safety settings that depend on demo mode (--demo-mode or DEMO_MODE=1). Everything else is read directly from the environment. */
export function solverConfig(argv: string[], env: Record<string, string | undefined>, chainId: bigint) {
  const demo = argv.includes("--demo-mode") || env.DEMO_MODE === "1";
  if (demo && chainId === BNB_MAINNET) throw new Error("Demo mode is not allowed on BNB Chain mainnet.");
  if (env.DEMO_ZEC_USD && !demo) throw new Error("DEMO_ZEC_USD only works in demo mode.");
  return {
    demo,
    confirmations: demo ? 1 : 10,
    pinnedPrice: env.DEMO_ZEC_USD ? toMicroUsd(Number(env.DEMO_ZEC_USD)) : undefined,
  };
}
