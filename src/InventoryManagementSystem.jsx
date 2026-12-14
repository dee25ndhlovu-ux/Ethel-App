import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import {
  api, ApiError, loadSession, saveSession, forgetSync, hasSyncedBefore, diffToOps, applyOps,
  loadOutbox, saveOutbox, loadCursor, loadServerCopy, mergeServerChanges, saveServerCopy,
} from './sync.js';

/* =====================================================================
   OCTAVIOUS · STOCK, DELIVERIES & TILL (single-file prototype)
   ---------------------------------------------------------------------
   • Everything is saved in this browser's localStorage, and other open
     tabs on the same device stay in sync through the "storage" event.
   • Barcode input: USB/Bluetooth scanner guns type into the always-focused
     scan bar and press Enter. Phones use the camera (BarcodeDetector,
     Chrome on Android) or the simulated scan buttons under the camera.
   • Routing: box barcode → +1 box into stock (blue, chime).
              piece barcode or Sell button → −1 from stock (green, bleep).
   • Each product has one count: in stock. (The server keeps two columns from an older
     shelf/storeroom design; this app adds them together and changes only the total.)
   ===================================================================== */

const KEYS = {
  products: 'vibe_inventory_products',
  tx: 'vibe_inventory_tx_log',
  log: 'vibe_inventory_activity',
  welcomed: 'vibe_inventory_welcomed',
  demo: 'vibe_inventory_demo',
  name: 'vibe_inventory_user_name',
  lastUser: 'octavious_last_user', // who last logged in on this device
};

/* ---------- small helpers ---------- */

function loadJSON(key, fallback) {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    const value = raw ? JSON.parse(raw) : fallback;
    return Array.isArray(fallback) && !Array.isArray(value) ? fallback : value;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the app keeps working for this session */
  }
}

const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const toInt = (v, fallback = 0) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};
const toMoney = (v) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};
const fmt = (n) => `${n < -0.004 ? '−' : ''}$${Math.abs(n || 0).toFixed(2)}`;
const unitCost = (p) => (p.units_per_box > 0 ? (p.bulk_buying_price || 0) / p.units_per_box : 0);
const isLow = (p) => p.shelf_stock < p.reorder_level;
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// Dates as people say them: "Today, 14:05", "Yesterday, 09:12", "Thu 10 Dec, 16:40" (year added if not this year).
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const dayWord = (t, long = false) => {
  const d = new Date(t); const now = new Date(); const yest = new Date(now); yest.setDate(now.getDate() - 1);
  if (sameDay(d, now)) return 'Today';
  if (sameDay(d, yest)) return 'Yesterday';
  const opts = long ? { weekday: 'long', day: 'numeric', month: 'long' } : { weekday: 'short', day: 'numeric', month: 'short' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts);
};
const when = (t) => `${dayWord(t)}, ${clock(t)}`;
const exactWhen = (t) => new Date(t).toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
// What happened, in words; the name is left out on a product's own page.
const txText = (t, withName = true) => {
  const n = withName ? ` ${t.name}` : '';
  if (t.type === 'SALE') return `Sold ${t.qty}${n}`;
  if (t.type === 'DELIVERY') return `Received${t.note ? ` ${t.note.replace(/^first delivery: /, '')}` : ''}${withName ? ` of${n}` : ''}, ${plural(t.qty, 'unit')}`;
  if (t.type === 'MOVE') return `Unpacked ${t.qty}${n}`; // older records only
  if (t.type === 'REFUND') return `Money back for ${t.qty}${n}${t.back ? ', put back' : ', damaged'}${t.note && !['Put back for sale', 'Damaged'].includes(t.note) ? `: ${t.note}` : ''}`;
  return `Wrote off ${t.qty}${n}${t.note ? `: ${t.note}` : ''}`;
};
const fromText = (period, from) => {
  if (period === 'today') return `From midnight to now, ${clock(Date.now())}.`;
  const d = new Date(from).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  return `From ${d} to now, ${clock(Date.now())}.`;
};
// Start of the accounts period (weeks start on Monday).
const periodStart = (period) => {
  if (period === 'all') return 0;
  const d = new Date(); d.setHours(0, 0, 0, 0);
  if (period === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (period === 'month') d.setDate(1);
  return d.getTime();
};
const PERIODS = [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['all', 'All time']];
const PERIOD_PROFIT = { today: 'today', week: 'this week', month: 'this month', all: 'so far' };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function statusOf(p) {
  if (p.shelf_stock < 1) return { word: 'Sold out', tone: 'text-red-600' };
  if (isLow(p)) return { word: `${p.shelf_stock} left`, tone: 'text-amber-700' };
  return { word: `${p.shelf_stock} in stock`, tone: 'text-slate-500' };
}

// "54 (2 boxes + 6)" for boxed goods, "10" for single items.
function describeStock(p) {
  const n = p.shelf_stock;
  if (p.units_per_box <= 1 || n < p.units_per_box) return String(n);
  const boxes = Math.floor(n / p.units_per_box); const loose = n % p.units_per_box;
  return `${n} (${plural(boxes, 'box', 'boxes')}${loose ? ` + ${loose}` : ''})`;
}

function normalizeProduct(p) {
  return {
    id: p.id || newId('p'),
    name: String(p.name || 'Unnamed product'),
    box_barcode: String(p.box_barcode || '').trim(),
    item_barcode: String(p.item_barcode || '').trim(),
    units_per_box: Math.max(1, toInt(p.units_per_box, 1)),
    // One count: whatever the server holds in its two columns, added together.
    shelf_stock: Math.max(0, toInt(p.shelf_stock, 0) + toInt(p.storeroom_stock, 0)),
    storeroom_stock: 0,
    bulk_buying_price: Number(p.bulk_buying_price) || 0,
    unit_selling_price: Number(p.unit_selling_price) || 0,
    reorder_level: Math.max(0, toInt(p.reorder_level, 0)),
    quick_tile: Boolean(p.quick_tile),
    created_at: p.created_at || Date.now(),
  };
}

function sampleShop() {
  const rows = [
    ['Maize meal 10kg', '', '6001000000018', 1, 7.0, 9.5, 10, 4, 5, false],
    ['Maputi 50g', '6001000000025', '6001000000032', 24, 4.8, 0.3, 48, 30, 12, false],
    ['Cooking oil 2L', '6001000000049', '6001000000056', 6, 21.0, 4.5, 12, 2, 4, false],
    ['Matches 10-pack', '6001000000070', '', 10, 3.0, 0.5, 20, 0, 5, false],
    ['Orange juice 2L (local)', '6001000000063', '', 6, 9.0, 2.0, 6, 5, 4, true],
    ['Bread loaf', '', '', 1, 0.85, 1.2, 0, 18, 6, true],
    ['Scones', '', '', 1, 0.15, 0.3, 0, 24, 8, true],
  ];
  // Raw, with the stock split as the history below expects; loadSample adds it together.
  return rows.map(([name, box, item, per, cost, price, back, shelf, reorder, tile]) => ({
    id: newId('p'), name, box_barcode: box, item_barcode: item, units_per_box: per,
    bulk_buying_price: cost, unit_selling_price: price, storeroom_stock: back,
    shelf_stock: shelf, reorder_level: reorder, quick_tile: tile,
  }));
}

/* A believable last week for the example products, ending exactly at their current stock:
   boxes arrive in the morning, a box is opened onto the shelf when the shelf runs out, sales
   spread through each working day (07:30 to 18:30), and bread and scones come fresh each morning.
   Nothing is sold today, so today's own sales stand out. */
const SAMPLE_SOLD = { 'Maize meal 10kg': 6, 'Maputi 50g': 66, 'Cooking oil 2L': 10, 'Matches 10-pack': 30, 'Orange juice 2L (local)': 7, 'Bread loaf': 42, 'Scones': 56 };
function sampleHistory(products) {
  const tx = [];
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const at = (daysAgo, minutes) => day0.getTime() - daysAgo * 86400000 + minutes * 60000;
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const mk = (type, p, qty, t, extra = {}) => ({ id: newId('tx'), t, type, product_id: p.id, name: p.name, qty, revenue: 0, cost: 0, note: '', ...extra });
  const DAYS = 6;
  products.forEach((p) => {
    const per = p.units_per_box || 1;
    const sold = SAMPLE_SOLD[p.name] || 0;
    const fresh = per === 1 && p.storeroom_stock === 0; // bread, scones: delivered daily
    // sales per day, a little uneven, busier towards the weekend
    const w = Array.from({ length: DAYS }, (_, i) => 0.7 + rnd() * 0.6 + (i % 7 === 4 ? 0.4 : 0));
    const sumW = w.reduce((a, b) => a + b, 0);
    const perDay = w.map((x) => Math.floor((sold * x) / sumW));
    let left = sold - perDay.reduce((a, b) => a + b, 0);
    for (let i = 0; left > 0; i = (i + 1) % DAYS) { perDay[i] += 1; left -= 1; }
    const deliver = (units, t) => {
      const boxes = per > 1 ? units / per : units;
      tx.push(mk('DELIVERY', p, units, t, { cost: boxes * (p.bulk_buying_price || 0), note: per > 1 ? plural(boxes, 'box', 'boxes') : plural(units, 'unit') }));
    };
    let store = 0; let shelf = 0;
    const moveUnits = (t) => {
      const q = per > 1 ? Math.min(per, store) : store;
      if (q < 1) return;
      store -= q; shelf += q;
      // (unpacking is not recorded: stock is one count)
    };
    const neededOnShelf = p.shelf_stock + sold;
    let firstAt;
    if (!fresh) {
      firstAt = at(DAYS, 6 * 60 + 45 + Math.floor(rnd() * 20));
      deliver(neededOnShelf, firstAt); store += neededOnShelf;
    }
    for (let d = DAYS; d >= 1; d -= 1) {
      const n = perDay[DAYS - d];
      if (fresh) {
        const t = at(d, 6 * 60 + 40 + Math.floor(rnd() * 15));
        if (firstAt === undefined) firstAt = t;
        if (n > 0) { deliver(n, t); store += n; moveUnits(t + 6 * 60000); }
      }
      if (!fresh && d === 2 && p.storeroom_stock > 0) { deliver(p.storeroom_stock, at(d, 7 * 60 + 5)); store += p.storeroom_stock; }
      const times = Array.from({ length: n }, () => at(d, 7 * 60 + 30 + Math.floor(rnd() * 660))).sort((a, b) => a - b);
      times.forEach((t) => {
        if (shelf < 1) moveUnits(t - (2 + Math.floor(rnd() * 6)) * 60000);
        shelf -= 1;
        tx.push(mk('SALE', p, 1, t, { revenue: p.unit_selling_price, cost: unitCost(p) }));
      });
    }
    if (fresh && p.shelf_stock > 0) {
      const t = Math.min(at(0, 6 * 60 + 45), Date.now() - 10 * 60000);
      deliver(p.shelf_stock, t); store += p.shelf_stock; moveUnits(t + 5 * 60000);
    }
    // open boxes on the last evening until the shelf matches today's count
    let guard = 0;
    while (shelf < p.shelf_stock && store > 0 && guard < 50) { moveUnits(at(1, 18 * 60 + 40 + guard * 3)); guard += 1; }
    p.created_at = (firstAt || Date.now()) - 3 * 60000;
  });
  return tx.sort((a, b) => b.t - a.t);
}

/* ---------- sound: one shared AudioContext, short synthesized tones ---------- */

let audioCtx = null;
function chirp(kind) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = audioCtx || new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t0 = audioCtx.currentTime;
    const tone = (freq, start, dur, wave, vol) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = wave;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + start);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0 + start);
      osc.stop(t0 + start + dur + 0.02);
    };
    if (kind === 'sale') {
      // high register till bleep
      tone(1760, 0, 0.07, 'square', 0.05);
      tone(2349, 0.07, 0.09, 'square', 0.05);
    } else if (kind === 'delivery') {
      // warehouse chime
      tone(659, 0, 0.45, 'sine', 0.14);
      tone(880, 0.12, 0.45, 'sine', 0.11);
      tone(1319, 0.24, 0.6, 'sine', 0.07);
    } else if (kind === 'notice') {
      tone(880, 0, 0.12, 'triangle', 0.1);
      tone(660, 0.12, 0.16, 'triangle', 0.1);
    } else if (kind === 'loss') {
      tone(330, 0, 0.18, 'triangle', 0.12);
      tone(220, 0.16, 0.3, 'triangle', 0.12);
    } else {
      tone(150, 0, 0.26, 'sawtooth', 0.08);
    }
  } catch {
    /* audio is optional */
  }
}

/* ---------- hook: keep the scan bar focused for handheld scanners ---------- */

function useScannerAutofocus(ref, enabled) {
  useEffect(() => {
    if (!enabled) return undefined;
    const TEXT = 'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea, [contenteditable="true"]';
    const isTextEntry = (el) => Boolean(el && el !== ref.current && el.closest && el.closest(TEXT));
    const isBusy = (el) => isTextEntry(el) || Boolean(el && el.tagName === 'SELECT');
    const focus = () => {
      const el = ref.current;
      if (el && document.activeElement !== el) el.focus({ preventScroll: true });
    };
    const onIdle = () => {
      const a = document.activeElement;
      if (!a || a === document.body) focus();
    };
    const onPointerUp = (e) => {
      if (isBusy(e.target)) return;
      window.setTimeout(() => { if (!isBusy(document.activeElement)) focus(); }, 0);
    };
    // A scanner gun "types" fast. If focus sat on a button, pull the keystroke into the scan bar.
    const onKeyDown = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      if (isTextEntry(document.activeElement)) return;
      focus();
    };
    onIdle();
    focus();
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('focus', onIdle);
    const timer = window.setInterval(onIdle, 1500);
    return () => {
      document.removeEventListener('pointerup', onPointerUp);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focus', onIdle);
      window.clearInterval(timer);
    };
  }, [ref, enabled]);
}

/* ---------- styles that Tailwind's default build does not ship ---------- */

const CSS = `
@keyframes imsFlash { from { opacity: 1 } to { opacity: 0 } }
.ims-flash { animation: imsFlash .8s cubic-bezier(0.23, 1, 0.32, 1) forwards }
@keyframes imsLaser { 0%,100% { top: 12% } 50% { top: 84% } }
.ims-laser { animation: imsLaser 2.2s ease-in-out infinite }
@media (prefers-reduced-motion: reduce) {
  .ims-flash { animation-duration: .01s }
  .ims-laser { animation: none; top: 50% }
}
`;

/* ---------- presentational pieces ---------- */

const ICONS = {
  scan: 'M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 8v8M10 8v8M13 8v8M17 8v8',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  keyboard: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10',
  till: 'M4 4h16v6H4zM6 10v10h12V10M9 14h6',
  truck: 'M2 6h11v10H2zM13 9h4l3 3v4h-7M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM17 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  boxes: 'M3 7l9-4 9 4-9 4-9-4zM3 7v10l9 4 9-4V7M12 11v10',
  home: 'M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  money: 'M3 6h18v12H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 9v.01M18 15v.01',
  alert: 'M12 3l10 18H2L12 3zM12 10v4M12 17v.01',
  close: 'M6 6l12 12M18 6L6 18',
  undo: 'M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.01',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20a7.5 7.5 0 0 1 15 0',
};

function Icon({ name, className = 'h-5 w-5' }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

function Field({ label, hint, error, children, htmlFor }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 block text-sm font-medium text-slate-700">{label}</label>
      {children}
      {error ? <p className="mt-1 text-sm text-red-600">{error}</p> : hint ? <p className="mt-1 text-xs text-slate-500">{hint}</p> : null}
    </div>
  );
}

// A value that can be changed after setup. Saves on Enter or when you leave the field;
// onSave returns a message when the value cannot be used.
function EditField({ id, label, value, onSave, hint, inputMode = 'text', placeholder, numeric = false }) {
  const [text, setText] = useState(value);
  const [error, setError] = useState('');
  useEffect(() => { setText(value); setError(''); }, [value]);
  const save = () => {
    if (text.trim() === value) { setText(value); setError(''); return; }
    const problem = onSave(text.trim());
    setError(problem || '');
  };
  return (
    <Field label={label} htmlFor={id} error={error} hint={hint}>
      <input id={id} value={text} onChange={(e) => { setText(e.target.value); if (error) setError(''); }}
        onBlur={save} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        className={`${inputCls(error)} ${numeric ? 'tabular-nums' : ''}`} autoComplete="off" inputMode={inputMode} placeholder={placeholder} />
    </Field>
  );
}

// A barcode box: type the code, scan it with a scanner gun, or tap "Scan code" to use the camera.
function CodeInput({ id, value, onChange, bad, onBlur, onKeyDown, placeholder }) {
  const [cam, setCam] = useState(false);
  return (
    <>
      <div className="flex items-center gap-2">
        <input id={id} value={value} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} onKeyDown={onKeyDown}
          className={`${inputCls(bad)} tabular-nums`} autoComplete="off" inputMode="numeric" placeholder={placeholder} />
        <button type="button" aria-pressed={cam} onClick={() => setCam((c) => !c)}
          className={`${btn.base} ${cam ? btn.textOn : btn.text} shrink-0 whitespace-nowrap`}>
          <Icon name="camera" />Scan code
        </button>
      </div>
      {cam && (
        <div className="mt-3">
          <CameraScanner products={[]} onClose={() => setCam(false)}
            onCode={(c) => { setCam(false); onChange(c, true); }} />
        </div>
      )}
    </>
  );
}

// A barcode that can be added, changed or cleared after setup.
function CodeField({ id, label, value, onSave }) {
  const [text, setText] = useState(value);
  const [error, setError] = useState('');
  useEffect(() => { setText(value); setError(''); }, [value]);
  const save = (code = text.trim()) => {
    if (code === value) { setText(value); setError(''); return; }
    setError(onSave(code) || '');
  };
  return (
    <Field label={label} htmlFor={id} error={error}
      hint={value ? 'Clear it if this barcode is wrong.' : 'None yet. Type it, or tap Scan code and point the camera at it.'}>
      <CodeInput id={id} value={text} bad={error} placeholder="No barcode"
        onChange={(v, scanned) => { setText(v); if (error) setError(''); if (scanned) save(v.trim()); }}
        onBlur={() => save()} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} />
    </Field>
  );
}

const inputCls = (bad) =>
  `w11-input w-full px-3 py-2.5 text-base sm:text-sm ${bad ? 'is-bad' : ''}`;

const btn = {
  base: 'inline-flex min-h-[44px] md:min-h-[38px] items-center justify-center gap-2 rounded-full px-5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 select-none',
  primary: 'w11-acc',
  green: 'bg-emerald-600 text-white hover:brightness-110 border border-black/10 border-b-black/30',
  plain: 'w11-std',
  quiet: 'text-slate-700 hover:bg-slate-900/5',
  text: 'pill-glass text-slate-800',
  textOn: 'pill-on',
  danger: 'w11-std !text-red-700',
};

function Card({ title, aside, children, className = '' }) {
  return (
    <section className={`w11-card ${className}`}>
      {title && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3">
          <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
          {aside}
        </div>
      )}
      <div className="py-4">{children}</div>
    </section>
  );
}

function StepTag({ n, tone = 'slate' }) {
  const tones = { slate: 'bg-slate-900/10 text-slate-900', blue: 'bg-lime-300 text-lime-900' };
  return <span className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${tones[tone]}`}>{n}</span>;
}

/* ---------- camera scanner: live feed + target box overlay ---------- */

function CameraScanner({ onCode, products, onClose }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [status, setStatus] = useState('starting'); // starting | live | no-detector | no-camera

  useEffect(() => {
    let stream = null;
    let raf = 0;
    let stopped = false;
    let detector = null;
    let lastCode = '';
    let lastAt = 0;
    let lastTry = 0;
    let busy = false;
    let zx = null; // ZXing reader, used when the browser has no built-in barcode reading
    const frame = document.createElement('canvas');

    const readWithZxing = (v) => {
      const scale = Math.min(1, 1280 / (v.videoWidth || 1280));
      frame.width = Math.round((v.videoWidth || 640) * scale);
      frame.height = Math.round((v.videoHeight || 480) * scale);
      frame.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, frame.width, frame.height);
      try {
        return zx.decodeFromCanvas(frame).getText();
      } catch {
        return null; // nothing readable in this frame
      }
    };

    const drawOverlay = () => {
      const c = canvasRef.current;
      if (!c) return;
      const w = c.clientWidth;
      const h = c.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      const g = c.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const bw = w * 0.74;
      const bh = Math.min(h * 0.46, bw * 0.55);
      const x = (w - bw) / 2;
      const y = (h - bh) / 2;
      g.fillStyle = 'rgba(15,23,42,.45)';
      g.fillRect(0, 0, w, h);
      g.clearRect(x, y, bw, bh);
      g.strokeStyle = '#fff';
      g.lineWidth = 3;
      const k = 22;
      [[x, y, 1, 1], [x + bw, y, -1, 1], [x, y + bh, 1, -1], [x + bw, y + bh, -1, -1]].forEach(([cx, cy, sx, sy]) => {
        g.beginPath();
        g.moveTo(cx, cy + sy * k);
        g.lineTo(cx, cy);
        g.lineTo(cx + sx * k, cy);
        g.stroke();
      });
    };

    const tick = async () => {
      if (stopped) return;
      drawOverlay();
      const v = videoRef.current;
      const now = performance.now();
      if ((detector || zx) && !busy && v && v.readyState >= 2 && now - lastTry > 220) {
        busy = true;
        lastTry = now;
        try {
          let code = null;
          if (detector) {
            const found = await detector.detect(v);
            code = found && found[0] && found[0].rawValue;
          } else {
            code = readWithZxing(v);
          }
          // An item held still in front of the camera counts once. To scan the same thing again,
          // take it out of view for a moment and bring it back.
          if (code) {
            const fresh = code !== lastCode || Date.now() - lastAt > 1200;
            lastCode = code;
            lastAt = Date.now();
            if (fresh) {
              if (navigator.vibrate) navigator.vibrate(40);
              onCodeRef.current(code);
            }
          }
        } catch {
          /* a frame failed to decode; try the next one */
        }
        busy = false;
      }
      raf = requestAnimationFrame(tick);
    };

    (async () => {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no camera api');
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        const v = videoRef.current;
        v.srcObject = stream;
        await v.play();
        if ('BarcodeDetector' in window) {
          try {
            detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'] });
          } catch {
            detector = new window.BarcodeDetector();
          }
          setStatus('live');
        } else {
          try {
            const [{ BrowserMultiFormatReader }, { DecodeHintType, BarcodeFormat }] = await Promise.all([import('@zxing/browser'), import('@zxing/library')]);
            const hints = new Map();
            hints.set(DecodeHintType.POSSIBLE_FORMATS, [
              BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E,
              BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.ITF, BarcodeFormat.QR_CODE,
            ]);
            hints.set(DecodeHintType.TRY_HARDER, true);
            zx = new BrowserMultiFormatReader(hints);
            setStatus('live');
          } catch {
            setStatus('no-detector');
          }
        }
      } catch {
        setStatus('no-camera');
      }
      tick();
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const samples = products.flatMap((p) => [
    p.box_barcode && { code: p.box_barcode, label: `${p.name} · box` },
    p.item_barcode && { code: p.item_barcode, label: `${p.name} · packet` },
  ]).filter(Boolean);

  const message = {
    starting: 'Starting the camera…',
    live: 'Hold the barcode inside the frame. It scans by itself.',
    'no-detector': 'The camera is on, but the barcode reader could not load. Check the internet connection and open the camera again.',
    'no-camera': 'The camera could not start. Allow camera access for this site in your browser settings, then try again.',
  }[status];

  return (
    <Card
      title="Camera scanner"
      aside={<button type="button" onClick={onClose} className={`${btn.base} ${btn.quiet} min-h-[36px] px-3`}>Close</button>}
    >
      <div className="relative mx-auto aspect-[4/3] max-h-[52vh] w-full overflow-hidden rounded-lg bg-black sm:aspect-video">
        <video ref={videoRef} className="absolute inset-0 h-full w-full object-cover" playsInline muted />
        {status === 'no-camera' && (
          <div className="absolute inset-0 opacity-80" style={{ background: 'repeating-linear-gradient(90deg,#1e293b 0 6px,#0f172a 6px 9px)' }} />
        )}
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" aria-hidden="true" />
        <div className="ims-laser absolute left-[13%] right-[13%] h-0.5 bg-red-500 shadow-[0_0_8px_2px_rgba(239,68,68,.7)]" />
      </div>
      <p className="mt-3 text-sm text-slate-600" role="status">{message}</p>
      {samples.length > 0 && status !== 'live' && (
        <div className="mt-3">
          <p className="mb-2 text-xs font-medium text-slate-500">Test without a camera: tap a code to scan it</p>
          <div className="flex flex-wrap gap-2">
            {samples.map((s) => (
              <button key={s.code} type="button" onClick={() => onCode(s.code)} className="rounded-full bg-white/70 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-900/5">
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

/* =====================================================================
   LOGIN, PEOPLE, MY ACCOUNT
   ===================================================================== */

const Logo = ({ className = 'h-4 w-4' }) => (
  <svg viewBox="0 0 16 16" className={`${className} shrink-0`} aria-hidden="true">
    <rect x="1" y="1" width="6.5" height="6.5" rx="1" fill="#d4ee7a" />
    <rect x="8.5" y="1" width="6.5" height="6.5" rx="1" fill="#b3d35a" />
    <rect x="1" y="8.5" width="6.5" height="6.5" rx="1" fill="#b3d35a" />
    <rect x="8.5" y="8.5" width="6.5" height="6.5" rx="1" fill="#2b3a0a" />
  </svg>
);

function LoginScreen({ onSignedIn }) {
  const [mode, setMode] = useState('checking'); // checking | login | setup | unreachable
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);

  const check = useCallback(async () => {
    setMode('checking'); setError('');
    const slowTimer = setTimeout(() => setSlow(true), 3500);
    try {
      const h = await api('/api/health');
      setMode(h.ready ? 'login' : 'setup');
    } catch {
      setMode('unreachable');
    } finally {
      clearTimeout(slowTimer); setSlow(false);
    }
  }, []);
  useEffect(() => { check(); }, [check]);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (mode === 'setup' && password !== again) { setError('The two passwords are not the same.'); return; }
    setBusy(true);
    const slowTimer = setTimeout(() => setSlow(true), 3500);
    try {
      const res = await api(mode === 'setup' ? '/api/setup' : '/api/login', { method: 'POST', body: { username: username.trim(), password } });
      onSignedIn(res, { setup: mode === 'setup' });
    } catch (err) {
      setError(err.message);
      if (err.status === 409) setMode('login');
    } finally {
      clearTimeout(slowTimer); setSlow(false); setBusy(false);
    }
  };

  return (
    <div className="relative isolate min-h-[100dvh] text-slate-900 antialiased">
      <div className="app-photo" aria-hidden="true"><div className="app-photo-img" /></div><div className="app-veil" aria-hidden="true" />
      <main className="mx-auto flex min-h-[100dvh] max-w-sm flex-col justify-center px-6 py-12">
        <div className="flex items-center gap-2.5">
          <Logo className="h-7 w-7" />
          <span className="text-2xl font-bold">Octavious</span>
        </div>

        {mode === 'checking' && (
          <p className="mt-10 text-slate-600" role="status">{slow ? 'Waking up the shop server. The first time each day this can take up to a minute.' : 'Connecting to the shop…'}</p>
        )}

        {mode === 'unreachable' && (
          <div className="mt-10" role="alert">
            <h1 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">No connection</h1>
            <p className="mt-2 text-slate-600">Octavious needs the internet the first time you log in on a device. After that it keeps working offline.</p>
            <button type="button" onClick={check} className={`${btn.base} ${btn.primary} mt-6 w-full text-base`}>Try again</button>
          </div>
        )}

        {(mode === 'login' || mode === 'setup') && (
          <form onSubmit={submit} className="mt-10" noValidate>
            <h1 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">{mode === 'setup' ? 'Set up your shop' : 'Log in'}</h1>
            <p className="mt-2 text-slate-600">{mode === 'setup'
              ? 'You are the first one here, so you become the owner. You can add your staff after this.'
              : 'Use the username and password the shop owner gave you.'}</p>
            <div className="mt-6 grid gap-5">
              <Field label="Username" htmlFor="login-user">
                <input id="login-user" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username"
                  autoCapitalize="none" autoCorrect="off" spellCheck={false} className={inputCls(false)} required />
              </Field>
              <Field label="Password" htmlFor="login-pass" hint={mode === 'setup' ? 'At least 6 characters.' : undefined}>
                <input id="login-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                  autoComplete={mode === 'setup' ? 'new-password' : 'current-password'} className={inputCls(false)} required />
              </Field>
              {mode === 'setup' && (
                <Field label="Password again" htmlFor="login-again">
                  <input id="login-again" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" className={inputCls(false)} required />
                </Field>
              )}
            </div>
            <p className="mt-4 min-h-[24px] text-sm text-red-700" role="alert">{error || (busy && slow ? 'Waking up the shop server, nearly there…' : '')}</p>
            <button type="submit" disabled={busy || !username.trim() || !password} className={`${btn.base} ${btn.primary} mt-2 w-full text-base`}>
              {busy ? 'One moment…' : mode === 'setup' ? 'Create the shop' : 'Log in'}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}

function PeoplePanel({ token, me }) {
  const [people, setPeople] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ username: '', password: '', role: 'staff' });
  const [note, setNote] = useState('');
  const [bad, setBad] = useState({});
  const resultRef = useRef(null);
  const [resetFor, setResetFor] = useState(null);
  const [newPass, setNewPass] = useState('');

  const load = useCallback(async () => {
    try { setPeople((await api('/api/users', { token })).users); setError(''); } catch (err) { setError(err.message); }
  }, [token]);
  useEffect(() => { load(); }, [load]);

  const add = async (e) => {
    e.preventDefault(); setNote(''); setError('');
    const name = form.username.trim();
    const problems = {};
    if (!name) problems.username = 'Type their name.';
    else if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,29}$/.test(name)) problems.username = 'Use 2 to 30 letters or numbers, starting with a letter or number.';
    if (form.password.length < 6) problems.password = form.password ? `Too short: ${form.password.length} of 6 characters.` : 'Choose a password for them.';
    setBad(problems);
    if (Object.keys(problems).length) return;
    try {
      const { user } = await api('/api/users', { method: 'POST', token, body: form });
      setNote(`${user.username} can now log in with the password you chose. Tell them in person.`);
      setForm({ username: '', password: '', role: 'staff' });
      load();
    } catch (err) { setError(err.message); }
    window.setTimeout(() => resultRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
  };
  const setActive = async (u, active) => {
    setNote(''); setError('');
    try { await api(`/api/users/${u.id}`, { method: 'PATCH', token, body: { active } }); load(); } catch (err) { setError(err.message); }
  };
  const resetPassword = async (e) => {
    e.preventDefault(); setNote(''); setError('');
    try {
      await api(`/api/users/${resetFor.id}`, { method: 'PATCH', token, body: { password: newPass } });
      setNote(`${resetFor.username}'s new password is set.`);
      setResetFor(null); setNewPass('');
    } catch (err) { setError(err.message); }
  };

  return (
    <section aria-labelledby="people-title" className="bubble">
      <h2 id="people-title" className="font-display text-[22px] font-semibold leading-tight tracking-[-0.012em]">People</h2>
      <p className="mt-1 text-slate-600">Everyone who can log in. Staff can sell, receive stock, give money back and write off broken stock. Only owners see Accounts, set prices and can delete products.</p>
      {people === null && !error && <p className="mt-4 text-slate-500">Loading…</p>}
      {people && (
        <ul className="mt-3">
          {people.map((u) => (
            <li key={u.id} className="flex min-h-[56px] flex-wrap items-center gap-x-3 py-2">
              <span className="min-w-0 flex-1">
                <span className={`block font-semibold ${u.active ? '' : 'text-slate-500 line-through'}`}>{u.username}{u.id === me.id ? ' (you)' : ''}</span>
                <span className="block text-sm text-slate-500">{u.role === 'owner' ? 'Owner' : 'Staff'}{u.active ? '' : ', cannot log in'}</span>
              </span>
              {u.id !== me.id && (
                <span className="flex gap-2">
                  <button type="button" onClick={() => { setResetFor(u); setNewPass(''); }} className={`${btn.base} ${btn.text}`}>New password</button>
                  <button type="button" onClick={() => setActive(u, !u.active)} className={`${btn.base} ${btn.text}`}>{u.active ? 'Remove access' : 'Give access'}</button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {resetFor && (
        <form onSubmit={resetPassword} className="mt-3 flex flex-wrap items-end gap-3">
          <div className="min-w-[12rem] flex-1">
            <Field label={`New password for ${resetFor.username}`} htmlFor="people-reset">
              <input id="people-reset" type="text" value={newPass} onChange={(e) => setNewPass(e.target.value)} autoComplete="off" className={inputCls(false)} />
            </Field>
          </div>
          <button type="submit" className={`${btn.base} ${btn.primary}`}>Save</button>
          <button type="button" onClick={() => setResetFor(null)} className={`${btn.base} ${btn.text}`}>Cancel</button>
        </form>
      )}
      <form onSubmit={add} className="mt-6 grid gap-4 sm:grid-cols-2" noValidate>
        <h3 className="font-semibold sm:col-span-2">Add someone</h3>
        <Field label="Their name" htmlFor="people-user" error={bad.username} hint="They type this to log in.">
          <input id="people-user" value={form.username} onChange={(e) => { setForm({ ...form, username: e.target.value }); setBad({ ...bad, username: '' }); }} autoComplete="off" autoCapitalize="none" className={inputCls(bad.username)} />
        </Field>
        <Field label="Password" htmlFor="people-pass" error={bad.password} hint="At least 6 letters or numbers.">
          <input id="people-pass" type="text" value={form.password} onChange={(e) => { setForm({ ...form, password: e.target.value }); setBad({ ...bad, password: '' }); }} autoComplete="off" autoCapitalize="none" className={inputCls(bad.password)} />
        </Field>
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-sm font-medium text-slate-700">They are</legend>
          <div className="flex gap-2">
            {[['staff', 'Staff'], ['owner', 'An owner']].map(([k, t]) => (
              <button key={k} type="button" aria-pressed={form.role === k} onClick={() => setForm({ ...form, role: k })} className={`${btn.base} ${form.role === k ? btn.textOn : btn.text} text-base`}>{t}</button>
            ))}
          </div>
        </fieldset>
        <div className="sm:col-span-2">
          <button type="submit" className={`${btn.base} ${btn.primary}`}>Add {form.role === 'owner' ? 'owner' : 'staff member'}</button>
        </div>
      </form>
      <p ref={resultRef} className="mt-3 min-h-[24px] scroll-mb-24 text-base" role="status">
        {error ? <span className="text-red-700">{error}</span> : <span className="text-emerald-700">{note}</span>}
      </p>
    </section>
  );
}

function AccountSheet({ me, token, sync, onClose, onLogOut }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState({ kind: '', text: '' });
  const [leaving, setLeaving] = useState(false);
  const change = async (e) => {
    e.preventDefault();
    try {
      await api('/api/password', { method: 'POST', token, body: { current, password: next } });
      setMsg({ kind: 'ok', text: 'Your password is changed.' }); setCurrent(''); setNext('');
    } catch (err) { setMsg({ kind: 'error', text: err.message }); }
  };
  const syncLine = sync.waiting > 0
    ? `${plural(sync.waiting, 'change')} saved on this device, waiting for the internet.`
    : sync.at ? `Up to date with the other tills, ${clock(sync.at)}.` : 'Connecting to the other tills…';
  return (
    <div className="sheet-backdrop fixed inset-0 z-50 flex items-end justify-center bg-slate-900/20 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="me-title"
        className="sheet w-full max-w-md rounded-t-3xl bg-night liquid p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-6">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="me-title" className="text-xl font-semibold">{me.username}</h2>
            <p className="text-sm text-slate-500">{me.role === 'owner' ? 'Owner' : 'Staff'}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-full p-2 text-slate-500 hover:bg-slate-900/5" aria-label="Close"><Icon name="close" /></button>
        </div>
        <p className="mt-3 text-sm text-slate-600">{syncLine}</p>
        <form onSubmit={change} className="mt-6 grid gap-4">
          <h3 className="font-semibold">Change my password</h3>
          <Field label="Current password" htmlFor="me-current">
            <input id="me-current" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" className={inputCls(false)} />
          </Field>
          <Field label="New password" htmlFor="me-next" hint="At least 6 characters.">
            <input id="me-next" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" className={inputCls(false)} />
          </Field>
          <button type="submit" disabled={!current || next.length < 6} className={`${btn.base} ${btn.plain}`}>Change password</button>
          {msg.text && <p className={`text-sm ${msg.kind === 'error' ? 'text-red-700' : 'text-emerald-700'}`} role="status">{msg.text}</p>}
        </form>
        <button type="button" disabled={leaving} onClick={async () => {
          setLeaving(true);
          const problem = await onLogOut();
          if (problem) { setMsg({ kind: 'error', text: problem }); setLeaving(false); }
        }} className={`${btn.base} ${btn.primary} mt-6 w-full text-base`}>{leaving ? 'Sending your last changes…' : 'Log out'}</button>
      </div>
    </div>
  );
}

/* =====================================================================
   MAIN COMPONENT
   ===================================================================== */

const TABS = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'till', label: 'Sell', icon: 'till' },
  { id: 'delivery', label: 'Add products', icon: 'boxes' },
  { id: 'money', label: 'Accounts', icon: 'money' },
];

// What each screen is for, in one plain sentence.
const INTRO = {
  till: ['Sell', 'Scan an item, or tap it below.'],
  delivery: ['Add products', 'Stock that arrives, and everything you sell.'],
  money: ['Accounts', 'What you have made from sales, after the cost of the goods.'],
};

const blankDraft = (code = '') => ({
  name: '',
  kind: 'box', // 'box' = comes in boxes · 'single' = sold as delivered (e.g. a mealie-meal bag)
  box_barcode: code,
  item_barcode: '',
  units_per_box: '12',
  bulk_cost: '',
  price: '',
  reorder_level: '5',
  boxes: '1',
  quick_tile: false,
});

/* ---------- motion helpers ---------- */
// The 3D boxes load only when Home is shown, so other screens stay light.
const Hero3D = React.lazy(() => import('./Hero3D.jsx'));

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// Money that changes rolls to its new value instead of jumping (ease-out quint, 700ms).
// Written straight to the text node each frame, so React does not re-render 60 times a second.
function CountUp({ value, format }) {
  const ref = useRef(null);
  const from = useRef(reducedMotion() ? value : 0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    if (reducedMotion()) { el.textContent = format(value); from.current = value; return undefined; }
    const start = performance.now(); const a = from.current; let raf = 0;
    const step = (now) => {
      const k = Math.min(1, (now - start) / 700); const e = 1 - (1 - k) ** 5;
      const v = a + (value - a) * e; el.textContent = format(v); from.current = v;
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, format]);
  return <span ref={ref}>{format(from.current)}</span>;
}

// Phone sheets follow the finger down from the grabber and close on a flick or a long pull
// (Apple's momentum projection); a short pull springs back.
function useSheetDrag(onClose) {
  const ref = useRef(null);
  const st = useRef(null);
  const project = (v) => (v / 1000) * 0.998 / (1 - 0.998);
  const down = (e) => {
    if (st.current || !ref.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const t = performance.now();
    st.current = { id: e.pointerId, y0: e.clientY, dy: 0, hist: [[e.clientY, t]] };
    ref.current.style.animation = 'none';
    ref.current.style.transition = 'none';
  };
  const move = (e) => {
    const s = st.current; const el = ref.current;
    if (!s || !el || e.pointerId !== s.id) return;
    const dy = e.clientY - s.y0; s.dy = dy;
    const h = el.offsetHeight || 1;
    const y = dy >= 0 ? dy : -((-dy * h * 0.55) / (h + 0.55 * -dy)); // rubber-band upward
    el.style.transform = `translate3d(0, ${y}px, 0)`;
    s.hist.push([e.clientY, performance.now()]); if (s.hist.length > 5) s.hist.shift();
  };
  const up = (e) => {
    const s = st.current; const el = ref.current;
    if (!s || !el || e.pointerId !== s.id) return;
    st.current = null;
    const [y1, t1] = s.hist[0]; const [y2, t2] = s.hist[s.hist.length - 1];
    const v = ((y2 - y1) / Math.max(1, t2 - t1)) * 1000; // px per second
    const h = el.offsetHeight;
    if (v > 0 && (s.dy + project(v) > h * 0.5 || v > 900)) {
      el.style.transition = 'transform 260ms var(--ease-out)';
      el.style.transform = `translate3d(0, ${h + 24}px, 0)`;
      const back = el.parentElement; if (back) { back.style.transition = 'opacity 260ms var(--ease-out)'; back.style.opacity = '0'; }
      setTimeout(onClose, 250);
    } else {
      el.style.transition = 'transform 420ms var(--ease-drawer)';
      el.style.transform = '';
    }
  };
  return { ref, handle: { onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: up } };
}

function Grabber({ handle }) {
  return (
    <div {...handle} className="sheet-grab -mx-5 -mt-3 mb-1 flex h-7 cursor-grab items-center justify-center sm:hidden" aria-hidden="true">
      <span className="h-[5px] w-10 rounded-full bg-white/30" />
    </div>
  );
}

export default function InventoryManagementSystem() {
  /* --- persistent state --- */
  const [products, setProducts] = useState(() => loadJSON(KEYS.products, []).map(normalizeProduct));
  const [transactions, setTransactions] = useState(() => loadJSON(KEYS.tx, []));
  const [activity, setActivity] = useState(() => loadJSON(KEYS.log, []));

  /* --- who is logged in, and sharing the records with the other tills --- */
  const [session, setSession] = useState(loadSession);
  const me = session?.user || null;
  const isOwner = me?.role === 'owner';
  const [sync, setSync] = useState({ waiting: loadOutbox().length, online: true, busy: false, at: null });
  // What the server already has (or has been sent): changes since then become messages.
  const baseRef = useRef({ products, transactions });
  const runningRef = useRef(false);
  const againRef = useRef(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // Examples are only offered once the server has confirmed the shop really has no products.
  const shopEmpty = products.length === 0 && sync.at !== null;

  /* --- interface state --- */
  const [tab, setTab] = useState('home');
  const [period, setPeriod] = useState('all');
  const [scanValue, setScanValue] = useState('');
  const [keyboardOn, setKeyboardOn] = useState(false);
  useEffect(() => { setKeyboardOn(false); }, [tab]); // a new page starts ready for the scanner gun again
  const [cameraOn, setCameraOn] = useState(false);
  const [flash, setFlash] = useState(null);
  const [toast, setToast] = useState(null);
  const [linkCode, setLinkCode] = useState(null); // a scanned barcode waiting to be given to a product
  const [unknownCode, setUnknownCode] = useState(null);
  const [draft, setDraft] = useState(null);
  const [addView, setAddView] = useState('receive'); // Add products: receive | list
  const [draftErrors, setDraftErrors] = useState({});
  const [draftKey, setDraftKey] = useState(0);
  const [writeOff, setWriteOff] = useState(null);
  const [refund, setRefund] = useState(null);
  const [narrow, setNarrow] = useState(() => loadJSON('octavious_side_narrow', false));
  const toggleNarrow = () => setNarrow((n) => { saveJSON('octavious_side_narrow', !n); return !n; });
  const [receiveFor, setReceiveFor] = useState(null); // typing how much came: { id, qty, unit: 'box' | 'piece', error }
  const [recvSearch, setRecvSearch] = useState('');
  const [undoStack, setUndoStack] = useState([]);
  const [search, setSearch] = useState('');
  const [sellSearch, setSellSearch] = useState('');
  const [lowOnly, setLowOnly] = useState(false);
  const [armed, setArmed] = useState(null); // two-tap confirmation key
  const [detailId, setDetailId] = useState(null); // product sheet with the full numbers
  const [userSheet, setUserSheet] = useState(false);
  const [showGuide, setShowGuide] = useState(() => !loadJSON(KEYS.welcomed, false));
  // Installing Octavious as an app: Chrome and Edge offer a prompt; iPhone and iPad use Share, Add to Home Screen.
  const [installPrompt, setInstallPrompt] = useState(null);
  const [installed, setInstalled] = useState(() => typeof window !== 'undefined'
    && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true));
  const isApple = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent);
  useEffect(() => {
    const offer = (e) => { e.preventDefault(); setInstallPrompt(e); };
    const done = () => { setInstalled(true); setInstallPrompt(null); };
    window.addEventListener('beforeinstallprompt', offer);
    window.addEventListener('appinstalled', done);
    return () => { window.removeEventListener('beforeinstallprompt', offer); window.removeEventListener('appinstalled', done); };
  }, []);
  const installApp = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const choice = await installPrompt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') setInstalled(true);
    setInstallPrompt(null);
  };
  const [isDemo, setIsDemo] = useState(() => loadJSON(KEYS.demo, false) === true);
  const [userName, setUserName] = useState(() => String(loadJSON(KEYS.name, '') || ''));
  const scannerRef = useRef(null);
  const draftNameRef = useRef(null);

  /* --- persistence + cross-tab sync --- */
  useEffect(() => saveJSON(KEYS.products, products), [products]);
  useEffect(() => saveJSON(KEYS.tx, transactions), [transactions]);
  useEffect(() => saveJSON(KEYS.log, activity), [activity]);
  useEffect(() => {
    const onStorage = (e) => {
      if (!e.newValue) return;
      try {
        // Another window on this device changed the records; it has already queued them for the server.
        if (e.key === KEYS.products) {
          const next = JSON.parse(e.newValue).map(normalizeProduct);
          baseRef.current = { ...baseRef.current, products: next };
          setProducts(next);
        }
        if (e.key === KEYS.tx) {
          const next = JSON.parse(e.newValue);
          baseRef.current = { ...baseRef.current, transactions: next };
          setTransactions(next);
        }
      } catch {
        /* ignore malformed data from elsewhere */
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);


  /* --- sync: send this till's changes, fetch everyone else's --- */
  // Every change on this till becomes a message in the outbox.
  useEffect(() => {
    if (!session) return;
    const ops = diffToOps(baseRef.current, { products, transactions });
    baseRef.current = { products, transactions };
    if (!ops.length) return;
    const outbox = [...loadOutbox(), ...ops];
    saveOutbox(outbox);
    setSync((s) => ({ ...s, waiting: outbox.length }));
    const t = window.setTimeout(() => runSync(), 250);
    return () => window.clearTimeout(t);
  }, [products, transactions, session]); // eslint-disable-line react-hooks/exhaustive-deps

  const runSync = useCallback(async () => {
    const sess = sessionRef.current;
    if (!sess) return;
    if (runningRef.current) { againRef.current = true; return; }
    runningRef.current = true;
    setSync((s) => ({ ...s, busy: true }));
    try {
      do {
        againRef.current = false;
        // 1. Send what is waiting, oldest first.
        let outbox = loadOutbox();
        while (outbox.length) {
          const batch = outbox.slice(0, 300);
          const res = await api('/api/ops', { method: 'POST', body: { ops: batch }, token: sess.token });
          const done = new Set([...res.applied, ...res.refused.map((r) => r.op_id)]);
          outbox = loadOutbox().filter((op) => !done.has(op.op_id)); // re-read: more may have been added meanwhile
          saveOutbox(outbox);
          if (res.refused.length) {
            log('error', res.refused[0].reason, 'Server');
          }
          if (!res.applied.length && !res.refused.length) break;
        }
        // 2. Fetch what changed elsewhere.
        let copy = loadServerCopy(); let cursor = loadCursor(); let more = true;
        while (more) {
          const ch = await api(`/api/sync?since=${cursor}`, { token: sess.token });
          copy = mergeServerChanges(copy, ch);
          cursor = ch.cursor; more = ch.more;
        }
        saveServerCopy(copy, cursor);
        // 3. Show the server's records plus anything still waiting to be sent.
        const pending = loadOutbox();
        const view = applyOps(copy, pending);
        const next = { products: view.products.map(normalizeProduct), transactions: view.transactions };
        baseRef.current = next;
        setProducts(next.products);
        setTransactions(next.transactions);
        setSync({ waiting: pending.length, online: true, busy: false, at: Date.now() });
      } while (againRef.current);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        saveSession(null);
        setSession(null);
      }
      setSync((s) => ({ ...s, online: !(err instanceof ApiError && err.status === 0), busy: false, waiting: loadOutbox().length }));
    } finally {
      runningRef.current = false;
    }
  }, []);

  // Keep fetching while the till is open: every 8 seconds, and straight away when the internet comes back.
  useEffect(() => {
    if (!session) return undefined;
    runSync();
    const tick = window.setInterval(() => { if (document.visibilityState === 'visible') runSync(); }, 8000);
    const wake = () => runSync();
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [session, runSync]);

  // Logging in. The owner who sets up the shop brings this device's records along;
  // every other first login on a device starts from the shop's records on the server.
  const signedIn = (result, { setup }) => {
    const sess = { token: result.token, user: result.user };
    const samePerson = loadJSON(KEYS.lastUser, null) === result.user.id;
    const sameShopBefore = hasSyncedBefore() && samePerson;
    saveJSON(KEYS.lastUser, result.user.id);
    if (setup || !sameShopBefore) {
      forgetSync();
      if (setup) {
        baseRef.current = { products: [], transactions: [] }; // everything here gets uploaded
      } else {
        baseRef.current = { products: [], transactions: [] };
        setProducts([]);
        setTransactions([]);
        setActivity([]);
        setIsDemo(false);
      }
    } else {
      baseRef.current = { products, transactions };
    }
    setUndoStack([]);
    saveSession(sess);
    setSession(sess);
    setShowGuide(!loadJSON(KEYS.welcomed, false)); // first time on this device: the short guide
    setTab('home');
  };

  const logOut = async () => {
    const sess = sessionRef.current;
    if (loadOutbox().length) await runSync();
    const left = loadOutbox().length;
    // Changes still on this device belong to this person. Logging out now would lose them, or send them
    // under the next person's name, so wait for the internet first.
    if (left) return `${plural(left, 'change')} from this device have not reached the shop server yet. Connect to the internet, wait a moment, then log out.`;
    if (sess) api('/api/logout', { method: 'POST', token: sess.token, timeout: 8000 }).catch(() => {});
    setUserSheet(false);
    saveSession(null);
    setSession(null);
    setUndoStack([]);
    return null;
  };

  useScannerAutofocus(scannerRef, !writeOff && !refund && !detailId && !showGuide);

  // A scanner gun types fast and ends with Enter. On screens with no scan box, catch it anyway
  // and jump to the screen that handles it: box codes to Add products, the rest to Sell.
  const scanRef = useRef(null);

  // One scroll handler drives the scene, writing only transform and opacity, once per frame:
  // the photo drifts up slower than the page (parallax), the greeting lifts and fades away,
  // the night scrim deepens under the text, and the top bar gains its material once content
  // slides under it.
  const washRef = useRef(null);
  const photoRef = useRef(null);
  const heroRef = useRef(null);
  const barRef = useRef(null);
  const mainRef = useRef(null);
  useEffect(() => {
    const still = reducedMotion();
    let raf = 0;
    const paint = () => {
      raf = 0;
      const y = window.scrollY; const vh = window.innerHeight;
      if (washRef.current) washRef.current.style.opacity = tab === 'home' ? String(Math.min(1, y / (vh * 0.6))) : '1';
      if (photoRef.current && !still) photoRef.current.style.transform = `translate3d(0, ${-Math.min(y * 0.12, vh * 0.18)}px, 0)`;
      if (heroRef.current && tab === 'home' && !still) {
        const k = Math.min(1, y / (vh * 0.55));
        heroRef.current.style.opacity = String(1 - k);
        heroRef.current.style.transform = `translate3d(0, ${-y * 0.25}px, 0)`;
      }
      if (barRef.current) barRef.current.dataset.scrolled = y > 8 ? 'true' : 'false';
      // Home's sections: each fades and settles in as it fills the screen, and fades out as it leaves.
      if (tab === 'home' && !still) {
        const panels = document.querySelectorAll('.home-page [data-panel]');
        const top = 48; const bottom = vh - (window.innerWidth < 768 ? 60 : 0); const view = bottom - top;
        const rects = Array.from(panels, (el) => el.getBoundingClientRect()); // read everything, then write
        rects.forEach((r, i) => {
          const vis = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, top));
          const frac = vis / Math.max(1, Math.min(r.height, view));
          const k = Math.min(1, Math.max(0, (frac - 0.3) / 0.6)); const o = k * k * (3 - 2 * k);
          panels[i].style.opacity = String(o);
          panels[i].style.transform = `translate3d(0, ${(1 - o) * (r.top > top ? 36 : -36)}px, 0)`;
        });
      }
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(paint); };
    paint();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); cancelAnimationFrame(raf); };
  }, [tab]);

  // On Home one swipe moves a whole section (scroll snapping); other screens scroll freely.
  useEffect(() => {
    const el = document.documentElement;
    el.classList.toggle('snap-home', tab === 'home');
    return () => el.classList.remove('snap-home');
  }, [tab]);

  // One swipe or one wheel turn = one section (Apple-style paging, apple-design skill):
  // - the page follows the finger 1:1 while it is down (no browser momentum to fight),
  // - on release the finger's speed decides the section (momentum projection), and
  // - a critically damped spring carries that speed into a smooth settle, with no overshoot.
  // A new touch grabs the page mid-glide. A section taller than the screen pages through itself first.
  useEffect(() => {
    if (tab !== 'home') return undefined;
    const BAR = 48;
    const still = reducedMotion();
    const docEl = document.documentElement;
    const stops = () => {
      const hero = document.querySelector('.home-hero');
      const els = [hero, ...document.querySelectorAll('.home-page [data-panel]')].filter(Boolean);
      const docTop = (el) => { let y = 0; for (let n = el; n; n = n.offsetParent) y += n.offsetTop; return y; };
      return els.map((el, i) => ({ h: el.offsetHeight, top: i === 0 ? 0 : Math.round(docTop(el) - BAR) }));
    };
    const viewH = () => window.innerHeight - BAR - (window.innerWidth < 768 ? 60 : 0);
    const maxY = () => docEl.scrollHeight - window.innerHeight;
    const clampY = (y) => Math.max(0, Math.min(maxY(), y));
    const indexAt = (list, y) => { let idx = 0; list.forEach((st, i) => { if (st.top <= y + 2) idx = i; }); return idx; };
    // Where one step in a direction lands, starting from section-rest position `from`.
    const targetFor = (dir, from) => {
      const list = stops(); const i = indexAt(list, from); const cur = list[i]; const vh = viewH();
      if (dir === 0) {
        // no clear direction: rest on the nearer edge
        const nxt = list[i + 1];
        if (cur.h > vh + 4 && from <= cur.top + cur.h - vh + 4) return from; // reading inside a tall section
        return nxt && from - cur.top > (nxt.top - cur.top) / 2 ? nxt.top : cur.top;
      }
      if (dir > 0 && cur.h > vh + 4 && from + vh < cur.top + cur.h - 4) return Math.min(cur.top + cur.h - vh, from + Math.round(vh * 0.85));
      if (dir < 0 && from > cur.top + 4) return Math.max(cur.top, from - Math.round(vh * 0.85));
      const next = list[Math.min(list.length - 1, Math.max(0, i + dir))];
      return next ? next.top : cur.top;
    };

    // Critically damped spring on the scroll position (damping 1.0, response 0.5s).
    let raf = 0; let pos = window.scrollY; let vel = 0; let goal = pos; let last = 0;
    const stop = () => { cancelAnimationFrame(raf); raf = 0; };
    const springTo = (target, v0 = 0) => {
      goal = clampY(target);
      if (still) { stop(); window.scrollTo(0, goal); return; }
      if (!raf) { pos = window.scrollY; vel = v0; last = performance.now(); } else if (v0) vel = v0;
      const w = (2 * Math.PI) / 0.5;
      // keep the handed-off speed below what would carry the page past the section (no catapult, no bounce back)
      const room = goal - pos; vel = Math.sign(vel) === Math.sign(room) ? Math.sign(vel) * Math.min(Math.abs(vel), w * Math.abs(room)) : 0;
      const step = (now) => {
        // real time, in small fixed steps, so slow frames never slow the glide down
        let dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); last = Math.max(last, now);
        while (dt > 0) {
          const h = Math.min(dt, 1 / 240); dt -= h;
          const acc = -w * w * (pos - goal) - 2 * w * vel; // critically damped
          vel += acc * h; pos += vel * h;
        }
        if (Math.abs(pos - goal) < 0.5 && Math.abs(vel) < 8) { window.scrollTo(0, goal); raf = 0; return; }
        window.scrollTo(0, pos);
        raf = requestAnimationFrame(step);
      };
      cancelAnimationFrame(raf); raf = requestAnimationFrame(step);
    };
    const restFrom = () => (raf ? goal : window.scrollY); // during a glide, steps count from where it is going

    const inOverlay = (t) => t && t.closest && t.closest('.sheet, .sheet-backdrop, [role="dialog"], input, textarea, select');

    // Wheel and trackpad: one notch or one flick = one step; the trailing events of the same flick are swallowed.
    let lastWheel = 0; let wheelLock = 0;
    const onWheel = (e) => {
      if (inOverlay(e.target) || e.ctrlKey || Math.abs(e.deltaY) < 2) return;
      e.preventDefault();
      const now = performance.now(); const quiet = now - lastWheel > 200; lastWheel = now;
      if (!quiet || now < wheelLock) return;
      wheelLock = now + 450;
      springTo(targetFor(e.deltaY > 0 ? 1 : -1, restFrom()));
    };

    // Touch: track 1:1, keep a short history for release speed.
    let tStart = null; let startScroll = 0; let axis = null; let hist = [];
    const onTouchStart = (e) => {
      if (e.touches.length !== 1 || inOverlay(e.target)) { tStart = null; return; }
      stop(); // grab the page mid-glide
      const t = e.touches[0];
      tStart = { x: t.clientX, y: t.clientY }; startScroll = window.scrollY; axis = null;
      hist = [{ y: t.clientY, t: performance.now() }];
    };
    const onTouchMove = (e) => {
      if (!tStart) return;
      const t = e.touches[0]; const dx = t.clientX - tStart.x; const dy = t.clientY - tStart.y;
      if (!axis) { if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x'; }
      if (axis !== 'y') return;
      e.preventDefault(); // no browser momentum: the page is ours until it settles
      window.scrollTo(0, clampY(startScroll - dy));
      hist.push({ y: t.clientY, t: performance.now() }); if (hist.length > 6) hist.shift();
    };
    const onTouchEnd = () => {
      if (!tStart) return;
      const moved = axis === 'y'; tStart = null;
      if (!moved) return; // a tap
      const a = hist[0]; const b = hist[hist.length - 1];
      const fingerV = b.t > a.t && performance.now() - b.t < 120 ? ((b.y - a.y) / (b.t - a.t)) * 1000 : 0; // px/s, finger
      const scrollV = -fingerV;
      const dist = window.scrollY - startScroll;
      // Momentum projection (decelerationRate 0.99): where would this throw come to rest?
      const projected = dist + (scrollV / 1000) * 0.99 / (1 - 0.99);
      const vh = viewH();
      const dir = Math.abs(projected) > vh * 0.25 || Math.abs(scrollV) > 450 ? Math.sign(projected || scrollV) : 0;
      let target = targetFor(dir, dir ? startScroll : window.scrollY);
      if (dir && Math.sign(target - window.scrollY) === -dir) target = targetFor(dir, window.scrollY); // never glide backwards
      springTo(target, scrollV);
    };

    // Keyboard, scrollbar or a resize leaving the page between sections: settle onto the nearer one.
    let idle = 0;
    const onScroll = () => {
      if (raf || tStart) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (raf || tStart) return;
        const y = window.scrollY; const t = targetFor(0, y);
        if (Math.abs(t - y) > 3 && y < maxY() - 2) springTo(t);
      }, 200);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchEnd, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      stop(); clearTimeout(idle);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
      window.removeEventListener('scroll', onScroll);
    };
  }, [tab]);

  // Changing screen: the new content settles in from 8px below (260ms, ease-out). Home has its own entrance.
  const firstTab = useRef(true);
  useEffect(() => {
    if (firstTab.current) { firstTab.current = false; return; }
    if (tab === 'home' || reducedMotion() || !mainRef.current?.animate) return;
    mainRef.current.animate(
      [{ opacity: 0, transform: 'translate3d(0, 8px, 0)' }, { opacity: 1, transform: 'none' }],
      { duration: 260, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
    );
  }, [tab]);

  // Home's sections rise into view the first time they scroll in: heading, words, then each row,
  // 70ms apart. Content only hides when the browser can reveal it again.
  useLayoutEffect(() => {
    if (!reducedMotion() && 'IntersectionObserver' in window) document.documentElement.classList.add('reveal-on');
  }, []);
  useEffect(() => {
    if (tab !== 'home' || !('IntersectionObserver' in window)) return undefined;
    const io = new IntersectionObserver((entries) => {
      let i = 0;
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        en.target.style.transitionDelay = `${Math.min(i, 8) * 70}ms`;
        en.target.classList.add('is-in');
        io.unobserve(en.target);
        i += 1;
      });
    }, { rootMargin: '0px 0px -8% 0px' });
    document.querySelectorAll('.home-page [data-reveal]:not(.is-in)').forEach((el) => io.observe(el));
    return () => io.disconnect();
  });

  // A short note rises from the bottom after a sale or a delivery on Home, where there is no status line.
  const lastAct = useRef(activity[0]?.id);
  const toastTimer = useRef(0);
  useEffect(() => {
    const a = activity[0];
    if (!a || a.id === lastAct.current) return;
    lastAct.current = a.id;
    if (tab !== 'home' || !['sale', 'delivery', 'move', 'error'].includes(a.kind)) return;
    setToast({ msg: a.msg, kind: a.kind, show: true });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast((x) => (x ? { ...x, show: false } : x)), 2600);
  }, [activity, tab]);
  // Leaving Home sends the note away at once; the next screen has its own status line.
  useEffect(() => {
    if (tab !== 'home') { clearTimeout(toastTimer.current); setToast((x) => (x?.show ? { ...x, show: false } : x)); }
  }, [tab]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const detailDrag = useSheetDrag(() => setDetailId(null));
  const woDrag = useSheetDrag(() => setWriteOff(null));
  const rfDrag = useSheetDrag(() => setRefund(null));
  const rcDrag = useSheetDrag(() => setReceiveFor(null));
  useEffect(() => { window.scrollTo(0, 0); }, [tab]);
  useEffect(() => {
    let buf = '';
    let last = 0;
    const onKey = (e) => {
      if (writeOff || refund || detailId || showGuide) return;
      if (scannerRef.current && document.body.contains(scannerRef.current)) return; // the scan box handles it
      const a = document.activeElement;
      if (a && a.closest && a.closest('input, textarea, select, [contenteditable="true"]')) return;
      const now = e.timeStamp || performance.now(); // when the key was pressed, so a busy page cannot stretch a scanner's burst
      if (now - last > 100) buf = '';
      last = now;
      if (e.key === 'Enter') {
        if (buf.length >= 4 && scanRef.current) { e.preventDefault(); scanRef.current(buf); }
        buf = '';
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        buf += e.key;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [writeOff, refund, detailId, showGuide]);
  useEffect(() => saveJSON(KEYS.demo, isDemo), [isDemo]);
  useEffect(() => saveJSON(KEYS.name, userName.trim()), [userName]);

  useEffect(() => {
    if (!armed) return undefined;
    const t = window.setTimeout(() => setArmed(null), 3500);
    return () => window.clearTimeout(t);
  }, [armed]);

  useEffect(() => {
    // focus the name field each time a new setup form opens
    if (draftKey && draftNameRef.current) draftNameRef.current.focus();
  }, [draftKey]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (writeOff) setWriteOff(null);
      else if (refund) setRefund(null);
      else if (receiveFor) setReceiveFor(null);
      else if (detailId) setDetailId(null);
      else if (linkCode) setLinkCode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [writeOff, refund, receiveFor, detailId, linkCode]);

  /* --- derived data --- */
  const lowItems = useMemo(() => products.filter(isLow).sort((a, b) => a.shelf_stock - b.shelf_stock), [products]);

  const today = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const sales = transactions.filter((t) => t.type === 'SALE' && t.t >= start.getTime());
    const back = transactions.filter((t) => t.type === 'REFUND' && t.t >= start.getTime()).reduce((n, t) => n + t.revenue, 0);
    return { items: sales.reduce((n, t) => n + t.qty, 0), total: sales.reduce((n, t) => n + t.revenue, 0) - back };
  }, [transactions]);

  // Things the owner should do something about, most urgent first.
  const attention = useMemo(() => products
    .filter((p) => isLow(p))
    .sort((a, b) => a.shelf_stock - b.shelf_stock)
    .map((p) => ({ p, text: p.shelf_stock < 1 ? 'Sold out. Order more.' : `Only ${p.shelf_stock} left. Order more.` })), [products]);

  // Every product can be sold by tapping. Best sellers of the last 7 days (up to this morning, so the order
  // stays put while people tap during the day) come first; sold-out products go to the bottom.
  const tiles = useMemo(() => {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const to = today.getTime(); const from = to - 7 * 86400000;
    const sold = new Map();
    for (const t of transactions) if (t.type === 'SALE' && t.t >= from && t.t < to) sold.set(t.product_id, (sold.get(t.product_id) || 0) + t.qty);
    return [...products].sort((a, b) => ((a.shelf_stock < 1) - (b.shelf_stock < 1))
      || ((sold.get(b.id) || 0) - (sold.get(a.id) || 0)) || a.name.localeCompare(b.name));
  }, [products, transactions]);

  // The latest time each thing happened to each product: box received, put on shelf, sold, written off.
  const lastAt = useMemo(() => {
    const m = {};
    for (const t of transactions) {
      const e = m[t.product_id] || (m[t.product_id] = {});
      if (!e[t.type] || t.t > e[t.type]) e[t.type] = t.t;
    }
    return m;
  }, [transactions]);

  const finance = useMemo(() => {
    let revenue = 0, cogs = 0, loss = 0, bought = 0, unitsSold = 0, refunded = 0;
    const per = {};
    const from = periodStart(period);
    const inPeriod = transactions.filter((t) => t.t >= from);
    for (const t of inPeriod) {
      const row = per[t.product_id] || (per[t.product_id] = { id: t.product_id, name: t.name, sold: 0, revenue: 0, cogs: 0, lost: 0, loss: 0 });
      if (t.type === 'SALE') { revenue += t.revenue; cogs += t.cost; unitsSold += t.qty; row.sold += t.qty; row.revenue += t.revenue; row.cogs += t.cost; }
      else if (t.type === 'LOSS') { loss += t.cost; row.lost += t.qty; row.loss += t.cost; }
      else if (t.type === 'REFUND') {
        // Money goes back to the customer. Goods put back for sale also take their cost off what was sold;
        // damaged ones stay counted as gone.
        revenue -= t.revenue; refunded += t.revenue; row.revenue -= t.revenue; row.sold -= t.qty;
        if (t.back) { cogs -= t.cost; row.cogs -= t.cost; }
      }
      else if (t.type === 'DELIVERY') { bought += t.cost; }
    }
    const stockValue = products.reduce((s, p) => s + (p.storeroom_stock + p.shelf_stock) * unitCost(p), 0);
    const rows = Object.values(per).filter((r) => r.sold || r.lost || r.revenue).sort((a, b) => b.revenue - a.revenue);
    return { revenue, cogs, loss, bought, unitsSold, refunded, stockValue, net: revenue - cogs - loss, rows, inPeriod, from };
  }, [transactions, products, period]);


  /* --- core plumbing --- */
  const log = useCallback((kind, msg, source = 'Screen') => {
    setActivity((prev) => [{ id: newId('a'), t: Date.now(), kind, msg, source }, ...prev].slice(0, 200));
  }, []);

  const signal = (kind) => {
    chirp(kind);
    const tone = kind === 'sale' ? 'green' : kind === 'error' ? 'red' : kind === 'delivery' ? 'blue' : null;
    if (tone) setFlash({ tone, key: `${Date.now()}${Math.random()}` });
  };

  const mkTx = (type, p, qty, extra = {}) => ({
    id: newId('tx'), t: Date.now(), type, product_id: p.id, name: p.name, qty, revenue: 0, cost: 0, note: '', by: me?.username || '', ...extra,
  });

  const commit = (label, nextProducts, newTx = []) => {
    setUndoStack((s) => [{ label, before: products, after: nextProducts, txIds: newTx.map((t) => t.id) }, ...s].slice(0, 25));
    setProducts(nextProducts);
    if (newTx.length) setTransactions((prev) => [...newTx, ...prev]);
  };

  // Undo takes back only what that one action did, so sales made meanwhile on other tills stay.
  const undo = () => {
    const [last, ...rest] = undoStack;
    if (!last) return;
    const before = new Map(last.before.map((p) => [p.id, p]));
    const after = new Map(last.after.map((p) => [p.id, p]));
    setProducts((cur) => {
      let next = cur
        .filter((p) => !(after.has(p.id) && !before.has(p.id))) // products that action added
        .map((p) => {
          const b = before.get(p.id); const a = after.get(p.id);
          if (!b || !a) return p;
          return {
            ...p, ...b,
            shelf_stock: p.shelf_stock + (b.shelf_stock - a.shelf_stock),
            storeroom_stock: p.storeroom_stock + (b.storeroom_stock - a.storeroom_stock),
          };
        });
      const have = new Set(next.map((p) => p.id));
      const removed = last.before.filter((p) => !after.has(p.id) && !have.has(p.id)); // products that action deleted
      if (removed.length) next = [...next, ...removed];
      return next;
    });
    const drop = new Set(last.txIds);
    setTransactions((cur) => cur.filter((t) => !drop.has(t.id)));
    setUndoStack(rest);
    setLinkCode(null);
    log('info', `Undid ${last.label}.`);
    chirp('notice');
  };

  const focusScanner = () => window.setTimeout(() => scannerRef.current && scannerRef.current.focus({ preventScroll: true }), 0);

  /* --- stock movements --- */
  // Stock that came: `units` pieces, described as `label` ("1 box", "20 boxes", "5 pieces").
  const receiveUnits = (p, units, label, source) => {
    const now = p.shelf_stock + units;
    commit(`receiving ${p.name}`,
      products.map((x) => (x.id === p.id ? { ...x, shelf_stock: x.shelf_stock + units } : x)),
      [mkTx('DELIVERY', p, units, { cost: Math.round(units * unitCost(p) * 100) / 100, note: label })]);
    log('delivery', p.units_per_box > 1
      ? `Received ${label} of ${p.name}: ${units} added. ${now} in stock.`
      : `Received ${units} ${p.name}. ${now} in stock.`, source);
    signal('delivery');
  };
  const receiveBox = (p, source) => receiveUnits(p, p.units_per_box, p.units_per_box > 1 ? '1 box' : '1 unit', source);

  // "How many came?": always a number of pieces. The owner may also type what the delivery cost in total
  // (the cost per piece is then blended with the stock already here) and change the selling price.
  const openReceive = (p) => setReceiveFor({ id: p.id, qty: String(p.units_per_box), paid: '', price: p.unit_selling_price.toFixed(2), error: '' });
  const receivePlan = (p, r) => {
    const units = toInt(r.qty, 0);
    const paid = r.paid.trim() === '' ? null : toMoney(r.paid);
    const oldUnit = unitCost(p);
    const newUnit = paid !== null && units > 0 && Number.isFinite(paid) ? (p.shelf_stock * oldUnit + paid) / (p.shelf_stock + units) : oldUnit;
    const price = r.price.trim() === '' ? p.unit_selling_price : toMoney(r.price);
    return { units, paid, oldUnit, newUnit, price };
  };
  const confirmReceive = (e) => {
    e.preventDefault();
    const p = products.find((x) => x.id === receiveFor.id);
    if (!p) { setReceiveFor(null); return; }
    const { units, paid, newUnit, price } = receivePlan(p, receiveFor);
    if (units < 1 || units > 1000000) { setReceiveFor({ ...receiveFor, error: 'Type how many pieces came, 1 or more.' }); return; }
    if (isOwner && paid !== null && !(paid >= 0)) { setReceiveFor({ ...receiveFor, error: 'Type what you paid, like 40.50, or leave it empty.' }); return; }
    if (isOwner && !(price > 0)) { setReceiveFor({ ...receiveFor, error: 'The selling price must be more than 0.' }); return; }
    const costChanged = isOwner && paid !== null;
    const priceChanged = isOwner && price !== p.unit_selling_price;
    const now = p.shelf_stock + units;
    commit(`receiving ${p.name}`,
      products.map((x) => (x.id === p.id ? {
        ...x,
        shelf_stock: x.shelf_stock + units,
        ...(costChanged ? { bulk_buying_price: Math.round(newUnit * x.units_per_box * 100) / 100 } : {}),
        ...(priceChanged ? { unit_selling_price: price } : {}),
      } : x)),
      [mkTx('DELIVERY', p, units, { cost: costChanged ? paid : Math.round(units * unitCost(p) * 100) / 100, note: plural(units, p.units_per_box > 1 ? 'piece' : 'unit') })]);
    log('delivery', `Received ${units} ${p.name}. ${now} in stock.${priceChanged ? ` Now sells for ${fmt(price)}.` : ''}`, 'Typed');
    signal('delivery');
    setReceiveFor(null);
    setRecvSearch('');
    focusScanner();
  };

  const sellOne = (p, source) => {
    if (p.shelf_stock < 1) {
      signal('error');
      log('error', `${p.name} is sold out. Receive a delivery to add more.`, source);
      return;
    }
    const left = p.shelf_stock - 1;
    commit(`the sale of ${p.name}`,
      products.map((x) => (x.id === p.id ? { ...x, shelf_stock: left } : x)),
      [mkTx('SALE', p, 1, { revenue: p.unit_selling_price, cost: unitCost(p) })]);
    log('sale', `Sold 1 ${p.name} for ${fmt(p.unit_selling_price)}. ${left} left.`, source);
    signal('sale');
  };

  // A barcode nobody knew, given to the product it belongs to (then that product sells by scanning).
  // One change: the barcode is saved and one is sold, so neither undoes the other.
  const giveCode = (p, code) => {
    setLinkCode(null);
    const other = products.find((x) => x.id !== p.id && (x.box_barcode === code || x.item_barcode === code));
    if (other || p.box_barcode === code) { signal('error'); log('error', `Barcode ${code} already belongs to ${(other || p).name}${other ? '' : ' (its box)'}.`, 'Screen'); return; }
    const sell = p.shelf_stock > 0;
    commit(`giving barcode ${code} to ${p.name}`,
      products.map((x) => (x.id === p.id ? { ...x, item_barcode: code, shelf_stock: sell ? x.shelf_stock - 1 : x.shelf_stock } : x)),
      sell ? [mkTx('SALE', p, 1, { revenue: p.unit_selling_price, cost: unitCost(p) })] : []);
    log('link', `Barcode ${code} is now ${p.name}.${sell ? ` Sold 1 for ${fmt(p.unit_selling_price)}. ${p.shelf_stock - 1} left.` : ' It is sold out right now.'}`, 'Scanner');
    signal(sell ? 'sale' : 'error');
  };

  /* --- the universal lookup engine --- */
  const handleScan = (raw, source = 'Scanner') => {
    const code = String(raw || '').trim();
    if (!code) return;
    setUnknownCode(null);

    setLinkCode(null);

    const byBox = products.find((p) => p.box_barcode === code);
    if (tab === 'delivery' || byBox) setAddView('receive');
    if (byBox) { receiveBox(byBox, source); return; }

    const byItem = products.find((p) => p.item_barcode === code);
    if (byItem) {
      if (tab === 'delivery') {
        // On Receive every scan adds what was scanned: a piece adds 1 piece.
        receiveUnits(byItem, 1, byItem.units_per_box > 1 ? '1 piece' : '1 unit', source);
        return;
      }
      sellOne(byItem, source);
      return;
    }

    if (tab === 'delivery' && !isOwner) {
      signal('error');
      setUnknownCode(code);
      log('error', `Unknown barcode ${code}. Ask the owner to set up this product.`, source);
      return;
    }
    if (tab === 'delivery') {
      chirp('notice');
      openDraft(code);
      log('info', `New barcode ${code}. Fill in the form below to set it up.`, source);
      return;
    }
    signal('error');
    setUnknownCode(code);
    log('error', `Unknown barcode ${code}.`, source);
  };

  scanRef.current = (code) => {
    const isBox = products.some((p) => p.box_barcode === code);
    setTab(isBox ? 'delivery' : 'till');
    handleScan(code, 'Scanner');
  };

  /* --- Step 2: new product profile --- */
  const openDraft = (code = '') => {
    if (!isOwner) return;
    setDraft(blankDraft(code));
    setDraftErrors({});
    setDraftKey((k) => k + 1);
    setTab('delivery');
    setAddView('receive');
    setUnknownCode(null);
  };

  const submitDraft = (e) => {
    e.preventDefault();
    const d = draft;
    const errors = {};
    const name = d.name.trim();
    const isBox = d.kind === 'box';
    const per = isBox ? toInt(d.units_per_box, 0) : 1;
    const cost = toMoney(d.bulk_cost);
    const price = toMoney(d.price);
    const reorder = toInt(d.reorder_level, -1);
    const boxes = toInt(d.boxes, -1);
    const boxCode = isBox ? d.box_barcode.trim() : '';
    const itemCode = d.item_barcode.trim();
    const owner = (c) => products.find((p) => p.box_barcode === c || p.item_barcode === c);

    if (!name) errors.name = 'Enter the product name.';
    else if (products.some((p) => p.name.toLowerCase() === name.toLowerCase())) errors.name = 'A product with this name already exists.';
    if (isBox && per < 1) errors.units_per_box = 'At least 1 piece per box.';
    if (!(cost >= 0) || d.bulk_cost === '') errors.bulk_cost = isBox ? 'Enter what the supplier charges per box.' : 'Enter what the supplier charges per item.';
    if (!(price > 0)) errors.price = 'Enter the till price for one piece.';
    if (reorder < 0) errors.reorder_level = 'Enter 0 or more.';
    if (boxes < 0) errors.boxes = 'Enter 0 or more.';
    if (boxCode && owner(boxCode)) errors.box_barcode = `Already used by ${owner(boxCode).name}.`;
    if (itemCode && owner(itemCode)) errors.item_barcode = `Already used by ${owner(itemCode).name}.`;
    if (boxCode && itemCode && boxCode === itemCode) errors.item_barcode = 'The packet barcode must differ from the box barcode.';

    setDraftErrors(errors);
    const firstBad = Object.keys(errors)[0];
    if (firstBad) {
      signal('error');
      const el = document.getElementById(`ims-${firstBad}`);
      if (el) el.focus();
      return;
    }

    const units = boxes * per;
    const product = normalizeProduct({
      id: newId('p'), name, box_barcode: boxCode, item_barcode: itemCode, units_per_box: per,
      bulk_buying_price: cost, unit_selling_price: price, reorder_level: reorder,
      shelf_stock: units, storeroom_stock: 0,
      quick_tile: false, // (no longer used: every product is on Sell)
    });
    commit(`adding ${name}`, [...products, product],
      units > 0 ? [mkTx('DELIVERY', product, units, { cost: boxes * cost, note: `first delivery: ${plural(boxes, isBox ? 'box' : 'unit', isBox ? 'boxes' : 'units')}` })] : []);
    log('delivery', `Set up ${name} with ${units} in stock.`, 'Form');
    signal('delivery');
    setDraft(null);
    focusScanner();
  };

  /* --- money back (refunds) --- */
  // The price the customer paid: what this product last sold for, else today's price.
  const lastUnitPrice = (p) => {
    let best = null;
    for (const t of transactions) if (t.type === 'SALE' && t.product_id === p.id && t.qty > 0 && (!best || t.t > best.t)) best = t;
    return best ? best.revenue / best.qty : p.unit_selling_price;
  };
  const openRefund = (p = null) => {
    setRefund({ id: p ? p.id : null, qty: '1', back: true, why: '', amount: p ? lastUnitPrice(p).toFixed(2) : '', search: '', error: '' });
  };
  const pickRefund = (p) => setRefund((r) => ({ ...r, id: p.id, amount: (lastUnitPrice(p) * Math.max(1, toInt(r.qty, 1))).toFixed(2) }));
  const setRefundQty = (v) => setRefund((r) => {
    const p = products.find((x) => x.id === r.id);
    const q = Math.max(1, toInt(v, 1));
    return { ...r, qty: v, error: '', amount: p ? (lastUnitPrice(p) * q).toFixed(2) : r.amount };
  });
  const confirmRefund = (e) => {
    e.preventDefault();
    const p = products.find((x) => x.id === refund.id);
    if (!p) return;
    const qty = toInt(refund.qty, 0);
    const why = refund.why.trim();
    const amount = isOwner ? toMoney(refund.amount) : lastUnitPrice(p) * qty;
    if (qty < 1 || qty > 100000) { setRefund({ ...refund, error: 'Type how many came back.' }); return; }
    if (!Number.isFinite(amount) || amount < 0) { setRefund({ ...refund, error: 'Type how much money to give back.' }); return; }
    if (!isOwner && why.length < 3) { setRefund({ ...refund, error: 'Write why the customer brought it back.' }); return; }
    const money = Math.round(amount * 100) / 100;
    commit(`money back for ${p.name}`,
      refund.back ? products.map((x) => (x.id === p.id ? { ...x, shelf_stock: x.shelf_stock + qty } : x)) : products,
      [mkTx('REFUND', p, qty, { revenue: money, cost: qty * unitCost(p), back: refund.back, why, note: why || (refund.back ? 'Put back for sale' : 'Damaged') })]);
    log('loss', `Gave ${fmt(money)} back for ${qty} ${p.name}. ${refund.back ? `Put back: ${p.shelf_stock + qty} in stock.` : 'Damaged, not put back.'}`);
    chirp('loss');
    setRefund(null);
    focusScanner();
  };

  /* --- write-offs, edits, admin --- */
  const startWriteOff = (p = null) => setWriteOff({ id: p ? p.id : null, search: '', qty: '1', reason: 'Broken', why: '', error: '', whyError: '' });

  const confirmWriteOff = (e) => {
    e.preventDefault();
    const p = products.find((x) => x.id === writeOff.id);
    if (!p) { setWriteOff(null); return; }
    const qty = toInt(writeOff.qty, 0);
    const available = p.shelf_stock;
    if (qty < 1 || qty > available) {
      setWriteOff({ ...writeOff, error: qty < 1 ? 'Enter how many pieces to write off.' : `Only ${available} in stock.` });
      return;
    }
    const why = (writeOff.why || '').trim();
    if (!isOwner && why.length < 3) { setWriteOff({ ...writeOff, whyError: 'Write what happened to it.' }); return; }
    const loss = qty * unitCost(p);
    commit(`writing off ${p.name}`,
      products.map((x) => (x.id === p.id ? {
        ...x,
        shelf_stock: x.shelf_stock - qty,
      } : x)),
      [mkTx('LOSS', p, qty, { cost: loss, why, note: why ? `${writeOff.reason}: ${why}` : writeOff.reason })]);
    log('loss', isOwner ? `Wrote off ${qty} ${p.name} (${writeOff.reason.toLowerCase()}): ${fmt(loss)} loss.` : `Wrote off ${qty} ${p.name} (${writeOff.reason.toLowerCase()}).`);
    chirp('loss');
    setWriteOff(null);
    focusScanner();
  };

  const setReorder = (p, value) =>
    setProducts((prev) => prev.map((x) => (x.id === p.id ? { ...x, reorder_level: Math.max(0, toInt(value, 0)) } : x)));

  // The owner changes a product's name, price or cost. Past sales keep the money they were recorded with.
  const saveDetail = (p, field, text) => {
    if (!isOwner) return 'Only the owner can change this.';
    let value;
    if (field === 'name') {
      value = text.trim();
      if (!value) return 'Enter the product name.';
      if (products.some((x) => x.id !== p.id && x.name.toLowerCase() === value.toLowerCase())) return 'A product with this name already exists.';
    } else {
      value = toMoney(text);
      if (!Number.isFinite(value) || value < 0 || text === '') return 'Enter an amount, like 1.50.';
      if (field === 'unit_selling_price' && !(value > 0)) return 'The price must be more than 0.';
    }
    if (value === p[field]) return null;
    setProducts((prev) => prev.map((x) => (x.id === p.id ? { ...x, [field]: value } : x)));
    const msg = field === 'name' ? `Renamed ${p.name} to ${value}.`
      : field === 'unit_selling_price' ? `${p.name} now sells for ${fmt(value)} (was ${fmt(p.unit_selling_price)}).`
        : `${p.name} now costs you ${fmt(value)} ${p.units_per_box > 1 ? 'a box' : 'each'} (was ${fmt(p.bulk_buying_price)}).`;
    log('info', msg, 'Screen');
    return null;
  };

  const saveCode = (p, field, code) => {
    if (code) {
      const owner = products.find((x) => x.id !== p.id && (x.box_barcode === code || x.item_barcode === code));
      if (owner) return `Already used by ${owner.name}.`;
      if ((field === 'box_barcode' ? p.item_barcode : p.box_barcode) === code) return 'The box and one piece need different barcodes.';
    }
    setProducts((prev) => prev.map((x) => (x.id === p.id ? { ...x, [field]: code } : x)));
    const what = field === 'box_barcode' ? 'box' : 'piece';
    log('link', code ? `${p.name}: ${what} barcode set to ${code}.` : `${p.name}: ${what} barcode removed.`, 'Screen');
    return null;
  };


  const deleteProduct = (p) => {
    if (armed !== `del:${p.id}`) { setArmed(`del:${p.id}`); return; }
    setArmed(null);
    commit(`deleting ${p.name}`, products.filter((x) => x.id !== p.id));
    log('info', `Deleted ${p.name}. Its sales stay in the money records.`);
  };

  const closeGuide = () => {
    saveJSON(KEYS.welcomed, true);
    setShowGuide(false);
    focusScanner();
  };

  const loadSample = () => {
    const raw = sampleShop();
    const history = sampleHistory(raw);
    const items = raw.map(normalizeProduct);
    commit('loading the examples', [...products, ...items], history);
    setIsDemo(true);
    setTab('home');
    log('info', 'Added 7 example products. Try tapping “Bread loaf” to sell one.', 'Examples');
    chirp('notice');
    closeGuide();
  };

  const clearExamples = () => {
    setProducts([]);
    setTransactions([]);
    setActivity([]);
    setUndoStack([]);
    setIsDemo(false);
    setLinkCode(null);
    setTab('delivery');
    log('info', 'Examples cleared. Scan the first box of a delivery to add your own product.');
  };

  const resetAll = () => {
    if (armed !== 'reset') { setArmed('reset'); return; }
    setArmed(null);
    commit('the full reset', []);
    setTransactions([]);
    setActivity([]);
    setIsDemo(false);
  };

  // Backups: the owner downloads every record as one Word document to keep somewhere safe.
  const [lastBackup, setLastBackup] = useState(() => loadJSON('octavious_last_backup', 0));
  const [making, setMaking] = useState(false);
  const downloadWord = async () => {
    setMaking(true);
    try {
      const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, HeadingLevel, PageOrientation, AlignmentType } = await import('docx');
      const pad = (n) => String(n).padStart(2, '0');
      const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const time = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const words = { SALE: 'Sold', DELIVERY: 'Came in', LOSS: 'Written off', MOVE: 'Moved', REFUND: 'Money back' };
      const now = new Date();
      const cell = (text, { bold = false, right = false } = {}) => new TableCell({
        children: [new Paragraph({ alignment: right ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [new TextRun({ text: String(text ?? ''), bold, size: 18 })] })],
      });
      const table = (head, rows, rightCols = []) => new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({ tableHeader: true, children: head.map((h, i) => cell(h, { bold: true, right: rightCols.includes(i) })) }),
          ...rows.map((r) => new TableRow({ children: r.map((c, i) => cell(c, { right: rightCols.includes(i) })) })),
        ],
      });
      const p = (text, opts = {}) => new Paragraph({ spacing: { after: 120 }, children: [new TextRun({ text, ...opts })] });
      const h = (text) => new Paragraph({ heading: HeadingLevel.HEADING_1, spacing: { before: 360, after: 160 }, children: [new TextRun(text)] });

      const sales = transactions.filter((t) => t.type === 'SALE');
      const refunds = transactions.filter((t) => t.type === 'REFUND');
      const revenue = sales.reduce((s, t) => s + t.revenue, 0) - refunds.reduce((s, t) => s + t.revenue, 0);
      const cogs = sales.reduce((s, t) => s + t.cost, 0) - refunds.filter((t) => t.back).reduce((s, t) => s + t.cost, 0);
      const lost = transactions.filter((t) => t.type === 'LOSS').reduce((s, t) => s + t.cost, 0);
      const stockValue = products.reduce((s, x) => s + Math.max(0, x.shelf_stock) * unitCost(x), 0);
      const sorted = [...products].sort((a, b) => a.name.localeCompare(b.name));
      const history = [...transactions].sort((a, b) => b.t - a.t);

      const doc = new Document({
        creator: 'Octavious',
        title: `Octavious records ${day(now)}`,
        sections: [{
          properties: { page: { size: { orientation: PageOrientation.LANDSCAPE } } },
          children: [
            new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun('Octavious records')] }),
            p(`Downloaded on ${day(now)} at ${time(now)}${me ? ` by ${me.username}` : ''}.`),
            h('Summary'),
            p(`Products: ${products.length}. Pieces in stock: ${products.reduce((s, x) => s + Math.max(0, x.shelf_stock), 0)}. Stock is worth ${fmt(stockValue)} at what you paid.`),
            p(`All sales so far: ${fmt(revenue)} taken in. The goods sold cost ${fmt(cogs)}${lost ? `, and ${fmt(lost)} was written off` : ''}. Profit: ${fmt(revenue - cogs - lost)}.`),
            h('Products and stock'),
            table(['Product', 'In stock', 'Sells for', 'Costs you each', 'Pieces in a box', 'Barcode on the box', 'Barcode on one piece'],
              sorted.map((x) => [x.name, x.shelf_stock, fmt(x.unit_selling_price), fmt(unitCost(x)), x.units_per_box, x.box_barcode || '-', x.item_barcode || '-']),
              [1, 2, 3, 4]),
            h('Sales, deliveries, write-offs and money back'),
            p(history.length ? `${plural(history.length, 'record')}, newest first.` : 'Nothing recorded yet.'),
            ...(history.length ? [table(['Date', 'Time', 'What happened', 'Product', 'How many', 'Money in', 'Cost', 'By', 'Note'],
              history.map((t) => { const d = new Date(t.t); return [day(d), time(d), words[t.type] || t.type, t.name, t.qty, t.type === 'SALE' ? fmt(t.revenue) : t.type === 'REFUND' ? `−${fmt(t.revenue)}` : '', t.cost ? fmt(t.cost) : '', t.by || '', t.note || '']; }),
              [4, 5, 6])] : []),
          ],
        }],
      });
      const blob = await Packer.toBlob(doc);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `Octavious records ${day(now)}.docx`;
      document.body.appendChild(a); a.click(); a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      setLastBackup(now.getTime()); saveJSON('octavious_last_backup', now.getTime());
      log('info', `Downloaded your records: ${plural(products.length, 'product')} and ${plural(transactions.length, 'record')}.`);
    } catch {
      log('error', 'The records could not be made. Check the internet connection and try again.');
    } finally {
      setMaking(false);
    }
  };

  /* =====================================================================
     VIEWS
     ===================================================================== */

  const lastEvent = activity[0];
  const scanNews = lastEvent && lastEvent.source !== 'Examples' ? lastEvent : null; // the scan line shows only what the till did
  const eventTone = {
    sale: 'text-emerald-700', delivery: 'text-link', move: 'text-link', link: 'text-link',
    loss: 'text-amber-700', error: 'text-red-700', info: 'text-slate-600',
  };

  const renderScanner = () => {
    const onDelivery = tab === 'delivery';
    const label = onDelivery ? 'Scan the box that arrived' : 'Scan an item to sell it';
    return (
      <section className="bubble">
        <form onSubmit={(e) => { e.preventDefault(); handleScan(scanValue, 'Scanner'); setScanValue(''); }}>
          <label htmlFor="ims-scan" className="sr-only">{label}</label>
          <div className="flex gap-2">
            <input
              id="ims-scan"
              ref={scannerRef}
              value={scanValue}
              onChange={(e) => setScanValue(e.target.value)}
              inputMode={keyboardOn ? 'numeric' : 'none'}
              // The keyboard stays hidden for scanner guns. A finger tap on the bar means "I want to type":
              // switch the keyboard on and re-focus, so the phone shows it straight away.
              onPointerDown={(e) => {
                if (e.pointerType === 'mouse' || keyboardOn) return;
                const el = e.currentTarget;
                el.setAttribute('inputmode', 'numeric');
                setKeyboardOn(true);
                if (document.activeElement === el) el.blur();
              }}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="go"
              placeholder={onDelivery ? 'Scan the box, or type its code' : 'Scan an item, or type its code'}
              className={`w11-input scan-input min-w-0 flex-1 px-4 text-base tabular-nums ${onDelivery ? 'h-[52px] sm:text-lg' : 'h-12'}`}
            />
            <button type="button" aria-pressed={keyboardOn} title="Show the on-screen keyboard"
              onClick={() => { setKeyboardOn((k) => !k); focusScanner(); }}
              className={`${btn.base} ${keyboardOn ? btn.textOn : btn.text} hidden sm:inline-flex`}>
              <Icon name="keyboard" /><span className="sr-only">Keyboard</span>
            </button>
            <button type="button" aria-pressed={cameraOn} aria-label="Camera" onClick={() => setCameraOn((c) => !c)}
              className={`${btn.base} ${cameraOn ? btn.textOn : btn.text}`}>
              <Icon name="camera" /><span className="hidden sm:inline">Camera</span>
            </button>
            <button type="submit" className={`${btn.base} ${btn.text} hidden sm:inline-flex`}>Enter</button>
          </div>
        </form>
        <div className="mt-2 flex min-h-[28px] flex-wrap items-center gap-x-3 gap-y-1 text-sm" aria-live="polite">
          {linkCode ? (
            <>
              <span className="font-semibold text-amber-800">Which product has the barcode <span className="font-semibold tabular-nums">{linkCode}</span>? Tap it below.</span>
              <button type="button" onClick={() => setLinkCode(null)} className="text-amber-800 underline underline-offset-2">Cancel</button>
            </>
          ) : unknownCode ? (
            <>
              <span className="text-red-700">No product has the barcode <span className="font-semibold tabular-nums">{unknownCode}</span>.</span>
              {!onDelivery && products.length > 0 && (
                <button type="button" onClick={() => { setLinkCode(unknownCode); setUnknownCode(null); setSellSearch(''); }} className="font-semibold text-link underline underline-offset-2">It is one of my products</button>
              )}
              {isOwner
                ? <button type="button" onClick={() => openDraft(unknownCode)} className="font-semibold text-link underline underline-offset-2">Set it up as a new product</button>
                : <span className="text-slate-600">Ask the owner to set it up.</span>}
            </>
          ) : scanNews ? (
            <span className={eventTone[scanNews.kind]}><time dateTime={new Date(scanNews.t).toISOString()} title={exactWhen(scanNews.t)} className="mr-1.5 whitespace-nowrap tabular-nums text-slate-500">{clock(scanNews.t)}</time>{scanNews.msg}</span>
          ) : (
            <span className="text-slate-500">{onDelivery
              ? 'No scanner? Type the number under the barcode.'
              : 'No scanner? Type the number under the barcode, or tap the camera.'}</span>
          )}
          {undoStack.length > 0 && !linkCode && undoStack[0].label !== 'loading the examples' && (
            <button type="button" onClick={undo} className="inline-flex min-h-[32px] items-center gap-1 font-medium text-link">
              <Icon name="undo" className="h-4 w-4" />Undo {undoStack[0].label}
            </button>
          )}
        </div>
      </section>
    );
  };

  const renderEmptyShop = () => (!shopEmpty ? (
    <p className="py-6 text-center text-slate-600" role="status">{sync.online ? 'Getting the shop\u2019s records…' : 'No internet yet. The shop\u2019s records appear here as soon as this device connects.'}</p>
  ) : (
    <section className="bubble py-8 text-center">
      <p className="text-lg font-semibold">Your shop is empty</p>
      <p className="mx-auto mt-1 max-w-md text-slate-600">Start by adding the stock you have. Or try it first with example products. You can clear them later.</p>
      <div className="mt-5 flex flex-col justify-center gap-2 sm:flex-row">
        {isOwner
          ? <button type="button" onClick={() => { setTab('delivery'); openDraft(''); }} className={`${btn.base} ${btn.primary}`}>Enter my first product</button>
          : <p className="text-slate-600">Ask the owner to add the products.</p>}
        {isOwner && shopEmpty && <button type="button" onClick={loadSample} className={`${btn.base} ${btn.plain}`}>Try with examples</button>}
      </div>
    </section>
  ));

  const renderHome = () => {
    const name = me?.username || '';
    const dateText = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    const ok = attention.length === 0;
    const sold = today.items > 0
      ? `Today you sold ${plural(today.items, 'item')} for ${fmt(today.total)}.`
      : 'No sales yet today.';
    const stockLine = products.length === 0 ? '' : ok
      ? `All ${plural(products.length, 'product')} have enough stock.`
      : `${plural(products.length - attention.length, 'product')} of ${products.length} have enough stock.`;
    const quickReceive = products.filter((p) => !p.box_barcode && !(p.units_per_box === 1 && p.item_barcode));
    const toSummary = () => document.getElementById('home-summary')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return (
      <div className="home-page">
        <section className="home-hero">
          <React.Suspense fallback={null}><Hero3D className="hero-3d" /></React.Suspense>
          <div ref={heroRef} className="hero-copy">
            <h1 className="rise font-display text-[48px] font-bold leading-[1.02] tracking-[-0.035em] text-slate-900 sm:text-[64px] md:text-[80px]">
              Hello{name ? `, ${name}` : ''}
            </h1>
            <p style={{ animationDelay: '140ms' }} className="rise font-display mt-3 text-[26px] font-medium leading-tight tracking-[-0.01em] text-slate-700 sm:text-[34px]">welcome to Octavious</p>
            <p style={{ animationDelay: '260ms' }} className="rise mt-4 text-base text-slate-500">{dateText}</p>
          </div>
          <button type="button" onClick={toSummary} style={{ animationDelay: '520ms' }} className="rise inline-flex min-h-[44px] items-center gap-2 self-start text-base font-medium text-slate-700 hover:text-slate-900">
            See your summary
            <svg viewBox="0 0 24 24" className="hint-nudge h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
          </button>
        </section>

        <section id="home-summary" data-panel className="home-panel space-y-5">
          <div data-reveal>
            <h2 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">This is your summary</h2>
            <p className="mt-1 text-slate-600">{dateText}</p>
          </div>
          {isDemo && products.length > 0 && (
            <p className="text-sm text-slate-600">
              You are trying it with example products.{' '}
              <button type="button" onClick={clearExamples} className="font-semibold text-link underline underline-offset-2">Clear them</button>
            </p>
          )}
            {products.length === 0 ? renderEmptyShop() : ok ? (
              <section data-reveal className="bubble">
                <div className="flex items-center gap-3">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700"><Icon name="check" className="h-6 w-6" /></span>
                  <p className="text-xl font-semibold">Everything looks good.</p>
                </div>
                <p className="mt-3 text-slate-600">{sold} {stockLine}</p>
              </section>
            ) : (
              <section data-reveal className="bubble">
                <div className="flex items-center gap-3">
                  <Icon name="alert" className="h-6 w-6 shrink-0 text-amber-700" />
                  <p className="text-xl font-semibold leading-snug">{attention.length === 1 ? '1 thing needs your attention' : `${attention.length} things need your attention`}</p>
                </div>
                <ul className="mt-3">
                  {attention.map(({ p, text }) => (
                    <li key={p.id} className="flex flex-wrap items-center gap-3 py-3">
                      <span className="min-w-0 flex-1">
                        <span className="block font-semibold">{p.name}</span>
                        <span className="block text-slate-600">{text}</span>
                      </span>
                      <button type="button" onClick={() => receiveBox(p, 'Home')} className={`${btn.base} ${btn.text}`}>
                        {p.units_per_box > 1 ? '+ 1 box came' : '+ 1 came'}
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="mt-3 text-slate-600">{sold}</p>
              </section>
            )}
        </section>

        {products.length > 0 && (
          <section data-panel className="home-panel space-y-5">
            <div data-reveal>
              <h2 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">Add products</h2>
              <p className="mt-1 text-slate-600">When stock arrives, scan the box, or tap a product with no barcode.</p>
            </div>
            {quickReceive.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {quickReceive.map((p) => (
                  <button key={p.id} type="button" onClick={() => receiveBox(p, 'Home')} className={`${btn.base} ${btn.text}`}>+ {p.name}</button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-4">
              <button type="button" onClick={() => { setTab('delivery'); setAddView('receive'); }} className={`${btn.base} ${btn.text} text-base`}>
                <Icon name="scan" />Scan a delivery
              </button>
              {isOwner && <button type="button" onClick={() => { setTab('delivery'); openDraft(''); }} className={`${btn.base} ${btn.text} text-base`}>
                <Icon name="boxes" />Set up a new product
              </button>}
            </div>
          </section>
        )}

        {products.length > 0 && (
          <section data-panel className="home-panel space-y-5">
            <div data-reveal>
              <h2 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">Sell</h2>
              <p className="mt-1 text-slate-600">Tap a product to sell one, or scan it.</p>
            </div>
            {renderSellList(tiles.slice(0, 6))}
            <div className="-ml-2">
              <button type="button" onClick={() => setTab('till')} className={`${btn.base} ${btn.text} text-base`}>
                <Icon name="scan" />{tiles.length > 6 ? `See all ${tiles.length} products` : 'Scan to sell'}
              </button>
            </div>
          </section>
        )}
      </div>
    );
  };

  const renderIntro = () => {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const sold = tab === 'till' ? transactions.filter((t) => t.type === 'SALE' && t.t >= start.getTime()) : [];
    const givenBack = tab === 'till' ? transactions.filter((t) => t.type === 'REFUND' && t.t >= start.getTime()).reduce((sum, t) => sum + (t.revenue || 0), 0) : 0;
    const takings = sold.reduce((sum, t) => sum + (t.revenue || 0), 0) - givenBack;
    const pieces = sold.reduce((sum, t) => sum + (t.qty || 0), 0);
    return (
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h1 className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">{INTRO[tab][0]}</h1>
          <p className="mt-1 text-slate-600">{INTRO[tab][1]}</p>
        </div>
        {tab === 'till' && products.length > 0 && (
          <p className="text-right" aria-live="polite">
            <span className="block text-sm text-slate-500">Sold today</span>
            <span className="block text-2xl font-semibold tabular-nums">{fmt(takings)}</span>
            <span className="block text-sm text-slate-500">{pieces === 1 ? '1 item' : `${pieces} items`}{givenBack > 0 ? `, ${fmt(givenBack)} given back` : ''}</span>
          </p>
        )}
        {tab === 'money' && undoStack.length > 0 && (
          <button type="button" onClick={undo} className="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900">
            <Icon name="undo" className="h-4 w-4" />Undo {undoStack[0].label}
          </button>
        )}
      </div>
    );
  };

  const renderGuide = () => {
    // The how-to: short answers, each opened with one tap. Staff see only what they can do.
    const topics = [
      ['till', 'Sell something', [
        'Go to Sell and tap the product. One comes off the stock.',
        'Or scan its barcode with the scanner, or tap Camera and hold the barcode in the frame.',
        'Can’t see it? Type a few letters of its name in the search box. "co" finds Scones and Cooking oil.',
        'If you scan a barcode the shop doesn’t know yet, tap "It is one of my products" and choose which one. Next time it scans by itself.',
      ]],
      ['undo', 'A customer brings something back', [
        'Go to Sell and tap "A customer brought something back?". Find the product.',
        'Type how many came back. Choose "Yes, put it back" if it can be sold again, or "No, it’s damaged".',
        isOwner ? 'It shows how much to give back: what it sold for. You can change the amount if you give back less.' : 'Write why they brought it back. The owner will read it. It shows how much money to give back.',
        'Give the money, then tap "Done, money given back".',
      ]],
      ['boxes', 'Stock came in', [
        'Go to Add products. Scan the box and a whole box is added. Scan one piece and 1 is added.',
        'No barcode? Under "Or type what came", find the product and tap Add. Type how many pieces came, or tap "+ 1 box".',
        ...(isOwner ? ['You can also type what you paid in total, from the invoice. Octavious works out the new cost of each piece. You can change the selling price there too.'] : []),
      ]],
      ...(isOwner ? [['boxes', 'Set up a new product', [
        'Go to Add products and tap "Something new came? Set it up".',
        'Type its name. Choose "In boxes" or "One at a time".',
        'For the barcode, type the number or tap Scan code and point the camera at it. No barcode? Leave it empty. It can still be sold by tapping it.',
        'Type what you pay and what you sell one for, then how many came. Tap Save.',
      ]]] : []),
      ['alert', 'Something is broken or spoiled', [
        'Go to Add products and tap "Something broken or spoiled?". Find the product.',
        'Type how many, and choose why: broken, expired, spoiled, stolen or other.',
        isOwner ? 'Tap Write off. It comes off the stock and its cost shows in Accounts as a loss.' : 'Write what happened. The owner will read it. Then tap Write off and it comes off the stock.',
      ]],
      ['home', 'Check how the shop is doing', [
        'Home shows what is running low or sold out. Tap "+ 1 box came" when a box arrives.',
        'Tap any product to see how many are left, when it last sold and when stock last came in.',
        ...(isOwner ? ['Accounts shows your profit for today, this week, this month or all time. Tap Full breakdown for every sale.'] : []),
      ]],
      ['undo', 'Fix a mistake', [
        'Right after you do something, tap Undo. It takes back just that one thing.',
        ...(isOwner ? [
          'To change a price, name or barcode, tap the product and change it there.',
        ] : [
          'To change a price, ask the owner.',
        ]),
      ]],
      ...(isOwner ? [
        ['user', 'Add someone to the shop', [
          'Go to Accounts, then People, then Add someone.',
          'Type their name and a password of at least 6 letters or numbers. Choose Staff or An owner. Tell them the password in person.',
          'Staff can sell, receive stock, give money back and write off broken stock. For money back and write-offs they must write why. They can’t see what you paid, change prices or open Accounts.',
          'Someone left? Tap Remove access. Forgot their password? Tap New password.',
        ]],
        ['boxes', 'Keep a copy of your records', [
          'Go to Accounts and tap "Download my records (Word)". You get one Word document with every product and every sale.',
          'Do it once a week and save it on your computer or in Google Drive.',
        ]],
      ] : []),
      ['alert', 'No internet', [
        'Keep selling. Octavious saves everything on this device and sends it when the internet comes back.',
        'Don’t log out while it says changes are waiting, or they could be lost.',
      ]],
    ];
    const fresh = shopEmpty && isOwner;
    return (
      <div className="sheet-backdrop fixed inset-0 z-50 flex items-end justify-center bg-slate-900/20 sm:items-center sm:p-4">
        <div role="dialog" aria-modal="true" aria-labelledby="guide-title"
          className="sheet max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-night liquid p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-6">
          <h2 id="guide-title" className="font-display text-[34px] font-semibold leading-[1.08] tracking-[-0.022em]">How Octavious works</h2>
          <p className="mt-2 text-slate-600">It counts everything in your shop, so you always know what you have, what sold and what to reorder. Tap a question to see how.</p>
          <div className="mt-4">
            {topics.map(([icon, title, lines]) => (
              <details key={title} className="group">
                <summary className="flex min-h-[48px] cursor-pointer list-none items-center gap-3 py-2 font-semibold [&::-webkit-details-marker]:hidden">
                  <Icon name={icon} className="h-5 w-5 shrink-0 text-link" />
                  <span className="flex-1">{title}</span>
                  <svg viewBox="0 0 24 24" className="h-4 w-4 text-slate-400 transition group-open:rotate-90" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
                </summary>
                <ol className="mb-3 ml-8 list-decimal space-y-1.5 pl-4 text-slate-600">
                  {lines.map((l) => <li key={l}>{l}</li>)}
                </ol>
              </details>
            ))}
          </div>
          <p className="mt-5 text-sm text-slate-600">A USB or Bluetooth barcode scanner works straight away. No scanner? Type the number printed under the barcode.</p>
          {!installed && (installPrompt ? (
            <p className="mt-3 text-sm text-slate-600">Put Octavious on this device as an app, so it opens with one tap and works without internet.{' '}
              <button type="button" onClick={installApp} className="font-semibold text-link">Install app</button>
            </p>
          ) : isApple ? (
            <p className="mt-3 text-sm text-slate-600">To use it as an app on this iPhone or iPad: tap Share, then Add to Home Screen.</p>
          ) : null)}
          <div className="mt-6 grid gap-2">
            {fresh ? (
              <>
                <button type="button" onClick={loadSample} className={`${btn.base} ${btn.primary}`}>Try it with example products</button>
                <button type="button" onClick={() => { closeGuide(); setTab('home'); }} className={`${btn.base} ${btn.plain}`}>Start with my own products</button>
              </>
            ) : (
              <button type="button" onClick={closeGuide} className={`${btn.base} ${btn.primary}`}>Got it</button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderSellList = (list = tiles, after) => (
    <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
      {list.map((p) => {
        const st = statusOf(p);
        const empty = p.shelf_stock < 1;
        return (
          <button key={p.id} type="button" onClick={() => { if (linkCode) giveCode(p, linkCode); else sellOne(p, 'Till button'); if (after) after(); }}
            aria-label={linkCode ? `Give barcode ${linkCode} to ${p.name}` : `Sell one ${p.name}, ${fmt(p.unit_selling_price)}`}
            data-reveal className="sell-row flex min-h-[64px] items-center gap-4 py-2 text-left">
            <span className="min-w-0 flex-1">
              <span className={`block text-[17px] font-semibold leading-snug ${empty ? 'text-slate-500' : 'text-slate-900'}`}>{p.name}</span>
              <span className={`block text-sm ${empty || isLow(p) ? st.tone : 'text-slate-500'}`}>{empty ? 'Sold out' : `${p.shelf_stock} in stock`}</span>
            </span>
            <span className={`shrink-0 text-xl font-semibold tabular-nums ${empty ? 'text-slate-400' : 'text-link'}`}>{fmt(p.unit_selling_price)}</span>
          </button>
        );
      })}
    </div>
  );

  const renderTill = () => {
    if (products.length === 0) return renderEmptyShop();
    const q = sellSearch.trim().toLowerCase();
    const byName = (a, b) => a.name.localeCompare(b.name);
    // Letters typed anywhere in the name: "co" finds Coke, Cooking oil and Scones.
    const words = q.split(/\s+/).filter(Boolean);
    const found = q ? tiles.filter((p) => words.every((w) => p.name.toLowerCase().includes(w))) : linkCode ? [...products].sort(byName) : null;
    const done = () => { setSellSearch(''); focusScanner(); };
    // Enter in the name box: a scanner gun that typed here still sells; one match by name sells too.
    const submit = (e) => {
      e.preventDefault();
      const text = sellSearch.trim();
      if (!text) return;
      if (products.some((p) => p.item_barcode === text || p.box_barcode === text)) { handleScan(text, 'Scanner'); done(); return; }
      if (found && found.length === 1) { sellOne(found[0], 'Name search'); done(); }
    };
    return (
      <section aria-label="Tap to sell" className="space-y-3">
        <form onSubmit={submit} role="search">
          <label htmlFor="ims-sell-find" className="sr-only">Find a product by name</label>
          <input id="ims-sell-find" type="search" value={sellSearch} onChange={(e) => setSellSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') done(); }}
            placeholder="Find a product by name" autoComplete="off" enterKeyHint="go"
            className="w11-input h-11 w-full px-4 text-base sm:max-w-sm sm:text-sm md:h-9" />
        </form>
        <button type="button" onClick={() => openRefund()} className={`${btn.base} ${btn.text} text-base`}>
          <Icon name="undo" />A customer brought something back?
        </button>
        {found ? (
          found.length ? renderSellList(found, done) : <p className="py-4 text-slate-500">No product is called that. Check the spelling, or set it up under Add products.</p>
        ) : renderSellList()}
      </section>
    );
  };

  const renderDelivery = () => {
    const d = draft;
    const isBox = d && d.kind === 'box';
    const per = d ? (isBox ? Math.max(1, toInt(d.units_per_box, 1)) : 1) : 1;
    const pieceCost = d && d.bulk_cost !== '' ? toMoney(d.bulk_cost) / per : NaN;
    const piecePrice = d ? toMoney(d.price) : NaN;
    const margin = piecePrice - pieceCost;
    const setVal = (k) => (v) => {
      setDraft((cur) => (cur ? { ...cur, [k]: v } : cur));
      if (draftErrors[k]) setDraftErrors({ ...draftErrors, [k]: undefined });
    };
    const set = (k) => (e) => setVal(k)(e.target.value);

    const form = d && (
      <section aria-labelledby="draft-title" className="bubble space-y-5">
        <div className="flex items-baseline gap-3">
          <h2 id="draft-title" className="font-display text-[22px] font-semibold leading-tight tracking-[-0.012em]">New product</h2>
          <button type="button" onClick={() => setDraft(null)} className={`${btn.base} ${btn.text} ml-auto`}>Cancel</button>
        </div>
        <form onSubmit={submitDraft} noValidate className="grid gap-5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="Name" htmlFor="ims-name" error={draftErrors.name}>
              <input id="ims-name" ref={draftNameRef} value={d.name} onChange={set('name')} className={inputCls(draftErrors.name)} autoComplete="off" />
            </Field>
          </div>

          <fieldset className="sm:col-span-2">
            <legend className="mb-1 text-sm font-medium text-slate-700">It comes</legend>
            <div className="flex flex-wrap gap-2">
              {[['box', 'In boxes'], ['single', 'One at a time']].map(([k, t]) => (
                <button key={k} type="button" aria-pressed={d.kind === k} onClick={() => setDraft({ ...d, kind: k })}
                  className={`${btn.base} ${d.kind === k ? btn.textOn : btn.text} text-base`}>{t}</button>
              ))}
            </div>
          </fieldset>

          {isBox && (
            <>
              <Field label="Pieces in a box" htmlFor="ims-units_per_box" error={draftErrors.units_per_box}>
                <input id="ims-units_per_box" type="number" min="1" step="1" inputMode="numeric" value={d.units_per_box} onChange={set('units_per_box')} className={inputCls(draftErrors.units_per_box)} />
              </Field>
              <Field label="Barcode on the box" htmlFor="ims-box_barcode" error={draftErrors.box_barcode} hint="Leave it empty if the box has none.">
                <CodeInput id="ims-box_barcode" value={d.box_barcode} onChange={setVal('box_barcode')} bad={draftErrors.box_barcode} />
              </Field>
            </>
          )}
          <Field label={isBox ? 'Barcode on one piece' : 'Barcode'} htmlFor="ims-item_barcode" error={draftErrors.item_barcode}
            hint="Type it, or tap Scan code. Leave it empty if it has none: it can still be sold by tapping it on Sell.">
            <CodeInput id="ims-item_barcode" value={d.item_barcode} onChange={setVal('item_barcode')} bad={draftErrors.item_barcode} />
          </Field>
          <Field label={isBox ? 'You pay for a box ($)' : 'You pay for one ($)'} htmlFor="ims-bulk_cost" error={draftErrors.bulk_cost}>
            <input id="ims-bulk_cost" type="number" min="0" step="0.01" inputMode="decimal" value={d.bulk_cost} onChange={set('bulk_cost')} className={inputCls(draftErrors.bulk_cost)} placeholder="0.00" />
          </Field>
          <Field label="You sell one for ($)" htmlFor="ims-price" error={draftErrors.price}>
            <input id="ims-price" type="number" min="0" step="0.01" inputMode="decimal" value={d.price} onChange={set('price')} className={inputCls(draftErrors.price)} placeholder="0.00" />
          </Field>
          <Field label={isBox ? 'Boxes that came today' : 'How many came today'} htmlFor="ims-boxes" error={draftErrors.boxes}>
            <input id="ims-boxes" type="number" min="0" step="1" inputMode="numeric" value={d.boxes} onChange={set('boxes')} className={inputCls(draftErrors.boxes)} />
          </Field>

          <p className="text-slate-700 sm:col-span-2" aria-live="polite">
            {Number.isFinite(pieceCost) && Number.isFinite(piecePrice) && piecePrice > 0 ? (
              margin < 0
                ? <span className="text-red-700">You lose <b className="tabular-nums">{fmt(-margin)}</b> on each one at this price.</span>
                : <>You make <b className="tabular-nums text-emerald-700">{fmt(margin)}</b> on each one you sell.</>
            ) : <span className="text-slate-500">Fill in both prices to see what you make on each one.</span>}
          </p>

          <details className="group sm:col-span-2" open={Boolean(draftErrors.reorder_level)}>
            <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center rounded-[5px] px-2 text-sm font-semibold text-link hover:bg-slate-900/5 [&::-webkit-details-marker]:hidden">
              <span className="group-open:hidden">More options</span><span className="hidden group-open:inline">Fewer options</span>
            </summary>
            <div className="mt-3 grid gap-5 sm:grid-cols-2">
              <Field label="Warn me when stock is below" htmlFor="ims-reorder_level" error={draftErrors.reorder_level}>
                <input id="ims-reorder_level" type="number" min="0" step="1" inputMode="numeric" value={d.reorder_level} onChange={set('reorder_level')} className={inputCls(draftErrors.reorder_level)} />
              </Field>
            </div>
          </details>

          <div className="sm:col-span-2">
            <button type="submit" className={`${btn.base} ${btn.primary} w-full text-base sm:w-auto`}>Save and add to stock</button>
          </div>
        </form>
      </section>
    );

    const views = [
      ['receive', 'Receive'],
      ['list', 'My products', products.length],
    ];

    return (
      <>
        {products.length > 0 && !d && (
          <div className="flex flex-wrap gap-x-1 gap-y-1" role="tablist" aria-label="Add products">
            {views.map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={addView === k} onClick={() => setAddView(k)}
                className={`${btn.base} ${addView === k ? '!px-3 bg-white/80 text-slate-900 shadow-sm' : '!px-3 text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'} text-base`}>
                {label}{n ? <span className={`tabular-nums ${addView === k ? 'text-link' : 'text-slate-500'}`}>{n}</span> : null}
              </button>
            ))}
          </div>
        )}

        {d ? form : addView === 'receive' ? (
          <div className="space-y-6">
            {renderScanner()}
            {isOwner ? (
              <button type="button" onClick={() => openDraft('')} className={`${btn.base} ${btn.text} text-base`}>
                <Icon name="boxes" />Something new came? Set it up
              </button>
            ) : <p className="text-sm text-slate-500">Something new came? The owner sets up new products.</p>}
            <button type="button" onClick={() => startWriteOff()} className={`${btn.base} ${btn.text} text-base`}>
              <Icon name="alert" />Something broken or spoiled?
            </button>
            {products.length > 0 && (() => {
              const words = recvSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
              const list = products.filter((p) => words.every((w) => p.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
              return (
                <section aria-labelledby="recv-title" className="bubble space-y-3">
                  <h2 id="recv-title" className="text-[17px] font-semibold">Or type what came</h2>
                  <label htmlFor="ims-recv-find" className="sr-only">Find the product that came</label>
                  <input id="ims-recv-find" type="search" value={recvSearch} onChange={(e) => setRecvSearch(e.target.value)}
                    placeholder="Find the product by name" autoComplete="off"
                    className="w11-input h-11 w-full px-4 text-base sm:max-w-sm sm:text-sm md:h-9" />
                  {list.length === 0 ? <p className="py-2 text-slate-500">No product is called that.</p> : (
                    <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                      {list.map((p) => (
                        <button key={p.id} type="button" onClick={() => openReceive(p)} aria-label={`${p.name} came: type how many`}
                          className="sell-row flex min-h-[64px] items-center gap-4 py-2 text-left">
                          <span className="min-w-0 flex-1">
                            <span className="block text-[17px] font-semibold leading-snug text-slate-900">{p.name}</span>
                            <span className="block text-sm text-slate-500">{p.shelf_stock} in stock</span>
                          </span>
                          <span className="shrink-0 text-base font-semibold text-link">Add</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              );
            })()}
          </div>
        ) : renderStock()}
      </>
    );
  };

  const renderStock = () => {
    const q = search.trim().toLowerCase();
    const shown = products
      .filter((p) => (!lowOnly || isLow(p)) && (!q || [p.name, p.box_barcode, p.item_barcode].some((s) => s.toLowerCase().includes(q))))
      .sort((a, b) => (isLow(b) - isLow(a)) || a.name.localeCompare(b.name));
    return (
      <>
        {products.length === 0 ? renderEmptyShop() : (
          <>
            <div className="flex items-center gap-2">
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a product"
                className="w11-input h-11 min-w-0 flex-1 px-4 text-base sm:text-sm md:h-9" />
              {lowItems.length > 0 && (
                <button type="button" aria-pressed={lowOnly} onClick={() => setLowOnly((v) => !v)}
                  className={`${btn.base} ${lowOnly ? btn.textOn : btn.text}`}>
                  Running low
                </button>
              )}
              {isOwner && <button type="button" onClick={() => openDraft('')} className={`${btn.base} ${btn.text}`}>Add</button>}
            </div>
            <ul className="bubble !py-1">
              {shown.map((p) => {
                const st = statusOf(p);
                return (
                  <li key={p.id}>
                    <button type="button" onClick={() => setDetailId(p.id)} className="flex min-h-[56px] w-full items-center gap-3 py-3 text-left hover:text-slate-900">
                      <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                      <span className={`text-sm ${st.tone}`}>{st.word}</span>
                      <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-slate-400" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
                    </button>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="p-6 text-center text-sm text-slate-500">Nothing matches.</li>}
            </ul>
          </>
        )}
      </>
    );
  };

  const renderDetail = () => {
    const p = products.find((x) => x.id === detailId);
    if (!p) return null;
    const row = (label, value) => (
      <div className="flex items-center justify-between gap-4 py-3">
        <dt className="text-slate-500">{label}</dt>
        <dd className="text-right font-medium tabular-nums">{value}</dd>
      </div>
    );
    return (
      <div className="sheet-backdrop fixed inset-0 z-40 flex items-end justify-center bg-slate-900/20 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) setDetailId(null); }}>
        <div ref={detailDrag.ref} role="dialog" aria-modal="true" aria-labelledby="pd-title"
          className="sheet max-h-[90vh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-night liquid p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-5">
          <Grabber handle={detailDrag.handle} />
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 id="pd-title" className="text-lg font-semibold">{p.name}</h2>
              <p className={`text-sm ${statusOf(p).tone}`}>{p.shelf_stock < 1 ? 'Sold out' : isLow(p) ? `Running low: ${p.shelf_stock} left` : `${p.shelf_stock} in stock`}</p>
            </div>
            <button type="button" onClick={() => setDetailId(null)} className="rounded-full p-2 text-slate-500 hover:bg-slate-900/5" aria-label="Close"><Icon name="close" /></button>
          </div>
          <dl className="mt-3 text-sm">
            {row('In stock', describeStock(p))}
            {!isOwner && row('Sells for', fmt(p.unit_selling_price))}
            {row('Added', <time dateTime={new Date(p.created_at).toISOString()} title={exactWhen(p.created_at)}>{when(p.created_at)}</time>)}
            {[['DELIVERY', 'Last delivery'], ['SALE', 'Last sold'], ['LOSS', 'Last written off']].map(([k, label]) => (
              lastAt[p.id]?.[k] ? <React.Fragment key={k}>{row(label, <time dateTime={new Date(lastAt[p.id][k]).toISOString()} title={exactWhen(lastAt[p.id][k])}>{when(lastAt[p.id][k])}</time>)}</React.Fragment> : null
            ))}
            <div className="flex items-center justify-between gap-4 py-3">
              <dt><label htmlFor="pd-reorder" className="text-slate-500">Warn me below</label></dt>
              <dd>
                <input id="pd-reorder" type="number" min="0" step="1" inputMode="numeric" value={p.reorder_level} onChange={(e) => setReorder(p, e.target.value)}
                  className="h-10 w-20 rounded-lg border border-slate-300 bg-white/70 px-2 text-right text-base tabular-nums outline-none focus:border-link focus:ring-2 focus:ring-white/20" />
              </dd>
            </div>
          </dl>
          {isOwner && (
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <EditField id="pd-name" label="Name" value={p.name} onSave={(v) => saveDetail(p, 'name', v)} />
              </div>
              <EditField id="pd-price" label="You sell one for ($)" value={p.unit_selling_price.toFixed(2)} inputMode="decimal" numeric
                onSave={(v) => saveDetail(p, 'unit_selling_price', v)} hint="Sales already made keep their price." />
              <EditField id="pd-cost" label={p.units_per_box > 1 ? `You pay for a box of ${p.units_per_box} ($)` : 'You pay for one ($)'}
                value={(p.bulk_buying_price || 0).toFixed(2)} inputMode="decimal" numeric
                onSave={(v) => saveDetail(p, 'bulk_buying_price', v)}
                hint={p.units_per_box > 1 ? `${fmt(unitCost(p))} each, so you make ${fmt(p.unit_selling_price - unitCost(p))} on one.` : `You make ${fmt(p.unit_selling_price - unitCost(p))} on one.`} />
            </div>
          )}
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            {(p.units_per_box > 1 || p.box_barcode) && <CodeField id="pd-box-code" label="Barcode on the box" value={p.box_barcode} onSave={(c) => saveCode(p, 'box_barcode', c)} />}
            <CodeField id="pd-item-code" label={p.units_per_box > 1 ? 'Barcode on one piece' : 'Barcode'} value={p.item_barcode} onSave={(c) => saveCode(p, 'item_barcode', c)} />
          </div>
          {(() => {
            const hist = transactions.filter((t) => t.product_id === p.id).slice(0, 30);
            if (!hist.length) return null;
            return (
              <div className="mt-4">
                <h3 className="text-sm font-semibold">History</h3>
                <ol className="mt-1 text-sm">
                  {hist.map((t) => (
                    <li key={t.id} className="flex items-baseline gap-3 py-2">
                      <time dateTime={new Date(t.t).toISOString()} title={exactWhen(t.t)} className="w-40 shrink-0 tabular-nums text-slate-500">{when(t.t)}</time>
                      <span className="min-w-0 flex-1">{txText(t, false)}</span>
                      <span className="shrink-0 tabular-nums text-slate-500">{t.type === 'SALE' ? `+${fmt(t.revenue)}` : t.type === 'REFUND' ? `−${fmt(t.revenue)}` : !isOwner ? '' : t.type === 'LOSS' ? `−${fmt(t.cost)}` : t.type === 'DELIVERY' && t.cost ? `−${fmt(t.cost)}` : ''}</span>
                    </li>
                  ))}
                </ol>
              </div>
            );
          })()}
          <div className="mt-5 grid gap-2">
            <button type="button" onClick={() => { setDetailId(null); openReceive(p); }} className={`${btn.base} ${btn.primary}`}>
              More came
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => { setDetailId(null); openRefund(p); }} className={`${btn.base} ${btn.plain}`}>Give money back</button>
              <button type="button" disabled={p.shelf_stock < 1} onClick={() => { setDetailId(null); startWriteOff(p); }} className={`${btn.base} ${btn.plain}`}>Write off</button>
            </div>
            {isOwner && <div className="grid">
              <button type="button" onClick={() => { if (armed === `del:${p.id}`) setDetailId(null); deleteProduct(p); }}
                className={`${btn.base} ${armed === `del:${p.id}` ? 'bg-red-600 text-white' : btn.danger}`}>
                {armed === `del:${p.id}` ? 'Tap to delete' : 'Delete'}
              </button>
            </div>}
          </div>
        </div>
      </div>
    );
  };

  const renderMoney = () => {
    const lossy = finance.net < 0;
    return (
      <>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show accounts for">
          {PERIODS.map(([k, label]) => (
            <button key={k} type="button" aria-pressed={period === k} onClick={() => setPeriod(k)} className={`${btn.base} ${period === k ? btn.textOn : btn.text}`}>{label}</button>
          ))}
        </div>
        <section className="bubble">
          <p className="text-sm text-slate-500">{lossy ? 'Loss' : 'Profit'} {PERIOD_PROFIT[period]}</p>
          <p className={`mt-1 font-display text-[48px] font-semibold leading-none tracking-[-0.03em] tabular-nums ${lossy ? 'text-red-600' : 'text-slate-900'}`}><CountUp value={Math.abs(finance.net)} format={fmt} /></p>
          <p className="mt-3 max-w-prose text-sm leading-relaxed text-slate-600">
            {finance.revenue > 0 || finance.loss > 0 ? (
              <>You took in {fmt(finance.revenue)}. The goods you sold cost {fmt(finance.cogs)}{finance.loss > 0 ? <>, and {fmt(finance.loss)} was written off as broken or spoiled</> : null}.</>
            ) : period === 'all' ? 'Nothing sold yet. Every sale adds to this.' : 'Nothing sold in this time.'}
          </p>
          <p className="mt-1 text-sm text-slate-500">
            {period === 'all'
              ? (transactions.length ? <>From {when(transactions[transactions.length - 1].t)} to now.</> : null)
              : fromText(period, finance.from)}
          </p>
        </section>

        <details className="bubble group !py-0">
          <summary className="flex min-h-[56px] cursor-pointer list-none items-center justify-between text-base font-semibold [&::-webkit-details-marker]:hidden">
            Full breakdown
            <svg viewBox="0 0 24 24" className="h-4 w-4 text-slate-400 transition group-open:rotate-90" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
          </summary>
          <div className="space-y-6 pb-5">
            <dl className=" text-sm">
              {[
                ['Gross revenue', finance.revenue],
                ...(finance.refunded ? [['Of which given back to customers', finance.refunded]] : []),
                ['Cost of goods sold (COGS)', finance.cogs],
                ['Written off (spoiled, broken)', finance.loss],
                [lossy ? 'Net loss' : 'Net profit', finance.net],
                ['Stock on hand, at cost', finance.stockValue],
                ['Spent on deliveries', finance.bought],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 py-2.5"><dt className="text-slate-500">{k}</dt><dd className="font-medium tabular-nums">{fmt(v)}</dd></div>
              ))}
            </dl>

            {finance.rows.length > 0 && (
              <div>
                <h3 className="mb-2 text-sm font-medium">By product</h3>
                <ul className=" text-sm">
                  {finance.rows.map((r) => {
                    const profit = r.revenue - r.cogs - r.loss;
                    return (
                      <li key={r.id} className="flex justify-between gap-4 py-2.5">
                        <span className="min-w-0 truncate">{r.name}</span>
                        <span className={`tabular-nums ${profit < 0 ? 'text-red-600' : 'text-slate-700'}`}>{fmt(profit)}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {finance.inPeriod.length > 0 && (
              <div>
                <h3 className="mb-1 text-sm font-medium">Every movement, with date and time</h3>
                <div className="max-h-[28rem] overflow-y-auto overscroll-contain text-sm">
                  {(() => {
                    const days = [];
                    finance.inPeriod.slice(0, 300).forEach((t) => {
                      const key = new Date(t.t).toDateString();
                      let d = days[days.length - 1];
                      if (!d || d.key !== key) { d = { key, t: t.t, items: [], sales: 0 }; days.push(d); }
                      d.items.push(t); if (t.type === 'SALE') d.sales += t.revenue; if (t.type === 'REFUND') d.sales -= t.revenue;
                    });
                    return days.map((d) => (
                      <section key={d.key} className="pt-4">
                        <h4 className="flex justify-between gap-4 pb-1 font-semibold">
                          <span>{dayWord(d.t, true)}</span>
                          {d.sales > 0 && <span className="tabular-nums text-slate-600">Sales {fmt(d.sales)}</span>}
                        </h4>
                        <ol>
                          {d.items.map((t) => (
                            <li key={t.id} className="flex items-baseline gap-3 py-1.5">
                              <time dateTime={new Date(t.t).toISOString()} title={exactWhen(t.t)} className="w-[4.75rem] shrink-0 whitespace-nowrap tabular-nums text-slate-500">{clock(t.t)}</time>
                              <span className="min-w-0 flex-1">{txText(t)}</span>
                              <span className="shrink-0 tabular-nums text-slate-500">{t.type === 'SALE' ? `+${fmt(t.revenue)}` : t.type === 'REFUND' ? `−${fmt(t.revenue)}` : t.type === 'LOSS' ? `−${fmt(t.cost)}` : t.type === 'DELIVERY' && t.cost ? `−${fmt(t.cost)}` : ''}</span>
                            </li>
                          ))}
                        </ol>
                      </section>
                    ));
                  })()}
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={resetAll} className={`${btn.base} ${armed === 'reset' ? 'bg-red-600 text-white' : btn.danger}`}>
                {armed === 'reset' ? 'Tap again to erase everything' : 'Erase all data'}
              </button>
            </div>
          </div>
        </details>
        <section aria-labelledby="backup-title" className="bubble">
          <h2 id="backup-title" className="font-display text-[22px] font-semibold leading-tight tracking-[-0.012em]">Keep a copy of your records</h2>
          <p className="mt-1 max-w-prose text-slate-600">
            One Word document with every product and every sale, delivery and write-off. Keep it safe, on your computer or in Google Drive.
            {' '}{lastBackup ? `Last downloaded on this device: ${when(lastBackup)}.` : 'Not downloaded on this device yet.'}
          </p>
          <div className="mt-2 flex flex-col items-start">
            <button type="button" onClick={downloadWord} disabled={making || (!transactions.length && !products.length)} className={`${btn.base} ${btn.text} text-base`}>
              {making ? 'Making your document…' : 'Download my records (Word)'}
            </button>
          </div>
        </section>
        {isOwner && session && <PeoplePanel token={session.token} me={me} />}
      </>
    );
  };

  const tabs = isOwner ? TABS : TABS.filter((t) => t.id !== 'money');
  const woProduct = writeOff && products.find((p) => p.id === writeOff.id);
  const rcProduct = receiveFor && products.find((p) => p.id === receiveFor.id);
  const woQty = writeOff ? Math.max(0, toInt(writeOff.qty, 0)) : 0;

  /* =====================================================================
     LAYOUT
     ===================================================================== */
  if (!session) return <><style>{CSS}</style><LoginScreen onSignedIn={signedIn} /></>;

  return (
    <div className="relative isolate min-h-[100dvh] text-slate-900 antialiased [-webkit-tap-highlight-color:transparent]">
      <style>{CSS}</style>

      {flash && (
        <div key={flash.key} aria-hidden="true"
          className={`ims-flash pointer-events-none fixed inset-0 z-50 ${flash.tone === 'blue' ? 'glow-blue' : flash.tone === 'green' ? 'glow-green' : 'glow-red'}`} />
      )}

      <div ref={photoRef} className="app-photo" aria-hidden="true"><div className="app-photo-img" /></div><div className="app-veil" aria-hidden="true" />
      <div ref={washRef} className="app-wash" aria-hidden="true" />

      <div className="w11-win">
        <header ref={barRef} className="w11-tbar">
          <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0" aria-hidden="true">
            <rect x="1" y="1" width="6.5" height="6.5" rx="1" fill="#d4ee7a" />
            <rect x="8.5" y="1" width="6.5" height="6.5" rx="1" fill="#b3d35a" />
            <rect x="1" y="8.5" width="6.5" height="6.5" rx="1" fill="#b3d35a" />
            <rect x="8.5" y="8.5" width="6.5" height="6.5" rx="1" fill="#2b3a0a" />
          </svg>
          <p className="text-base font-bold leading-tight">Octavious</p>
          <span className="ml-auto" />
          {sync.waiting > 0 && !sync.busy && (
            <span className="hidden text-sm text-amber-700 sm:inline" role="status">{sync.online ? 'Sending…' : `Offline, ${plural(sync.waiting, 'change')} waiting`}</span>
          )}
          {sync.waiting > 0 && !sync.online && <span className="text-sm text-amber-700 sm:hidden" role="status">Offline</span>}
          {!installed && installPrompt && (
            <button type="button" onClick={installApp} className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-link hover:bg-slate-900/5">
              Install app
            </button>
          )}
          <button type="button" onClick={() => setShowGuide(true)} className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full px-3 text-sm text-slate-700 hover:bg-slate-900/5`} aria-label="How it works">
            <Icon name="help" className="h-[18px] w-[18px]" /><span className="hidden sm:inline">How it works</span>
          </button>
          <button type="button" onClick={() => setUserSheet(true)} className="inline-flex min-h-[40px] max-w-[9rem] items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-slate-800 hover:bg-slate-900/5" aria-label={`Your account, ${me?.username || ''}`}>
            <Icon name="user" className="h-[18px] w-[18px]" /><span className="truncate">{me?.username}</span>
          </button>
        </header>

        <nav className="w11-side glass liquid" aria-label="Sections" data-narrow={narrow ? 'true' : 'false'}>
          <span className="side-pill" aria-hidden="true" style={{ transform: `translate3d(0, ${Math.max(0, tabs.findIndex((t) => t.id === tab)) * 42}px, 0)` }} />
          {tabs.map((t) => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)} aria-current={tab === t.id ? 'page' : undefined} className="w11-navitem"
              data-tip={t.label} aria-label={narrow ? t.label : undefined}>
              <Icon name={t.icon} className="h-[18px] w-[18px] shrink-0" />
              <span className="nav-label flex-1">{t.label}</span>
              {t.id === 'home' && attention.length > 0 && (
                <span className={`${narrow ? 'absolute right-1.5 top-1 h-4 min-w-4 px-1 text-[10px]' : 'nav-count px-2 text-xs'} rounded-full bg-lime-300 font-semibold leading-4 tabular-nums text-lime-900`} aria-label={`${attention.length} need attention`}>{attention.length}</span>
              )}
            </button>
          ))}
          <span className="mt-auto" />
          <button type="button" onClick={toggleNarrow} className="w11-navitem mt-6 text-slate-500" data-tip="Show names" aria-label={narrow ? 'Show names' : 'Hide names'} aria-expanded={!narrow}>
            <svg viewBox="0 0 24 24" className={`h-[18px] w-[18px] shrink-0 transition-transform duration-300 ${narrow ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
            <span className="nav-label flex-1">Hide names</span>
          </button>
        </nav>

        <main ref={mainRef} className={`w11-sheet ${tab === 'home' ? 'is-home' : ''}`}>
          <div className="mx-auto max-w-3xl">
            <div className="space-y-5">
              {tab !== 'home' && renderIntro()}
              {(tab === 'till' && products.length > 0) && renderScanner()}
              {cameraOn && <CameraScanner products={products} onCode={(c) => handleScan(c, 'Camera')} onClose={() => setCameraOn(false)} />}
              {tab === 'home' && renderHome()}
              {tab === 'till' && renderTill()}
              {tab === 'delivery' && renderDelivery()}
              {tab === 'money' && renderMoney()}
              {isOwner && isDemo && products.length > 0 && tab !== 'home' && (
                <p className="pt-10 text-sm text-slate-500">
                  These are example products.{' '}
                  <button type="button" onClick={clearExamples} className="font-semibold text-link">Clear them and start with my own</button>
                </p>
              )}
            </div>
          </div>
        </main>
      </div>

      <nav className={`w11-bottomnav glass liquid fixed z-30 grid ${tabs.length === 4 ? 'grid-cols-4' : 'grid-cols-3'} md:hidden`} aria-label="Sections">
        {tabs.map((t) => {
          const on = tab === t.id;
          return (
            <button key={t.id} type="button" onClick={() => setTab(t.id)} aria-current={on ? 'page' : undefined}
              className={`relative flex min-h-[58px] flex-col items-center justify-center gap-0.5 text-[11px] ${on ? 'font-semibold text-slate-900' : 'text-slate-500'}`}>
              <span className={`tab-icon tab-pill flex h-8 w-14 items-center justify-center rounded-full ${on ? 'bg-lime-300 text-lime-900' : ''}`}><Icon name={t.icon} /></span>
              {t.label}
              {t.id === 'home' && attention.length > 0 && (
                <span className="absolute left-[calc(50%+14px)] top-1.5 text-[11px] font-semibold leading-none tabular-nums text-red-700" aria-label={`${attention.length} need attention`}>{attention.length}</span>
              )}
            </button>
          );
        })}
      </nav>

      <div role="status" aria-live="polite" className="toast liquid" data-show={toast?.show ? 'true' : 'false'}>
        {toast && (
          <>
            <Icon name={toast.kind === 'error' ? 'alert' : 'check'} className={`h-5 w-5 shrink-0 ${toast.kind === 'error' ? 'text-red-600' : 'text-emerald-700'}`} />
            <span className="min-w-0">{toast.msg}</span>
          </>
        )}
      </div>

      {detailId && renderDetail()}
      {showGuide && renderGuide()}
      {userSheet && me && (
        <AccountSheet me={me} token={session.token} sync={sync} onClose={() => setUserSheet(false)} onLogOut={logOut} />
      )}

      {receiveFor && rcProduct && (() => {
        const p = rcProduct; const per = p.units_per_box;
        const plan = receivePlan(p, receiveFor);
        const units = Math.max(0, plan.units);
        const setQty = (n) => setReceiveFor({ ...receiveFor, qty: String(Math.max(1, n)), error: '' });
        const set = (k) => (e) => setReceiveFor({ ...receiveFor, [k]: e.target.value, error: '' });
        const margin = plan.price - plan.newUnit;
        return (
          <div className="sheet-backdrop fixed inset-0 z-40 flex items-end justify-center bg-slate-900/20 p-0 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) setReceiveFor(null); }}>
            <form ref={rcDrag.ref} role="dialog" aria-modal="true" aria-labelledby="rc-title" onSubmit={confirmReceive} noValidate
              className="sheet max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-night liquid p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-5">
              <Grabber handle={rcDrag.handle} />
              <h2 id="rc-title" className="text-xl font-semibold">How many {p.name} came?</h2>
              <div className="mt-4 flex items-center gap-3">
                <button type="button" onClick={() => setQty(units - 1)} aria-label="One less" className={`${btn.base} ${btn.plain} h-14 w-14 shrink-0 !px-0 text-2xl`}>−</button>
                <label htmlFor="rc-qty" className="sr-only">Pieces that came</label>
                <input id="rc-qty" type="number" min="1" step="1" inputMode="numeric" autoFocus value={receiveFor.qty}
                  onChange={set('qty')} onFocus={(e) => e.target.select()}
                  className={`${inputCls(receiveFor.error && !(plan.units >= 1))} no-spin h-14 text-center !text-2xl font-semibold tabular-nums`} />
                <button type="button" onClick={() => setQty(units + 1)} aria-label="One more" className={`${btn.base} ${btn.plain} h-14 w-14 shrink-0 !px-0 text-2xl`}>+</button>
              </div>
              {per > 1 && (
                <button type="button" onClick={() => setQty(units + per)} className={`${btn.base} ${btn.text} mt-2 text-base`}>+ 1 box ({per})</button>
              )}
              {isOwner && (
                <div className="mt-4 grid grid-cols-2 gap-3">
                  <Field label="Paid in total ($)" htmlFor="rc-paid" hint="Optional. From the invoice.">
                    <input id="rc-paid" type="number" min="0" step="0.01" inputMode="decimal" value={receiveFor.paid} onChange={set('paid')} placeholder="Same price"
                      className={`${inputCls(false)} no-spin tabular-nums`} />
                  </Field>
                  <Field label="Sell one for ($)" htmlFor="rc-price">
                    <input id="rc-price" type="number" min="0" step="0.01" inputMode="decimal" value={receiveFor.price} onChange={set('price')}
                      className={`${inputCls(false)} no-spin tabular-nums`} />
                  </Field>
                </div>
              )}
              {receiveFor.error
                ? <p className="mt-3 text-sm text-red-700" role="alert">{receiveFor.error}</p>
                : (
                  <p className="mt-3 text-slate-600" aria-live="polite">
                    Stock goes from {p.shelf_stock} to <b className="tabular-nums text-slate-900">{p.shelf_stock + units}</b>.
                    {isOwner && Number.isFinite(plan.newUnit) && plan.price > 0 && (
                      <> {plan.paid !== null && Math.abs(plan.newUnit - plan.oldUnit) >= 0.005 ? <>Each one now costs you {fmt(plan.newUnit)} (was {fmt(plan.oldUnit)}). </> : null}
                        {margin < 0
                          ? <span className="text-red-700">You lose {fmt(-margin)} on each one.</span>
                          : <>You make <b className="tabular-nums text-emerald-700">{fmt(margin)}</b> on each one.</>}</>
                    )}
                  </p>
                )}
              <div className="mt-5 flex justify-end gap-2">
                <button type="button" onClick={() => setReceiveFor(null)} className={`${btn.base} ${btn.plain}`}>Cancel</button>
                <button type="submit" className={`${btn.base} ${btn.primary} text-base`}>Add to stock</button>
              </div>
            </form>
          </div>
        );
      })()}

      {refund && (() => {
        const p = products.find((x) => x.id === refund.id);
        const qty = Math.max(0, toInt(refund.qty, 0));
        const words = refund.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const list = p ? [] : products.filter((x) => words.every((w) => x.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
        const give = p ? (isOwner ? toMoney(refund.amount) : lastUnitPrice(p) * qty) : 0;
        return (
          <div className="sheet-backdrop fixed inset-0 z-40 flex items-end justify-center bg-slate-900/20 p-0 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) setRefund(null); }}>
            <form ref={rfDrag.ref} role="dialog" aria-modal="true" aria-labelledby="rf-title" onSubmit={confirmRefund} noValidate
              className="sheet max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-night liquid p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-5">
              <Grabber handle={rfDrag.handle} />
              {!p ? (
                <>
                  <h2 id="rf-title" className="text-xl font-semibold">What did the customer bring back?</h2>
                  <label htmlFor="rf-find" className="sr-only">Find the product by name</label>
                  <input id="rf-find" type="search" autoFocus value={refund.search} onChange={(e) => setRefund({ ...refund, search: e.target.value })}
                    placeholder="Find the product by name" autoComplete="off" className="w11-input mt-4 h-11 w-full px-4 text-base" />
                  <ul className="mt-2 max-h-[50vh] overflow-y-auto">
                    {list.map((x) => (
                      <li key={x.id}>
                        <button type="button" onClick={() => pickRefund(x)} className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left hover:text-slate-900">
                          <span className="min-w-0 flex-1 truncate font-medium">{x.name}</span>
                          <span className="text-sm text-slate-500 tabular-nums">{fmt(lastUnitPrice(x))}</span>
                        </button>
                      </li>
                    ))}
                    {list.length === 0 && <li className="py-3 text-slate-500">No product is called that.</li>}
                  </ul>
                  <div className="mt-4 flex justify-end">
                    <button type="button" onClick={() => setRefund(null)} className={`${btn.base} ${btn.plain}`}>Cancel</button>
                  </div>
                </>
              ) : (
                <>
                  <h2 id="rf-title" className="text-xl font-semibold">Money back for {p.name}</h2>
                  <div className="mt-4 grid gap-4">
                    <Field label="How many came back?" htmlFor="rf-qty">
                      <div className="flex items-center gap-2">
                        <button type="button" aria-label="One less" onClick={() => setRefundQty(String(Math.max(1, qty - 1)))} className={`${btn.base} ${btn.plain} h-12 w-12 text-xl`}>−</button>
                        <input id="rf-qty" type="number" min="1" step="1" inputMode="numeric" value={refund.qty} onChange={(e) => setRefundQty(e.target.value)}
                          className={`${inputCls(false)} no-spin h-12 text-center text-xl font-semibold tabular-nums`} />
                        <button type="button" aria-label="One more" onClick={() => setRefundQty(String(qty + 1))} className={`${btn.base} ${btn.plain} h-12 w-12 text-xl`}>+</button>
                      </div>
                    </Field>
                    <fieldset>
                      <legend className="mb-1 text-sm font-medium text-slate-700">Can it be sold again?</legend>
                      <div className="flex flex-wrap gap-2">
                        {[[true, 'Yes, put it back'], [false, 'No, it’s damaged']].map(([v, t]) => (
                          <button key={t} type="button" aria-pressed={refund.back === v} onClick={() => setRefund({ ...refund, back: v })}
                            className={`${btn.base} ${refund.back === v ? btn.textOn : btn.text} text-base`}>{t}</button>
                        ))}
                      </div>
                    </fieldset>
                    {isOwner && (
                      <Field label="Money to give back ($)" htmlFor="rf-amount" hint="It sold for this. Change it if you give back less.">
                        <input id="rf-amount" type="number" min="0" step="0.01" inputMode="decimal" value={refund.amount}
                          onChange={(e) => setRefund({ ...refund, amount: e.target.value, error: '' })} className={inputCls(false)} />
                      </Field>
                    )}
                    {!isOwner && (
                      <Field label="Why did they bring it back?" htmlFor="rf-why" hint="The owner will read this.">
                        <textarea id="rf-why" rows={2} value={refund.why} onChange={(e) => setRefund({ ...refund, why: e.target.value, error: '' })}
                          className={inputCls(refund.error && refund.why.trim().length < 3)} />
                      </Field>
                    )}
                    <p className={refund.error ? 'text-red-600' : 'text-slate-700'} aria-live="polite">
                      {refund.error || (
                        <>Give the customer <b className="text-xl tabular-nums">{fmt(Number.isFinite(give) ? give : 0)}</b>.{' '}
                          {refund.back ? `Stock goes from ${p.shelf_stock} to ${p.shelf_stock + qty}.` : 'Stock stays the same.'}</>
                      )}
                    </p>
                  </div>
                  <div className="mt-5 flex justify-end gap-2">
                    <button type="button" onClick={() => setRefund(null)} className={`${btn.base} ${btn.plain}`}>Cancel</button>
                    <button type="submit" className={`${btn.base} ${btn.primary}`}>Done, money given back</button>
                  </div>
                </>
              )}
            </form>
          </div>
        );
      })()}

      {writeOff && !writeOff.id && (() => {
        const words = (writeOff.search || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        const list = products.filter((x) => x.shelf_stock > 0 && words.every((w) => x.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
        return (
          <div className="sheet-backdrop fixed inset-0 z-40 flex items-end justify-center bg-slate-900/20 p-0 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) setWriteOff(null); }}>
            <div ref={woDrag.ref} role="dialog" aria-modal="true" aria-labelledby="wo-pick-title"
              className="sheet max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-night liquid p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-5">
              <Grabber handle={woDrag.handle} />
              <h2 id="wo-pick-title" className="text-xl font-semibold">What is broken or spoiled?</h2>
              <label htmlFor="wo-find" className="sr-only">Find the product by name</label>
              <input id="wo-find" type="search" autoFocus value={writeOff.search} onChange={(e) => setWriteOff({ ...writeOff, search: e.target.value })}
                placeholder="Find the product by name" autoComplete="off" className="w11-input mt-4 h-11 w-full px-4 text-base" />
              <ul className="mt-2 max-h-[50vh] overflow-y-auto">
                {list.map((x) => (
                  <li key={x.id}>
                    <button type="button" onClick={() => setWriteOff({ ...writeOff, id: x.id })} className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left hover:text-slate-900">
                      <span className="min-w-0 flex-1 truncate font-medium">{x.name}</span>
                      <span className="text-sm text-slate-500 tabular-nums">{x.shelf_stock} in stock</span>
                    </button>
                  </li>
                ))}
                {list.length === 0 && <li className="py-3 text-slate-500">No product in stock is called that.</li>}
              </ul>
              <div className="mt-4 flex justify-end">
                <button type="button" onClick={() => setWriteOff(null)} className={`${btn.base} ${btn.plain}`}>Cancel</button>
              </div>
            </div>
          </div>
        );
      })()}

      {writeOff && woProduct && (
        <div className="sheet-backdrop fixed inset-0 z-40 flex items-end justify-center bg-slate-900/20 p-0 sm:items-center sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) setWriteOff(null); }}>
          <form ref={woDrag.ref} role="dialog" aria-modal="true" aria-labelledby="wo-title" onSubmit={confirmWriteOff}
            className="sheet w-full max-w-md rounded-t-3xl bg-night liquid p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl sm:pb-5">
            <Grabber handle={woDrag.handle} />
            <h2 id="wo-title" className="text-xl font-semibold">Write off {woProduct.name}</h2>
            <p className="mt-1 text-sm text-slate-600">For broken, expired or spoiled stock. It comes off the count{isOwner ? ' and its cost goes into the money records as a loss' : ''}.</p>
            <div className="mt-4 grid gap-4">
              <p className="text-sm text-slate-600">{woProduct.shelf_stock} in stock now.</p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Pieces" htmlFor="wo-qty" error={writeOff.error}>
                  <input id="wo-qty" type="number" min="1" step="1" inputMode="numeric" autoFocus value={writeOff.qty}
                    onChange={(e) => setWriteOff({ ...writeOff, qty: e.target.value, error: '' })} className={inputCls(writeOff.error)} />
                </Field>
                <Field label="Reason" htmlFor="wo-reason">
                  <select id="wo-reason" value={writeOff.reason} onChange={(e) => setWriteOff({ ...writeOff, reason: e.target.value })} className={inputCls(false)}>
                    {['Broken', 'Expired', 'Spoiled', 'Stolen', 'Other'].map((r) => <option key={r}>{r}</option>)}
                  </select>
                </Field>
              </div>
              {!isOwner && (
                <Field label="What happened?" htmlFor="wo-why" error={writeOff.whyError} hint="The owner will read this.">
                  <textarea id="wo-why" rows={2} value={writeOff.why} onChange={(e) => setWriteOff({ ...writeOff, why: e.target.value, whyError: '' })}
                    className={inputCls(writeOff.whyError)} />
                </Field>
              )}
              {isOwner && (
                <p className="rounded-lg bg-white/70 px-3 py-2 text-sm text-amber-900">
                  Loss recorded: <b className="tabular-nums">{fmt(woQty * unitCost(woProduct))}</b> ({woQty} × {fmt(unitCost(woProduct))} cost)
                </p>
              )}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setWriteOff(null)} className={`${btn.base} ${btn.plain}`}>Cancel</button>
              <button type="submit" className={`${btn.base} bg-amber-600 text-white hover:brightness-110`}>Write off</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
