// Terjemahan Pine Script strategy "SMC Retest Pro BTC" (//@version=6), pengembangan dari
// "SMC Restore + Fibo + Alert Full". Yang dihitung: alert entry (BUY/SELL + TP/SL) dan alert
// posisi selesai (PROFIT/LOSS). Gambar (Fibo, FVG, BOS/CHoCH, panel) tidak ikut.
//
// Karena ini `strategy`, sinyal baru hanya muncul saat TIDAK ada posisi terbuka. Jadi posisi
// ikut disimulasikan seperti broker emulator TradingView:
//   - order entry (market) terisi di OPEN candle berikutnya (process_orders_on_close = false),
//     plus slippage 20 tick;
//   - TP (limit) dan SL (stop) dicek di dalam candle dengan urutan harga asumsi TradingView:
//     open → high → low → close kalau high lebih dekat ke open, selain itu open → low → high → close;
//   - komisi = fee per sisi (bawaan 0,05%), menentukan PROFIT atau LOSS.
import { INTERVALS } from './candles';
import type { Candle } from './smc';

export type ProParams = {
  entry_mode: 'Breakout' | 'Retest';
  swing_len: number;
  disp_mult: number; // min. body candle break (x ATR)
  fib_top: number; // zona retest: awal
  expiry_bars: number;
  use_htf: boolean;
  htf: string; // timeframe besar, mis. '4h'
  htf_len: number; // EMA timeframe besar
  use_adx: boolean;
  adx_min: number;
  use_sess: boolean;
  sess_start: number; // jam WIB, 0-23
  sess_end: number; // jam WIB, 1-24 (tidak termasuk)
  skip_weekend: boolean;
  use_fvg: boolean;
  rr: number; // target risk reward
  sl_buffer: number; // x ATR
  max_risk_atr: number;
  fee_pct: number; // per sisi (%), juga dipakai sebagai komisi
  max_fee_r: number; // % dari risiko
  use_be: boolean; // geser SL ke entry setelah +1R
};

export const PRO_DEFAULTS: ProParams = {
  entry_mode: 'Breakout',
  swing_len: 5,
  disp_mult: 0.5,
  fib_top: 0.5,
  expiry_bars: 30,
  use_htf: true,
  htf: '4h',
  htf_len: 20,
  use_adx: false,
  adx_min: 18,
  use_sess: false,
  sess_start: 14,
  sess_end: 23,
  skip_weekend: false,
  use_fvg: false,
  rr: 2,
  sl_buffer: 0.25,
  max_risk_atr: 4,
  fee_pct: 0.05,
  max_fee_r: 25,
  use_be: false,
};

const SLIPPAGE_TICKS = 20;

// Rapikan & batasi nilai dari form/database. Nilai yang tidak valid → bawaan.
export function normalizeProParams(raw: unknown): ProParams {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (k: keyof ProParams, min: number, max: number, int = false) => {
    const v = Number(r[k]);
    if (!Number.isFinite(v) || v < min || v > max) return PRO_DEFAULTS[k] as number;
    return int ? Math.round(v) : v;
  };
  const bool = (k: keyof ProParams) => (typeof r[k] === 'boolean' ? (r[k] as boolean) : (PRO_DEFAULTS[k] as boolean));
  return {
    entry_mode: r.entry_mode === 'Retest' ? 'Retest' : 'Breakout',
    swing_len: num('swing_len', 2, 50, true),
    disp_mult: num('disp_mult', 0, 10),
    fib_top: num('fib_top', 0.1, 0.9),
    expiry_bars: num('expiry_bars', 3, 1000, true),
    use_htf: bool('use_htf'),
    htf: typeof r.htf === 'string' && INTERVALS[r.htf] ? r.htf : PRO_DEFAULTS.htf,
    htf_len: num('htf_len', 2, 500, true),
    use_adx: bool('use_adx'),
    adx_min: num('adx_min', 0, 100),
    use_sess: bool('use_sess'),
    sess_start: num('sess_start', 0, 23, true),
    sess_end: num('sess_end', 1, 24, true),
    skip_weekend: bool('skip_weekend'),
    use_fvg: bool('use_fvg'),
    rr: num('rr', 0.5, 20),
    sl_buffer: num('sl_buffer', 0, 10),
    max_risk_atr: num('max_risk_atr', 0.5, 50),
    fee_pct: num('fee_pct', 0, 5),
    max_fee_r: num('max_fee_r', 1, 100),
    use_be: bool('use_be'),
  };
}

export type ProTrade = {
  side: 'BUY' | 'SELL';
  signalIndex: number;
  signalT: number; // waktu buka candle sinyal
  signalCloseT: number;
  entry: number; // close candle sinyal (yang ditulis di alert)
  fill: number | null; // harga terisi (open candle berikutnya + slippage)
  tp: number;
  sl: number; // SL awal
  slNow: number; // SL saat ini (bisa bergeser kalau use_be)
  exitIndex: number | null;
  exitT: number | null; // waktu buka candle saat posisi selesai
  exitCloseT: number | null;
  exit: number | null;
  exitBy: 'TP' | 'SL' | null;
  result: 'PROFIT' | 'LOSS' | null;
};

export type ProEvent =
  | { kind: 'entry'; t: number; closeT: number; trade: ProTrade }
  | { kind: 'close'; t: number; closeT: number; trade: ProTrade };

export type ProState = {
  status: 'idle' | 'waiting' | 'pending' | 'open' | 'off_hours';
  setDir: 0 | 1 | -1;
  touched: boolean;
  zoneHi: number | null; // zona retest (Retest)
  zoneLo: number | null;
  breakLevelUp: number | null; // swing high belum ditembus
  breakLevelDn: number | null;
  htfTrend: 'up' | 'down' | null; // close 4 jam vs EMA
  atr: number | null;
  open: ProTrade | null;
};

// ─── Indikator ───────────────────────────────────────────────────────

// RMA (dipakai ta.atr/ta.dmi): nilai pertama = rata-rata `len` nilai valid pertama.
function rmaSeries(src: (number | null)[], len: number): (number | null)[] {
  const out: (number | null)[] = [];
  let prev: number | null = null;
  let sum = 0;
  let cnt = 0;
  for (const v of src) {
    if (prev === null) {
      if (v === null) {
        sum = 0;
        cnt = 0;
      } else {
        sum += v;
        cnt++;
        if (cnt === len) prev = sum / len;
      }
      out.push(prev);
    } else {
      if (v !== null) prev = (prev * (len - 1) + v) / len;
      out.push(prev);
    }
  }
  return out;
}

function atrSeries(c: Candle[], len = 14): (number | null)[] {
  const tr = c.map((k, i) => (i === 0 ? k.h - k.l : Math.max(k.h - k.l, Math.abs(k.h - c[i - 1].c), Math.abs(k.l - c[i - 1].c))));
  return rmaSeries(tr, len);
}

// ta.dmi(14, 14) → ADX
function adxSeries(c: Candle[], len = 14): (number | null)[] {
  const tr: (number | null)[] = [];
  const pdm: number[] = [];
  const mdm: number[] = [];
  c.forEach((k, i) => {
    if (i === 0) {
      tr.push(null);
      pdm.push(0);
      mdm.push(0);
      return;
    }
    const up = k.h - c[i - 1].h;
    const down = c[i - 1].l - k.l;
    tr.push(Math.max(k.h - k.l, Math.abs(k.h - c[i - 1].c), Math.abs(k.l - c[i - 1].c)));
    pdm.push(up > down && up > 0 ? up : 0);
    mdm.push(down > up && down > 0 ? down : 0);
  });
  const trur = rmaSeries(tr, len);
  const p = rmaSeries(pdm, len);
  const m = rmaSeries(mdm, len);
  const dx = c.map((_, i) => {
    const t = trur[i];
    if (t === null || t === 0 || p[i] === null || m[i] === null) return null;
    const plus = (100 * p[i]!) / t;
    const minus = (100 * m[i]!) / t;
    const sum = plus + minus;
    return Math.abs(plus - minus) / (sum === 0 ? 1 : sum);
  });
  return rmaSeries(dx, len).map((v) => (v === null ? null : v * 100));
}

function pivot(src: number[], i: number, len: number, high: boolean): number | null {
  const p = i - len;
  if (p - len < 0) return null;
  const v = src[p];
  for (let k = 1; k <= len; k++) {
    const left = src[p - k];
    const right = src[p + k];
    if (high ? left >= v || right > v : left <= v || right < v) return null;
  }
  return v;
}

// request.security(htf, [close[1], ta.ema(close, len)[1]], lookahead_on):
// di tiap candle → close & EMA candle timeframe besar SEBELUMNYA yang sudah tutup.
function htfSeries(c: Candle[], chartMs: number, htfMs: number, len: number): { close: number | null; ema: number | null }[] {
  const per = Math.round(htfMs / chartMs);
  // Kelompokkan candle per candle timeframe besar (selaras UTC, sama seperti Binance/TradingView).
  const groups: { start: number; close: number; count: number }[] = [];
  const groupOf: number[] = [];
  for (const k of c) {
    const start = Math.floor(k.t / htfMs) * htfMs;
    const g = groups[groups.length - 1];
    if (g && g.start === start) {
      g.close = k.c;
      g.count++;
    } else groups.push({ start, close: k.c, count: 1 });
    groupOf.push(groups.length - 1);
  }
  // EMA: nilai pertama = SMA `len` close pertama. Kelompok pertama yang tidak lengkap dilewati.
  const emaOf: (number | null)[] = [];
  const closeOf: (number | null)[] = [];
  let ema: number | null = null;
  let sum = 0;
  let cnt = 0;
  const alpha = 2 / (len + 1);
  groups.forEach((g, gi) => {
    const complete = gi > 0 || g.count === per;
    if (!complete) {
      emaOf.push(null);
      closeOf.push(null);
      return;
    }
    if (ema === null) {
      sum += g.close;
      cnt++;
      if (cnt === len) ema = sum / len;
    } else ema = alpha * g.close + (1 - alpha) * ema;
    emaOf.push(ema);
    closeOf.push(g.close);
  });
  return c.map((_, i) => {
    const prev = groupOf[i] - 1;
    return prev < 0 ? { close: null, ema: null } : { close: closeOf[prev], ema: emaOf[prev] };
  });
}

// ─── Strategi ────────────────────────────────────────────────────────

const round = (v: number, tick: number) => Number((Math.round(v / tick) * tick).toFixed(10));

export function runSmcPro(
  c: Candle[],
  timeframe: string,
  params: ProParams = PRO_DEFAULTS,
  tick = 0.01,
): { events: ProEvent[]; trades: ProTrade[]; state: ProState } {
  const P = params;
  const L = P.swing_len;
  const chartMs = INTERVALS[timeframe];
  const htfMs = Math.max(INTERVALS[P.htf] ?? chartMs, chartMs);
  const highs = c.map((k) => k.h);
  const lows = c.map((k) => k.l);
  const atr = atrSeries(c);
  const adx = P.use_adx ? adxSeries(c) : [];
  const htf = htfSeries(c, chartMs, htfMs, P.htf_len);
  const slip = SLIPPAGE_TICKS * tick;
  const fee = P.fee_pct / 100;

  const events: ProEvent[] = [];
  const trades: ProTrade[] = [];

  let bullFvgBar = -1;
  let bearFvgBar = -1;
  let swH: number | null = null;
  let swL: number | null = null;
  let swHBar = 0;
  let swLBar = 0;
  let swHBroken = true;
  let swLBroken = true;
  let lowSinceH: number | null = null;
  let highSinceL: number | null = null;

  let setDir: 0 | 1 | -1 = 0;
  let setBar = 0;
  let setStart = 0;
  let setLo: number | null = null;
  let setHi: number | null = null;
  let touched = false;

  let pending: ProTrade | null = null; // order entry menunggu open candle berikutnya
  let pos: ProTrade | null = null;
  let lastOkTime = true;

  const closeTrade = (t: ProTrade, i: number, px: number, by: 'TP' | 'SL') => {
    const dir = t.side === 'BUY' ? 1 : -1;
    const gross = (px - t.fill!) * dir;
    const commission = (t.fill! + px) * fee;
    t.exitIndex = i;
    t.exitT = c[i].t;
    t.exitCloseT = c[i].closeT;
    t.exit = px;
    t.exitBy = by;
    t.result = gross - commission > 0 ? 'PROFIT' : 'LOSS';
  };

  for (let i = 0; i < c.length; i++) {
    const k = c[i];

    // 1) Order entry dari candle sebelumnya terisi di open candle ini.
    if (pending) {
      pending.fill = k.o + (pending.side === 'BUY' ? slip : -slip);
      pos = pending;
      pending = null;
    }

    // 2) TP/SL di dalam candle ini.
    let closedNow: ProTrade | null = null;
    if (pos) {
      const long = pos.side === 'BUY';
      const sl = pos.slNow;
      const tp = pos.tp;
      const stopFill = (px: number) => (long ? px - slip : px + slip);
      let done = false;
      // Celah harga di open
      if (long ? k.o <= sl : k.o >= sl) {
        closeTrade(pos, i, stopFill(k.o), 'SL');
        done = true;
      } else if (long ? k.o >= tp : k.o <= tp) {
        closeTrade(pos, i, k.o, 'TP');
        done = true;
      } else {
        const highFirst = k.h - k.o < k.o - k.l;
        const legs: ('H' | 'L')[] = highFirst ? ['H', 'L'] : ['L', 'H'];
        for (const leg of legs) {
          if (leg === 'H') {
            if (long && k.h >= tp) {
              closeTrade(pos, i, tp, 'TP');
              done = true;
            } else if (!long && k.h >= sl) {
              closeTrade(pos, i, stopFill(sl), 'SL');
              done = true;
            }
          } else {
            if (long && k.l <= sl) {
              closeTrade(pos, i, stopFill(sl), 'SL');
              done = true;
            } else if (!long && k.l <= tp) {
              closeTrade(pos, i, tp, 'TP');
              done = true;
            }
          }
          if (done) break;
        }
      }
      if (done) {
        closedNow = pos;
        pos = null;
      }
    }

    // 3) Script dijalankan saat candle tutup.
    const a = atr[i];
    const recentLow = Math.min(...lows.slice(Math.max(0, i - L), i + 1));
    const recentHigh = Math.max(...highs.slice(Math.max(0, i - L), i + 1));

    const wib = new Date(k.t + 7 * 3600_000);
    const hour = wib.getUTCHours();
    const dow = wib.getUTCDay();
    const inSess = P.sess_start < P.sess_end ? hour >= P.sess_start && hour < P.sess_end : hour >= P.sess_start || hour < P.sess_end;
    const okTime = (!P.use_sess || inSess) && (!P.skip_weekend || (dow !== 0 && dow !== 6));
    lastOkTime = okTime;
    const okCommon = okTime && (!P.use_adx || (adx[i] !== null && adx[i]! >= P.adx_min));
    const h = htf[i];
    const htfOk = h.close !== null && h.ema !== null;
    const okLong = okCommon && (!P.use_htf || (htfOk && h.close! > h.ema!));
    const okShort = okCommon && (!P.use_htf || (htfOk && h.close! < h.ema!));

    // FVG
    if (i >= 2 && a !== null) {
      if (k.l > c[i - 2].h && k.l - c[i - 2].h >= a * 0.1) bullFvgBar = i;
      if (k.h < c[i - 2].l && c[i - 2].l - k.h >= a * 0.1) bearFvgBar = i;
    }

    // Struktur
    lowSinceH = lowSinceH === null ? k.l : Math.min(lowSinceH, k.l);
    highSinceL = highSinceL === null ? k.h : Math.max(highSinceL, k.h);
    const pivH = pivot(highs, i, L, true);
    const pivL = pivot(lows, i, L, false);
    if (pivH !== null) {
      swH = pivH;
      swHBar = i - L;
      swHBroken = false;
      lowSinceH = recentLow;
    }
    if (pivL !== null) {
      swL = pivL;
      swLBar = i - L;
      swLBroken = false;
      highSinceL = recentHigh;
    }
    const breakUp = !swHBroken && swH !== null && k.c > swH;
    const breakDn = !swLBroken && swL !== null && k.c < swL;
    if (breakUp) swHBroken = true;
    if (breakDn) swLBroken = true;
    const strongUp = a !== null && k.c - k.o >= a * P.disp_mult;
    const strongDn = a !== null && k.o - k.c >= a * P.disp_mult;

    // Setup & konfirmasi
    if ((breakUp && setDir === -1) || (breakDn && setDir === 1)) setDir = 0;
    if (breakUp && strongUp && okLong) {
      setDir = 1;
      setBar = i;
      setStart = swHBar;
      setLo = lowSinceH;
      setHi = k.h;
      touched = false;
    } else if (breakDn && strongDn && okShort) {
      setDir = -1;
      setBar = i;
      setStart = swLBar;
      setLo = k.l;
      setHi = highSinceL;
      touched = false;
    }
    if (setDir !== 0 && i - setBar > P.expiry_bars) setDir = 0;
    if (setDir === 1 && k.c < setLo!) setDir = 0;
    if (setDir === -1 && k.c > setHi!) setDir = 0;
    if (setDir === 1 && k.h > setHi!) {
      setHi = k.h;
      touched = false;
    }
    if (setDir === -1 && k.l < setLo!) {
      setLo = k.l;
      touched = false;
    }
    const fib = (dir: number, lo: number, hi: number, r: number) => (dir === 1 ? hi - (hi - lo) * r : lo + (hi - lo) * r);
    const afterBreak = i > setBar;
    if (setDir === 1 && afterBreak && k.l <= fib(1, setLo!, setHi!, P.fib_top)) touched = true;
    if (setDir === -1 && afterBreak && k.h >= fib(-1, setLo!, setHi!, P.fib_top)) touched = true;

    const prev = i > 0 ? c[i - 1] : null;
    const trigLong =
      setDir === 1 && (P.entry_mode === 'Breakout' ? i === setBar : touched && k.c > k.o && prev !== null && k.c > prev.h);
    const trigShort =
      setDir === -1 && (P.entry_mode === 'Breakout' ? i === setBar : touched && k.c < k.o && prev !== null && k.c < prev.l);
    const fvgLong = !P.use_fvg || bullFvgBar >= setStart;
    const fvgShort = !P.use_fvg || bearFvgBar >= setStart;

    // Level TP/SL
    let buySignal = false;
    let sellSignal = false;
    let slLong = NaN;
    let slShort = NaN;
    let tpLong = NaN;
    let tpShort = NaN;
    if (a !== null && setLo !== null && setHi !== null) {
      slLong = setLo - a * P.sl_buffer;
      slShort = setHi + a * P.sl_buffer;
      const riskLong = k.c - slLong;
      const riskShort = slShort - k.c;
      tpLong = k.c + riskLong * P.rr;
      tpShort = k.c - riskShort * P.rr;
      const feeRound = k.c * fee * 2;
      const rrOkLong = riskLong > 0 && feeRound <= (riskLong * P.max_fee_r) / 100 && riskLong <= a * P.max_risk_atr;
      const rrOkShort = riskShort > 0 && feeRound <= (riskShort * P.max_fee_r) / 100 && riskShort <= a * P.max_risk_atr;
      const flat = pos === null;
      buySignal = flat && trigLong && okLong && fvgLong && rrOkLong;
      sellSignal = flat && trigShort && okShort && fvgShort && rrOkShort;
    }

    if (closedNow) events.push({ kind: 'close', t: k.t, closeT: k.closeT, trade: closedNow });

    const wasFlat = pos === null;
    if (buySignal || sellSignal) {
      const isBuy = buySignal;
      const sl = round(isBuy ? slLong : slShort, tick);
      const t: ProTrade = {
        side: isBuy ? 'BUY' : 'SELL',
        signalIndex: i,
        signalT: k.t,
        signalCloseT: k.closeT,
        entry: k.c,
        fill: null,
        tp: round(isBuy ? tpLong : tpShort, tick),
        sl,
        slNow: sl,
        exitIndex: null,
        exitT: null,
        exitCloseT: null,
        exit: null,
        exitBy: null,
        result: null,
      };
      trades.push(t);
      pending = t;
      events.push({ kind: 'entry', t: k.t, closeT: k.closeT, trade: t });
      setDir = 0;
    }

    // Kelola posisi terbuka: geser SL ke harga entry setelah +1R.
    if (!wasFlat && pos && P.use_be) {
      const risk = Math.abs(pos.entry - pos.sl);
      if (pos.side === 'BUY' && k.h >= pos.entry + risk) pos.slNow = Math.max(pos.slNow, round(pos.fill!, tick));
      if (pos.side === 'SELL' && k.l <= pos.entry - risk) pos.slNow = Math.min(pos.slNow, round(pos.fill!, tick));
    }
  }

  // Status terakhir (seperti panel di chart).
  const n = c.length - 1;
  const a = n >= 0 ? atr[n] : null;
  let zoneHi: number | null = null;
  let zoneLo: number | null = null;
  if (setDir !== 0 && setLo !== null && setHi !== null) {
    const fib = (r: number) => (setDir === 1 ? setHi! - (setHi! - setLo!) * r : setLo! + (setHi! - setLo!) * r);
    const zA = fib(P.fib_top);
    const zB = fib(0.786);
    zoneHi = Math.max(zA, zB);
    zoneLo = Math.min(zA, zB);
  }
  const hl = n >= 0 ? htf[n] : null;
  const status: ProState['status'] = pending
    ? 'pending'
    : pos
      ? 'open'
      : !lastOkTime
        ? 'off_hours'
        : P.entry_mode === 'Retest' && setDir !== 0
          ? 'waiting'
          : 'idle';
  return {
    events,
    trades,
    state: {
      status,
      setDir,
      touched,
      zoneHi,
      zoneLo,
      breakLevelUp: !swHBroken ? swH : null,
      breakLevelDn: !swLBroken ? swL : null,
      htfTrend: hl && hl.close !== null && hl.ema !== null ? (hl.close > hl.ema ? 'up' : 'down') : null,
      atr: a,
      open: pending ?? pos,
    },
  };
}
