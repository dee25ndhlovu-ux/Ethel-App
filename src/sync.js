/* Octavious sync: shares one shop's records between every till that logs in.

   The app keeps working from its own copy (so a till keeps selling without internet).
   Each change becomes a small message for the server: "this product exists", "add 3 to the
   storeroom", "this sale happened", "this sale was undone". Messages wait in an outbox until the
   server has them. Stock goes as amounts to add or take away, never as totals, so two tills selling
   at the same moment both count.

   What the till shows = what the server last told us + the messages it has not received yet. */

export const API_URL = (import.meta.env.VITE_API_URL || 'https://octavious-api.onrender.com').replace(/\/$/, '');

const K = {
  session: 'octavious_session',
  outbox: 'octavious_outbox',
  server: 'octavious_server_copy',
  cursor: 'octavious_cursor',
};

const read = (key, fallback) => {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
};
const write = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full: keep going in memory */ }
};

const opId = () => `op_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const STOCK = ['shelf_stock', 'storeroom_stock'];

/* ---------- session ---------- */

export const loadSession = () => read(K.session, null);
export const saveSession = (s) => write(K.session, s);
export function forgetSync() {
  for (const key of Object.values(K)) localStorage.removeItem(key);
}
export const hasSyncedBefore = () => read(K.cursor, null) !== null;

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export async function api(path, { method = 'GET', body, token, timeout = 70000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout); // a sleeping free server can take a minute to wake
  try {
    const res = await fetch(API_URL + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || 'The shop server did not answer properly.', res.status);
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('Cannot reach the shop server. Check the internet connection.', 0);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- turning changes into messages ---------- */

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Everything that changed between two states of the till, as messages for the server.
export function diffToOps(base, next) {
  const ops = [];
  const before = new Map(base.products.map((p) => [p.id, p]));
  const after = new Map(next.products.map((p) => [p.id, p]));
  for (const [id, p] of after) {
    const old = before.get(id);
    if (!old) { ops.push({ op_id: opId(), kind: 'product_put', product: p }); continue; }
    const fieldsChanged = Object.keys({ ...old, ...p }).some((k) => !STOCK.includes(k) && !sameValue(old[k], p[k]));
    if (fieldsChanged) ops.push({ op_id: opId(), kind: 'product_put', product: p });
    const dShelf = (p.shelf_stock || 0) - (old.shelf_stock || 0);
    const dStore = (p.storeroom_stock || 0) - (old.storeroom_stock || 0);
    if (dShelf || dStore) ops.push({ op_id: opId(), kind: 'stock', id, d_shelf: dShelf, d_store: dStore });
  }
  for (const id of before.keys()) if (!after.has(id)) ops.push({ op_id: opId(), kind: 'product_del', id });

  const txBefore = new Set(base.transactions.map((t) => t.id));
  const txAfter = new Set(next.transactions.map((t) => t.id));
  for (const t of next.transactions) if (!txBefore.has(t.id)) ops.push({ op_id: opId(), kind: 'tx_put', tx: t });
  for (const id of txBefore) if (!txAfter.has(id)) ops.push({ op_id: opId(), kind: 'tx_del', id });
  return ops;
}

// The same rules the server uses, so the till can show messages it has not sent yet.
export function applyOps(state, ops) {
  const products = new Map(state.products.map((p) => [p.id, p]));
  const txs = new Map(state.transactions.map((t) => [t.id, t]));
  for (const op of ops) {
    if (op.kind === 'product_put') {
      const cur = products.get(op.product.id);
      products.set(op.product.id, cur
        ? { ...cur, ...op.product, shelf_stock: cur.shelf_stock, storeroom_stock: cur.storeroom_stock }
        : { ...op.product });
    } else if (op.kind === 'product_del') {
      products.delete(op.id);
    } else if (op.kind === 'stock') {
      const cur = products.get(op.id);
      if (cur) products.set(op.id, { ...cur, shelf_stock: (cur.shelf_stock || 0) + op.d_shelf, storeroom_stock: (cur.storeroom_stock || 0) + op.d_store });
    } else if (op.kind === 'tx_put') {
      if (!txs.has(op.tx.id)) txs.set(op.tx.id, op.tx);
    } else if (op.kind === 'tx_del') {
      txs.delete(op.id);
    }
  }
  return {
    products: [...products.values()],
    transactions: [...txs.values()].sort((a, b) => (b.t || 0) - (a.t || 0)),
  };
}

/* ---------- the outbox and the server's copy ---------- */

export const loadOutbox = () => read(K.outbox, []);
export const saveOutbox = (ops) => write(K.outbox, ops);
export const loadCursor = () => read(K.cursor, 0) || 0;

export function loadServerCopy() {
  const s = read(K.server, null);
  return s && Array.isArray(s.products) && Array.isArray(s.transactions) ? s : { products: [], transactions: [] };
}

// Fold a batch of server changes into our copy of the server's records.
export function mergeServerChanges(copy, changes) {
  const products = new Map(copy.products.map((p) => [p.id, p]));
  const txs = new Map(copy.transactions.map((t) => [t.id, t]));
  for (const p of changes.products) { if (p.deleted) products.delete(p.id); else products.set(p.id, p); }
  for (const t of changes.transactions) { if (t.deleted) txs.delete(t.id); else txs.set(t.id, t); }
  return {
    products: [...products.values()],
    transactions: [...txs.values()].sort((a, b) => (b.t || 0) - (a.t || 0)),
  };
}

export function saveServerCopy(copy, cursor) {
  write(K.server, copy);
  write(K.cursor, cursor);
}
