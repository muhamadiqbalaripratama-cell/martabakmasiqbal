// Data candle (OHLC) untuk perhitungan sinyal: Binance spot atau Hyperliquid perp.
import { BINANCE_BASE, getJson, HYPERLIQUID_URL } from './prices';
import type { Candle } from './smc';

export type CandleSource = 'binance' | 'hyperliquid';

// Timeframe yang ada di Binance maupun Hyperliquid.
export const INTERVALS: Record<string, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 3600_000,
  '2h': 2 * 3600_000,
  '4h': 4 * 3600_000,
  '8h': 8 * 3600_000,
  '12h': 12 * 3600_000,
  '1d': 24 * 3600_000,
};

export const CANDLE_LIMIT = 1000; // cukup untuk "pemanasan" ATR & struktur swing

const num = (v: unknown) => (typeof v === 'string' ? Number(v) : (v as number));

// Hanya candle yang SUDAH TUTUP (sama seperti alert "once per bar close" di TradingView).
export async function fetchCandles(source: CandleSource, market: string, interval: string, now = Date.now()): Promise<Candle[]> {
  const ms = INTERVALS[interval];
  if (!ms) throw new Error(`timeframe tidak dikenal: ${interval}`);
  let out: Candle[];
  if (source === 'binance') {
    const qs = new URLSearchParams({ symbol: market, interval, limit: String(CANDLE_LIMIT) });
    const rows = (await getJson(`${BINANCE_BASE}/api/v3/klines?${qs}`)) as unknown[][];
    out = (Array.isArray(rows) ? rows : []).map((r) => ({
      t: num(r[0]),
      o: num(r[1]),
      h: num(r[2]),
      l: num(r[3]),
      c: num(r[4]),
      closeT: num(r[0]) + ms,
    }));
  } else {
    const rows = (await getJson(HYPERLIQUID_URL, {
      method: 'POST',
      body: { type: 'candleSnapshot', req: { coin: market, interval, startTime: now - (CANDLE_LIMIT + 1) * ms, endTime: now } },
    })) as Record<string, unknown>[];
    out = (Array.isArray(rows) ? rows : []).map((r) => ({
      t: num(r.t),
      o: num(r.o),
      h: num(r.h),
      l: num(r.l),
      c: num(r.c),
      closeT: num(r.t) + ms,
    }));
  }
  return out
    .filter((k) => [k.t, k.o, k.h, k.l, k.c].every(Number.isFinite) && k.closeT <= now)
    .sort((a, b) => a.t - b.t);
}
