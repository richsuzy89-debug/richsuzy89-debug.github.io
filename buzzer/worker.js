/*
 * Утасны удирдлага ба «Түрүүлж дар» тоглоомын сервер (Cloudflare Worker + Durable Object)
 *
 * Зурагт, утаснууд нэг «өрөө»-нд WebSocket-ээр холбогдоно.
 *   GET  /room/:code/ws?role=tv&key=…            зурагт (эхний холболтын key өрөөг эзэмшинэ)
 *   GET  /room/:code/ws?role=phone&team=0|1&id=… багийн утас (зөвхөн «Түрүүлж дар»)
 *   GET  /room/:code/ws?role=phone&v=2&id=…      бүх тоглоомыг удирддаг утас: зурагтын илгээсэн дэлгэцийг
 *                                                үзүүлж, даралтыг зурагт руу дамжуулна. Дүрмийг зурагт мэднэ.
 *
 *   POST /hit/:step                              нэргүй тоолуур: сайтын нэг алхамд хүрсэн төхөөрөмж +1
 *   GET  /stats                                  өдөр бүрийн тоо
 *
 * Хэн түрүүлж дарсныг зөвхөн энэ сервер шийднэ. Асуулт, зөв хариулт, оноог зурагт мэднэ:
 * зөв хариулт утас руу хэзээ ч очихгүй.
 */

const ROOM_TTL = 12 * 3600 * 1000;
const STEPS = ['buy', 'buy_fb', 'copy', 'check', 'paid', 'game', 'game_tv', 'menu', 'try', 'try_end', 'lock', 'to_buy'];
const VERSION = 2;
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
    const m = url.pathname.match(/^\/room\/([A-HJ-NP-Z2-9]{6})\/ws$/);
    if (!m) return Response.json({ error: 'not found' }, { status: 404, headers: cors });
    if (!ok) return Response.json({ error: 'forbidden' }, { status: 403, headers: cors });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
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
    return this.connect(req, url);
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
        this.s = { key, phase: 'lobby', n: 0, teams: ['', ''], locked: [], opts: [], mode: 'tap', note: '', scores: [0, 0], win: null };
        this.save();
        this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
      } else if (this.s.key !== key) return refuse('denied');
      this.ctx.getWebSockets('tv').forEach(w => close(w));
      this.ctx.acceptWebSocket(ws, ['tv']);
      ws.serializeAttachment({ role });
      ws.send(JSON.stringify({ t: 'hello', v: VERSION, state: this.view(), phones: this.phones(), people: this.people() }));
      this.toPads({ t: 'tv', up: true });
    } else {
      const id = (q.get('id') || '').slice(0, 40), v = q.get('v') === '2' ? 2 : 1;
      const team = v === 2 ? teamOf(q.get('team')) : q.get('team') === '1' ? 1 : 0;
      if (!this.s) return refuse('gone');
      if (id.length < 8) return refuse('denied');
      const others = this.ctx.getWebSockets('phone');
      // v2 утсанд «өөр цонхонд нээгдсэн» гэж хэлнэ, эс бөгөөс хоёр цонх ээлжлэн бие биеэ салгана
      others.filter(w => w.deserializeAttachment().id === id).forEach(w => { if (w.deserializeAttachment().v === 2) send([w], { t: 'moved' }); close(w); });
      if (others.length >= 20) return refuse('full');
      this.ctx.acceptWebSocket(ws, ['phone']);
      ws.serializeAttachment({ role, v, team, id, ready: q.get('ready') === '1', ...(v === 2 ? who(q.get('name'), q.get('lv'), q.get('kid') === '1') : {}) });
      ws.send(JSON.stringify(this.view()));
      if (v === 2 && !this.live('tv').length) send([ws], { t: 'tv', up: false });
      this.changed();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || !this.s) return;
    const a = ws.deserializeAttachment(), s = this.s;
    if (a.gone || raw.length > (a.role === 'tv' ? 64000 : 4000)) return;
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (a.role === 'tv') {
      if (d.t === 'pads' && Array.isArray(d.m)) return this.pads(d.m);
      if (d.t === 'team' && Array.isArray(d.m)) return this.assign(d.m);
      if (d.t !== 'set' || !d.s) return;
      for (const k of STATE_KEYS) if (k in d.s) s[k] = d.s[k];
      if (s.phase !== 'answer') s.win = null;
      this.save();
      this.toPhones();
      return;
    }
    // «Бэлэн!» болсон утсыг л холбогдсонд тооцно
    if (d.t === 'ready') { ws.serializeAttachment({ ...a, ready: d.v !== false }); this.changed(); return; }
    if (a.v === 2 && d.t === 'me') { ws.serializeAttachment({ ...a, ...who(d.name, d.lv, d.kid === true), team: teamOf(d.team) }); this.changed(); return; }
    if (a.v === 2 && d.t === 'act') { this.toTV({ t: 'act', id: a.id, n: d.n, a: String(d.a || '').slice(0, 12), v: Number(d.v) || 0 }); return; }
    if (a.team !== 0 && a.team !== 1) return;
    if (d.n !== s.n) return;
    // Мессежүүд энд нэг нэгээр орж ирдэг тул эхний даралт л «open» төлөвийг олж авна
    if (d.t === 'buzz' && s.phase === 'open' && !s.locked.includes(a.team)) {
      s.phase = 'answer'; s.mode = 'tap'; s.note = '';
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
    if (a.role === 'phone') this.changed();
    else if (!this.live('tv').length) this.toPads({ t: 'tv', up: false });
  }

  // Зурагтаас утас тус бүрд өөр дэлгэц: [[id, дэлгэц], …]
  pads(list) {
    const by = new Map(this.live('phone').map(w => [w.deserializeAttachment(), w]).filter(([a]) => a.v === 2).map(([a, w]) => [a.id, w]));
    for (const x of list) if (Array.isArray(x) && by.has(x[0])) send([by.get(x[0])], x[1]);
  }
  // «Хүн бүр» горимд «Түрүүлж дар»-ын багийг зурагт хуваарилна: [[id, баг], …]
  assign(list) {
    const m = new Map(list.filter(Array.isArray));
    for (const w of this.live('phone')) { const a = w.deserializeAttachment(); if (a.v === 2 && m.has(a.id)) w.serializeAttachment({ ...a, team: teamOf(m.get(a.id)) }); }
    this.changed();
  }

  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + ROOM_TTL);
    this.s = null;
    await this.ctx.storage.deleteAll();
  }

  isWinner(id) { return !!this.s && this.s.phase === 'answer' && !!this.s.win && this.s.win.id === id; }
  view() { const { key, ...v } = this.s; return { t: 'state', ...v }; }
  save() { this.ctx.storage.put('s', this.s); }
  live(tag) { return this.ctx.getWebSockets(tag).filter(w => !w.deserializeAttachment().gone); }
  phones() { const c = [0, 0]; this.live('phone').map(w => w.deserializeAttachment()).filter(a => a.ready && a.team >= 0).forEach(a => c[a.team]++); return c; }
  people() { return this.live('phone').map(w => w.deserializeAttachment()).filter(a => a.v === 2).map(({ id, name, lv, team, ready }) => ({ id, name, lv, team, ready })); }
  changed() { this.toTV({ t: 'phones', phones: this.phones(), people: this.people() }); }
  toPads(o) { send(this.live('phone').filter(w => w.deserializeAttachment().v === 2), o); }
  toTV(o) { send(this.live('tv'), o); }
  toPhones() { send(this.live('phone'), this.view()); }
}

const teamOf = t => String(t) === '0' ? 0 : String(t) === '1' ? 1 : -1;
// kid: шинэчлэхээс өмнө нээсэн утасны хуудас
const who = (name, lv, kid) => ({ name: String(name || '').replace(/\s+/g, ' ').trim().slice(0, 14), lv: ['k', 't', 'a'].includes(lv) ? lv : kid ? 'k' : 'a' });
function send(list, o) { const m = JSON.stringify(o); for (const w of list) try { w.send(m); } catch {} }
// Хаагдаж байгаа холболтыг тоололт, илгээлтээс шууд хасна
function close(w) { try { w.serializeAttachment({ ...w.deserializeAttachment(), gone: true }); w.close(1000, 'bye'); } catch {} }
