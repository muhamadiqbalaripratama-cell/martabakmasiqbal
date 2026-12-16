// Terjemahan logika sinyal dari Pine Script "SMC Restore + Fibo + Alert Full" (//@version=6).
// Hanya bagian yang menghasilkan alert (BUY/SELL + TP/SL). Garis Fibonacci dan kotak OB/FVG
// di script itu hanya gambar di chart, tidak memicu alert, jadi tidak ikut dihitung.
//
// Ringkasan script:
//   atr = ta.atr(14)
//   hi/lo = swing high/low terakhir (ta.pivothigh/pivotlow 5 kiri, 5 kanan; terkonfirmasi 5 candle kemudian)
//   up mulai = true
//   BUY : not up and ta.crossover(close, hi)  → TP = (√hi + c)²,  SL = low  − atr × mult, up := true
//   SELL: up and ta.crossunder(close, lo)     → TP = (√lo − c)²,  SL = high + atr × mult, up := false
//   Alert dikirim sekali saat candle tutup.
//
// Catatan Pine v6: `and` dievaluasi malas (lazy). ta.crossover di sebelah kanan `and` hanya
// dijalankan pada candle saat `not up` benar, sehingga nilai "candle sebelumnya" di dalam
// crossover adalah nilai pada saat terakhir fungsi itu dijalankan. Perilaku itu ditiru di sini
// supaya sinyal sama dengan yang muncul di chart TradingView.

export type Candle = { t: number; o: number; h: number; l: number; c: number; closeT: number };

export type SmcParams = { constVal: number; atrMult: number };
export const DEFAULT_PARAMS: SmcParams = { constVal: 0.155, atrMult: 1.5 };

export type SmcSignal = {
  index: number;
  t: number; // waktu buka candle sinyal (ms)
  closeT: number; // waktu tutup candle sinyal (ms)
  side: 'BUY' | 'SELL';
  entry: number; // harga close candle sinyal
  level: number; // swing high (BUY) / swing low (SELL) yang ditembus
  tp: number;
  sl: number | null; // null hanya di 14 candle pertama (ATR belum ada)
};

export type SmcState = {
  up: boolean; // true = menunggu SELL, false = menunggu BUY
  hi: number | null;
  lo: number | null;
  atr: number | null;
};

const PIVOT = 5;
const ATR_LEN = 14;

// ta.pivothigh/pivotlow(src, 5, 5) pada candle i → nilai pivot di candle i-5, atau null.
// Sisi kiri harus lebih rendah (lebih tinggi untuk pivot low), sisi kanan boleh sama.
function pivotAt(src: number[], i: number, high: boolean): number | null {
  const p = i - PIVOT;
  if (p - PIVOT < 0) return null;
  const v = src[p];
  for (let k = 1; k <= PIVOT; k++) {
    const left = src[p - k];
    const right = src[p + k];
    if (high ? left >= v || right > v : left <= v || right < v) return null;
  }
  return v;
}

export function runSmc(candles: Candle[], params: SmcParams = DEFAULT_PARAMS): { signals: SmcSignal[]; state: SmcState } {
  const highs = candles.map((k) => k.h);
  const lows = candles.map((k) => k.l);
  const signals: SmcSignal[] = [];

  let atr: number | null = null;
  let trSum = 0;
  let hi: number | null = null;
  let lo: number | null = null;
  let up = true;
  // Nilai terakhir saat crossover/crossunder dijalankan (lihat catatan lazy evaluation).
  let buyPrev: { c: number; hi: number | null } | null = null;
  let sellPrev: { c: number; lo: number | null } | null = null;

  for (let i = 0; i < candles.length; i++) {
    const k = candles[i];

    // ta.atr(14) = RMA dari true range; nilai pertama = rata-rata 14 TR pertama.
    const tr = i === 0 ? k.h - k.l : Math.max(k.h - k.l, Math.abs(k.h - candles[i - 1].c), Math.abs(k.l - candles[i - 1].c));
    if (i < ATR_LEN) {
      trSum += tr;
      if (i === ATR_LEN - 1) atr = trSum / ATR_LEN;
    } else {
      atr = (atr! * (ATR_LEN - 1) + tr) / ATR_LEN;
    }

    const sh = pivotAt(highs, i, true);
    const sl = pivotAt(lows, i, false);
    if (sh !== null) hi = sh;
    if (sl !== null) lo = sl;

    // --- BUY ---
    if (!up) {
      const cross = buyPrev !== null && hi !== null && k.c > hi && buyPrev.hi !== null && buyPrev.c <= buyPrev.hi;
      buyPrev = { c: k.c, hi };
      if (cross) {
        signals.push({
          index: i,
          t: k.t,
          closeT: k.closeT,
          side: 'BUY',
          entry: k.c,
          level: hi!,
          tp: (Math.sqrt(hi!) + params.constVal) ** 2,
          sl: atr === null ? null : k.l - atr * params.atrMult,
        });
        up = true;
      }
    }

    // --- SELL ---
    if (up) {
      const cross = sellPrev !== null && lo !== null && k.c < lo && sellPrev.lo !== null && sellPrev.c >= sellPrev.lo;
      sellPrev = { c: k.c, lo };
      if (cross) {
        signals.push({
          index: i,
          t: k.t,
          closeT: k.closeT,
          side: 'SELL',
          entry: k.c,
          level: lo!,
          tp: (Math.sqrt(lo!) - params.constVal) ** 2,
          sl: atr === null ? null : k.h + atr * params.atrMult,
        });
        up = false;
      }
    }
  }

  return { signals, state: { up, hi, lo, atr } };
}
