import 'dotenv/config';
import express from 'express';
import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { db, verifyPassword, hashPassword } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const {
  BOT_TOKEN,
  PUBLIC_URL = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000',
  ADMIN_KEY = 'admin123',
  PORT = 3000,
  TELEBIRR_MODE = 'demo',
  TELEBIRR_APP_ID,
  TELEBIRR_APP_KEY,
  TELEBIRR_SHORT_CODE,
  TELEBIRR_PUBLIC_KEY,
  TELEBIRR_PRIVATE_KEY,
  STAFF_CHAT_ID,
  CHAPA_SECRET_KEY,
  CHAPA_WEBHOOK_SECRET,
  ORDER_CUTOFF_HOUR = 10,
  ORDER_CUTOFF_MINUTE = 30
} = process.env;

const TZ = 'Africa/Addis_Ababa';
const addis = d => d.toLocaleDateString('sv', { timeZone: TZ }); // YYYY-MM-DD
const today = () => addis(new Date());
const norm = p => '0' + String(p).replace(/\s/g, '').slice(-9);

const K = {
  lat: +(process.env.KITCHEN_LAT || 9.0108),
  lng: +(process.env.KITCHEN_LNG || 38.7613)
};
const RADIUS = +(process.env.RADIUS_KM || 15);

const km = (a, b, c, d) => {
  const r = x => (x * Math.PI) / 180;
  const h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

const STEPS = {
  confirmed: '✅ Order confirmed',
  cooking: '👩‍🍳 Your lunch is being cooked',
  way: '🛵 Your lunch is on the way',
  arrived: '📍 Courier arrived · Handed over',
  delivered: '🍽️ Delivered. Enjoy!',
  cancelled: '❌ Order cancelled'
};

// Check if same-day order cutoff has passed
function isPastCutoff() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  const [h, m] = timeStr.split(':').map(Number);
  return h > Number(ORDER_CUTOFF_HOUR) || (h === Number(ORDER_CUTOFF_HOUR) && m >= Number(ORDER_CUTOFF_MINUTE));
}

const mkDates = plan => {
  const n = { once: 1, week: 5, month: 22 }[plan] || 1;
  const r = [];
  let t = Date.now() + 864e5; // starts tomorrow by default
  while (r.length < n) {
    const s = addis(new Date(t));
    if (plan === 'once' || new Date(s + 'T12:00:00Z').getUTCDay() !== 0) r.push(s);
    t += 864e5;
  }
  return r;
};

const PROMO = { LUNCH10: 0.1, ADDIS5: 0.05, MESOB15: 0.15 };

const calc = (items, n, promo = '', tip = 0) => {
  const per = items.reduce((s, i) => {
    const d = db.getDish(i.id);
    return s + (d ? d.p * i.q : 0);
  }, 0);
  const pr = PROMO[String(promo).toUpperCase()] || 0;
  const t = [0, 10, 20].includes(+tip) ? +tip : 0;
  const disc = n >= 20 ? 0.1 : n >= 5 ? 0.05 : 0;
  const sub = per * n;
  const deliveryFee = (n === 1 ? 30 : 20) * n;
  return sub - Math.round(sub * disc) - Math.round(sub * pr) + deliveryFee + t * n;
};

// ---------- Telegram Plumbing ----------
const bot = BOT_TOKEN ? new Bot(BOT_TOKEN) : null;

const tell = (phone, text) => {
  const chatId = db.getChat(norm(phone));
  if (bot && chatId) bot.api.sendMessage(chatId, text).catch(() => {});
};

const alertStaff = o => {
  if (!bot || !STAFF_CHAT_ID) return;
  bot.api
    .sendMessage(
      STAFF_CHAT_ID,
      `🔔 New order #${o.id}\n${o.items.map(i => `${i.q}× ${i.n}`).join(', ')}\n${o.dates.length} day(s) from ${o.dates[0]} · ${o.slot}\nETB ${o.total} · ${o.pay === 'cod' ? 'Cash on delivery' : o.pay === 'chapa' ? 'Chapa' : 'Telebirr'}\n${o.addr}\n${o.lat ? `https://www.google.com/maps?q=${o.lat},${o.lng}` : o.link || ''}`
    )
    .catch(() => {});
};

// ---------- Orders ----------
function createOrder(b) {
  const items = (b.items || [])
    .map(i => ({ id: +i.id, q: +i.q }))
    .filter(i => db.getDish(i.id) && i.q > 0 && i.q < 50)
    .map(i => ({ ...i, n: db.getDish(i.id).n }));

  const dates = (b.dates || []).slice(0, 60);
  if (!items.length || !dates.length || !b.addr || !(b.lat || b.link) || !/^(\+251|0)?[79]\d{8}$/.test(String(b.phone).replace(/\s/g, ''))) {
    return { err: 'invalid order' };
  }
  const tday = today();
  if (!dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= tday)) {
    return { err: 'All delivery dates must be today or in the future (YYYY-MM-DD).' };
  }

  // Prevent same-day ordering after cutoff time
  if (dates[0] === today() && isPastCutoff()) {
    return { err: `Today's order cutoff (${ORDER_CUTOFF_HOUR}:${String(ORDER_CUTOFF_MINUTE).padStart(2, '0')}) has passed. Please select tomorrow to start.` };
  }

  if (b.lat && km(K.lat, K.lng, +b.lat, +b.lng) > RADIUS) return { err: 'out of area' };
  if (items.some(i => db.getDish(i.id)?.so)) return { err: 'sold out' };

  const o = {
    id: crypto.randomBytes(5).toString('hex'),
    items,
    dates,
    slot: b.slot || '12:00–12:30',
    addr: b.addr,
    lat: b.lat ? +b.lat : undefined,
    lng: b.lng ? +b.lng : undefined,
    link: b.link,
    phone: norm(b.phone),
    customerName: b.customerName || '',
    note: String(b.note || '').slice(0, 200),
    pay: b.pay === 'cod' ? 'cod' : b.pay === 'chapa' ? 'chapa' : 'tb',
    total: calc(items, dates.length, b.promo, b.tip),
    paid: false,
    status: 'pending',
    promo: b.promo,
    tip: +b.tip || 0,
    created: Date.now(),
    skipped: []
  };

  db.saveOrder(o);
  if (b.telegramChatId && b.phone) {
    db.saveChat(norm(b.phone), b.telegramChatId);
  }
  return { o };
}

function markPaid(id) {
  const o = db.getOrder(id);
  if (!o || o.paid) return;
  o.paid = true;
  o.status = 'confirmed';
  db.saveOrder(o);
  tell(o.phone, `💚 Payment received for #${o.id} (ETB ${o.total}).\n${STEPS.confirmed}`);
  alertStaff(o);
}

// Payment handlers
function signTelebirrPayload(fields, privateKeyPem) {
  const sorted = Object.keys(fields)
    .filter(k => fields[k] !== undefined && fields[k] !== '' && k !== 'sign' && k !== 'sign_type')
    .sort()
    .map(k => `${k}=${fields[k]}`)
    .join('&');
  if (privateKeyPem) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(sorted);
    return signer.sign(privateKeyPem, 'base64');
  }
  return crypto.createHmac('sha256', TELEBIRR_APP_KEY || '').update(sorted).digest('hex');
}

async function telebirrPay(o) {
  if (TELEBIRR_MODE === 'demo' || !TELEBIRR_APP_ID || !TELEBIRR_APP_KEY) {
    return `${PUBLIC_URL}/pay-demo?o=${o.id}&method=tb`;
  }
  // LIVE Telebirr SuperApp H5 / Fabric Token implementation
  const payload = {
    appid: TELEBIRR_APP_ID,
    merch_code: TELEBIRR_SHORT_CODE || TELEBIRR_APP_ID,
    merch_order_id: o.id,
    nonce_str: crypto.randomBytes(16).toString('hex'),
    notify_url: `${PUBLIC_URL}/api/telebirr/notify`,
    redirect_url: `${PUBLIC_URL}/#orders`,
    timestamp: String(Math.floor(Date.now() / 1000)),
    title: `Mesob Lunch #${o.id}`,
    total_amount: String(o.total),
    trans_currency: 'ETB'
  };
  payload.sign = signTelebirrPayload(payload, TELEBIRR_PRIVATE_KEY);
  try {
    const res = await fetch('https://developerportal.ethiotelebirr.com:38443/apiaccess/payment/gateway/payment/v1/merchant/preOrder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-APP-Key': TELEBIRR_APP_KEY },
      body: JSON.stringify({ biz_content: payload, sign: payload.sign, sign_type: 'SHA256WithRSA' })
    });
    const data = await res.json();
    const url = data?.biz_content?.toPayUrl || data?.data?.toPayUrl;
    if (url) return url;
  } catch (e) {
    console.error('Telebirr init error:', e.message);
  }
  return `${PUBLIC_URL}/pay-demo?o=${o.id}&method=tb`;
}

async function chapaPay(o) {
  if (!CHAPA_SECRET_KEY) return `${PUBLIC_URL}/pay-demo?o=${o.id}&method=chapa`;
  const parts = String(o.customerName || 'Mesob Customer').trim().split(/\s+/);
  const firstName = parts[0] || 'Mesob';
  const lastName = parts.slice(1).join(' ') || 'Customer';
  try {
    const res = await fetch('https://api.chapa.co/v1/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CHAPA_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: String(o.total),
        currency: 'ETB',
        first_name: firstName,
        last_name: lastName,
        phone_number: norm(o.phone),
        tx_ref: o.id,
        callback_url: `${PUBLIC_URL}/api/chapa/callback?o=${o.id}`,
        return_url: `${PUBLIC_URL}/#orders`,
        customization: {
          title: 'Mesob Lunch',
          description: `Order #${o.id} (${o.dates.length} days)`
        }
      })
    });
    const data = await res.json();
    if (data.status === 'success' && data.data?.checkout_url) {
      return data.data.checkout_url;
    }
    console.error('Chapa init failed:', data);
  } catch (e) {
    console.error('Chapa init error:', e.message);
  }
  return `${PUBLIC_URL}/pay-demo?o=${o.id}&method=chapa`;
}

async function verifyChapaTransaction(txRef) {
  if (!CHAPA_SECRET_KEY) return true; // demo mode when no secret key is configured
  try {
    const res = await fetch(`https://api.chapa.co/v1/transaction/verify/${encodeURIComponent(txRef)}`, {
      headers: { Authorization: `Bearer ${CHAPA_SECRET_KEY}` }
    });
    const data = await res.json();
    return data?.status === 'success' && data?.data?.status === 'success';
  } catch (e) {
    console.error('Chapa verify error:', e.message);
    return false;
  }
}

async function checkout(o) {
  if (o.pay === 'cod') {
    o.status = 'confirmed';
    db.saveOrder(o);
    tell(o.phone, `${STEPS.confirmed} #${o.id}. Pay ETB ${o.total} on delivery.`);
    alertStaff(o);
    return {};
  }
  if (o.pay === 'chapa') {
    return { payUrl: await chapaPay(o) };
  }
  return { payUrl: await telebirrPay(o) };
}

// ---------- Reports ----------
const live = o => o.paid || o.pay === 'cod';
const perDay = o => o.total / o.dates.length;

function daily() {
  const t = today();
  const l = db.getAllOrders().filter(o => live(o) && o.dates.includes(t) && !(o.skipped || []).includes(t));
  const m = {};
  l.forEach(o => o.items.forEach(i => (m[i.n] = (m[i.n] || 0) + i.q)));

  return (
    `📊 ${t}\nDeliveries: ${l.length} · Value: ETB ${Math.round(l.reduce((a, o) => a + perDay(o), 0))}\n` +
    `No rider yet: ${l.filter(o => !o.rider).length} · Delivered: ${l.filter(o => o.sd === t && o.status === 'delivered').length}\n\n` +
    `🍳 To cook:\n` +
    (Object.entries(m).map(([n, q]) => `${q}× ${n}`).join('\n') || '—')
  );
}

function month() {
  const t = today();
  const mo = t.slice(0, 7);
  let v = 0, n = 0;
  const m = {};
  db.getAllOrders()
    .filter(live)
    .forEach(o =>
      o.dates.forEach(d => {
        if (d.startsWith(mo) && d <= t && !(o.skipped || []).includes(d)) {
          v += perDay(o);
          n++;
          o.items.forEach(i => (m[i.n] = (m[i.n] || 0) + i.q));
        }
      })
    );

  return (
    `📈 ${mo}\nDeliveries: ${n} · Revenue: ETB ${Math.round(v)}\n\nTop dishes:\n` +
    (Object.entries(m)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([k, q]) => `${q}× ${k}`)
      .join('\n') || '—')
  );
}

// ---------- Telegram Bot ----------
const ses = {};
const SLOTS = ['11:30–12:00', '12:00–12:30', '12:30–13:00', '13:00–13:30'];
const S = id => ses[id] || (ses[id] = { cart: {}, plan: 'once', slot: SLOTS[1], pay: 'tb' });
const home = () => new Keyboard().text('🍽 Menu').text('🛒 Cart').row().text('📦 My orders').resized();
const cats = () => new InlineKeyboard().text('🍛 Food', 'cat:food').text('🥤 Drinks', 'cat:drink').text('🥟 Snacks', 'cat:snack').row().text('🛒 Cart', 'cart');

const catKb = c => {
  const k = new InlineKeyboard();
  db.getMenu()
    .filter(d => (d.c || 'food') === c)
    .forEach(d => k.text(d.so ? `❌ ${d.n}` : `➕ ${d.n} · ${d.p}`, d.so ? 'noop' : 'add:' + d.id).row());
  return k.text('⬅️ Back', 'menu').text('🛒 Cart', 'cart');
};

function cartView(s) {
  const ids = Object.keys(s.cart);
  if (!ids.length) return { text: '🛒 Your cart is empty. / ቅርጫትዎ ባዶ ነው።', kb: cats() };
  const items = ids.map(id => ({ id: +id, q: s.cart[id] }));
  const n = mkDates(s.plan).length;
  const per = items.reduce((a, i) => {
    const d = db.getDish(i.id);
    return a + (d ? d.p * i.q : 0);
  }, 0);

  const text =
    `🛒 Your order\n` +
    items.map(i => `${i.q}× ${db.getDish(i.id)?.n} · ETB ${(db.getDish(i.id)?.p || 0) * i.q}`).join('\n') +
    `\n\nPer day: ETB ${per}\nDays: ${n} (starts tomorrow, Sundays skipped)\nTotal with delivery: ETB ${calc(items, n)}\n\n` +
    `🕛 ${s.slot}\n💳 ${s.pay === 'tb' ? 'telebirr' : s.pay === 'chapa' ? 'Chapa (Telebirr / CBE / Cards)' : 'Cash on delivery'}\n` +
    `📍 ${s.lat ? 'location saved ✓' : 'location needed'} · 📱 ${s.phone ? 'phone saved ✓' : 'phone needed'}`;

  const ck = (v, cur, l) => (v === cur ? '✓ ' : '') + l;
  const kb = new InlineKeyboard()
    .text(ck('once', s.plan, '1 day'), 'plan:once')
    .text(ck('week', s.plan, '1 week'), 'plan:week')
    .text(ck('month', s.plan, '1 month'), 'plan:month')
    .row();

  SLOTS.forEach((x, i) => {
    kb.text(ck(x, s.slot, x), 'slot:' + i);
    if (i % 2) kb.row();
  });

  return {
    text,
    kb: kb
      .text(ck('tb', s.pay, 'telebirr'), 'pay:tb')
      .text(ck('chapa', s.pay, 'Chapa'), 'pay:chapa')
      .text(ck('cod', s.pay, 'Cash'), 'pay:cod')
      .row()
      .text('➕ Add more', 'menu')
      .text('🗑 Clear', 'clear')
      .row()
      .text('✅ Place order', 'go')
  };
}

async function showCart(ctx, edit) {
  const v = cartView(S(ctx.chat.id));
  try {
    edit ? await ctx.editMessageText(v.text, { reply_markup: v.kb }) : await ctx.reply(v.text, { reply_markup: v.kb });
  } catch (e) {}
}

async function proceed(ctx) {
  const s = S(ctx.chat.id);
  s.go = true;
  if (!Object.keys(s.cart).length) return ctx.reply('Your cart is empty.');
  if (!s.lat) return ctx.reply('📍 Please share your delivery location. / የማድረሻ ቦታዎን ያጋሩ።', { reply_markup: new Keyboard().requestLocation('📍 Send my location').resized().oneTime() });
  if (!s.addr) {
    s.await = 'addr';
    return ctx.reply('✍️ Type your sub-city, woreda, landmark and building/floor.\nአድራሻዎን ይጻፉ (ክ/ከተማ፣ ወረዳ፣ ምልክት፣ ሕንፃ)።');
  }
  if (!s.phone) return ctx.reply('📱 Share your phone number so the rider can call you.', { reply_markup: new Keyboard().requestContact('📱 Share my phone').resized().oneTime() });

  const r = createOrder({
    items: Object.entries(s.cart).map(([id, q]) => ({ id: +id, q })),
    dates: mkDates(s.plan),
    slot: s.slot,
    addr: s.addr,
    lat: s.lat,
    lng: s.lng,
    phone: s.phone,
    customerName: [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' '),
    telegramChatId: ctx.chat.id,
    pay: s.pay
  });
  s.go = false;

  if (r.err) {
    return ctx.reply(
      '⚠️ ' +
        (r.err === 'out of area'
          ? 'Sorry, that location is outside our delivery area.'
          : r.err === 'sold out'
            ? 'A dish in your cart just sold out. Please check your cart.'
            : r.err),
      { reply_markup: home() }
    );
  }

  db.saveChat(norm(s.phone), ctx.chat.id);
  s.cart = {};

  try {
    const c = await checkout(r.o);
    await ctx.reply(`Order #${r.o.id} · ETB ${r.o.total}\n${r.o.dates.length} delivery day(s) from ${r.o.dates[0]}.`, { reply_markup: home() });
    if (c.payUrl) {
      const payLabel = r.o.pay === 'chapa' ? 'Chapa' : 'telebirr';
      await ctx.reply(`Pay with ${payLabel} to confirm your order:`, {
        reply_markup: new InlineKeyboard().url(`💚 Pay ETB ${r.o.total} (${payLabel})`, c.payUrl)
      });
    }
  } catch (e) {
    await ctx.reply('Payment could not be started. Please try again or choose cash on delivery.');
  }
}

if (bot) {
  bot.catch(e => console.error('Telegram bot error:', e.message));
  bot.command('start', async ctx => {
    await ctx.reply('👋 Welcome to Mesob Lunch! እንኳን በደህና መጡ።\nOrder fresh lunch, drinks and snacks right here, or open the full app below.', { reply_markup: home() });
    if (PUBLIC_URL.startsWith('https://')) {
      await ctx.reply('🍲 Full app / ሙሉ መተግበሪያ', {
        reply_markup: new InlineKeyboard().webApp('Open Mesob Lunch', PUBLIC_URL)
      });
    } else {
      await ctx.reply(`🍲 Web App: ${PUBLIC_URL} (Set PUBLIC_URL to https:// for in-app Telegram WebApp button)`);
    }
  });

  bot.command('menu', ctx => ctx.reply('What would you like? / ምን ይፈልጋሉ?', { reply_markup: cats() }));
  bot.hears('🍽 Menu', ctx => ctx.reply('What would you like? / ምን ይፈልጋሉ?', { reply_markup: cats() }));
  bot.command('cart', ctx => showCart(ctx));
  bot.hears('🛒 Cart', ctx => showCart(ctx));

  const mine = async ctx => {
    const l = db
      .getAllOrders()
      .filter(o => db.getChat(norm(o.phone)) === String(ctx.chat.id))
      .slice(-5);
    ctx.reply(
      l.length
        ? l
            .map(
              o =>
                `#${o.id} · ETB ${o.total} · ${o.dates.length} day(s) from ${o.dates[0]}\n` +
                (o.paid || o.pay === 'cod' ? STEPS[o.sd === today() ? o.status : 'confirmed'] : '⏳ waiting for payment')
            )
            .join('\n\n')
        : 'No orders yet.'
    );
  };

  bot.command('orders', mine);
  bot.hears('📦 My orders', mine);

  bot.callbackQuery('menu', async ctx => {
    await ctx.answerCallbackQuery();
    ctx.editMessageText('What would you like? / ምን ይፈልጋሉ?', { reply_markup: cats() }).catch(() => {});
  });
  bot.callbackQuery(/^cat:(\w+)$/, async ctx => {
    await ctx.answerCallbackQuery();
    ctx.editMessageText({ food: '🍛 Food', drink: '🥤 Drinks', snack: '🥟 Snacks' }[ctx.match[1]], { reply_markup: catKb(ctx.match[1]) }).catch(() => {});
  });
  bot.callbackQuery(/^add:(\d+)$/, ctx => {
    const s = S(ctx.chat.id);
    const id = ctx.match[1];
    const dish = db.getDish(id);
    if (!dish || dish.so) return ctx.answerCallbackQuery('Sold out');
    s.cart[id] = (s.cart[id] || 0) + 1;
    ctx.answerCallbackQuery(`Added ✓ ${dish.n} (${s.cart[id]})`);
  });
  bot.callbackQuery('noop', ctx => ctx.answerCallbackQuery('Sold out today'));
  bot.callbackQuery('cart', async ctx => {
    await ctx.answerCallbackQuery();
    showCart(ctx, true);
  });
  bot.callbackQuery('clear', async ctx => {
    S(ctx.chat.id).cart = {};
    await ctx.answerCallbackQuery('Cleared');
    showCart(ctx, true);
  });
  bot.callbackQuery(/^plan:(\w+)$/, async ctx => {
    S(ctx.chat.id).plan = ctx.match[1];
    await ctx.answerCallbackQuery();
    showCart(ctx, true);
  });
  bot.callbackQuery(/^slot:(\d)$/, async ctx => {
    S(ctx.chat.id).slot = SLOTS[+ctx.match[1]];
    await ctx.answerCallbackQuery();
    showCart(ctx, true);
  });
  bot.callbackQuery(/^pay:(\w+)$/, async ctx => {
    S(ctx.chat.id).pay = ctx.match[1];
    await ctx.answerCallbackQuery();
    showCart(ctx, true);
  });
  bot.callbackQuery('go', async ctx => {
    await ctx.answerCallbackQuery();
    proceed(ctx);
  });

  bot.on('message:location', async ctx => {
    const s = S(ctx.chat.id);
    s.lat = ctx.message.location.latitude;
    s.lng = ctx.message.location.longitude;
    s.addr = '';
    await ctx.reply('✅ Location saved', { reply_markup: home() });
    if (s.go) proceed(ctx);
  });

  bot.on('message:contact', async ctx => {
    const s = S(ctx.chat.id);
    s.phone = ctx.message.contact.phone_number;
    db.saveChat(norm(s.phone), ctx.chat.id);
    await ctx.reply('✅ Phone saved. Updates about your orders will come here.', { reply_markup: home() });
    if (s.go) proceed(ctx);
  });

  bot.command('today', ctx => String(ctx.chat.id) === String(STAFF_CHAT_ID) && ctx.reply(daily()));
  bot.command('month', ctx => String(ctx.chat.id) === String(STAFF_CHAT_ID) && ctx.reply(month()));

  bot.on('message:text', ctx => {
    const s = S(ctx.chat.id);
    if (s.await === 'addr') {
      s.addr = ctx.message.text.slice(0, 200);
      s.await = '';
      return proceed(ctx);
    }
    ctx.reply('Tap 🍽 Menu to order. / ለማዘዝ 🍽 Menu ይጫኑ።', { reply_markup: home() });
  });

  if (!process.env.VERCEL) {
    bot.start();

    let sent = '';
    setInterval(() => {
      const hm = new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
      if (hm === '20:00' && sent !== today() && STAFF_CHAT_ID) {
        sent = today();
        bot.api.sendMessage(STAFF_CHAT_ID, daily()).catch(() => {});
      }
    }, 30000);
  }
}

// ---------- Express Application ----------
const app = express();
app.use(express.json());

// Serve static frontend from public directory
app.use(express.static(path.join(__dirname, 'public')));

// Convenient shortcuts for dashboards
app.get('/admin', (_, res) => res.sendFile(path.join(__dirname, 'public/admin.html')));
app.get('/kitchen', (_, res) => res.sendFile(path.join(__dirname, 'public/kitchen.html')));
app.get('/rider', (_, res) => res.sendFile(path.join(__dirname, 'public/rider.html')));

const liveRiders = {}; // rider name -> { lat, lng, t }

// Public Endpoints
app.get('/api/health', (_, res) => res.json({ ok: true, serverTime: today(), isPastCutoff: isPastCutoff() }));
app.get('/api/menu', (_, res) => res.json({
  dishes: db.getMenu(),
  kitchen: K,
  radiusKm: RADIUS,
  cutoffHour: +ORDER_CUTOFF_HOUR,
  cutoffMinute: +ORDER_CUTOFF_MINUTE,
  isPastCutoff: isPastCutoff(),
  serverDate: today()
}));

app.post('/api/orders', async (req, res) => {
  const u = who(req);
  const b = req.body || {};
  if (u && !b.phone && u.phone) b.phone = u.phone;
  if (u && !b.customerName && u.name) b.customerName = u.name;
  if (b.phone) b.phone = norm(b.phone);
  const r = createOrder(b);
  if (r.err) return res.status(400).json({ error: r.err });
  try {
    const chk = await checkout(r.o);
    res.json({ id: r.o.id, total: r.o.total, ...chk });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/orders/:id', (req, res) => {
  const o = db.getOrder(req.params.id);
  if (!o) return res.sendStatus(404);
  const rl = liveRiders[o.rider];
  const st = o.status === 'cancelled'
    ? 'cancelled'
    : o.sd === today()
      ? o.status
      : live(o)
        ? 'confirmed'
        : 'pending';
  res.json({
    status: st,
    paid: o.paid,
    rider: rl && Date.now() - rl.t < 120000 ? { lat: rl.lat, lng: rl.lng } : null
  });
});

app.get('/api/my-orders', (req, res) => {
  const u = who(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  const all = db.getAllOrders();
  const phone = norm(u.phone || '');
  const mine = all.filter(o => norm(o.phone || '') === phone);
  mine.sort((a, b) => (b.created || 0) - (a.created || 0));
  res.json({ orders: mine });
});

app.post('/api/orders/:id/skip', (req, res) => {
  const o = db.getOrder(req.params.id);
  const d = req.body?.date;
  if (!o || !o.dates.includes(d) || d <= today()) return res.sendStatus(400);
  o.skipped = o.skipped || [];
  if (!o.skipped.includes(d)) o.skipped.push(d);
  db.saveOrder(o);
  res.json({ ok: true });
});

app.post('/api/orders/:id/confirm-received', (req, res) => {
  const u = who(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  const o = db.getOrder(req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (u.role !== 'admin' && norm(u.phone || '') !== norm(o.phone || '')) {
    return res.status(403).json({ error: 'Unauthorized to confirm this order' });
  }
  if (o.status === 'cancelled') {
    return res.status(400).json({ error: 'Cannot confirm receipt on a cancelled order.' });
  }
  if (!o.paid && o.pay !== 'cod') {
    return res.status(400).json({ error: 'Order payment has not been completed.' });
  }
  o.status = 'delivered';
  o.customerReceived = true;
  o.deliveredAt = new Date().toISOString();
  db.saveOrder(o);
  tell(o.phone, `🎉 Customer confirmed receipt for #${o.id}. Thank you for ordering Mesob Lunch!`);
  if (bot && STAFF_CHAT_ID) {
    bot.api.sendMessage(STAFF_CHAT_ID, `🍽️ Order #${o.id} marked DELIVERED by customer receipt confirmation!`).catch(() => {});
  }
  res.json({ ok: true, order: o });
});

// Customer cancels order (policy: non-refundable)
app.post('/api/orders/:id/cancel', (req, res) => {
  const u = who(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  const o = db.getOrder(req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (u.role !== 'admin' && norm(u.phone || '') !== norm(o.phone || '')) {
    return res.status(403).json({ error: 'Unauthorized to cancel this order' });
  }
  if (['cooking', 'way', 'arrived', 'delivered'].includes(o.status)) {
    return res.status(400).json({ error: 'Cannot cancel order once kitchen preparation or dispatch has started.' });
  }
  o.status = 'cancelled';
  db.saveOrder(o);
  tell(o.phone, `❌ Order #${o.id} has been cancelled. Note: Payments are non-refundable according to policy.`);
  res.json({ ok: true, order: o });
});

// Customer adds items to an existing confirmed order
app.post('/api/orders/:id/add-items', (req, res) => {
  const u = who(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  const o = db.getOrder(req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (u.role !== 'admin' && norm(u.phone || '') !== norm(o.phone || '')) {
    return res.status(403).json({ error: 'Unauthorized to modify this order' });
  }
  if (['way', 'arrived', 'delivered', 'cancelled'].includes(o.status)) {
    return res.status(400).json({ error: 'Cannot add items after food is dispatched or order is cancelled.' });
  }
  const itemsToAdd = req.body?.items || [];
  if (!itemsToAdd.length) return res.status(400).json({ error: 'No items provided' });

  for (const item of itemsToAdd) {
    const q = Math.floor(+item.q);
    if (!q || q < 1 || q > 50) continue;
    const dish = db.getDish(item.id);
    if (!dish || dish.so) continue;
    const existing = o.items.find(i => i.id === +item.id);
    if (existing) {
      existing.q = Math.min(50, existing.q + q);
    } else {
      o.items.push({ id: +item.id, n: dish.n, q });
    }
  }

  const nDays = (o.dates || []).length || 1;
  o.total = calc(o.items, nDays, o.promo, o.tip);

  db.saveOrder(o);
  tell(o.phone, `🍛 Items added to Order #${o.id}. New total: ETB ${o.total}.`);
  res.json({ ok: true, order: o });
});

// Payments
app.get('/pay-demo', (req, res) => {
  const oid = req.query.o;
  const method = req.query.method === 'chapa' ? 'Chapa' : 'telebirr';
  const o = oid ? db.getOrder(oid) : null;
  if (req.xhr || req.headers.accept?.includes('application/json')) {
    if (oid) markPaid(oid);
    return res.json({ ok: true, id: oid, status: 'confirmed' });
  }
  if (req.query.confirm === '1') {
    if (oid) markPaid(oid);
    return res.redirect('/#orders');
  }
  if (!o) return res.status(404).send('Order not found');
  const brandColor = method === 'Chapa' ? '#0ea5e9' : '#10b981';
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${method} Demo Checkout · Mesob Lunch</title>
    <style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
    .card{background:#1e293b;border:1px solid #334155;border-radius:20px;max-width:400px;width:100%;padding:28px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,.4)}
    .badge{display:inline-block;background:${brandColor}22;color:${brandColor};border:1px solid ${brandColor}66;padding:4px 12px;border-radius:99px;font-size:12px;font-weight:700;margin-bottom:12px}
    .amt{font-size:34px;font-weight:800;margin:10px 0}
    .btn{display:block;width:100%;padding:14px;border:0;border-radius:12px;font-size:15px;font-weight:700;cursor:pointer;margin-top:12px;text-decoration:none;box-sizing:border-box}
    .pay{background:${brandColor};color:#fff}.cancel{background:#334155;color:#cbd5e1}</style></head>
    <body><div class="card">
      <div class="badge">${method} Sandbox / Demo</div>
      <h2 style="margin:0 0 6px">Mesob Lunch</h2>
      <div style="color:#94a3b8;font-size:13px">Order #${o.id} · ${o.dates.length} day(s)</div>
      <div class="amt">ETB ${o.total}</div>
      <form method="POST" action="/pay-demo">
        <input type="hidden" name="o" value="${o.id}">
        <button class="btn pay" type="submit">✓ Confirm ${method} Payment</button>
      </form>
      <a class="btn cancel" href="/#orders">Cancel & Return</a>
    </div></body></html>`);
});

app.post('/pay-demo', express.urlencoded({ extended: false }), (req, res) => {
  const oid = req.query.o || req.body?.o;
  if (oid) markPaid(oid);
  if (req.xhr || req.headers.accept?.includes('application/json')) {
    return res.json({ ok: true, id: oid, status: 'confirmed' });
  }
  res.redirect('/#orders');
});

app.get('/api/chapa/callback', async (req, res) => {
  const txRef = req.query.o || req.query.trx_ref || req.query.tx_ref;
  if (txRef && (await verifyChapaTransaction(txRef))) {
    markPaid(txRef);
  }
  res.redirect('/#orders');
});

app.post('/api/chapa/webhook', async (req, res) => {
  if (CHAPA_WEBHOOK_SECRET) {
    const sig = req.get('x-chapa-signature') || req.get('chapa-signature') || '';
    const expected = crypto.createHmac('sha256', CHAPA_WEBHOOK_SECRET).update(JSON.stringify(req.body || {})).digest('hex');
    if (sig !== expected) return res.sendStatus(401);
  }
  const txRef = req.body?.tx_ref || req.body?.trx_ref;
  if (txRef && req.body?.status === 'success' && (await verifyChapaTransaction(txRef))) {
    markPaid(txRef);
  }
  res.json({ ok: true });
});

app.post('/api/telebirr/notify', (req, res) => {
  const b = req.body || {};
  const oid = b.merch_order_id || b.out_trade_no;
  const okStatus = b.trade_status === 'Completed' || b.trade_status === 'TRADE_SUCCESS';
  if (TELEBIRR_MODE !== 'demo' && oid && okStatus) {
    markPaid(oid);
  }
  res.json({ code: 0, msg: 'success' });
});

// ---------- Staff Authentication & Roles ----------
let RIDERS = {};
try {
  RIDERS = JSON.parse(process.env.RIDERS || '{}');
} catch (e) {
  RIDERS = {};
}

const CAN = {
  admin: Object.keys(STEPS),
  kitchen: ['confirmed', 'cooking', 'way'],
  rider: ['way', 'arrived', 'delivered']
};

const who = req => {
  // 1. Session token from Authorization header or x-auth-token
  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : req.get('x-auth-token');
  if (token) {
    const user = db.getSession(token);
    if (user) return { role: user.role, name: user.name, id: user.id, username: user.username, phone: user.phone };
  }

  // 2. Legacy secret key fallback for CLI / curl backward compatibility
  const k = req.get('x-admin-key');
  if (k) {
    if (k === ADMIN_KEY) return { role: 'admin', name: 'System Admin' };
    if (k === process.env.KITCHEN_KEY) return { role: 'kitchen', name: 'Kitchen Staff' };
    const r = Object.entries(RIDERS).find(([, v]) => v === k);
    if (r) return { role: 'rider', name: r[0] };
  }
  return null;
};

const auth = (...roles) => (req, res, next) => {
  const u = who(req);
  if (!u || !roles.includes(u.role)) return res.sendStatus(401);
  req.u = u;
  next();
};

// Auth Endpoints
app.post('/api/auth/register', (req, res) => {
  const { username, phone, name, password } = req.body || {};
  if (!username || !phone || !password || !name) {
    return res.status(400).json({ error: 'All fields (username, phone, name, password) are required.' });
  }
  if (!/^(\+251|0)?[79]\d{8}$/.test(String(phone).replace(/\s/g, ''))) {
    return res.status(400).json({ error: 'Please enter a valid Ethiopian phone number (09... or 07...).' });
  }
  const cleanPhone = norm(phone);
  if (db.getUserByUsernameOrPhone(username) || db.getUserByUsernameOrPhone(cleanPhone)) {
    return res.status(400).json({ error: 'Username or phone number is already registered.' });
  }
  try {
    const user = db.createUser({ username, phone: cleanPhone, name, password, role: 'customer' });
    const token = db.createSession(user.id);
    res.json({ token, user: { id: user.id, username: user.username, phone: user.phone, name: user.name, role: user.role } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { identifier, username, password } = req.body || {};
  const key = identifier || username;
  if (!key || !password) {
    return res.status(400).json({ error: 'Username/phone and password are required.' });
  }
  const user = db.getUserByUsernameOrPhone(key) || db.getUserByUsernameOrPhone(norm(key));
  if (!user || !verifyPassword(password, user.password)) {
    return res.status(401).json({ error: 'Invalid credentials. Please check your username/phone and password.' });
  }
  const token = db.createSession(user.id);
  res.json({ token, user: { id: user.id, username: user.username, phone: user.phone, name: user.name, role: user.role } });
});

app.get('/api/auth/me', (req, res) => {
  const u = who(req);
  if (!u) return res.status(401).json({ error: 'Not signed in' });
  res.json({ user: u });
});

app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : req.get('x-auth-token');
  if (token) db.deleteSession(token);
  res.json({ ok: true });
});

// Admin User & Team Management
app.get('/api/admin/users', auth('admin'), (req, res) => {
  res.json({ users: db.getAllUsers() });
});

app.patch('/api/admin/users/:id/role', auth('admin'), (req, res) => {
  if (req.u.id && Number(req.params.id) === req.u.id) {
    return res.status(400).json({ error: 'Cannot change your own administrator role.' });
  }
  const { role } = req.body || {};
  const validRoles = ['customer', 'kitchen', 'rider', 'admin'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Role must be customer, kitchen, rider, or admin.' });
  }
  const updated = db.updateUserRole(req.params.id, role);
  if (!updated) return res.status(404).json({ error: 'User not found' });
  res.json({ user: updated });
});

app.delete('/api/admin/users/:id', auth('admin'), (req, res) => {
  if (req.u.id && Number(req.params.id) === req.u.id) {
    return res.status(400).json({ error: 'Cannot delete your own administrator account.' });
  }
  db.deleteUser(req.params.id);
  res.json({ ok: true });
});

// Admin Menu Management
app.post('/api/admin/menu', auth('admin'), (req, res) => {
  const b = req.body || {};
  if (!b.n || !(+b.p > 0)) return res.sendStatus(400);
  const dish = db.addDish({
    n: String(b.n).slice(0, 60),
    a: String(b.a || b.n).slice(0, 60),
    p: +b.p,
    f: b.f ? 1 : 0,
    e: b.e || '🍽️',
    c: ['food', 'drink', 'snack'].includes(b.c) ? b.c : 'food',
    d: String(b.d || ''),
    img: String(b.img || '').slice(0, 500)
  });
  res.json(dish);
});

app.patch('/api/admin/menu/:id', auth('admin'), (req, res) => {
  const updated = db.updateDish(req.params.id, req.body || {});
  if (!updated) return res.sendStatus(404);
  res.json(updated);
});

app.delete('/api/admin/menu/:id', auth('admin'), (req, res) => {
  db.deleteDish(req.params.id);
  res.sendStatus(204);
});

// Staff Orders
app.get('/api/staff/orders', auth('admin', 'kitchen', 'rider'), (req, res) => {
  let l = db.getAllOrders();
  if (req.u.role === 'rider') {
    l = l.filter(o => live(o) && (o.rider === req.u.name || (!o.rider && o.dates.includes(today()))));
  }
  const dbRiders = db.getAllUsers().filter(u => u.role === 'rider');
  const riderNameSet = new Set([...Object.keys(RIDERS), ...dbRiders.map(r => r.name)]);
  const riders = Array.from(riderNameSet).map(n => ({
    name: n,
    live: liveRiders[n] && Date.now() - liveRiders[n].t < 120000 ? liveRiders[n] : null
  }));
  res.json({
    orders: l,
    me: req.u,
    riders,
    menu: db.getMenu(),
    soldOut: db.getMenu().filter(d => d.so).map(d => d.id)
  });
});

app.patch('/api/staff/orders/:id', auth('admin', 'kitchen', 'rider'), (req, res) => {
  const o = db.getOrder(req.params.id);
  const { status, rider, claim } = req.body || {};
  if (!o) return res.sendStatus(404);
  if (o.status === 'cancelled' && req.u.role !== 'admin') {
    return res.status(400).json({ error: 'Cannot update a cancelled order.' });
  }

  const dbRiders = db.getAllUsers().filter(u => u.role === 'rider');
  const riderNameSet = new Set([...Object.keys(RIDERS), ...dbRiders.map(r => r.name)]);

  if (rider !== undefined) {
    if (req.u.role !== 'admin' || (rider && !riderNameSet.has(rider))) return res.sendStatus(403);
    o.rider = rider || undefined;
  }
  if (claim && req.u.role === 'rider' && !o.rider) {
    o.rider = req.u.name;
  }
  if (status) {
    if (!STEPS[status] || !CAN[req.u.role].includes(status)) return res.sendStatus(403);
    if (req.u.role === 'rider' && o.rider !== req.u.name) return res.sendStatus(403);
    o.status = status;
    o.sd = today();
    tell(o.phone, `${STEPS[status]} · #${o.id}`);
  }

  db.saveOrder(o);
  res.json(o);
});

// Integration Status (Admin)
app.get('/api/integrations/status', auth('admin'), (req, res) => {
  res.json({
    telegram: {
      configured: Boolean(BOT_TOKEN),
      staffChatConfigured: Boolean(STAFF_CHAT_ID),
      webAppHttpsReady: PUBLIC_URL.startsWith('https://')
    },
    telebirr: {
      mode: TELEBIRR_MODE === 'live' && TELEBIRR_APP_ID && TELEBIRR_APP_KEY ? 'live' : 'demo',
      configured: Boolean(TELEBIRR_APP_ID && TELEBIRR_APP_KEY)
    },
    chapa: {
      mode: CHAPA_SECRET_KEY ? 'live' : 'demo',
      configured: Boolean(CHAPA_SECRET_KEY),
      webhookSecretConfigured: Boolean(CHAPA_WEBHOOK_SECRET)
    }
  });
});

// Rider Location
app.post('/api/rider/location', auth('rider'), (req, res) => {
  const { lat, lng } = req.body || {};
  if (!isFinite(lat) || !isFinite(lng)) return res.sendStatus(400);
  liveRiders[req.u.name] = { lat: +lat, lng: +lng, t: Date.now() };
  res.json({ ok: true });
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`🍲 Mesob Lunch server running on port ${PORT}`);
    console.log(`📱 App URL: ${PUBLIC_URL}`);
    console.log(`⚙️ Dashboards: ${PUBLIC_URL}/admin | ${PUBLIC_URL}/kitchen | ${PUBLIC_URL}/rider`);
  });
}

export default app;
