/*
 * Шинэ жилийн гэр бүлийн тэмцээн — төлбөр ба кодын сервер (Cloudflare Worker)
 *
 * Хийдэг ажил:
 *   POST /api/order            QPay нэхэмжлэх үүсгэж QR буцаана
 *   GET  /api/order/:id        Төлбөр орсон эсэхийг шалгаж, орсон бол 6 оронтой код олгоно
 *   POST /api/qpay/callback    QPay төлбөр орсныг мэдэгдэх хаяг
 *   POST /api/activate         Зурагт дээр оруулсан кодыг шалгана (нэг код 3 төхөөрөмж)
 *   POST /api/pair/new         Зурагт QR-т зориулж холболтын түр дугаар авна
 *   GET  /api/pair/:id         Зурагт утсаар холбогдсон эсэхийг асууна
 *   POST /api/pair/:id/claim   Утас кодоо илгээж зурагтыг нээнэ
 *   POST /api/admin/code       Гараар код үүсгэх (Messenger-ээр зарахад)
 *   GET  /api/admin/orders     Сүүлийн захиалгууд
 *   POST /api/test/pay/:id     Зөвхөн MODE=mock үед: төлбөр орсон мэт болгох
 *
 * Тохиргоо (Cloudflare → Worker → Settings → Variables):
 *   MODE            mock | sandbox | live
 *   PRICE           үнэ төгрөгөөр, жишээ нь 9900
 *   ALLOWED_ORIGIN  тоглоомын хаяг, жишээ нь https://richsuzy89-debug.github.io
 *   ADMIN_KEY       (нууц) админ товчлуур
 *   CALLBACK_SECRET (нууц) QPay callback хаягт нэмэх санамсаргүй үг
 *   QPAY_USERNAME   (нууц) QPay-ээс өгсөн client/username
 *   QPAY_PASSWORD   (нууц) QPay-ээс өгсөн нууц үг
 *   QPAY_INVOICE_CODE QPay-ээс өгсөн invoice_code
 *   KV binding нэр: DB
 */

const DEVICE_LIMIT = 3;
const PAIR_TTL = 900; // зурагтын QR 15 минут хүчинтэй
const QPAY_URL = { sandbox: 'https://merchant-sandbox.qpay.mn', live: 'https://merchant.qpay.mn' };

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim());
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0]),
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Admin-Key',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(req, env);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e && e.stack || e);
      return json({ error: e.expose ? e.message : 'Серверийн алдаа. Дахин оролдоно уу.' }, status, cors);
    }
  },
};

async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const mode = env.MODE || 'mock';

  if (m === 'GET' && (p === '' || p === '/api')) return json({ ok: true, mode, price: price(env) });

  if (m === 'POST' && p === '/api/order') return createOrder(req, env, url);

  let r;
  if (m === 'GET' && (r = p.match(/^\/api\/order\/([A-Za-z0-9-]{8,40})$/))) {
    const order = await getOrder(env, r[1]);
    if (!order) throw err(404, 'Захиалга олдсонгүй');
    await refreshPayment(env, order);
    return json(publicOrder(order));
  }

  if ((m === 'POST' || m === 'GET') && p === '/api/qpay/callback') {
    if (!env.CALLBACK_SECRET || url.searchParams.get('t') !== env.CALLBACK_SECRET) throw err(403, 'forbidden');
    const order = await getOrder(env, url.searchParams.get('order') || '');
    if (order) await refreshPayment(env, order, true);
    return new Response('SUCCESS', { status: 200 });
  }

  if (m === 'POST' && p === '/api/activate') return activate(req, env);

  if (m === 'POST' && p === '/api/pair/new') {
    const body = await readJson(req);
    const device = String(body.device || '').slice(0, 64);
    if (device.length < 8) throw err(400, 'device шаардлагатай');
    await rateLimit(env, req, 'pairnew', 60);
    const id = randomPair();
    await env.DB.put('pair:' + id, JSON.stringify({ device, status: 'WAIT' }), { expirationTtl: PAIR_TTL });
    return json({ id, ttl: PAIR_TTL }, 201);
  }

  if (m === 'GET' && (r = p.match(/^\/api\/pair\/([A-Z0-9]{8})$/))) {
    const pair = await env.DB.get('pair:' + r[1], 'json');
    if (!pair) throw err(404, 'Хугацаа дууссан');
    if (pair.status !== 'OK') return json({ status: 'WAIT' });
    await env.DB.delete('pair:' + r[1]);
    return json({ status: 'OK', code: pair.code });
  }

  if (m === 'POST' && (r = p.match(/^\/api\/pair\/([A-Z0-9]{8})\/claim$/))) {
    const pair = await env.DB.get('pair:' + r[1], 'json');
    if (!pair) throw err(404, 'Зурагт дээрх QR-ийн хугацаа дууссан. Зурагтаа дахин ачаалаад шинэ QR уншуулна уу.');
    const body = await readJson(req);
    const code = String(body.code || '').replace(/\D/g, '');
    await rateLimit(env, req, 'act', 30);
    const res = await activateDevice(env, code, pair.device);
    await env.DB.put('pair:' + r[1], JSON.stringify({ ...pair, status: 'OK', code }), { expirationTtl: PAIR_TTL });
    return json(res);
  }

  if (m === 'POST' && (r = p.match(/^\/api\/test\/pay\/([A-Za-z0-9-]{8,40})$/))) {
    if (mode !== 'mock') throw err(403, 'Зөвхөн туршилтын горимд');
    const order = await getOrder(env, r[1]);
    if (!order) throw err(404, 'Захиалга олдсонгүй');
    order.mockPaid = true;
    await putOrder(env, order);
    await refreshPayment(env, order, true);
    return json(publicOrder(order));
  }

  if (p.startsWith('/api/admin/')) {
    if (!env.ADMIN_KEY || !safeEq(req.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) throw err(401, 'Админ түлхүүр буруу');
    if (m === 'POST' && p === '/api/admin/code') {
      const body = await readJson(req);
      const code = await issueCode(env, { source: 'manual', note: String(body.note || '').slice(0, 120) });
      return json({ code });
    }
    if (m === 'GET' && p === '/api/admin/orders') {
      const list = await env.DB.list({ prefix: 'order:', limit: 1000 });
      const rows = await Promise.all(list.keys.map(k => env.DB.get(k.name, 'json')));
      rows.sort((a, b) => (b.created || '').localeCompare(a.created || ''));
      return json(rows.slice(0, 200).map(o => ({ id: o.id, created: o.created, amount: o.amount, status: o.status, code: o.code || null, phone: o.phone || null })));
    }
    if (m === 'GET' && (r = p.match(/^\/api\/admin\/code\/(\d{6})$/))) {
      const c = await env.DB.get('code:' + r[1], 'json');
      if (!c) throw err(404, 'Код олдсонгүй');
      return json(c);
    }
  }

  throw err(404, 'Олдсонгүй');
}

/* ---------- Захиалга ---------- */

async function createOrder(req, env, url) {
  const body = await readJson(req);
  const phone = String(body.phone || '').replace(/\D/g, '').slice(0, 8);
  await rateLimit(env, req, 'order', 20);
  const id = randomId();
  const order = {
    id, created: new Date().toISOString(), amount: price(env),
    status: 'PENDING', phone: phone || null, mode: env.MODE || 'mock',
  };
  if (order.mode === 'mock') {
    order.qr_text = 'TEST-' + id;
    order.urls = [];
  } else {
    const cb = new URL('/api/qpay/callback', url.origin);
    cb.searchParams.set('order', id);
    cb.searchParams.set('t', env.CALLBACK_SECRET || '');
    const inv = await qpay(env, '/v2/invoice', {
      invoice_code: env.QPAY_INVOICE_CODE,
      sender_invoice_no: id,
      invoice_receiver_code: 'terminal',
      invoice_description: 'Гэр бүлийн тэмцээн тоглоом',
      amount: order.amount,
      callback_url: cb.toString(),
    });
    order.invoice_id = inv.invoice_id;
    order.qr_text = inv.qr_text;
    order.qr_image = inv.qr_image;
    order.short_url = inv.qPay_shortUrl || null;
    order.urls = (inv.urls || []).map(u => ({ name: u.name, description: u.description, logo: u.logo, link: u.link }));
  }
  await putOrder(env, order);
  return json(publicOrder(order), 201);
}

async function refreshPayment(env, order, force = false) {
  if (order.status === 'PAID') return order;
  // QPay-г хэт олон удаа асуухгүй: 3 секундэд нэг
  const now = Date.now();
  if (!force && order.checkedAt && now - order.checkedAt < 3000) return order;
  order.checkedAt = now;
  let paid = false;
  if (order.mode === 'mock') {
    paid = !!order.mockPaid;
  } else if (order.invoice_id) {
    const res = await qpay(env, '/v2/payment/check', {
      object_type: 'INVOICE', object_id: order.invoice_id, offset: { page_number: 1, page_limit: 100 },
    });
    const sum = (res.rows || []).filter(r => r.payment_status === 'PAID').reduce((s, r) => s + Number(r.payment_amount || 0), 0);
    paid = sum >= order.amount || Number(res.paid_amount || 0) >= order.amount;
  }
  if (paid) {
    order.status = 'PAID';
    order.paidAt = new Date().toISOString();
    if (!order.code) order.code = await issueCode(env, { source: 'qpay', order: order.id });
  }
  await putOrder(env, order);
  return order;
}

function publicOrder(o) {
  return {
    id: o.id, status: o.status, amount: o.amount, mode: o.mode,
    qr_text: o.qr_text, qr_image: o.qr_image || null, short_url: o.short_url || null,
    urls: o.urls || [], code: o.status === 'PAID' ? o.code : null,
  };
}

const getOrder = (env, id) => env.DB.get('order:' + id, 'json');
// Захиалгыг 1 жил хадгална
const putOrder = (env, o) => env.DB.put('order:' + o.id, JSON.stringify(o), { expirationTtl: 3600 * 24 * 365 });

/* ---------- Код ---------- */

async function issueCode(env, meta) {
  for (let i = 0; i < 20; i++) {
    const code = String(randInt(1000000)).padStart(6, '0');
    if (await env.DB.get('code:' + code)) continue;
    await env.DB.put('code:' + code, JSON.stringify({ code, created: new Date().toISOString(), devices: [], ...meta }));
    return code;
  }
  throw err(500, 'Код үүсгэж чадсангүй');
}

async function activate(req, env) {
  const body = await readJson(req);
  const code = String(body.code || '').replace(/\D/g, '');
  const device = String(body.device || '').slice(0, 64);
  await rateLimit(env, req, 'act', 30);
  return json(await activateDevice(env, code, device));
}

async function activateDevice(env, code, device) {
  if (code.length !== 6 || device.length < 8) throw err(400, '6 оронтой код оруулна уу');
  const rec = await env.DB.get('code:' + code, 'json');
  if (!rec || rec.disabled) throw err(404, 'Код буруу байна');
  if (!rec.devices.includes(device)) {
    if (rec.devices.length >= DEVICE_LIMIT) throw err(409, `Энэ код ${DEVICE_LIMIT} төхөөрөмж дээр аль хэдийн идэвхжсэн байна`);
    rec.devices.push(device);
    rec.lastUsed = new Date().toISOString();
    await env.DB.put('code:' + code, JSON.stringify(rec));
  }
  return { ok: true, devices: rec.devices.length, limit: DEVICE_LIMIT };
}

/* ---------- QPay ---------- */

async function qpayToken(env) {
  const cached = await env.DB.get('qpay:token', 'json');
  if (cached && cached.exp > Date.now() + 60000) return cached.access_token;
  const base = QPAY_URL[env.MODE];
  if (!base) throw err(500, 'MODE буруу');
  const r = await fetch(base + '/v2/auth/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${env.QPAY_USERNAME}:${env.QPAY_PASSWORD}`), 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!r.ok) { console.error('qpay auth', r.status, await r.text()); throw err(502, 'QPay-д холбогдож чадсангүй', true); }
  const t = await r.json();
  // expires_in нь QPay дээр unix секунд эсвэл хугацааны урт байж болно
  let exp = Number(t.expires_in) || 0;
  exp = exp > 1e9 ? exp * 1000 : Date.now() + (exp || 3000) * 1000;
  await env.DB.put('qpay:token', JSON.stringify({ access_token: t.access_token, exp }), { expirationTtl: 3600 * 24 });
  return t.access_token;
}

async function qpay(env, path, body, retry = true) {
  const token = await qpayToken(env);
  const r = await fetch(QPAY_URL[env.MODE] + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.status === 401 && retry) { await env.DB.delete('qpay:token'); return qpay(env, path, body, false); }
  if (!r.ok) { console.error('qpay', path, r.status, await r.text()); throw err(502, 'QPay алдаа өглөө. Дахин оролдоно уу.', true); }
  return r.json();
}

/* ---------- Туслах ---------- */

function price(env) { return Math.max(100, parseInt(env.PRICE || '9900', 10) || 9900); }

async function rateLimit(env, req, kind, max) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const key = `rl:${kind}:${ip}:${Math.floor(Date.now() / 600000)}`; // 10 минутын цонх
  const n = parseInt(await env.DB.get(key) || '0', 10);
  if (n >= max) throw err(429, 'Хэт олон оролдлого. 10 минутын дараа дахин оролдоно уу.');
  await env.DB.put(key, String(n + 1), { expirationTtl: 1200 });
}

function randInt(n) {
  const a = new Uint32Array(1);
  const lim = Math.floor(0x100000000 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= lim);
  return a[0] % n;
}
function randomId() {
  const b = new Uint8Array(12); crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
function randomPair() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i = 0; i < 8; i++) s += A[randInt(A.length)];
  return s;
}
function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function readJson(req) { try { return await req.json(); } catch { return {}; } }
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}
function err(status, message, expose = status < 500) { const e = new Error(message); e.status = status; e.expose = expose; return e; }
