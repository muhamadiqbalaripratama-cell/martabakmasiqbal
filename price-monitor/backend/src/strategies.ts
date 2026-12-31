// Menjalankan sinyal SMC (smc.ts) untuk tiap strategi aktif dan mengirim WA saat muncul sinyal.
// Dicek tiap putaran monitor, tapi candle baru hanya diambil setelah candle berikutnya tutup.
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { CANDLE_LIMIT, fetchCandles, INTERVALS, type CandleSource } from './candles';
import { pool } from './db';
import { activePhones, formatUsd, logNotification } from './monitor';
import { runSmc, type Candle, type SmcSignal } from './smc';
import { normalizeProParams, runSmcPro, type ProParams, type ProTrade } from './smcPro';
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
  kind: StrategyKind;
  params: string | null;
  note: string | null;
  last_bar_t: number | string | null;
  started_t: number | string | null;
};

export type StrategyKind = 'smc' | 'pro';
export const KIND_LABEL: Record<StrategyKind, string> = { smc: 'SMC', pro: 'SMC Retest Pro' };

// Ukuran tick harga: Binance USDT 0,01; Hyperliquid 5 angka penting.
export function tickFor(source: CandleSource, price: number): number {
  if (source === 'hyperliquid') return 10 ** (Math.floor(Math.log10(Math.abs(price) || 1)) - 4);
  return price >= 1 ? 0.01 : 1e-8;
}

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



type MsgCtx = Pick<StrategyRow, 'symbol' | 'timeframe' | 'source' | 'market' | 'note'>;

export function proEntryMessage(s: MsgCtx, t: ProTrade, lateMs = 0): string {
  const rr = Math.abs(t.tp - t.entry) / Math.abs(t.entry - t.sl);
  const lines = [
    `🚨 *SMC Retest Pro · ${t.side}* · ${s.symbol}`,
    `TF ${s.timeframe} · ${SOURCE_LABEL[s.source]} ${s.market}`,
    '',
    `Entry (close): *${formatUsd(t.entry)}*`,
    `TP: *${formatUsd(t.tp)}* (${pctFrom(t.tp, t.entry)})`,
    `SL: *${formatUsd(t.sl)}* (${pctFrom(t.sl, t.entry)})`,
    `Risk/Reward: 1:${rr.toFixed(2)}`,
  ];
  if (s.note) lines.push(`Catatan: ${s.note}`);
  lines.push('', `Candle tutup: ${wib(t.signalCloseT)}`);
  if (lateMs > 2 * 60_000) lines.push(`_(terkirim terlambat ${Math.round(lateMs / 60_000)} menit)_`);
  return lines.join('\n');
}

export function proCloseMessage(s: MsgCtx, t: ProTrade, lateMs = 0): string {
  const win = t.result === 'PROFIT';
  const dir = t.side === 'BUY' ? 1 : -1;
  const movePct = (((t.exit! - t.fill!) / t.fill!) * 100 * dir).toFixed(2);
  const lines = [
    `${win ? '✅' : '❌'} *SMC Retest Pro · ${t.side} selesai: ${t.result}* · ${s.symbol}`,
    `TF ${s.timeframe} · ${SOURCE_LABEL[s.source]} ${s.market}`,
    '',
    `Exit: *${formatUsd(t.exit!)}* (${t.exitBy === 'TP' ? 'TP tercapai' : t.slNow !== t.sl ? 'SL di harga entry' : 'SL kena'})`,
    `Entry terisi: ${formatUsd(t.fill!)} → ${Number(movePct) >= 0 ? '+' : ''}${movePct}% (sebelum fee)`,
    '',
    `Candle: ${wib(t.exitCloseT!)}`,
  ];
  if (lateMs > 2 * 60_000) lines.push(`_(terkirim terlambat ${Math.round(lateMs / 60_000)} menit)_`);
  return lines.join('\n');
}

async function sendAndLog(
  s: StrategyRow,
  row: { t: number; side: 'BUY' | 'SELL'; event: 'entry' | 'close'; entry: number; level: number | null; tp: number; sl: number | null; result?: string | null; exit?: number | null },
  message: string,
): Promise<void> {
  // Simpan dulu: kalau kejadian ini sudah pernah dikirim (mis. server restart), lewati.
  const [ins] = await pool.query<ResultSetHeader>(
    `INSERT IGNORE INTO signals (strategy_id, bar_time, side, event, entry, level, tp, sl, result, exit_price, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', UTC_TIMESTAMP())`,
    [s.id, new Date(row.t), row.side, row.event, row.entry, row.level, row.tp, row.sl, row.result ?? null, row.exit ?? null],
  );
  if (!ins.affectedRows) return;
  const phones = await activePhones();
  const result = await sendWhatsApp(phones, message);
  const status = result.ok ? 'sent' : phones.length ? 'failed' : 'skipped';
  await pool.query('UPDATE signals SET status = ? WHERE id = ?', [status, ins.insertId]);
  await logNotification({
    alertId: null,
    assetId: s.asset_id,
    price: row.exit ?? row.entry,
    message,
    phones,
    status,
    error: result.ok ? null : result.error,
  });
  console.log(`[smc] #${s.id} ${s.symbol} ${s.timeframe} ${row.event} ${row.side}${row.result ? ' ' + row.result : ''} → ${result.ok ? 'terkirim' : result.error}`);
}

// entryT: waktu candle sinyal entry (untuk kejadian posisi selesai).
type Pending = { t: number; closeT: number; entryT?: number; send: (lateMs: number) => Promise<void> };

// Semua kejadian (sinyal / posisi selesai) dari satu perhitungan, urut waktu.
function eventsOf(s: StrategyRow, candles: Candle[]): Pending[] {
  if (s.kind === 'pro') {
    const params = normalizeProParams(s.params ? JSON.parse(s.params) : {});
    const tick = tickFor(s.source, candles[candles.length - 1].c);
    const { events } = runSmcPro(candles, s.timeframe, params, tick);
    return events.map((e) => ({
      t: e.t,
      closeT: e.closeT,
      entryT: e.kind === 'close' ? e.trade.signalT : undefined,
      send: (late) =>
        e.kind === 'entry'
          ? sendAndLog(s, { t: e.t, side: e.trade.side, event: 'entry', entry: e.trade.entry, level: null, tp: e.trade.tp, sl: e.trade.sl }, proEntryMessage(s, e.trade, late))
          : sendAndLog(
              s,
              { t: e.t, side: e.trade.side, event: 'close', entry: e.trade.fill!, level: null, tp: e.trade.tp, sl: e.trade.slNow, result: e.trade.result, exit: e.trade.exit },
              proCloseMessage(s, e.trade, late),
            ),
    }));
  }
  const { signals } = runSmc(candles, { constVal: s.const_val, atrMult: s.atr_mult });
  return signals.map((sig) => ({
    t: sig.t,
    closeT: sig.closeT,
    send: (late) =>
      sendAndLog(s, { t: sig.t, side: sig.side, event: 'entry', entry: sig.entry, level: sig.level, tp: sig.tp, sl: sig.sl }, signalMessage(s, sig, late)),
  }));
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
      const events = eventsOf(s, candles);
      // Strategi baru: catat posisi candle saja, sinyal lama tidak dikirim.
      const started = lastBar === null || s.started_t === null ? newest.t : Number(s.started_t);
      if (lastBar !== null) {
        for (const ev of events) {
          if (ev.t <= lastBar) continue;
          // Posisi yang entry-nya terjadi sebelum strategi aktif: notif "selesai" tidak dikirim.
          if (ev.entryT !== undefined && ev.entryT <= started) continue;
          const late = now - ev.closeT;
          if (late > Math.max(ms, 10 * 60_000)) {
            console.warn(`[smc] #${s.id} ${s.symbol} kejadian candle ${new Date(ev.t).toISOString()} sudah basi, tidak dikirim`);
            continue;
          }
          await ev.send(late);
        }
      }
      await pool.query(
        'UPDATE strategies SET last_bar_t = ?, started_t = ?, last_checked_at = UTC_TIMESTAMP(), last_error = NULL WHERE id = ?',
        [newest.t, started, s.id],
      );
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
export async function previewStrategy(p: {
  kind: StrategyKind;
  source: CandleSource;
  market: string;
  timeframe: string;
  constVal: number;
  atrMult: number;
  params: ProParams;
}) {
  const candles = await fetchCandles(p.source, p.market, p.timeframe);
  if (candles.length < 50) throw new Error(`data candle ${p.market} terlalu sedikit (${candles.length})`);
  const last = candles[candles.length - 1];
  const base = {
    kind: p.kind,
    candles: candles.length,
    limit: CANDLE_LIMIT,
    from: new Date(candles[0].t).toISOString(),
    last_close_at: new Date(last.closeT).toISOString(),
    last_close: last.c,
  };
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  if (p.kind === 'pro') {
    const { trades, state } = runSmcPro(candles, p.timeframe, p.params, tickFor(p.source, last.c));
    const done = trades.filter((t) => t.result);
    const wins = done.filter((t) => t.result === 'PROFIT').length;
    return {
      ...base,
      pro: {
        status: state.status,
        set_dir: state.setDir,
        touched: state.touched,
        zone_hi: state.zoneHi,
        zone_lo: state.zoneLo,
        break_up: state.breakLevelUp,
        break_dn: state.breakLevelDn,
        htf_trend: state.htfTrend,
        use_htf: p.params.use_htf,
        entry_mode: p.params.entry_mode,
        wins,
        closed: done.length,
        open: state.open && {
          side: state.open.side,
          entry: state.open.entry,
          fill: state.open.fill,
          tp: state.open.tp,
          sl: state.open.slNow,
          close_at: iso(state.open.signalCloseT),
        },
        trades: trades
          .slice(-20)
          .reverse()
          .map((t) => ({
            side: t.side,
            close_at: iso(t.signalCloseT),
            entry: t.entry,
            tp: t.tp,
            sl: t.sl,
            exit: t.exit,
            exit_at: iso(t.exitCloseT),
            exit_by: t.exitBy,
            result: t.result,
          })),
      },
      signals: [],
    };
  }
  const { signals, state } = runSmc(candles, { constVal: p.constVal, atrMult: p.atrMult });
  return {
    ...base,
    // up = true → sinyal berikutnya SELL (close di bawah swing low); false → BUY (close di atas swing high).
    waiting_for: state.up ? 'SELL' : 'BUY',
    swing_high: state.hi,
    swing_low: state.lo,
    atr: state.atr,
    signals: signals
      .slice(-20)
      .reverse()
      .map((s) => ({ side: s.side, bar_time: iso(s.t), close_at: iso(s.closeT), entry: s.entry, level: s.level, tp: s.tp, sl: s.sl })),
  };
}
