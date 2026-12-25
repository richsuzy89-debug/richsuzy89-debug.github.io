/*
 * «Түрүүлж дар» тоглоомын сервер (Cloudflare Worker + Durable Object)
 *
 * Зурагт, утаснууд нэг «өрөө»-нд WebSocket-ээр холбогдоно.
 *   GET  /room/:code/ws?role=tv&key=…            зурагт (эхний холболтын key өрөөг эзэмшинэ)
 *   GET  /room/:code/ws?role=phone&team=0|1&id=… багийн утас
 *   POST /room/:code/speech?id=…                 хариулах эрхтэй утасны бичлэг (WAV) → текст
 *
 *   POST /hit/:step                              нэргүй тоолуур: сайтын нэг алхамд хүрсэн төхөөрөмж +1
 *   GET  /stats                                  өдөр бүрийн тоо
 *
 * Хэн түрүүлж дарсныг зөвхөн энэ сервер шийднэ. Асуулт, зөв хариулт, оноог зурагт мэднэ:
 * зөв хариулт утас руу хэзээ ч очихгүй. Дууны бичлэгийг хадгалахгүй.
 */

const MODEL = '@cf/openai/whisper-large-v3-turbo';
const MAX_AUDIO = 400 * 1024; // 16 кГц моно WAV ≈ 12 секунд
const MAX_TRIES = 4;          // нэг эрх дээр яриа таних дээд тоо
const ROOM_TTL = 12 * 3600 * 1000;
const STEPS = ['buy', 'buy_fb', 'copy', 'check', 'paid', 'game', 'game_tv', 'menu', 'try', 'try_end', 'lock', 'to_buy'];
const STATE_KEYS = ['phase', 'n', 'teams', 'locked', 'opts', 'mode', 'note', 'scores'];

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const ok = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': ok ? origin : 'null',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/') return Response.json({ ok: true, service: 'buzzer' });
    const h = url.pathname.match(/^\/hit\/([a-z_]{1,12})$/);
    if (url.pathname === '/stats' || (h && req.method === 'POST' && STEPS.includes(h[1]))) {
      if (h && !ok) return Response.json({ error: 'forbidden' }, { status: 403, headers: cors });
      const r = await env.ROOMS.get(env.ROOMS.idFromName('stats')).fetch(req);
      return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
    }
    const m = url.pathname.match(/^\/room\/([A-HJ-NP-Z2-9]{6})\/(ws|speech)$/);
    if (!m) return Response.json({ error: 'not found' }, { status: 404, headers: cors });
    if (!ok) return Response.json({ error: 'forbidden' }, { status: 403, headers: cors });
    const res = await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
    if (m[2] === 'ws') return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => { this.s = (await ctx.storage.get('s')) || null; });
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/stats') return Response.json(Object.fromEntries(await this.ctx.storage.list({ prefix: 'd:' })));
    if (url.pathname.startsWith('/hit/')) return this.hit(url.pathname.slice(5));
    return url.pathname.endsWith('/speech') ? this.speech(req, url) : this.connect(req, url);
  }

  // Өдрийг Улаанбаатарын цагаар (UTC+8) тооцно
  async hit(step) {
    const day = 'd:' + new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const c = (await this.ctx.storage.get(day)) || {};
    c[step] = (c[step] || 0) + 1;
    await this.ctx.storage.put(day, c);
    return Response.json({ ok: true });
  }

  connect(req, url) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('websocket', { status: 426 });
    const q = url.searchParams, role = q.get('role') === 'tv' ? 'tv' : 'phone';
    const [client, ws] = Object.values(new WebSocketPair());
    const refuse = t => { ws.accept(); ws.send(JSON.stringify({ t })); ws.close(4000, t); return new Response(null, { status: 101, webSocket: client }); };

    if (role === 'tv') {
      const key = (q.get('key') || '').slice(0, 64);
      if (key.length < 16) return refuse('denied');
      if (!this.s) {
        this.s = { key, phase: 'lobby', n: 0, teams: ['', ''], locked: [], opts: [], mode: 'talk', note: '', scores: [0, 0], win: null, tries: 0 };
        this.save();
        this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
      } else if (this.s.key !== key) return refuse('denied');
      this.ctx.getWebSockets('tv').forEach(w => close(w));
      this.ctx.acceptWebSocket(ws, ['tv']);
      ws.serializeAttachment({ role });
      ws.send(JSON.stringify({ t: 'hello', state: this.view(), phones: this.phones() }));
    } else {
      const id = (q.get('id') || '').slice(0, 40), team = q.get('team') === '1' ? 1 : 0;
      if (!this.s) return refuse('gone');
      if (id.length < 8) return refuse('denied');
      const others = this.ctx.getWebSockets('phone');
      others.filter(w => w.deserializeAttachment().id === id).forEach(w => close(w));
      if (others.length >= 20) return refuse('full');
      this.ctx.acceptWebSocket(ws, ['phone']);
      ws.serializeAttachment({ role, team, id, ready: q.get('ready') === '1' });
      ws.send(JSON.stringify(this.view()));
      this.toTV({ t: 'phones', phones: this.phones() });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 4000 || !this.s) return;
    let d; try { d = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment(), s = this.s;
    if (a.gone) return;
    if (a.role === 'tv') {
      if (d.t !== 'set' || !d.s) return;
      for (const k of STATE_KEYS) if (k in d.s) s[k] = d.s[k];
      if (s.phase !== 'answer') { s.win = null; s.tries = 0; }
      this.save();
      this.toPhones();
      return;
    }
    // Микрофоноо зөвшөөрч «Бэлэн!» дарсан утсыг л холбогдсонд тооцно
    if (d.t === 'ready') { ws.serializeAttachment({ ...a, ready: true }); this.toTV({ t: 'phones', phones: this.phones() }); return; }
    if (d.n !== s.n) return;
    // Мессежүүд энд нэг нэгээр орж ирдэг тул эхний даралт л «open» төлөвийг олж авна
    if (d.t === 'buzz' && s.phase === 'open' && !s.locked.includes(a.team)) {
      s.phase = 'answer'; s.mode = 'talk'; s.note = ''; s.tries = 0;
      s.win = { team: a.team, id: a.id };
      this.save();
      this.toPhones();
      this.toTV({ t: 'won', n: s.n, team: a.team });
    } else if (d.t === 'pick' && this.isWinner(a.id) && Number.isInteger(d.i) && d.i >= 0 && d.i < s.opts.length) {
      this.toTV({ t: 'pick', n: s.n, i: d.i });
    }
  }

  webSocketClose(ws) { this.left(ws); }
  webSocketError(ws) { this.left(ws); }
  left(ws) {
    const a = ws.deserializeAttachment();
    close(ws);
    if (a.role === 'phone') this.toTV({ t: 'phones', phones: this.phones() });
  }

  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
    this.s = null;
    await this.ctx.storage.deleteAll();
  }

  async speech(req, url) {
    const s = this.s, id = url.searchParams.get('id') || '';
    if (req.method !== 'POST') return Response.json({ error: 'method' }, { status: 405 });
    if (!s || !this.isWinner(id)) return Response.json({ error: 'not your turn' }, { status: 409 });
    if (s.tries >= MAX_TRIES) return Response.json({ error: 'too many' }, { status: 429 });
    if (Number(req.headers.get('Content-Length') || 0) > MAX_AUDIO) return Response.json({ error: 'too big' }, { status: 413 });
    s.tries++;
    this.save();
    const n = s.n;
    this.toTV({ t: 'busy', n });
    let text = '', failed = false;
    try {
      const buf = new Uint8Array(await req.arrayBuffer());
      if (buf.length > MAX_AUDIO) return Response.json({ error: 'too big' }, { status: 413 });
      // Сонголтуудыг сануулж өгвөл нэр, монгол үгийг илүү сайн танина
      const r = await this.env.AI.run(MODEL, { audio: base64(buf), language: 'mn', initial_prompt: s.opts.join(', '), condition_on_previous_text: false });
      text = String((r && r.text) || '').trim().slice(0, 300);
    } catch (e) { failed = true; console.error('stt', (e && e.stack) || e); }
    if (this.s && this.s.n === n && this.isWinner(id)) this.toTV({ t: 'heard', n, text, failed });
    return Response.json({ ok: !failed, text });
  }

  isWinner(id) { return !!this.s && this.s.phase === 'answer' && !!this.s.win && this.s.win.id === id; }
  view() { const { key, tries, ...v } = this.s; return { t: 'state', ...v }; }
  save() { this.ctx.storage.put('s', this.s); }
  live(tag) { return this.ctx.getWebSockets(tag).filter(w => !w.deserializeAttachment().gone); }
  phones() { const c = [0, 0]; this.live('phone').map(w => w.deserializeAttachment()).filter(a => a.ready).forEach(a => c[a.team]++); return c; }
  toTV(o) { send(this.live('tv'), o); }
  toPhones() { send(this.live('phone'), this.view()); }
}

function send(list, o) { const m = JSON.stringify(o); for (const w of list) try { w.send(m); } catch {} }
// Хаагдаж байгаа холболтыг тоололт, илгээлтээс шууд хасна
function close(w) { try { w.serializeAttachment({ ...w.deserializeAttachment(), gone: true }); w.close(1000, 'bye'); } catch {} }
function base64(b) { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); }
