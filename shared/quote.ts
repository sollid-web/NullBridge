// Prices in whole numbers: 1 ZEC = 1e8 zatoshis, 1 USD = 1e6 micro-dollars.
const ZATOSHIS_PER_ZEC = 100_000_000n;
const MICRO = 1_000_000n;

/** The solver only fills an order worth at least the tier plus this buffer at the current price. */
export const BUFFER_BPS = 200n;
/** The wallet asks for a little more, so a small price move before confirmation does not void the payment. */
const DRIFT_BPS = 100n;

export const toMicroUsd = (usd: number) => BigInt(Math.round(usd * 1e6));

export function coversTier(zatoshis: bigint, tier: number, zecMicroUsd: bigint): boolean {
  const paid = zatoshis * zecMicroUsd * 10_000n;
  const required = BigInt(tier) * MICRO * ZATOSHIS_PER_ZEC * (10_000n + BUFFER_BPS);
  return paid >= required;
}

/** Amount the wallet asks the user to send, rounded up to 0.0001 ZEC. */
export function quoteZatoshis(tier: number, zecMicroUsd: bigint): bigint {
  const numerator = BigInt(tier) * MICRO * ZATOSHIS_PER_ZEC * (10_000n + BUFFER_BPS + DRIFT_BPS);
  const step = 10_000n;
  return (numerator / (zecMicroUsd * 10_000n) / step + 1n) * step;
}
