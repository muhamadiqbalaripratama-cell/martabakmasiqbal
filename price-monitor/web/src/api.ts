export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public detail?: string,
  ) {
    super(code);
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    /* kosong */
  }
  if (!res.ok) throw new ApiError(res.status, String(data.error ?? `http_${res.status}`), (data.detail ?? data.error) as string);
  return data as T;
}

const MESSAGES: Record<string, string> = {
  invalid_credentials: 'Username atau password salah.',
  too_many_attempts: 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.',
  credentials_required: 'Isi username dan password.',
  invalid_input: 'Data belum lengkap atau tidak valid.',
  coin_not_found: 'Koin tidak ditemukan di CoinGecko.',
  price_check_failed: 'Gagal mengecek harga koin. Coba lagi sebentar.',
  search_failed: 'Pencarian gagal (CoinGecko sedang sibuk). Coba lagi sebentar.',
  phone_exists: 'Nomor ini sudah terdaftar.',
  invalid_phone: 'Nomor WA tidak valid.',
  wrong_password: 'Password lama salah.',
  password_too_short: 'Password baru minimal 8 karakter.',
  unauthorized: 'Sesi berakhir, silakan login lagi.',
  market_unavailable: 'Pasar tidak ditemukan atau data candle tidak bisa diambil.',
  bad_htf: 'Timeframe besar harus lebih besar dari timeframe chart dan kelipatannya (mis. chart 1 jam → 4 jam).',
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'invalid_phone' && e.detail && e.detail !== e.code)
      return `Nomor WA tidak valid: “${e.detail}”. Tulis nomornya saja (9–15 angka), mis. 081234567890 atau +62 812-3456-7890.`;
    return MESSAGES[e.code] ?? e.detail ?? e.code;
  }
  return e instanceof Error ? e.message : String(e);
}

export type Asset = {
  id: number;
  symbol: string;
  name: string;
  source: 'coingecko' | 'gold';
  source_id?: string;
  image_url: string | null;
  price: number | null;
  change_24h: number | null;
  price_at: string | null;
  last_feed?: string | null;
  active?: number;
  active_alerts?: number;
  feed_mode?: 'auto' | 'binance' | 'hyperliquid' | 'coingecko';
  feed?: 'binance' | 'hyperliquid' | 'coingecko' | null;
  binance_symbol?: string | null;
  hl_coin?: string | null;
};

export type AlertKind = 'above' | 'below' | 'pct_up' | 'pct_down';

export type Alert = {
  id: number;
  asset_id: number;
  symbol: string;
  asset_name: string;
  price: number | null;
  change_24h: number | null;
  kind: AlertKind;
  target: number;
  repeat_mode: 'once' | 'repeat';
  cooldown_min: number;
  note: string | null;
  active: number;
  armed: number;
  last_triggered_at: string | null;
  trigger_count: number;
};

export type Recipient = { id: number; name: string; phone: string; active: number };

export type Notification = {
  id: number;
  alert_id: number | null;
  symbol: string | null;
  price: number | null;
  message: string;
  targets: string;
  status: 'sent' | 'failed' | 'skipped';
  error: string | null;
  created_at: string;
};

export type ProParams = {
  entry_mode: 'Breakout' | 'Retest';
  swing_len: number;
  disp_mult: number;
  fib_top: number;
  expiry_bars: number;
  use_htf: boolean;
  htf: string;
  htf_len: number;
  use_adx: boolean;
  adx_min: number;
  use_sess: boolean;
  sess_start: number;
  sess_end: number;
  skip_weekend: boolean;
  use_fvg: boolean;
  rr: number;
  sl_buffer: number;
  max_risk_atr: number;
  fee_pct: number;
  max_fee_r: number;
  use_be: boolean;
};

export type StrategyKind = 'smc' | 'pro';

export type Strategy = {
  id: number;
  kind: StrategyKind;
  params: ProParams | null;
  asset_id: number;
  symbol: string;
  asset_name: string;
  timeframe: string;
  source: 'binance' | 'hyperliquid';
  market: string;
  const_val: number;
  atr_mult: number;
  note: string | null;
  active: number;
  last_bar_t: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  signal_count: number;
  last_signal: {
    side: 'BUY' | 'SELL';
    event: 'entry' | 'close';
    result: 'PROFIT' | 'LOSS' | null;
    entry: number;
    exit_price: number | null;
    tp: number;
    sl: number | null;
    bar_time: string;
  } | null;
};

export type SignalRow = {
  id: number;
  strategy_id: number;
  symbol: string;
  timeframe: string;
  source: 'binance' | 'hyperliquid';
  market: string;
  bar_time: string;
  side: 'BUY' | 'SELL';
  event: 'entry' | 'close';
  result: 'PROFIT' | 'LOSS' | null;
  exit_price: number | null;
  entry: number;
  level: number | null;
  tp: number;
  sl: number | null;
  status: 'sent' | 'failed' | 'skipped';
  created_at: string;
};

export type ProTradeRow = {
  side: 'BUY' | 'SELL';
  close_at: string;
  entry: number;
  tp: number;
  sl: number;
  exit: number | null;
  exit_at: string | null;
  exit_by: 'TP' | 'SL' | null;
  result: 'PROFIT' | 'LOSS' | null;
};

export type ProPreview = {
  status: 'idle' | 'waiting' | 'pending' | 'open' | 'off_hours';
  set_dir: 0 | 1 | -1;
  touched: boolean;
  zone_hi: number | null;
  zone_lo: number | null;
  break_up: number | null;
  break_dn: number | null;
  htf_trend: 'up' | 'down' | null;
  use_htf: boolean;
  entry_mode: 'Breakout' | 'Retest';
  wins: number;
  closed: number;
  open: { side: 'BUY' | 'SELL'; entry: number; fill: number | null; tp: number; sl: number; close_at: string } | null;
  trades: ProTradeRow[];
};

export type Preview = {
  kind: StrategyKind;
  pro?: ProPreview;
  market: string;
  candles: number;
  from: string;
  last_close_at: string;
  last_close: number;
  waiting_for?: 'BUY' | 'SELL';
  swing_high?: number | null;
  swing_low?: number | null;
  atr?: number | null;
  signals: { side: 'BUY' | 'SELL'; bar_time: string; close_at: string; entry: number; level: number; tp: number; sl: number | null }[];
};
