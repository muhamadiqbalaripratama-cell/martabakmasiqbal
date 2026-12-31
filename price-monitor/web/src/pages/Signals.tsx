import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  api,
  ApiError,
  errorText,
  type Asset,
  type Preview,
  type ProParams,
  type ProPreview,
  type SignalRow,
  type Strategy,
  type StrategyKind,
} from '../api';
import { Switch } from '../components/ui';
import { parseNumber, usd, wib } from '../format';

const TIMEFRAMES: [string, string, number][] = [
  ['1m', '1 menit', 60_000],
  ['5m', '5 menit', 5 * 60_000],
  ['15m', '15 menit', 15 * 60_000],
  ['30m', '30 menit', 30 * 60_000],
  ['1h', '1 jam', 3600_000],
  ['2h', '2 jam', 2 * 3600_000],
  ['4h', '4 jam', 4 * 3600_000],
  ['8h', '8 jam', 8 * 3600_000],
  ['12h', '12 jam', 12 * 3600_000],
  ['1d', '1 hari', 24 * 3600_000],
];
const TF_LABEL = Object.fromEntries(TIMEFRAMES.map(([k, l]) => [k, l]));
const TF_MS = Object.fromEntries(TIMEFRAMES.map(([k, , ms]) => [k, ms]));
const SRC_LABEL = { binance: 'Binance', hyperliquid: 'Hyperliquid' } as const;
const KIND_LABEL: Record<StrategyKind, string> = { smc: 'SMC Restore', pro: 'SMC Retest Pro' };
const STATUS: Record<SignalRow['status'], [string, string]> = {
  sent: ['WA terkirim', 'on'],
  failed: ['WA gagal', 'bad'],
  skipped: ['tanpa penerima', 'off'],
};

const PRO_DEFAULTS: ProParams = {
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
type NumKey = { [K in keyof ProParams]: ProParams[K] extends number ? K : never }[keyof ProParams];
type BoolKey = { [K in keyof ProParams]: ProParams[K] extends boolean ? K : never }[keyof ProParams];
// Angka pro disimpan sebagai teks selama diketik.
type ProForm = Omit<ProParams, NumKey> & Record<NumKey, string>;
const toProForm = (p: ProParams): ProForm => {
  const out = { ...p } as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) if (typeof v === 'number') out[k] = String(v);
  return out as ProForm;
};

type Form = {
  id: number | null;
  kind: StrategyKind;
  asset_id: string;
  timeframe: string;
  source: 'binance' | 'hyperliquid';
  market: string;
  const_val: string;
  atr_mult: string;
  note: string;
  pro: ProForm;
};
const EMPTY: Form = {
  id: null,
  kind: 'smc',
  asset_id: '',
  timeframe: '1h',
  source: 'binance',
  market: '',
  const_val: '0.155',
  atr_mult: '1.5',
  note: '',
  pro: toProForm(PRO_DEFAULTS),
};

const pctFrom = (v: number | null, base: number) => (v === null ? '' : ` (${v >= base ? '+' : ''}${(((v - base) / base) * 100).toFixed(2)}%)`);
const closeAt = (barIso: string, tf: string) => new Date(new Date(barIso).getTime() + (TF_MS[tf] ?? 0)).toISOString();

function SideBadge({ side }: { side: 'BUY' | 'SELL' }) {
  return <span className={`badge ${side === 'BUY' ? 'on' : 'bad'}`}>{side}</span>;
}
function ResultBadge({ result }: { result: 'PROFIT' | 'LOSS' }) {
  return <span className={`badge ${result === 'PROFIT' ? 'on' : 'bad'}`}>{result === 'PROFIT' ? '✓ PROFIT' : '✕ LOSS'}</span>;
}

function proSummary(p: ProParams, tf: string): string {
  const parts = [p.entry_mode, `RR 1:${p.rr}`];
  if (p.use_htf) parts.push(`tren ${TF_LABEL[p.htf] ?? p.htf} (EMA ${p.htf_len})`);
  if (p.use_adx) parts.push(`ADX ≥ ${p.adx_min}`);
  if (p.use_sess) parts.push(`jam ${p.sess_start}–${p.sess_end} WIB`);
  if (p.skip_weekend) parts.push('tanpa akhir pekan');
  if (p.use_fvg) parts.push('wajib FVG');
  if (p.use_be) parts.push('SL ke entry di +1R');
  return parts.join(' · ');
}

export function Signals({ onExpired }: { onExpired: () => void }) {
  const [list, setList] = useState<Strategy[] | null>(null);
  const [signals, setSignals] = useState<SignalRow[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [form, setForm] = useState<Form>(EMPTY);
  const [preview, setPreview] = useState<(Preview & { title: string; tf: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'preview' | null>(null);

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.status === 401) return onExpired();
    setErr(errorText(e));
  };
  const load = () =>
    Promise.all([
      api<{ strategies: Strategy[] }>('/admin/strategies'),
      api<{ signals: SignalRow[] }>('/admin/signals?limit=50'),
      api<{ assets: Asset[] }>('/admin/assets'),
    ])
      .then(([a, b, c]) => {
        setList(a.strategies);
        setSignals(b.signals);
        setAssets(c.assets.filter((x) => x.active));
      })
      .catch(fail);
  useEffect(() => {
    load();
  }, []);

  const selected = assets.find((a) => String(a.id) === form.asset_id);
  const autoMarket = selected
    ? form.source === 'binance'
      ? selected.source === 'gold'
        ? 'PAXGUSDT'
        : (selected.binance_symbol ?? `${selected.symbol}USDT`)
      : selected.source === 'gold'
        ? 'PAXG'
        : (selected.hl_coin ?? selected.symbol)
    : '';

  const setPro = (patch: Partial<ProForm>) => setForm((f) => ({ ...f, pro: { ...f.pro, ...patch } }));

  const proParamsOf = (pf: ProForm): ProParams | string => {
    const out = { ...pf } as unknown as Record<string, unknown>;
    for (const k of Object.keys(PRO_DEFAULTS) as (keyof ProParams)[]) {
      if (typeof PRO_DEFAULTS[k] === 'number') {
        const n = parseNumber(String(pf[k]));
        if (n === null) return `Isian “${k}” harus angka.`;
        out[k] = n;
      }
    }
    return out as ProParams;
  };

  const bodyOf = (f: Form) => ({
    kind: f.kind,
    asset_id: Number(f.asset_id),
    timeframe: f.timeframe,
    source: f.source,
    market: f.market.trim(),
    const_val: parseNumber(f.const_val) ?? NaN,
    atr_mult: parseNumber(f.atr_mult) ?? NaN,
    note: f.note,
    params: f.kind === 'pro' ? proParamsOf(f.pro) : undefined,
  });
  const validate = (f: Form) => {
    if (!f.asset_id) return 'Pilih aset dulu.';
    if (f.kind === 'smc' && (parseNumber(f.const_val) === null || parseNumber(f.atr_mult) === null))
      return 'Math Constant dan SL ATR Multiplier harus angka.';
    if (f.kind === 'pro') {
      const p = proParamsOf(f.pro);
      if (typeof p === 'string') return p;
    }
    return null;
  };

  const titleOf = (kind: StrategyKind, sym: string, tf: string, src: Form['source'], market: string) =>
    `${KIND_LABEL[kind]} · ${sym} · ${TF_LABEL[tf]} · ${SRC_LABEL[src]} ${market}`;

  const runPreview = async (f: Form, title: string) => {
    const v = validate(f);
    if (v) return setErr(v);
    setErr(null);
    setBusy('preview');
    try {
      const r = await api<Preview>('/admin/strategies/preview', { method: 'POST', body: bodyOf(f) });
      setPreview({ ...r, title, tf: f.timeframe });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setInfo(null);
    const v = validate(form);
    if (v) return setErr(v);
    setBusy('save');
    try {
      const r = form.id
        ? await api<{ market: string }>(`/admin/strategies/${form.id}`, { method: 'PUT', body: bodyOf(form) })
        : await api<{ market: string }>('/admin/strategies', { method: 'POST', body: bodyOf(form) });
      setInfo(
        `Disimpan: ${KIND_LABEL[form.kind]}, ${SRC_LABEL[form.source]} ${r.market}, ${TF_LABEL[form.timeframe]}. Dicek setiap candle tutup, mulai candle berikutnya. Sinyal lama tidak dikirim.`,
      );
      setForm(EMPTY);
      await load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const formOf = (s: Strategy): Form => ({
    id: s.id,
    kind: s.kind,
    asset_id: String(s.asset_id),
    timeframe: s.timeframe,
    source: s.source,
    market: s.market,
    const_val: String(s.const_val),
    atr_mult: String(s.atr_mult),
    note: s.note ?? '',
    pro: toProForm(s.params ?? PRO_DEFAULTS),
  });
  const toggle = (s: Strategy, active: boolean) =>
    api(`/admin/strategies/${s.id}`, { method: 'PATCH', body: { active } }).then(load).catch(fail);
  const remove = (s: Strategy) =>
    confirm(`Hapus ${KIND_LABEL[s.kind]} ${s.symbol} ${TF_LABEL[s.timeframe]} (${SRC_LABEL[s.source]} ${s.market})?`) &&
    api(`/admin/strategies/${s.id}`, { method: 'DELETE' }).then(load).catch(fail);
  const edit = (s: Strategy) => {
    setForm(formOf(s));
    setInfo(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const chooseKind = (kind: StrategyKind) => {
    if (kind === 'pro' && !form.id) {
      // Script ini dibuat & diuji untuk BTC 1 jam.
      const btc = assets.find((a) => a.symbol === 'BTC');
      setForm({ ...form, kind, timeframe: '1h', asset_id: form.asset_id || (btc ? String(btc.id) : '') });
    } else setForm({ ...form, kind });
  };

  const P = form.pro;
  const numField = (k: NumKey, label: string, hint?: string) => (
    <div className="field">
      <label>{label}</label>
      <input className="input num" inputMode="decimal" value={P[k]} onChange={(e) => setPro({ [k]: e.target.value } as Partial<ProForm>)} />
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
  const toggleField = (k: BoolKey, label: string, extra?: ReactNode) => (
    <div className="field" style={{ gridColumn: '1 / -1' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Switch on={P[k]} onChange={(v) => setPro({ [k]: v } as Partial<ProForm>)} label={label} />
        <span className="small">{label}</span>
        {extra}
      </div>
    </div>
  );
  const htfOptions = TIMEFRAMES.filter(([k, , ms]) => ms > (TF_MS[form.timeframe] ?? 0) && ms % (TF_MS[form.timeframe] ?? 1) === 0);

  return (
    <div className="stack">
      <form className="card card-pad stack" onSubmit={submit}>
        <div>
          <h2 style={{ margin: 0 }}>{form.id ? 'Ubah Sinyal' : 'Tambah Sinyal'}</h2>
          <div className="muted small">
            Logika Pine Script dihitung di server dari candle bursa. WA dikirim saat candle tutup, sama seperti alert “once per bar close”
            di TradingView.
          </div>
        </div>
        {err && <div className="error-box">{err}</div>}
        {info && <div className="ok-box">{info}</div>}
        <div className="seg" role="tablist" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
          {(['smc', 'pro'] as StrategyKind[]).map((k) => (
            <button key={k} type="button" className={form.kind === k ? 'active' : ''} onClick={() => chooseKind(k)}>
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>
        <div className="hint" style={{ marginTop: -8 }}>
          {form.kind === 'smc'
            ? 'Script pertama: BUY/SELL saat close menembus swing terakhir. TP dengan rumus akar, SL dengan ATR.'
            : 'Script kedua (khusus BTC 1 jam): break struktur + filter tren 4 jam, TP/SL dengan Risk Reward. Ada WA saat entry dan saat posisi selesai (PROFIT/LOSS).'}
        </div>
        <div className="form-grid">
          <div className="field">
            <label>Aset</label>
            <select className="input" value={form.asset_id} onChange={(e) => setForm({ ...form, asset_id: e.target.value, market: '' })}>
              <option value="">— pilih —</option>
              {assets.map((a) => (
                <option key={a.id} value={a.id}>{a.symbol} · {a.name}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Timeframe</label>
            <select className="input" value={form.timeframe} onChange={(e) => setForm({ ...form, timeframe: e.target.value })}>
              {TIMEFRAMES.map(([k, l]) => (
                <option key={k} value={k}>{l}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Data candle dari</label>
            <select className="input" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value as Form['source'], market: '' })}>
              <option value="binance">Binance (spot)</option>
              <option value="hyperliquid">Hyperliquid (perp)</option>
            </select>
          </div>
          <div className="field">
            <label>Pasar</label>
            <input className="input" placeholder={autoMarket ? `otomatis: ${autoMarket}` : 'otomatis'} value={form.market} onChange={(e) => setForm({ ...form, market: form.source === 'binance' ? e.target.value.toUpperCase() : e.target.value.trim() })} />
          </div>
          {form.kind === 'smc' ? (
            <>
              <div className="field">
                <label>Math Constant</label>
                <input className="input num" inputMode="decimal" value={form.const_val} onChange={(e) => setForm({ ...form, const_val: e.target.value })} />
              </div>
              <div className="field">
                <label>SL ATR Multiplier</label>
                <input className="input num" inputMode="decimal" value={form.atr_mult} onChange={(e) => setForm({ ...form, atr_mult: e.target.value })} />
              </div>
            </>
          ) : (
            <>
              <div className="field">
                <label>Mode Entry</label>
                <select className="input" value={P.entry_mode} onChange={(e) => setPro({ entry_mode: e.target.value as ProParams['entry_mode'] })}>
                  <option value="Breakout">Breakout (langsung saat tembus)</option>
                  <option value="Retest">Retest (tunggu harga kembali)</option>
                </select>
              </div>
              {numField('rr', 'Target Risk Reward', '2 = TP dua kali jarak SL')}
              {toggleField(
                'use_htf',
                'Filter tren timeframe besar',
                P.use_htf && (
                  <>
                    <select className="input" style={{ width: 'auto' }} value={P.htf} onChange={(e) => setPro({ htf: e.target.value })}>
                      {htfOptions.map(([k, l]) => (
                        <option key={k} value={k}>{l}</option>
                      ))}
                    </select>
                    <span className="small muted">EMA</span>
                    <input className="input num" style={{ width: 70 }} inputMode="numeric" value={P.htf_len} onChange={(e) => setPro({ htf_len: e.target.value })} />
                  </>
                ),
              )}
            </>
          )}
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label>Catatan (ikut dikirim di WA, opsional)</label>
            <input className="input" maxLength={255} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </div>
        </div>
        {form.kind === 'pro' && (
          <details>
            <summary className="small" style={{ cursor: 'pointer', fontWeight: 600 }}>Pengaturan lanjutan (biarkan bawaan kalau ragu)</summary>
            <div className="form-grid" style={{ marginTop: 12 }}>
              {numField('swing_len', 'Panjang Swing')}
              {numField('disp_mult', 'Min. body candle break (× ATR)')}
              {numField('fib_top', 'Zona retest: awal (Fibo)', 'Hanya untuk mode Retest')}
              {numField('expiry_bars', 'Setup kedaluwarsa (candle)')}
              {numField('sl_buffer', 'Buffer SL (× ATR)')}
              {numField('max_risk_atr', 'Jarak SL maksimum (× ATR)')}
              {numField('fee_pct', 'Fee exchange per sisi (%)')}
              {numField('max_fee_r', 'Fee maksimum (% dari risiko)')}
              {toggleField('use_be', 'Geser SL ke entry setelah +1R')}
              {toggleField('use_fvg', 'Wajib ada FVG di impuls')}
              {toggleField(
                'use_adx',
                'Filter ADX (hindari sideways)',
                P.use_adx && (
                  <>
                    <span className="small muted">minimum</span>
                    <input className="input num" style={{ width: 70 }} inputMode="decimal" value={P.adx_min} onChange={(e) => setPro({ adx_min: e.target.value })} />
                  </>
                ),
              )}
              {toggleField(
                'use_sess',
                'Filter jam trading (WIB)',
                P.use_sess && (
                  <>
                    <input className="input num" style={{ width: 60 }} inputMode="numeric" value={P.sess_start} onChange={(e) => setPro({ sess_start: e.target.value })} />
                    <span className="small muted">sampai</span>
                    <input className="input num" style={{ width: 60 }} inputMode="numeric" value={P.sess_end} onChange={(e) => setPro({ sess_end: e.target.value })} />
                    <span className="small muted">(jam, mis. 14 – 23)</span>
                  </>
                ),
              )}
              {toggleField('skip_weekend', 'Lewati Sabtu & Minggu (WIB)')}
            </div>
          </details>
        )}
        {selected?.source === 'gold' && (
          <div className="hint">Untuk emas dipakai candle PAXG (token emas), karena Binance/Hyperliquid tidak punya XAUUSD.</div>
        )}
        {form.kind === 'pro' && selected && (selected.symbol !== 'BTC' || form.timeframe !== '1h') && (
          <div className="warn-box small">Script ini dibuat dan diuji untuk BTC timeframe 1 jam. Di aset/timeframe lain hasilnya bisa berbeda.</div>
        )}
        <div className="row-actions">
          <button className="btn btn-primary" disabled={!!busy}>{busy === 'save' ? 'Mengecek pasar…' : form.id ? 'Simpan Perubahan' : 'Simpan & Aktifkan'}</button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            onClick={() => runPreview(form, titleOf(form.kind, selected?.symbol ?? '', form.timeframe, form.source, form.market || autoMarket))}
          >
            {busy === 'preview' ? 'Menghitung…' : 'Cek sinyal di riwayat'}
          </button>
          {form.id && <button type="button" className="btn" onClick={() => setForm(EMPTY)}>Batal</button>}
        </div>
      </form>

      {preview && (preview.pro ? <ProPreviewCard p={preview} pro={preview.pro} onClose={() => setPreview(null)} /> : <PreviewCard p={preview} onClose={() => setPreview(null)} />)}

      <div className="card">
        <div className="card-pad" style={{ paddingBottom: 4 }}><h2>Daftar Sinyal</h2></div>
        {list === null ? (
          <div className="empty">Memuat…</div>
        ) : list.length === 0 ? (
          <div className="empty">Belum ada. Tambahkan di atas, mis. BTC · 1 jam · Binance.</div>
        ) : (
          <div className="list">
            {list.map((s) => (
              <div key={s.id} className="row" style={{ opacity: s.active ? 1 : 0.6 }}>
                <Switch on={!!s.active} onChange={(v) => toggle(s, v)} label="Aktif" />
                <div className="row-main">
                  <div>
                    <span className={`badge ${s.kind === 'pro' ? 'gold' : ''}`}>{KIND_LABEL[s.kind]}</span> <b>{s.symbol}</b> ·{' '}
                    {TF_LABEL[s.timeframe] ?? s.timeframe} · {SRC_LABEL[s.source]} {s.market}
                  </div>
                  <div className="muted small">
                    {s.kind === 'pro' && s.params ? proSummary(s.params, s.timeframe) : <>Constant {s.const_val} · ATR × {s.atr_mult}</>} ·{' '}
                    {s.signal_count} kejadian tercatat
                    {s.last_signal && (
                      <>
                        {' '}· terakhir <SideBadge side={s.last_signal.side} />
                        {s.last_signal.result && <> <ResultBadge result={s.last_signal.result} /></>}{' '}
                        <span className="num">{usd(s.last_signal.event === 'close' ? s.last_signal.exit_price : s.last_signal.entry)}</span> (
                        {wib(closeAt(s.last_signal.bar_time, s.timeframe))})
                      </>
                    )}
                    {s.note && <> · “{s.note}”</>}
                  </div>
                  {!!s.active && s.last_error && <div className="small" style={{ color: 'var(--down)' }}>Gagal mengambil candle: {s.last_error}</div>}
                  {!!s.active && !s.last_error && s.last_checked_at && <div className="muted small">Dicek {wib(s.last_checked_at)}</div>}
                </div>
                <div className="row-actions">
                  <button
                    className="btn btn-sm"
                    disabled={!!busy}
                    onClick={() => runPreview(formOf(s), titleOf(s.kind, s.symbol, s.timeframe, s.source, s.market))}
                  >
                    Riwayat
                  </button>
                  <button className="btn btn-sm" onClick={() => edit(s)}>Ubah</button>
                  <button className="btn btn-sm btn-danger" onClick={() => remove(s)}>Hapus</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-pad" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 4 }}>
          <h2 style={{ margin: 0, flex: 1 }}>Sinyal Terkirim</h2>
          <button className="btn btn-sm" onClick={load}>Muat ulang</button>
        </div>
        {signals.length === 0 ? (
          <div className="empty">Belum ada sinyal yang muncul sejak sinyal diaktifkan.</div>
        ) : (
          <div className="list">
            {signals.map((g) => (
              <div key={g.id} className="row">
                <div className="row-main">
                  <div>
                    <SideBadge side={g.side} />
                    {g.event === 'close' && g.result && <> <ResultBadge result={g.result} /></>} <b>{g.symbol}</b> ·{' '}
                    {TF_LABEL[g.timeframe] ?? g.timeframe} · {SRC_LABEL[g.source]} {g.market}{' '}
                    <span className={`badge ${STATUS[g.status][1]}`}>{STATUS[g.status][0]}</span>
                  </div>
                  <div className="small num" style={{ marginTop: 2 }}>
                    {g.event === 'close' ? (
                      <>
                        Posisi selesai · entry terisi {usd(g.entry)} → exit {usd(g.exit_price)}
                        {g.exit_price !== null && pctFrom(g.exit_price, g.entry)}
                      </>
                    ) : (
                      <>
                        Entry {usd(g.entry)} · TP {usd(g.tp)}
                        {pctFrom(g.tp, g.entry)} · SL {usd(g.sl)}
                        {pctFrom(g.sl, g.entry)}
                      </>
                    )}
                  </div>
                  <div className="muted small">Candle tutup {wib(closeAt(g.bar_time, g.timeframe))}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PreviewHead({ p, onClose }: { p: Preview & { title: string }; onClose: () => void }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ flex: 1 }}>
        <h2 style={{ margin: 0 }}>Riwayat · {p.title}</h2>
        <div className="muted small">
          Dihitung dari {p.candles} candle terakhir ({wib(p.from)} – {wib(p.last_close_at)}). Cocokkan dengan chart TradingView di bursa &
          timeframe yang sama.
        </div>
      </div>
      <button className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Tutup">✕</button>
    </div>
  );
}

function PreviewCard({ p, onClose }: { p: Preview & { title: string; tf: string }; onClose: () => void }) {
  const next =
    p.waiting_for === 'BUY'
      ? p.swing_high == null
        ? 'Sinyal berikutnya: BUY, menunggu swing high terbentuk.'
        : <>Sinyal berikutnya: <SideBadge side="BUY" /> kalau candle tutup di atas swing high <b className="num">{usd(p.swing_high)}</b></>
      : p.swing_low == null
        ? 'Sinyal berikutnya: SELL, menunggu swing low terbentuk.'
        : <>Sinyal berikutnya: <SideBadge side="SELL" /> kalau candle tutup di bawah swing low <b className="num">{usd(p.swing_low)}</b></>;
  return (
    <div className="card">
      <div className="card-pad stack" style={{ gap: 8, paddingBottom: 8 }}>
        <PreviewHead p={p} onClose={onClose} />
        <div className="small">
          Close terakhir <b className="num">{usd(p.last_close)}</b> · {next}
        </div>
      </div>
      {p.signals.length === 0 ? (
        <div className="empty">Tidak ada sinyal BUY/SELL di rentang ini.</div>
      ) : (
        <div className="list">
          {p.signals.map((g) => (
            <div key={g.bar_time + g.side} className="row">
              <div className="row-main">
                <div>
                  <SideBadge side={g.side} /> <span className="muted small">candle tutup {wib(g.close_at)}</span>
                </div>
                <div className="small num" style={{ marginTop: 2 }}>
                  Entry {usd(g.entry)} · TP {usd(g.tp)}{pctFrom(g.tp, g.entry)} · SL {usd(g.sl)}{pctFrom(g.sl, g.entry)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ProPreviewCard({ p, pro, onClose }: { p: Preview & { title: string; tf: string }; pro: ProPreview; onClose: () => void }) {
  const dirTxt = pro.set_dir === 1 ? 'BUY' : 'SELL';
  let box: ReactNode;
  let cls = 'info-box';
  if (pro.status === 'pending' && pro.open) {
    cls = pro.open.side === 'BUY' ? 'ok-box' : 'error-box';
    box = (
      <>
        <b>{pro.open.side} SEKARANG</b> (candle tutup {wib(pro.open.close_at)}). Pasang SL dan TP: entry {usd(pro.open.entry)} · TP {usd(pro.open.tp)} · SL{' '}
        {usd(pro.open.sl)}
      </>
    );
  } else if (pro.status === 'open' && pro.open) {
    box = (
      <>
        <b>{pro.open.side} SEDANG BERJALAN</b>. Jangan entry baru. Entry terisi {usd(pro.open.fill)} · TP {usd(pro.open.tp)} · SL {usd(pro.open.sl)}
      </>
    );
  } else if (pro.status === 'off_hours') {
    box = <><b>DI LUAR JAM TRADING</b>. Jangan entry dulu.</>;
  } else if (pro.status === 'waiting') {
    cls = 'warn-box';
    box = pro.touched ? (
      <><b>SIAP-SIAP {dirTxt}</b>. Harga sudah masuk zona, tunggu candle konfirmasi {dirTxt}.</>
    ) : (
      <>
        <b>SIAP-SIAP {dirTxt}</b>. Tunggu harga {pro.set_dir === 1 ? 'turun' : 'naik'} ke zona {usd(pro.zone_lo)} – {usd(pro.zone_hi)}.
      </>
    );
  } else {
    const allowBuy = !pro.use_htf || pro.htf_trend === 'up';
    const allowSell = !pro.use_htf || pro.htf_trend === 'down';
    box = (
      <>
        <b>TIDAK ADA SINYAL</b>. Jangan entry dulu.
        {pro.use_htf && pro.htf_trend && <> Tren timeframe besar sedang <b>{pro.htf_trend === 'up' ? 'naik' : 'turun'}</b>, jadi hanya {allowBuy ? 'BUY' : 'SELL'} yang diizinkan.</>}
        {allowBuy && pro.break_up !== null && <> Setup BUY kalau candle kuat tutup di atas <b className="num">{usd(pro.break_up)}</b>.</>}
        {allowSell && pro.break_dn !== null && <> Setup SELL kalau candle kuat tutup di bawah <b className="num">{usd(pro.break_dn)}</b>.</>}
      </>
    );
  }
  const winPct = pro.closed ? Math.round((pro.wins / pro.closed) * 100) : 0;
  return (
    <div className="card">
      <div className="card-pad stack" style={{ gap: 8, paddingBottom: 8 }}>
        <PreviewHead p={p} onClose={onClose} />
        <div className={`${cls} small`} style={cls === 'info-box' ? { background: 'var(--surface-2)', padding: '10px 12px', borderRadius: 10 } : undefined}>
          {box}
        </div>
        <div className="small">
          Close terakhir <b className="num">{usd(p.last_close)}</b> · Hasil di rentang ini: <b>{pro.wins} profit dari {pro.closed} posisi</b>
          {pro.closed > 0 && <> ({winPct}%)</>}
        </div>
      </div>
      {pro.trades.length === 0 ? (
        <div className="empty">Tidak ada posisi di rentang ini.</div>
      ) : (
        <div className="list">
          {pro.trades.map((t) => (
            <div key={t.close_at + t.side} className="row">
              <div className="row-main">
                <div>
                  <SideBadge side={t.side} /> {t.result ? <ResultBadge result={t.result} /> : <span className="badge gold">berjalan</span>}{' '}
                  <span className="muted small">sinyal {wib(t.close_at)}</span>
                </div>
                <div className="small num" style={{ marginTop: 2 }}>
                  Entry {usd(t.entry)} · TP {usd(t.tp)}{pctFrom(t.tp, t.entry)} · SL {usd(t.sl)}{pctFrom(t.sl, t.entry)}
                </div>
                {t.exit !== null && t.exit_at && (
                  <div className="muted small">
                    Selesai {wib(t.exit_at)} di {usd(t.exit)} ({t.exit_by === 'TP' ? 'TP' : 'SL'})
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
