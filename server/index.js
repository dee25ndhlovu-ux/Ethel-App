// Octavious server: the shop's shared records.
// Every till (phone, tablet, Windows program) logs in here, sends what it did, and fetches what
// the others did. Stock changes arrive as "add 3 to the storeroom" / "take 1 off the shelf",
// so two tills selling at the same moment both count.
//
// Accounts: the first person to set up the shop is the owner. The owner creates staff logins.
// Staff can sell, receive and unpack stock. Only the owner sets up, prices or deletes products, writes off
// stock, sees costs and manages people. These rules are kept here, not only on the screen.

import http from 'node:http';
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';

const scrypt = promisify(scryptCb);
const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }

// Which pages may talk to this server: the shop's website, the Windows program, local testing.
const ORIGINS = new Set([
  'app://octavious',
  'http://localhost:4179', 'http://localhost:5173',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
]);

// Octavious keeps all its tables in its own schema, so it can share a database with other projects safely.
const SCHEMA = /^[a-z_][a-z0-9_]*$/.test(process.env.DB_SCHEMA || '') ? process.env.DB_SCHEMA : 'octavious';

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  options: `-c search_path=${SCHEMA}`,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
  max: 5,
});

/* ---------- database ---------- */

async function migrate() {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await pool.query(`
    CREATE SEQUENCE IF NOT EXISTS change_seq;
    CREATE TABLE IF NOT EXISTS users (
      id           BIGSERIAL PRIMARY KEY,
      username     TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      pass_hash    TEXT NOT NULL,
      role         TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
      active       BOOLEAN NOT NULL DEFAULT TRUE,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS products (
      id              TEXT PRIMARY KEY,
      data            JSONB NOT NULL,
      shelf_stock     INTEGER NOT NULL DEFAULT 0,
      storeroom_stock INTEGER NOT NULL DEFAULT 0,
      deleted         BOOLEAN NOT NULL DEFAULT FALSE,
      seq             BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS products_seq ON products(seq);
    CREATE TABLE IF NOT EXISTS transactions (
      id       TEXT PRIMARY KEY,
      data     JSONB NOT NULL,
      user_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
      deleted  BOOLEAN NOT NULL DEFAULT FALSE,
      seq      BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS transactions_seq ON transactions(seq);
    CREATE TABLE IF NOT EXISTS applied_ops (
      op_id TEXT PRIMARY KEY,
      at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

/* ---------- passwords and sessions ---------- */

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function checkPassword(password, stored) {
  const [kind, saltB64, keyB64] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(keyB64, 'base64');
  const got = await scrypt(password, Buffer.from(saltB64, 'base64'), want.length, { N: 16384, r: 8, p: 1 });
  return got.length === want.length && timingSafeEqual(got, want);
}

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

async function newSession(userId) {
  const token = randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)', [tokenHash(token), userId]);
  return token;
}

async function userFromRequest(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const { rows } = await pool.query(
    `UPDATE sessions s SET last_seen = now() FROM users u
      WHERE s.token_hash = $1 AND u.id = s.user_id AND u.active
      RETURNING u.id, u.username, u.role`,
    [tokenHash(m[1])],
  );
  return rows[0] || null;
}

const publicUser = (u) => ({ id: String(u.id), username: u.username, role: u.role });

function validUsername(name) {
  const s = String(name || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,29}$/.test(s) ? s : null;
}
const validPassword = (pw) => typeof pw === 'string' && pw.length >= 6 && pw.length <= 200;

// Slow down password guessing: 10 failed tries per address per 15 minutes.
const failures = new Map();
function tooManyTries(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() > f.until) { failures.delete(ip); return false; }
  return f.count >= 10;
}
function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: Date.now() + 15 * 60 * 1000 };
  f.count += 1;
  failures.set(ip, f);
}

/* ---------- stock records ---------- */

const STOCK_FIELDS = new Set(['shelf_stock', 'storeroom_stock']);
const productData = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => !STOCK_FIELDS.has(k) && k !== 'id'));
const toInt = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);

class Refused extends Error {}

// What staff may change on a product that already exists. Names, prices and costs are the owner's.
const STAFF_FIELDS = ['item_barcode', 'box_barcode', 'quick_tile', 'reorder_level'];
// Records staff may make. Write-offs (LOSS) and money back (REFUND) need a written reason,
// so stock and money cannot quietly disappear.
const STAFF_TX = new Set(['SALE', 'DELIVERY', 'MOVE', 'LOSS', 'REFUND']);
const NEEDS_WHY = new Set(['LOSS', 'REFUND']);
const cents = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// One change sent by a till. Each has its own op_id, so sending it twice does nothing the second time.
async function applyOp(client, op, user) {
  const owner = user.role === 'owner';
  switch (op.kind) {
    case 'product_put': {
      const p = op.product || {};
      if (!p.id || typeof p.id !== 'string') throw new Refused('product without id');
      if (!owner) {
        const { rows } = await client.query('SELECT deleted FROM products WHERE id = $1 FOR UPDATE', [p.id]);
        if (!rows[0] || rows[0].deleted) throw new Refused('Only the owner can set up new products.');
        const data = Object.fromEntries(STAFF_FIELDS.filter((k) => k in p).map((k) => [k, p[k]]));
        if (!Object.keys(data).length) return;
        await client.query(`UPDATE products SET data = data || $2, seq = nextval('change_seq') WHERE id = $1`, [p.id, JSON.stringify(data)]);
        return;
      }
      await client.query(
        `INSERT INTO products (id, data, shelf_stock, storeroom_stock, deleted, seq)
         VALUES ($1, $2, $3, $4, FALSE, nextval('change_seq'))
         ON CONFLICT (id) DO UPDATE SET
           data = products.data || EXCLUDED.data,
           shelf_stock = CASE WHEN products.deleted THEN EXCLUDED.shelf_stock ELSE products.shelf_stock END,
           storeroom_stock = CASE WHEN products.deleted THEN EXCLUDED.storeroom_stock ELSE products.storeroom_stock END,
           deleted = FALSE,
           seq = nextval('change_seq')`,
        [p.id, JSON.stringify(productData(p)), toInt(p.shelf_stock), toInt(p.storeroom_stock)],
      );
      return;
    }
    case 'product_del': {
      if (!owner) throw new Refused('Only the owner can delete products.');
      await client.query(`UPDATE products SET deleted = TRUE, seq = nextval('change_seq') WHERE id = $1`, [String(op.id)]);
      return;
    }
    case 'stock': {
      const dShelf = toInt(op.d_shelf); const dStore = toInt(op.d_store);
      if (!dShelf && !dStore) return;
      await client.query(
        `UPDATE products SET shelf_stock = shelf_stock + $2, storeroom_stock = storeroom_stock + $3, seq = nextval('change_seq')
          WHERE id = $1`,
        [String(op.id), dShelf, dStore],
      );
      return;
    }
    case 'tx_put': {
      const t = op.tx || {};
      if (!t.id || typeof t.id !== 'string') throw new Refused('record without id');
      const data = { ...t, by: owner ? (t.by || user.username) : user.username };
      if (!owner) {
        if (!STAFF_TX.has(t.type)) throw new Refused('Only the owner can make that kind of record.');
        if (NEEDS_WHY.has(t.type) && String(t.why || '').trim().length < 3) {
          throw new Refused(t.type === 'LOSS' ? 'Staff must write why stock was written off.' : 'Staff must write why money was given back.');
        }
        // Staff devices never see costs, so the server works out the money for their records.
        const { rows } = await client.query('SELECT data FROM products WHERE id = $1', [String(t.product_id)]);
        if (!rows[0]) throw new Refused('That product is not in the shop records.');
        const pd = rows[0].data; const qty = Math.max(0, toInt(t.qty));
        const unit = num(pd.units_per_box) > 0 ? num(pd.bulk_buying_price) / num(pd.units_per_box) : 0;
        data.qty = qty;
        data.cost = t.type === 'MOVE' ? 0 : cents(qty * unit);
        data.revenue = t.type === 'SALE' ? cents(qty * num(pd.unit_selling_price)) : 0;
        if (t.type === 'REFUND') {
          // Money back is what this product last sold for, so staff cannot choose the amount.
          const last = await client.query(
            `SELECT data FROM transactions WHERE NOT deleted AND data->>'type' = 'SALE' AND data->>'product_id' = $1
              ORDER BY (data->>'t')::bigint DESC LIMIT 1`, [String(t.product_id)]);
          const ls = last.rows[0] && last.rows[0].data;
          const each = ls && num(ls.qty) > 0 ? num(ls.revenue) / num(ls.qty) : num(pd.unit_selling_price);
          data.revenue = cents(qty * each);
          data.back = Boolean(t.back);
        }
      }
      await client.query(
        `INSERT INTO transactions (id, data, user_id, deleted, seq) VALUES ($1, $2, $3, FALSE, nextval('change_seq'))
         ON CONFLICT (id) DO UPDATE SET deleted = FALSE, seq = nextval('change_seq') WHERE transactions.deleted`,
        [t.id, JSON.stringify(data), user.id],
      );
      return;
    }
    case 'tx_del': {
      const { rows } = await client.query('SELECT user_id FROM transactions WHERE id = $1', [String(op.id)]);
      if (!rows[0]) return;
      if (!owner && String(rows[0].user_id) !== String(user.id)) throw new Refused('Only the owner can undo someone else’s record.');
      await client.query(`UPDATE transactions SET deleted = TRUE, seq = nextval('change_seq') WHERE id = $1`, [String(op.id)]);
      return;
    }
    default:
      throw new Refused(`unknown change ${op.kind}`);
  }
}

async function applyOps(ops, user) {
  const applied = []; const refused = [];
  for (const op of ops) {
    if (!op || typeof op.op_id !== 'string') continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fresh = await client.query('INSERT INTO applied_ops (op_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING op_id', [op.op_id]);
      if (fresh.rowCount) await applyOp(client, op, user);
      await client.query('COMMIT');
      applied.push(op.op_id);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err instanceof Refused) refused.push({ op_id: op.op_id, reason: err.message });
      else { console.error('op failed', op.kind, err.message); throw err; }
    } finally {
      client.release();
    }
  }
  return { applied, refused };
}

// Staff devices get the records without what the goods cost the shop.
const forStaff = (row) => { const { bulk_buying_price, ...rest } = row; return rest; };
const txForStaff = (t) => { const { cost, ...rest } = t; return rest; };

async function changesSince(since, owner) {
  const s = Math.max(0, toInt(since));
  const [prods, txs, cur] = await Promise.all([
    pool.query('SELECT id, data, shelf_stock, storeroom_stock, deleted, seq FROM products WHERE seq > $1 ORDER BY seq', [s]),
    pool.query('SELECT id, data, deleted, seq FROM transactions WHERE seq > $1 ORDER BY seq LIMIT 5000', [s]),
    pool.query("SELECT last_value, is_called FROM change_seq"),
  ]);
  const products = prods.rows.map((r) => (r.deleted
    ? { id: r.id, deleted: true }
    : { ...(owner ? r.data : forStaff(r.data)), id: r.id, shelf_stock: r.shelf_stock, storeroom_stock: r.storeroom_stock }));
  const transactions = txs.rows.map((r) => (r.deleted ? { id: r.id, deleted: true } : { ...(owner ? r.data : txForStaff(r.data)), id: r.id }));
  const truncated = txs.rows.length === 5000;
  const top = cur.rows[0].is_called ? Number(cur.rows[0].last_value) : 0;
  // When the record list was cut short, the next fetch carries on from where this one stopped.
  const cursor = truncated ? Number(txs.rows[txs.rows.length - 1].seq) : top;
  return { cursor, more: truncated, products, transactions };
}

/* ---------- http ---------- */

function send(res, status, body, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin && ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Max-Age'] = '600';
  }
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : JSON.stringify(body));
}

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const ownerCount = async () => Number((await pool.query("SELECT count(*) FROM users WHERE role = 'owner' AND active")).rows[0].count);

async function route(req, res) {
  const origin = req.headers.origin;
  if (origin && !ORIGINS.has(origin)) return send(res, 403, { error: 'This address may not use the shop records.' });
  if (req.method === 'OPTIONS') return send(res, 204, null, origin);
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const ok = (body, status = 200) => send(res, status, body, origin);
  const fail = (status, error) => send(res, status, { error }, origin);

  if (path === '/api/health' && req.method === 'GET') {
    const users = Number((await pool.query('SELECT count(*) FROM users')).rows[0].count);
    return ok({ ok: true, ready: users > 0 });
  }

  if (path === '/api/setup' && req.method === 'POST') {
    const body = await readBody(req);
    const username = validUsername(body.username);
    if (!username) return fail(400, 'Choose a username of 2 to 30 letters or numbers.');
    if (!validPassword(body.password)) return fail(400, 'Choose a password of at least 6 characters.');
    const pass = await hashPassword(body.password);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
      const n = Number((await client.query('SELECT count(*) FROM users')).rows[0].count);
      if (n > 0) { await client.query('ROLLBACK'); return fail(409, 'This shop is already set up. Log in instead.'); }
      const { rows } = await client.query(
        "INSERT INTO users (username, username_key, pass_hash, role) VALUES ($1, $2, $3, 'owner') RETURNING id, username, role",
        [username, username.toLowerCase(), pass],
      );
      await client.query('COMMIT');
      const token = await newSession(rows[0].id);
      return ok({ token, user: publicUser(rows[0]) });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  }

  if (path === '/api/login' && req.method === 'POST') {
    if (tooManyTries(ip)) return fail(429, 'Too many wrong tries. Wait 15 minutes, then try again.');
    const body = await readBody(req);
    const key = String(body.username || '').trim().toLowerCase();
    const { rows } = await pool.query('SELECT id, username, role, pass_hash, active FROM users WHERE username_key = $1', [key]);
    const u = rows[0];
    const good = u && u.active && typeof body.password === 'string' && await checkPassword(body.password, u.pass_hash);
    if (!good) { noteFailure(ip); return fail(401, 'That username and password do not match.'); }
    failures.delete(ip);
    const token = await newSession(u.id);
    return ok({ token, user: publicUser(u) });
  }

  // Everything below needs a logged-in user.
  const user = await userFromRequest(req);
  if (!user) return fail(401, 'Please log in again.');
  const owner = user.role === 'owner';

  if (path === '/api/me' && req.method === 'GET') return ok({ user: publicUser(user) });

  if (path === '/api/logout' && req.method === 'POST') {
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(m[1])]);
    return ok({ ok: true });
  }

  if (path === '/api/password' && req.method === 'POST') {
    const body = await readBody(req);
    const { rows } = await pool.query('SELECT pass_hash FROM users WHERE id = $1', [user.id]);
    if (!(await checkPassword(String(body.current || ''), rows[0].pass_hash))) return fail(400, 'Your current password is not right.');
    if (!validPassword(body.password)) return fail(400, 'Choose a new password of at least 6 characters.');
    await pool.query('UPDATE users SET pass_hash = $2 WHERE id = $1', [user.id, await hashPassword(body.password)]);
    return ok({ ok: true });
  }

  if (path === '/api/sync' && req.method === 'GET') return ok(await changesSince(url.searchParams.get('since'), owner));

  if (path === '/api/ops' && req.method === 'POST') {
    const body = await readBody(req);
    const ops = Array.isArray(body.ops) ? body.ops.slice(0, 1000) : [];
    return ok(await applyOps(ops, user));
  }

  /* --- people (owner only) --- */
  if (path === '/api/users' && req.method === 'GET') {
    if (!owner) return fail(403, 'Only the owner can see the people list.');
    const { rows } = await pool.query('SELECT id, username, role, active, created_at FROM users ORDER BY role DESC, username_key');
    return ok({ users: rows.map((u) => ({ ...publicUser(u), active: u.active, created_at: u.created_at })) });
  }
  if (path === '/api/users' && req.method === 'POST') {
    if (!owner) return fail(403, 'Only the owner can add people.');
    const body = await readBody(req);
    const username = validUsername(body.username);
    if (!username) return fail(400, 'Choose a username of 2 to 30 letters or numbers.');
    if (!validPassword(body.password)) return fail(400, 'Choose a password of at least 6 characters.');
    const role = body.role === 'owner' ? 'owner' : 'staff';
    try {
      const { rows } = await pool.query(
        'INSERT INTO users (username, username_key, pass_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, username, role, active',
        [username, username.toLowerCase(), await hashPassword(body.password), role],
      );
      return ok({ user: { ...publicUser(rows[0]), active: true } }, 201);
    } catch (e) {
      if (e.code === '23505') return fail(409, `There is already someone called ${username}.`);
      throw e;
    }
  }
  const um = /^\/api\/users\/(\d+)$/.exec(path);
  if (um && req.method === 'PATCH') {
    if (!owner) return fail(403, 'Only the owner can change people.');
    const id = um[1];
    const body = await readBody(req);
    const { rows } = await pool.query('SELECT id, role, active FROM users WHERE id = $1', [id]);
    const target = rows[0];
    if (!target) return fail(404, 'No such person.');
    if (body.password !== undefined) {
      if (!validPassword(body.password)) return fail(400, 'Choose a password of at least 6 characters.');
      await pool.query('UPDATE users SET pass_hash = $2 WHERE id = $1', [id, await hashPassword(body.password)]);
      await pool.query('DELETE FROM sessions WHERE user_id = $1 AND $1 <> $2', [id, user.id]); // they log in again with the new password
    }
    if (body.active !== undefined) {
      const active = Boolean(body.active);
      if (!active && target.role === 'owner' && target.active && (await ownerCount()) <= 1) return fail(400, 'The shop needs at least one owner.');
      await pool.query('UPDATE users SET active = $2 WHERE id = $1', [id, active]);
      if (!active) await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    }
    return ok({ ok: true });
  }

  return fail(404, 'Not found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error(err);
    send(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong on the server.' }, req.headers.origin);
  });
});

migrate()
  .then(() => server.listen(PORT, () => console.log(`Octavious server on port ${PORT}`)))
  .catch((err) => { console.error('Could not prepare the database:', err.message); process.exit(1); });
