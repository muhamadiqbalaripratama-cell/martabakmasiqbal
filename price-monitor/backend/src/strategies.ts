// Menjalankan sinyal SMC (smc.ts) untuk tiap strategi aktif dan mengirim WA saat muncul sinyal.
// Dicek tiap putaran monitor, tapi candle baru hanya diambil setelah candle berikutnya tutup.
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { CANDLE_LIMIT, fetchCandles, INTERVALS, type CandleSource } from './candles';
import { pool } from './db';
import { activePhones, formatUsd, logNotification } from './monitor';
import { runSmc, type SmcSignal } from './smc';
import { sendWhatsApp } from './whatsapp';

const GRACE_MS = 3000; // beri bursa waktu sebentar setelah candle tutup
const RETRY_MS = 60_000;

export const SOURCE_LABEL: Record<CandleSource, string> = { binance: 'Binance', hyperliquid: 'Hyperliquid' };

type AssetLike = { symbol: string; source: string; binance_symbol: string | null; hl_coin: string | null };

// Pasar default untuk aset: BTC → BTCUSDT (Binance) / BTC (Hyperliquid). Emas → PAXG.
export function defaultMarket(a: AssetLike, source: CandleSource): string {
  if (source === 'binance') return a.source === 'gold' ? 'PAXGUSDT' : (a.binance_symbol ?? `${a.symbol}USDT`);
  return a.source === 'gold' ? 'PAXG' : (a.hl_coin ?? a.symbol);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
function wib(ms: number): string {
  const d = new Date(ms + 7 * 3600_000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} WIB`;
}
const pctFrom = (v: number, base: number) => {
  const p = ((v - base) / base) * 100;
  return `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
};

type StrategyRow = RowDataPacket & {
  id: number;
  asset_id: number;
  symbol: string;
  timeframe: string;
  source: CandleSource;
  market: string;
  const_val: number;
  atr_mult: number;
  note: string | null;
  last_bar_t: number | string | null;
};

export function signalMessage(s: Pick<StrategyRow, 'symbol' | 'timeframe' | 'source' | 'market' | 'note'>, sig: SmcSignal, lateMs = 0): string {
  const lines = [
    `🚨 *SMC ${sig.side}* · ${s.symbol}`,
    `TF ${s.timeframe} · ${SOURCE_LABEL[s.source]} ${s.market}`,
    '',
    `Entry (close): *${formatUsd(sig.entry)}*`,
    `TP: *${formatUsd(sig.tp)}* (${pctFrom(sig.tp, sig.entry)})`,
    `SL: *${sig.sl === null ? '—' : formatUsd(sig.sl)}*${sig.sl === null ? '' : ` (${pctFrom(sig.sl, sig.entry)})`}`,
    `Tembus swing ${sig.side === 'BUY' ? 'high' : 'low'}: ${formatUsd(sig.level)}`,
  ];
  if (s.note) lines.push(`Catatan: ${s.note}`);
  lines.push('', `Candle tutup: ${wib(sig.closeT)}`);
  if (lateMs > 2 * 60_000) lines.push(`_(terkirim terlambat ${Math.round(lateMs / 60_000)} menit)_`);
  return lines.join('\n');
}

async function notify(s: StrategyRow, sig: SmcSignal, lateMs: number): Promise<void> {
  // Simpan dulu: kalau candle ini sudah pernah dikirim (mis. server restart), lewati.
  const [ins] = await pool.query<ResultSetHeader>(
    `INSERT IGNORE INTO signals (strategy_id, bar_time, side, entry, level, tp, sl, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', UTC_TIMESTAMP())`,
    [s.id, new Date(sig.t), sig.side, sig.entry, sig.level, sig.tp, sig.sl],
  );
  if (!ins.affectedRows) return;
  const message = signalMessage(s, sig, lateMs);
  const phones = await activePhones();
  const result = await sendWhatsApp(phones, message);
  const status = result.ok ? 'sent' : phones.length ? 'failed' : 'skipped';
  await pool.query('UPDATE signals SET status = ? WHERE id = ?', [status, ins.insertId]);
  await logNotification({
    alertId: null,
    assetId: s.asset_id,
    price: sig.entry,
    message,
    phones,
    status,
    error: result.ok ? null : result.error,
  });
  console.log(`[smc] #${s.id} ${s.symbol} ${s.timeframe} ${sig.side} @ ${sig.entry} → ${result.ok ? 'terkirim' : result.error}`);
}

const retryAt = new Map<number, number>();

export async function checkStrategies(): Promise<void> {
  const [rows] = await pool.query<StrategyRow[]>(
    `SELECT s.*, a.symbol FROM strategies s JOIN assets a ON a.id = s.asset_id WHERE s.active = 1`,
  );
  for (const s of rows) {
    const ms = INTERVALS[s.timeframe];
    if (!ms) continue;
    const now = Date.now();
    const lastBar = s.last_bar_t === null ? null : Number(s.last_bar_t);
    // Candle setelah last_bar_t tutup pada last_bar_t + 2 × timeframe.
    if (lastBar !== null && now < lastBar + 2 * ms + GRACE_MS) continue;
    if ((retryAt.get(s.id) ?? 0) > now) continue;
    try {
      const candles = await fetchCandles(s.source, s.market, s.timeframe, now);
      if (candles.length < 50) throw new Error(`data candle ${s.market} terlalu sedikit (${candles.length})`);
      const newest = candles[candles.length - 1];
      if (lastBar !== null && newest.t <= lastBar) {
        retryAt.set(s.id, now + 15_000); // bursa belum menerbitkan candle baru
        continue;
      }
      const { signals } = runSmc(candles, { constVal: s.const_val, atrMult: s.atr_mult });
      // Strategi baru: catat posisi candle saja, sinyal lama tidak dikirim.
      if (lastBar !== null) {
        for (const sig of signals) {
          if (sig.t <= lastBar) continue;
          const late = now - sig.closeT;
          if (late > Math.max(ms, 10 * 60_000)) {
            console.warn(`[smc] #${s.id} ${s.symbol} sinyal ${sig.side} candle ${new Date(sig.t).toISOString()} sudah basi, tidak dikirim`);
            continue;
          }
          await notify(s, sig, late);
        }
      }
      await pool.query('UPDATE strategies SET last_bar_t = ?, last_checked_at = UTC_TIMESTAMP(), last_error = NULL WHERE id = ?', [
        newest.t,
        s.id,
      ]);
      retryAt.delete(s.id);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      retryAt.set(s.id, now + RETRY_MS);
      await pool.query('UPDATE strategies SET last_checked_at = UTC_TIMESTAMP(), last_error = ? WHERE id = ?', [msg, s.id]);
      console.warn(`[smc] #${s.id} ${s.symbol} ${s.timeframe}: ${msg}`);
    }
  }
}

// Hitung ulang dari riwayat candle (untuk dicocokkan dengan chart TradingView).
export async function previewStrategy(p: { source: CandleSource; market: string; timeframe: string; constVal: number; atrMult: number }) {
  const candles = await fetchCandles(p.source, p.market, p.timeframe);
  if (candles.length < 50) throw new Error(`data candle ${p.market} terlalu sedikit (${candles.length})`);
  const { signals, state } = runSmc(candles, { constVal: p.constVal, atrMult: p.atrMult });
  const last = candles[candles.length - 1];
  return {
    candles: candles.length,
    limit: CANDLE_LIMIT,
    from: new Date(candles[0].t).toISOString(),
    last_close_at: new Date(last.closeT).toISOString(),
    last_close: last.c,
    // up = true → sinyal berikutnya SELL (close di bawah swing low); false → BUY (close di atas swing high).
    waiting_for: state.up ? 'SELL' : 'BUY',
    swing_high: state.hi,
    swing_low: state.lo,
    atr: state.atr,
    signals: signals
      .slice(-20)
      .reverse()
      .map((s) => ({ side: s.side, bar_time: new Date(s.t).toISOString(), close_at: new Date(s.closeT).toISOString(), entry: s.entry, level: s.level, tp: s.tp, sl: s.sl })),
  };
}
