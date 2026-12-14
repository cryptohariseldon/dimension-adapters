import { FetchOptions, FetchResultV2, SimpleAdapter } from "../../adapters/types";
import { CHAIN } from "../../helpers/chains";
import { httpGet } from "../../utils/fetchURL";

// Positions live in Solana program FRMiX94PWHbndvySq8xyRx185GvPeggUeKaLmZgVdd4.
// Each response is one confirmed engine snapshot; sample-check traces with
// scripts/mainnet/verify-oi-trace.ts in the Fermi repo before changing units.
const OI_ENDPOINT = 'https://v1.fermi.trade/api/open-interest';
const MAX_SNAPSHOT_AGE_S = 15 * 60;
const TOLERANCE = 1e-6;

interface MarketTrace {
  market_index: number;
  base_lot_size: string | null;
  base_decimals: number | null;
  quote_decimals: number | null;
  long_base_lots: string;
  short_base_lots: string;
  oracle_price_native: string | number | null;
  single_sided_oi_usd: number | null;
}

interface OpenInterestResponse {
  methodology_version: string;
  end_timestamp: number;
  snapshot_timestamp: number;
  openInterestAtEnd: number;
  oi_convention: string;
  market_count: number;
  sources: { harness_ok: boolean; snapshot_complete: boolean };
  markets?: MarketTrace[];
}

function toNumber(value: unknown, label: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`Fermi OI trace has an invalid ${label}`);
  return n;
}

const fetch = async (options: FetchOptions): Promise<FetchResultV2> => {
  const response: OpenInterestResponse = await httpGet(OI_ENDPOINT, {
    params: { end_timestamp: options.endTimestamp, trace: 1 },
  });

  if (response.methodology_version !== 'fermi-oi-v1' || response.oi_convention !== 'single_sided') {
    throw new Error('Fermi OI API changed its methodology');
  }
  if (response.end_timestamp !== options.endTimestamp) {
    throw new Error('Fermi OI API returned a different end timestamp');
  }
  if (!Number.isFinite(response.snapshot_timestamp) || response.snapshot_timestamp > options.endTimestamp
    || options.endTimestamp - response.snapshot_timestamp > MAX_SNAPSHOT_AGE_S) {
    throw new Error('Fermi OI snapshot is stale or after the window end');
  }
  if (!response.sources?.harness_ok || !response.sources?.snapshot_complete) {
    throw new Error('Fermi OI API reported an incomplete snapshot');
  }
  const markets = response.markets;
  if (!Array.isArray(markets) || markets.length !== response.market_count) {
    throw new Error('Fermi OI API returned an incomplete market trace');
  }

  // Recompute from base lots so the headline cannot drift from the trace.
  // USD = lots * base_lot_size / 10^base_decimals * native_price * 10^(base_decimals - quote_decimals)
  const seen = new Set<number>();
  let recomputed = 0;
  for (const market of markets) {
    if (!Number.isInteger(market.market_index) || seen.has(market.market_index)) {
      throw new Error('Fermi OI trace has an invalid or duplicate market');
    }
    seen.add(market.market_index);
    const longLots = BigInt(market.long_base_lots);
    if (longLots < 0n || longLots !== BigInt(market.short_base_lots)) {
      throw new Error('Fermi OI trace has unbalanced long and short positions');
    }
    if (longLots === 0n) continue;
    const lotSize = toNumber(market.base_lot_size, 'lot size');
    const baseDecimals = toNumber(market.base_decimals, 'base decimals');
    const quoteDecimals = toNumber(market.quote_decimals, 'quote decimals');
    const nativePrice = toNumber(market.oracle_price_native, 'price');
    if (lotSize <= 0 || nativePrice <= 0) throw new Error('Fermi OI trace has a non-positive lot size or price');
    const baseUi = Number(longLots) * lotSize / 10 ** baseDecimals;
    const usd = baseUi * nativePrice * 10 ** (baseDecimals - quoteDecimals);
    const reported = toNumber(market.single_sided_oi_usd, 'market open interest');
    if (Math.abs(usd - reported) > TOLERANCE * Math.max(1, usd)) {
      throw new Error(`Fermi OI trace does not reconcile for market ${market.market_index}`);
    }
    recomputed += usd;
  }

  const headline = toNumber(response.openInterestAtEnd, 'open interest');
  if (headline < 0 || Math.abs(recomputed - headline) > TOLERANCE * Math.max(1, recomputed)) {
    throw new Error('Fermi OI headline does not match its market trace');
  }

  // Matched book: longs equal shorts, so a long/short split would repeat the same number.
  return { openInterestAtEnd: recomputed };
};

const adapter: SimpleAdapter = {
  version: 2,
  fetch,
  chains: [CHAIN.SOLANA],
  // First complete hourly record of forward collection; confirm after deployment.
  start: '2026-12-15',
  // OI is a snapshot at the window end and must not be summed across hourly runs.
  pullHourly: false,
  methodology: {
    OpenInterest: 'Open interest across all Fermi perpetual markets at the window end, counted once per contract (long side of a matched book). Positions are summed from one confirmed engine snapshot, converted from base lots with each market\'s lot size and decimals, and valued at the oracle price at that snapshot. History is collected forward only from the start date.',
  },
};

export default adapter;
