// ZEC/USD from several exchanges. Fails closed: no agreement, no price, no order accepted.
import { toMicroUsd } from "../shared/quote.ts";

export type PriceSource = () => Promise<number>;

const MIN_SOURCES = 2;
const MAX_SPREAD = 0.03;

async function getJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

export const EXCHANGES: PriceSource[] = [
  async () => Number((await getJson("https://api.kraken.com/0/public/Ticker?pair=ZECUSD")).result.XZECZUSD.c[0]),
  async () => Number((await getJson("https://api.coinbase.com/v2/prices/ZEC-USD/spot")).data.amount),
  async () => Number((await getJson("https://api.gemini.com/v1/pubticker/zecusd")).last),
  async () => Number((await getJson("https://api.coingecko.com/api/v3/simple/price?ids=zcash&vs_currencies=usd")).zcash.usd),
];

/** Lowest of the available prices in micro-dollars, provided enough sources answer and agree. */
export async function agreePrice(sources: PriceSource[] = EXCHANGES): Promise<bigint> {
  const settled = await Promise.allSettled(sources.map((source) => source()));
  const prices = settled.flatMap((r) => (r.status === "fulfilled" && r.value > 0 && Number.isFinite(r.value) ? [r.value] : []));
  if (prices.length < MIN_SOURCES) throw new Error(`Only ${prices.length} price source(s) available, need ${MIN_SOURCES}.`);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  if (high / low - 1 > MAX_SPREAD) throw new Error(`Price sources disagree: ${low} to ${high}.`);
  return toMicroUsd(low);
}
