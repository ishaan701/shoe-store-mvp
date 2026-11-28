// Single-retailer footwear store MVP. Zero dependencies: Node 22+ (built-in node:sqlite).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '1234';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'store.db');
const PUBLIC = path.join(__dirname, 'public');

const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, brand TEXT DEFAULT '',
  category TEXT DEFAULT '', description TEXT DEFAULT '', price REAL NOT NULL, mrp REAL,
  image_url TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size TEXT NOT NULL, colour TEXT NOT NULL DEFAULT '', on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0), price_override REAL,
  CHECK(reserved <= on_hand), UNIQUE(product_id, size, colour)
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT UNIQUE NOT NULL, customer_name TEXT NOT NULL,
  phone TEXT NOT NULL, fulfilment TEXT NOT NULL, address TEXT DEFAULT '', note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PLACED', reason TEXT DEFAULT '', total REAL NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  variant_id INTEGER NOT NULL REFERENCES variants(id), name TEXT NOT NULL, size TEXT, colour TEXT,
  qty INTEGER NOT NULL, unit_price REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS stock_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, variant_id INTEGER NOT NULL, type TEXT NOT NULL,
  qty_change INTEGER NOT NULL, ref TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
const defaults = { store_name: 'My Footwear Store', address: '', phone: '', hours: '', description: '', accepting_orders: '1' };
for (const [k, v] of Object.entries(defaults)) db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k, v);

const getSettings = () => Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value]));
let txDepth = 0; // re-entrant: inner calls join the outer transaction
const tx = (fn) => {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE'); txDepth = 1;
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { txDepth = 0; }
};
const log = (variantId, type, qty, ref = '') => db.prepare('INSERT INTO stock_log(variant_id,type,qty_change,ref) VALUES(?,?,?,?)').run(variantId, type, qty, ref);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);

const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'REJECTED', 'CANCELLED'],
  ACCEPTED: ['READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'COMPLETED', 'CANCELLED'],
  READY_FOR_PICKUP: ['COMPLETED', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['COMPLETED', 'CANCELLED'],
  REJECTED: [], COMPLETED: [], CANCELLED: [],
};

// ---------- catalogue ----------
function publicCatalogue() {
  const products = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY id DESC').all();
  const variants = db.prepare('SELECT id,product_id,size,colour,on_hand-reserved AS available,price_override FROM variants').all();
  return products.map(p => ({
    ...p,
    variants: variants.filter(v => v.product_id === p.id && v.available > 0)
      .map(v => ({ id: v.id, size: v.size, colour: v.colour, available: v.available, price: v.price_override ?? p.price })),
  })).filter(p => p.variants.length > 0);
}
function adminCatalogue() {
  const products = db.prepare('SELECT * FROM products ORDER BY id DESC').all();
  const variants = db.prepare('SELECT * FROM variants ORDER BY CAST(size AS REAL), size').all();
  return products.map(p => ({ ...p, variants: variants.filter(v => v.product_id === p.id) }));
}
function saveProduct(b, id) {
  const name = String(b.name || '').trim();
  const price = Number(b.price);
  if (!name) throw bad('Product name is required');
  if (!(price >= 0)) throw bad('Valid price is required');
  const mrp = b.mrp === '' || b.mrp == null ? null : Number(b.mrp);
  const vals = [name, b.brand || '', b.category || '', b.description || '', price, mrp, b.image_url || '', b.active === false || b.active === 0 ? 0 : 1];
  if (id) {
    db.prepare('UPDATE products SET name=?,brand=?,category=?,description=?,price=?,mrp=?,image_url=?,active=? WHERE id=?').run(...vals, id);
    return id;
  }
  return Number(db.prepare('INSERT INTO products(name,brand,category,description,price,mrp,image_url,active) VALUES(?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
}
function addVariant(productId, b) {
  const size = String(b.size || '').trim();
  const colour = String(b.colour || '').trim();
  const qty = Math.floor(Number(b.on_hand || 0));
  if (!size) throw bad('Size is required');
  if (!(qty >= 0)) throw bad('Quantity must be 0 or more');
  try {
    return tx(() => {
      const r = db.prepare('INSERT INTO variants(product_id,size,colour,on_hand,price_override) VALUES(?,?,?,?,?)')
        .run(productId, size, colour, qty, b.price_override === '' || b.price_override == null ? null : Number(b.price_override));
      if (qty) log(r.lastInsertRowid, 'OPENING', qty);
      return Number(r.lastInsertRowid);
    });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw bad('That size/colour already exists for this product');
    throw e;
  }
}
function setStock(variantId, onHand) {
  const n = Math.floor(Number(onHand));
  if (!(n >= 0)) throw bad('Stock must be 0 or more');
  tx(() => {
    const v = db.prepare('SELECT on_hand,reserved FROM variants WHERE id=?').get(variantId);
    if (!v) throw new HttpError(404, 'Variant not found');
    if (n < v.reserved) throw bad(`Cannot set below ${v.reserved} — that many are reserved for open online orders`);
    db.prepare('UPDATE variants SET on_hand=? WHERE id=?').run(n, variantId);
    log(variantId, 'ADJUST', n - v.on_hand);
  });
}

// ---------- orders ----------
function placeOrder(b) {
  const name = String(b.name || '').trim();
  const phone = String(b.phone || '').replace(/\D/g, '');
  const fulfilment = b.fulfilment === 'DELIVERY' ? 'DELIVERY' : 'PICKUP';
  const address = String(b.address || '').trim();
  if (!name) throw bad('Please enter your name');
  if (phone.length < 10) throw bad('Please enter a valid 10-digit mobile number');
  if (fulfilment === 'DELIVERY' && !address) throw bad('Please enter a delivery address');
  if (getSettings().accepting_orders !== '1') throw bad('The store is not accepting online orders right now');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw bad('Your cart is empty');

  return tx(() => {
    let total = 0;
    const lines = [];
    for (const it of items) {
      const qty = Math.floor(Number(it.qty));
      if (!(qty >= 1)) throw bad('Invalid quantity');
      const v = db.prepare('SELECT v.*, p.name pname, p.price pprice, p.active FROM variants v JOIN products p ON p.id=v.product_id WHERE v.id=?').get(it.variant_id);
      if (!v || !v.active) throw bad('An item in your cart is no longer available');
      // atomic conditional reservation: only succeeds if enough free stock remains
      const r = db.prepare('UPDATE variants SET reserved=reserved+? WHERE id=? AND on_hand-reserved>=?').run(qty, v.id, qty);
      if (r.changes !== 1) throw new HttpError(409, `Sorry, ${v.pname} (size ${v.size}${v.colour ? ', ' + v.colour : ''}) just sold out or has fewer pairs than requested`);
      const unit = v.price_override ?? v.pprice;
      total += unit * qty;
      lines.push({ v, qty, unit });
    }
    const number = 'ORD-' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 36 ** 2).toString(36).toUpperCase().padStart(2, '0');
    const o = db.prepare('INSERT INTO orders(number,customer_name,phone,fulfilment,address,note,total) VALUES(?,?,?,?,?,?,?)')
      .run(number, name, phone, fulfilment, address, String(b.note || ''), total);
    for (const l of lines) {
      db.prepare('INSERT INTO order_items(order_id,variant_id,name,size,colour,qty,unit_price) VALUES(?,?,?,?,?,?,?)')
        .run(o.lastInsertRowid, l.v.id, l.v.pname, l.v.size, l.v.colour, l.qty, l.unit);
      log(l.v.id, 'RESERVE', -l.qty, number);
    }
    return { number, total };
  });
}
function orderWithItems(o) {
  return { ...o, items: db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id) };
}
function changeStatus(id, to, reason) {
  return tx(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (!o) throw new HttpError(404, 'Order not found');
    if (!(TRANSITIONS[o.status] || []).includes(to)) throw bad(`Cannot move an order from ${o.status} to ${to}`);
    if (to === 'OUT_FOR_DELIVERY' && o.fulfilment !== 'DELIVERY') throw bad('This is a pickup order');
    if (to === 'READY_FOR_PICKUP' && o.fulfilment !== 'PICKUP') throw bad('This is a delivery order');
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(id);
    if (to === 'REJECTED' || to === 'CANCELLED') {
      for (const it of items) {
        db.prepare('UPDATE variants SET reserved=reserved-? WHERE id=?').run(it.qty, it.variant_id);
        log(it.variant_id, 'RELEASE', it.qty, o.number);
      }
    } else if (to === 'COMPLETED') {
      for (const it of items) {
        db.prepare('UPDATE variants SET on_hand=on_hand-?, reserved=reserved-? WHERE id=?').run(it.qty, it.qty, it.variant_id);
        log(it.variant_id, 'SALE', 0, o.number); // stock already left availability at reservation; this marks conversion
      }
    }
    db.prepare("UPDATE orders SET status=?, reason=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(to, reason || o.reason, id);
    return orderWithItems(db.prepare('SELECT * FROM orders WHERE id=?').get(id));
  });
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const readBody = (req) => new Promise((resolve, reject) => {
  let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) { reject(bad('Body too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(bad('Invalid JSON')); } });
});
const send = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const isAdmin = (req) => req.headers['x-admin-pin'] === ADMIN_PIN;

async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  let g;
  // public
  if (m === 'GET' && p === '/api/store') return send(res, 200, getSettings());
  if (m === 'GET' && p === '/api/products') return send(res, 200, publicCatalogue());
  if (m === 'POST' && p === '/api/orders') return send(res, 201, placeOrder(await readBody(req)));
  if (m === 'GET' && p === '/api/orders/lookup') {
    const o = db.prepare('SELECT * FROM orders WHERE number=? AND phone=?').get(url.searchParams.get('number') || '', String(url.searchParams.get('phone') || '').replace(/\D/g, ''));
    if (!o) throw new HttpError(404, 'No order found with that number and phone');
    return send(res, 200, orderWithItems(o));
  }
  if (m === 'POST' && (g = p.match(/^\/api\/orders\/lookup\/cancel$/))) {
    const b = await readBody(req);
    const o = db.prepare('SELECT * FROM orders WHERE number=? AND phone=?').get(b.number || '', String(b.phone || '').replace(/\D/g, ''));
    if (!o) throw new HttpError(404, 'Order not found');
    if (o.status !== 'PLACED') throw bad('Only orders the store has not accepted yet can be cancelled online. Please call the store.');
    return send(res, 200, changeStatus(o.id, 'CANCELLED', 'Cancelled by customer'));
  }
  // admin
  if (p === '/api/admin/login' && m === 'POST') {
    const b = await readBody(req);
    return b.pin === ADMIN_PIN ? send(res, 200, { ok: true }) : send(res, 401, { error: 'Wrong PIN' });
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(res, 401, { error: 'Unauthorized' });
    if (m === 'GET' && p === '/api/admin/products') return send(res, 200, adminCatalogue());
    if (m === 'POST' && p === '/api/admin/products') {
      const b = await readBody(req);
      const id = tx(() => {
        const pid = saveProduct(b);
        for (const v of (b.variants || [])) addVariant(pid, v);
        return pid;
      });
      return send(res, 201, { id });
    }
    if (m === 'PUT' && (g = p.match(/^\/api\/admin\/products\/(\d+)$/))) { saveProduct(await readBody(req), Number(g[1])); return send(res, 200, { ok: true }); }
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/products\/(\d+)$/))) {
      const used = db.prepare('SELECT COUNT(*) c FROM order_items oi JOIN variants v ON v.id=oi.variant_id WHERE v.product_id=?').get(Number(g[1])).c;
      if (used) { db.prepare('UPDATE products SET active=0 WHERE id=?').run(Number(g[1])); return send(res, 200, { ok: true, archived: true }); }
      db.prepare('DELETE FROM products WHERE id=?').run(Number(g[1])); return send(res, 200, { ok: true });
    }
    if (m === 'POST' && (g = p.match(/^\/api\/admin\/products\/(\d+)\/variants$/))) return send(res, 201, { id: addVariant(Number(g[1]), await readBody(req)) });
    if (m === 'PUT' && (g = p.match(/^\/api\/admin\/variants\/(\d+)\/stock$/))) { setStock(Number(g[1]), (await readBody(req)).on_hand); return send(res, 200, { ok: true }); }
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/variants\/(\d+)$/))) {
      const v = db.prepare('SELECT reserved FROM variants WHERE id=?').get(Number(g[1]));
      if (v && v.reserved > 0) throw bad('Open orders have this size reserved');
      try { db.prepare('DELETE FROM variants WHERE id=?').run(Number(g[1])); } catch { throw bad('This size appears in past orders, so it can only be set to 0 stock'); }
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/admin/orders') {
      const status = url.searchParams.get('status');
      const rows = status ? db.prepare('SELECT * FROM orders WHERE status=? ORDER BY id DESC').all(status) : db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 200').all();
      return send(res, 200, rows.map(orderWithItems));
    }
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/orders\/(\d+)\/status$/))) {
      const b = await readBody(req);
      return send(res, 200, changeStatus(Number(g[1]), b.status, b.reason));
    }
    if (m === 'GET' && p === '/api/admin/summary') {
      return send(res, 200, {
        open_orders: db.prepare("SELECT COUNT(*) c FROM orders WHERE status IN ('PLACED','ACCEPTED','READY_FOR_PICKUP','OUT_FOR_DELIVERY')").get().c,
        new_orders: db.prepare("SELECT COUNT(*) c FROM orders WHERE status='PLACED'").get().c,
        total_orders: db.prepare('SELECT COUNT(*) c FROM orders').get().c,
        completed: db.prepare("SELECT COUNT(*) c FROM orders WHERE status='COMPLETED'").get().c,
        stock_updates_7d: db.prepare("SELECT COUNT(*) c FROM stock_log WHERE type IN ('ADJUST','OPENING') AND created_at >= datetime('now','-7 days')").get().c,
        days_with_stock_update_14d: db.prepare("SELECT COUNT(DISTINCT date(created_at)) c FROM stock_log WHERE type IN ('ADJUST','OPENING') AND created_at >= datetime('now','-14 days')").get().c,
      });
    }
    if (m === 'GET' && p === '/api/admin/settings') return send(res, 200, getSettings());
    if (m === 'PUT' && p === '/api/admin/settings') {
      const b = await readBody(req);
      for (const k of Object.keys(defaults)) if (k in b) db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(k, String(b[k]));
      return send(res, 200, getSettings());
    }
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    const full = path.normalize(path.join(PUBLIC, f));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e); send(res, 500, { error: 'Something went wrong' });
  }
});
if (require.main === module) server.listen(PORT, () => console.log(`Store running on http://localhost:${PORT}  (admin: /admin, PIN: ${ADMIN_PIN === '1234' ? '1234 — change with ADMIN_PIN env var' : 'set'})`));
module.exports = { server, placeOrder, changeStatus, db };
