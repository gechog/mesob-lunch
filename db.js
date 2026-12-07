import { DatabaseSync } from 'node:sqlite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const bundledDbPath = path.join(__dirname, 'mesob.sqlite');
let dbPath = process.env.DB_FILE || bundledDbPath;

// On Vercel serverless, the deployment directory is read-only; copy SQLite DB to /tmp
if (process.env.VERCEL && !process.env.DB_FILE) {
  const tmpDbPath = '/tmp/mesob.sqlite';
  if (!fs.existsSync(tmpDbPath) && fs.existsSync(bundledDbPath)) {
    fs.copyFileSync(bundledDbPath, tmpDbPath);
  }
  dbPath = tmpDbPath;
}

const sqlite = new DatabaseSync(dbPath);

// Enable WAL mode for better concurrency and durability
sqlite.exec('PRAGMA journal_mode = WAL;');
sqlite.exec('PRAGMA synchronous = NORMAL;');

// Initialize tables
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS menu (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    n TEXT NOT NULL,
    a TEXT NOT NULL,
    p REAL NOT NULL,
    f INTEGER NOT NULL DEFAULT 1,
    e TEXT NOT NULL DEFAULT '🍽️',
    c TEXT NOT NULL DEFAULT 'food',
    d TEXT DEFAULT '',
    img TEXT DEFAULT '',
    so INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    items TEXT NOT NULL,
    dates TEXT NOT NULL,
    slot TEXT NOT NULL,
    addr TEXT NOT NULL,
    lat REAL,
    lng REAL,
    link TEXT,
    phone TEXT NOT NULL,
    customerName TEXT DEFAULT '',
    note TEXT,
    pay TEXT NOT NULL,
    total REAL NOT NULL,
    paid INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    sd TEXT,
    rider TEXT,
    skipped TEXT,
    promo TEXT,
    tip REAL DEFAULT 0,
    customerReceived INTEGER DEFAULT 0,
    deliveredAt TEXT,
    created INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chats (
    phone TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'customer',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// Safe schema migrations for existing SQLite databases
for (const col of [
  'ALTER TABLE orders ADD COLUMN customerName TEXT DEFAULT ""',
  'ALTER TABLE orders ADD COLUMN customerReceived INTEGER DEFAULT 0',
  'ALTER TABLE orders ADD COLUMN deliveredAt TEXT',
  'ALTER TABLE menu ADD COLUMN img TEXT DEFAULT ""'
]) {
  try { sqlite.exec(col); } catch (e) {}
}

// Backfill default dish photos if empty or missing on disk
for (let id = 1; id <= 20; id++) {
  try {
    const svgFile = path.join(__dirname, 'public', 'images', 'dishes', `dish-${id}.svg`);
    const jpgFile = path.join(__dirname, 'public', 'images', 'dishes', `dish-${id}.jpg`);
    const imgUrl = fs.existsSync(jpgFile) ? `/images/dishes/dish-${id}.jpg` : fs.existsSync(svgFile) ? `/images/dishes/dish-${id}.svg` : '';
    if (imgUrl) {
      const row = sqlite.prepare('SELECT img FROM menu WHERE id = ?').get(id);
      const cur = row?.img || '';
      const curMissing = cur.startsWith('/images/dishes/') && !fs.existsSync(path.join(__dirname, 'public', cur));
      if (!cur || cur.endsWith('.png') || curMissing) {
        sqlite.prepare('UPDATE menu SET img = ? WHERE id = ?').run(imgUrl, id);
      }
    }
  } catch (e) {}
}

// Password hashing helpers
export function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(pwd, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const keyBuffer = Buffer.from(key, 'hex');
  const derivedKey = crypto.scryptSync(pwd, salt, 64);
  return crypto.timingSafeEqual(keyBuffer, derivedKey);
}

// Seed default users if empty
const userCount = sqlite.prepare('SELECT COUNT(*) as count FROM users').get();
if (!userCount || userCount.count === 0) {
  const insertUser = sqlite.prepare(`
    INSERT INTO users (username, phone, name, password, role, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  insertUser.run('admin', '0911000000', 'System Administrator', hashPassword('admin123'), 'admin', now);
  insertUser.run('kitchen', '0911000001', 'Chef Tigist (Kitchen)', hashPassword('kitchen123'), 'kitchen', now);
  insertUser.run('rider', '0911000002', 'Dawit Delivery (Rider)', hashPassword('rider123'), 'rider', now);
  insertUser.run('customer', '0911223344', 'Abebe Kebede', hashPassword('customer123'), 'customer', now);
}

const SEED_DISHES = [
  { id: 1, n: 'Shiro Wot', a: 'ሽሮ ወጥ', p: 120, f: 1, e: '🥘', c: 'food', d: 'Spiced chickpea stew' },
  { id: 2, n: 'Misir Wot', a: 'ምስር ወጥ', p: 110, f: 1, e: '🍛', c: 'food', d: 'Red lentil stew with berbere' },
  { id: 3, n: 'Beyaynetu (fasting platter)', a: 'የጾም በያይነቱ', p: 180, f: 1, e: '🍽️', c: 'food', d: 'Shiro, misir, gomen, atkilt' },
  { id: 4, n: 'Firfir', a: 'ፍርፍር', p: 150, f: 1, e: '🥣', c: 'food', d: 'Injera tossed in spicy sauce' },
  { id: 5, n: 'Pasta with tomato sauce', a: 'ፓስታ በቲማቲም', p: 140, f: 1, e: '🍝', c: 'food', d: 'Tomato and garlic sauce' },
  { id: 6, n: 'Doro Wot', a: 'ዶሮ ወጥ', p: 320, f: 0, e: '🍗', c: 'food', d: 'Chicken, egg, spiced butter' },
  { id: 7, n: 'Key Wot', a: 'ቀይ ወጥ', p: 290, f: 0, e: '🍖', c: 'food', d: 'Beef in berbere sauce' },
  { id: 8, n: 'Tibs', a: 'ጥብስ', p: 280, f: 0, e: '🥩', c: 'food', d: 'Sautéed beef, onion, rosemary' },
  { id: 9, n: 'Kitfo', a: 'ክትፎ', p: 300, f: 0, e: '🥗', c: 'food', d: 'Minced beef, mitmita, niter kibbe' },
  { id: 10, n: 'Ethiopian coffee (buna)', a: 'ቡና', p: 30, f: 1, e: '☕', c: 'drink', d: 'Fresh roasted traditional coffee' },
  { id: 11, n: 'Spris juice', a: 'ስፕሪስ ጁስ', p: 60, f: 1, e: '🥤', c: 'drink', d: 'Layered fresh fruit juice' },
  { id: 12, n: 'Fresh orange juice', a: 'የብርቱካን ጁስ', p: 50, f: 1, e: '🍊', c: 'drink', d: 'Fresh squeezed orange juice' },
  { id: 13, n: 'Tea (shai)', a: 'ሻይ', p: 20, f: 1, e: '🍵', c: 'drink', d: 'Spiced Ethiopian black tea' },
  { id: 14, n: 'Bottled water', a: 'ውሃ', p: 15, f: 1, e: '💧', c: 'drink', d: 'Pure spring water' },
  { id: 15, n: 'Soft drink', a: 'ለስላሳ መጠጥ', p: 35, f: 1, e: '🥤', c: 'drink', d: 'Soda of choice' },
  { id: 16, n: 'Lentil sambusa', a: 'የምስር ሳምቡሳ', p: 25, f: 1, e: '🥟', c: 'snack', d: 'Crispy pastry with spiced lentils' },
  { id: 17, n: 'Meat sambusa', a: 'የሥጋ ሳምቡሳ', p: 35, f: 0, e: '🥟', c: 'snack', d: 'Crispy pastry with seasoned minced beef' },
  { id: 18, n: 'Dabo bread', a: 'ዳቦ', p: 20, f: 1, e: '🍞', c: 'snack', d: 'Fresh traditional baked bread' },
  { id: 19, n: 'Kolo (roasted barley)', a: 'ቆሎ', p: 30, f: 1, e: '🌰', c: 'snack', d: 'Roasted barley and sunflower seeds' },
  { id: 20, n: 'Bombolino', a: 'ቦምቦሊኖ', p: 25, f: 1, e: '🍩', c: 'snack', d: 'Sweet Ethiopian doughnut' }
];

// Seed initial menu if empty
const countRow = sqlite.prepare('SELECT COUNT(*) as count FROM menu').get();
if (!countRow || countRow.count === 0) {
  const insertDishStmt = sqlite.prepare(`
    INSERT INTO menu (id, n, a, p, f, e, c, d, so)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  for (const d of SEED_DISHES) {
    insertDishStmt.run(d.id, d.n, d.a, d.p, d.f, d.e, d.c, d.d || '');
  }
}

// Format raw SQLite dish row
function formatDish(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    n: row.n,
    a: row.a || row.n,
    p: Number(row.p),
    f: Number(row.f),
    e: row.e || '🍽️',
    c: row.c || 'food',
    d: row.d || '',
    img: row.img || `/images/dishes/dish-${Number(row.id)}.jpg`,
    so: Boolean(row.so)
  };
}

// Format raw SQLite order row
function formatOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    items: JSON.parse(row.items || '[]'),
    dates: JSON.parse(row.dates || '[]'),
    slot: row.slot,
    addr: row.addr,
    lat: row.lat !== null ? Number(row.lat) : undefined,
    lng: row.lng !== null ? Number(row.lng) : undefined,
    link: row.link || undefined,
    phone: row.phone,
    customerName: row.customerName || '',
    note: row.note || '',
    pay: row.pay,
    total: Number(row.total),
    paid: Boolean(row.paid),
    status: row.status,
    sd: row.sd || undefined,
    rider: row.rider || undefined,
    skipped: JSON.parse(row.skipped || '[]'),
    promo: row.promo || '',
    tip: Number(row.tip || 0),
    customerReceived: Boolean(row.customerReceived),
    deliveredAt: row.deliveredAt || undefined,
    created: Number(row.created)
  };
}

export const db = {
  // Menu operations
  getMenu() {
    const rows = sqlite.prepare('SELECT * FROM menu ORDER BY id ASC').all();
    return rows.map(formatDish);
  },

  getDish(id) {
    const row = sqlite.prepare('SELECT * FROM menu WHERE id = ?').get(Number(id));
    return formatDish(row);
  },

  addDish({ n, a, p, f = 1, e = '🍽️', c = 'food', d = '', img = '' }) {
    const stmt = sqlite.prepare(`
      INSERT INTO menu (n, a, p, f, e, c, d, img, so)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    const info = stmt.run(n, a || n, Number(p), f ? 1 : 0, e, c, d, img);
    return this.getDish(info.lastInsertRowid);
  },

  updateDish(id, updates) {
    const existing = this.getDish(id);
    if (!existing) return null;
    const n = 'n' in updates ? String(updates.n).trim() : existing.n;
    const a = 'a' in updates ? String(updates.a).trim() : existing.a;
    const p = 'p' in updates && Number(updates.p) > 0 ? Number(updates.p) : existing.p;
    const f = 'f' in updates ? (updates.f ? 1 : 0) : existing.f;
    const e = 'e' in updates ? String(updates.e).trim() : existing.e;
    const c = 'c' in updates ? String(updates.c).trim() : existing.c;
    const d = 'd' in updates ? String(updates.d).trim() : existing.d;
    const img = 'img' in updates ? String(updates.img).trim() : existing.img;
    const so = 'so' in updates ? (updates.so ? 1 : 0) : (existing.so ? 1 : 0);

    sqlite.prepare('UPDATE menu SET n = ?, a = ?, p = ?, f = ?, e = ?, c = ?, d = ?, img = ?, so = ? WHERE id = ?')
      .run(n, a, p, f, e, c, d, img, so, Number(id));
    return this.getDish(id);
  },

  deleteDish(id) {
    sqlite.prepare('DELETE FROM menu WHERE id = ?').run(Number(id));
  },

  // Order operations
  getOrder(id) {
    const row = sqlite.prepare('SELECT * FROM orders WHERE id = ?').get(String(id));
    return formatOrder(row);
  },

  getAllOrders() {
    const rows = sqlite.prepare('SELECT * FROM orders ORDER BY created DESC').all();
    return rows.map(formatOrder);
  },

  saveOrder(o) {
    const stmt = sqlite.prepare(`
      INSERT INTO orders (id, items, dates, slot, addr, lat, lng, link, phone, customerName, note, pay, total, paid, status, sd, rider, skipped, promo, tip, customerReceived, deliveredAt, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        items = excluded.items,
        dates = excluded.dates,
        slot = excluded.slot,
        addr = excluded.addr,
        lat = excluded.lat,
        lng = excluded.lng,
        link = excluded.link,
        phone = excluded.phone,
        customerName = excluded.customerName,
        note = excluded.note,
        pay = excluded.pay,
        total = excluded.total,
        paid = excluded.paid,
        status = excluded.status,
        sd = excluded.sd,
        rider = excluded.rider,
        skipped = excluded.skipped,
        promo = excluded.promo,
        tip = excluded.tip,
        customerReceived = excluded.customerReceived,
        deliveredAt = excluded.deliveredAt
    `);

    stmt.run(
      o.id,
      JSON.stringify(o.items || []),
      JSON.stringify(o.dates || []),
      o.slot || '',
      o.addr || '',
      o.lat ?? null,
      o.lng ?? null,
      o.link ?? null,
      o.phone || '',
      o.customerName || '',
      o.note || '',
      o.pay || 'tb',
      o.total || 0,
      o.paid ? 1 : 0,
      o.status || 'pending',
      o.sd ?? null,
      o.rider ?? null,
      JSON.stringify(o.skipped || []),
      o.promo || '',
      o.tip || 0,
      o.customerReceived ? 1 : 0,
      o.deliveredAt ?? null,
      o.created || Date.now()
    );
    return this.getOrder(o.id);
  },

  // Telegram chats
  getChat(normPhone) {
    const row = sqlite.prepare('SELECT chat_id FROM chats WHERE phone = ?').get(normPhone);
    return row ? row.chat_id : null;
  },

  saveChat(normPhone, chatId) {
    sqlite.prepare(`
      INSERT INTO chats (phone, chat_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(phone) DO UPDATE SET chat_id = excluded.chat_id, updated_at = excluded.updated_at
    `).run(normPhone, String(chatId), Date.now());
  },

  // User and Auth operations
  getUserById(id) {
    const row = sqlite.prepare('SELECT id, username, phone, name, role, created_at FROM users WHERE id = ?').get(Number(id));
    return row || null;
  },

  getUserByUsernameOrPhone(key) {
    const k = String(key).trim();
    const row = sqlite.prepare('SELECT * FROM users WHERE username = ? OR phone = ?').get(k, k);
    return row || null;
  },

  getAllUsers() {
    return sqlite.prepare('SELECT id, username, phone, name, role, created_at FROM users ORDER BY id ASC').all();
  },

  createUser({ username, phone, name, password, role = 'customer' }) {
    const stmt = sqlite.prepare(`
      INSERT INTO users (username, phone, name, password, role, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(username.trim().toLowerCase(), phone.trim(), name.trim(), hashPassword(password), role, Date.now());
    return this.getUserById(info.lastInsertRowid);
  },

  updateUserRole(id, role) {
    sqlite.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, Number(id));
    return this.getUserById(id);
  },

  deleteUser(id) {
    sqlite.prepare('DELETE FROM users WHERE id = ?').run(Number(id));
  },

  // Sessions
  createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    sqlite.prepare(`
      INSERT INTO sessions (token, user_id, created_at)
      VALUES (?, ?, ?)
    `).run(token, Number(userId), Date.now());
    return token;
  },

  getSession(token) {
    if (!token) return null;
    const row = sqlite.prepare(`
      SELECT u.id, u.username, u.phone, u.name, u.role, s.created_at as session_created
      FROM sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.token = ?
    `).get(String(token));
    return row || null;
  },

  deleteSession(token) {
    if (token) sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
  }
};

