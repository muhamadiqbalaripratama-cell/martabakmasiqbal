import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, errorText, type Asset, type Preview, type SignalRow, type Strategy } from '../api';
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
const STATUS: Record<SignalRow['status'], [string, string]> = {
  sent: ['WA terkirim', 'on'],
  failed: ['WA gagal', 'bad'],
  skipped: ['tanpa penerima', 'off'],
};

type Form = {
  id: number | null;
  asset_id: string;
  timeframe: string;
  source: 'binance' | 'hyperliquid';
  market: string;
  const_val: string;
  atr_mult: string;
  note: string;
};
const EMPTY: Form = { id: null, asset_id: '', timeframe: '1h', source: 'binance', market: '', const_val: '0.155', atr_mult: '1.5', note: '' };

const pctFrom = (v: number | null, base: number) => (v === null ? '' : ` (${v >= base ? '+' : ''}${(((v - base) / base) * 100).toFixed(2)}%)`);
const closeAt = (barIso: string, tf: string) => new Date(new Date(barIso).getTime() + (TF_MS[tf] ?? 0)).toISOString();

function SideBadge({ side }: { side: 'BUY' | 'SELL' }) {
  return <span className={`badge ${side === 'BUY' ? 'on' : 'bad'}`}>{side}</span>;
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

  const bodyOf = (f: Form) => ({
    asset_id: Number(f.asset_id),
    timeframe: f.timeframe,
    source: f.source,
    market: f.market.trim(),
    const_val: parseNumber(f.const_val) ?? NaN,
    atr_mult: parseNumber(f.atr_mult) ?? NaN,
    note: f.note,
  });
  const validate = (f: Form) => {
    if (!f.asset_id) return 'Pilih aset dulu.';
    if (parseNumber(f.const_val) === null || parseNumber(f.atr_mult) === null) return 'Math Constant dan SL ATR Multiplier harus angka.';
    return null;
  };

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
        `Disimpan (${SRC_LABEL[form.source]} ${r.market}, ${TF_LABEL[form.timeframe]}). Sinyal dicek setiap candle tutup, mulai candle berikutnya. Sinyal lama tidak dikirim.`,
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
    asset_id: String(s.asset_id),
    timeframe: s.timeframe,
    source: s.source,
    market: s.market,
    const_val: String(s.const_val),
    atr_mult: String(s.atr_mult),
    note: s.note ?? '',
  });
  const toggle = (s: Strategy, active: boolean) =>
    api(`/admin/strategies/${s.id}`, { method: 'PATCH', body: { active } }).then(load).catch(fail);
  const remove = (s: Strategy) =>
    confirm(`Hapus sinyal ${s.symbol} ${TF_LABEL[s.timeframe]} (${SRC_LABEL[s.source]} ${s.market})?`) &&
    api(`/admin/strategies/${s.id}`, { method: 'DELETE' }).then(load).catch(fail);
  const edit = (s: Strategy) => {
    setForm(formOf(s));
    setInfo(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="stack">
      <form className="card card-pad stack" onSubmit={submit}>
        <div>
          <h2 style={{ margin: 0 }}>{form.id ? 'Ubah Sinyal SMC' : 'Tambah Sinyal SMC'}</h2>
          <div className="muted small">
            Logika BUY/SELL dari Pine Script “SMC Restore + Fibo + Alert Full”, dihitung di server dari candle bursa. WA dikirim saat candle
            tutup, sama seperti alert “once per bar close” di TradingView.
          </div>
        </div>
        {err && <div className="error-box">{err}</div>}
        {info && <div className="ok-box">{info}</div>}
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
          <div className="field">
            <label>Math Constant</label>
            <input className="input num" inputMode="decimal" value={form.const_val} onChange={(e) => setForm({ ...form, const_val: e.target.value })} />
          </div>
          <div className="field">
            <label>SL ATR Multiplier</label>
            <input className="input num" inputMode="decimal" value={form.atr_mult} onChange={(e) => setForm({ ...form, atr_mult: e.target.value })} />
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label>Catatan (ikut dikirim di WA, opsional)</label>
            <input className="input" maxLength={255} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </div>
        </div>
        {selected?.source === 'gold' && (
          <div className="hint">Untuk emas dipakai candle PAXG (token emas), karena Binance/Hyperliquid tidak punya XAUUSD.</div>
        )}
        <div className="row-actions">
          <button className="btn btn-primary" disabled={!!busy}>{busy === 'save' ? 'Mengecek pasar…' : form.id ? 'Simpan Perubahan' : 'Simpan & Aktifkan'}</button>
          <button
            type="button"
            className="btn"
            disabled={!!busy}
            onClick={() => runPreview(form, `${selected?.symbol ?? ''} · ${TF_LABEL[form.timeframe]} · ${SRC_LABEL[form.source]} ${form.market || autoMarket}`)}
          >
            {busy === 'preview' ? 'Menghitung…' : 'Cek sinyal di riwayat'}
          </button>
          {form.id && <button type="button" className="btn" onClick={() => setForm(EMPTY)}>Batal</button>}
        </div>
      </form>

      {preview && <PreviewCard p={preview} onClose={() => setPreview(null)} />}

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
                    <b>{s.symbol}</b> · {TF_LABEL[s.timeframe] ?? s.timeframe} · {SRC_LABEL[s.source]} {s.market}
                  </div>
                  <div className="muted small">
                    Constant {s.const_val} · ATR × {s.atr_mult} · {s.signal_count} sinyal tercatat
                    {s.last_signal && (
                      <>
                        {' '}· terakhir <SideBadge side={s.last_signal.side} /> <span className="num">{usd(s.last_signal.entry)}</span> ({wib(closeAt(s.last_signal.bar_time, s.timeframe))})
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
                    onClick={() => runPreview(formOf(s), `${s.symbol} · ${TF_LABEL[s.timeframe]} · ${SRC_LABEL[s.source]} ${s.market}`)}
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
                    <SideBadge side={g.side} /> <b>{g.symbol}</b> · {TF_LABEL[g.timeframe] ?? g.timeframe} · {SRC_LABEL[g.source]} {g.market}{' '}
                    <span className={`badge ${STATUS[g.status][1]}`}>{STATUS[g.status][0]}</span>
                  </div>
                  <div className="small num" style={{ marginTop: 2 }}>
                    Entry {usd(g.entry)} · TP {usd(g.tp)}{pctFrom(g.tp, g.entry)} · SL {usd(g.sl)}{pctFrom(g.sl, g.entry)}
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

function PreviewCard({ p, onClose }: { p: Preview & { title: string; tf: string }; onClose: () => void }) {
  const next =
    p.waiting_for === 'BUY'
      ? p.swing_high === null
        ? 'Sinyal berikutnya: BUY, menunggu swing high terbentuk.'
        : <>Sinyal berikutnya: <SideBadge side="BUY" /> kalau candle tutup di atas swing high <b className="num">{usd(p.swing_high)}</b></>
      : p.swing_low === null
        ? 'Sinyal berikutnya: SELL, menunggu swing low terbentuk.'
        : <>Sinyal berikutnya: <SideBadge side="SELL" /> kalau candle tutup di bawah swing low <b className="num">{usd(p.swing_low)}</b></>;
  return (
    <div className="card">
      <div className="card-pad stack" style={{ gap: 8, paddingBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <div style={{ flex: 1 }}>
            <h2 style={{ margin: 0 }}>Sinyal di riwayat · {p.title}</h2>
            <div className="muted small">
              Dihitung dari {p.candles} candle terakhir ({wib(p.from)} – {wib(p.last_close_at)}). Cocokkan dengan chart TradingView di bursa &
              timeframe yang sama.
            </div>
          </div>
          <button className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Tutup">✕</button>
        </div>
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
