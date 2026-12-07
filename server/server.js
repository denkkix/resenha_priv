#!/usr/bin/env node
'use strict';
/*
 * Resenha — servidor de sinalização.
 *
 * Só apresenta os amigos uns aos outros (troca de "ofertas" WebRTC) e leva o chat.
 * Vídeo, áudio e tela NÃO passam por aqui: vão direto entre os computadores.
 * Por isso o servidor usa pouquíssima memória e roda até no plano grátis de qualquer hospedagem.
 *
 * Zero dependências: WebSocket implementado à mão (RFC 6455, só o necessário).
 */
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const MAX_ROOM = Math.min(Number(process.env.MAX_ROOM) || 13, 16);
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 500;
const MAX_CONNS = Number(process.env.MAX_CONNS) || 2000;
const GRACE_MS = Number(process.env.GRACE_MS) || 6000; // tempo para reconectar sem derrubar a chamada
const MAX_MSG = 64 * 1024;
const APP_DIR = path.resolve(process.env.APP_DIR || path.join(__dirname, '..', 'app'));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const accMod = require('./accounts');
const accounts = process.env.CONTAS === 'off' ? null : accMod.open(DATA_DIR);
const { checkGif, GIF_MAX_BYTES } = accMod;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function iceServers() {
  if (process.env.ICE_SERVERS) {
    try { return JSON.parse(process.env.ICE_SERVERS); }
    catch { console.error('ICE_SERVERS não é um JSON válido; usando o padrão.'); }
  }
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  // Opcional: um servidor TURN ajuda quando a internet de alguém bloqueia conexão direta.
  if (process.env.TURN_URL && !process.env.TURN_SECRET) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}
const ICE = iceServers();

/*
 * TURN dinâmico. Sem um servidor TURN, quem está atrás de CGNAT ou de um roteador fechado não consegue
 * ligar direto com os amigos (ficam sem se ver nem se ouvir). Duas formas de ligar:
 *   - Cloudflare Realtime TURN:  CF_TURN_KEY_ID + CF_TURN_API_TOKEN   (credenciais temporárias, chave só aqui)
 *   - Qualquer serviço que devolva uma lista iceServers por GET (ex.: Metered):  ICE_URL=https://...
 * As credenciais são buscadas na partida e renovadas sozinhas; o token nunca vai para os clientes.
 */
const ICE_TTL_S = Number(process.env.ICE_TTL_S) || 12 * 3600;
const ICE_REFRESH_MS = Number(process.env.ICE_REFRESH_MS) || 3 * 3600 * 1000;
const ICE_RETRY_MS = Number(process.env.ICE_RETRY_MS) || 60 * 1000;
const CF_BASE = (process.env.CF_API_BASE || 'https://rtc.live.cloudflare.com').replace(/\/+$/, '');
let dynamicIce = [];

function normalizeIce(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const out = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    // porta 53 é bloqueada pelos navegadores e só atrasa a conexão
    const urls = [].concat(s.urls || s.url || []).filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));
    if (urls.length) out.push({ urls, username: s.username, credential: s.credential });
  }
  return out;
}

async function fetchIce() {
  const { CF_TURN_KEY_ID: keyId, CF_TURN_API_TOKEN: token, ICE_URL: iceUrl } = process.env;
  if (keyId && token) {
    const r = await fetch(`${CF_BASE}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: ICE_TTL_S }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`a Cloudflare respondeu ${r.status}`);
    const j = await r.json();
    return normalizeIce(j.iceServers);
  }
  if (iceUrl) {
    const r = await fetch(iceUrl, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`o serviço de TURN respondeu ${r.status}`);
    const j = await r.json();
    return normalizeIce(Array.isArray(j) ? j : j.iceServers);
  }
  return null;
}

async function refreshIce() {
  let wait = ICE_REFRESH_MS;
  try {
    const list = await fetchIce();
    if (list && list.length) {
      dynamicIce = list;
      console.log(`TURN: ${list.length} servidor(es) carregado(s); renovação automática a cada ${Math.round(ICE_REFRESH_MS / 3600000 * 10) / 10} h`);
    } else {
      console.error('TURN: o serviço respondeu sem nenhum servidor utilizável.');
      wait = ICE_RETRY_MS;
    }
  } catch (e) {
    console.error(`TURN: não consegui buscar as credenciais (${e.message}). Tentando de novo em breve.`);
    wait = ICE_RETRY_MS; // enquanto isso segue com as credenciais anteriores (se houver)
  }
  setTimeout(refreshIce, wait).unref();
}

/*
 * TURN próprio (coturn) com segredo compartilhado, o jeito padrão "TURN REST API": o usuário é "<validade>:resenha" e a
 * senha é base64(HMAC-SHA1(segredo, usuário)). Calculado aqui na hora, sem rede e sem serviço externo.
 * O segredo fica só no servidor (e no coturn); os clientes recebem apenas o par temporário.
 */
function secretIce() {
  const { TURN_URL: url, TURN_SECRET: secret } = process.env;
  if (!url || !secret) return [];
  const username = `${Math.floor(Date.now() / 1000) + ICE_TTL_S}:resenha`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return [{ urls: url.split(',').map((x) => x.trim()).filter(Boolean), username, credential }];
}

/*
 * Limite de gastos: quando o relay é de um serviço com cota/cobrança (Cloudflare ou ICE_URL), só 2 pessoas podem
 * transmitir a tela ao mesmo tempo. Com um coturn próprio (sem cota) o limite não existe.
 *   - automático: CF_TURN_* ou ICE_URL configurados => 2;  caso contrário => sem limite
 *   - manual: MAX_SCREENS=N  (0 = sem limite)
 */
const BILLED_RELAY = !!((process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN) || process.env.ICE_URL);
const SCREENS_WHEN_BILLED = 2;
let MAX_SCREENS = BILLED_RELAY ? SCREENS_WHEN_BILLED : 0;
if (process.env.MAX_SCREENS !== undefined && process.env.MAX_SCREENS !== '') {
  const n = Number(process.env.MAX_SCREENS);
  if (Number.isInteger(n) && n >= 0) MAX_SCREENS = n;
  else console.error(`MAX_SCREENS="${process.env.MAX_SCREENS}" não é um número inteiro (0 = sem limite). Usando ${MAX_SCREENS}.`);
}
console.log(MAX_SCREENS ? `Limite: no máximo ${MAX_SCREENS} pessoas transmitindo a tela ao mesmo tempo${BILLED_RELAY ? ' (para poupar a cota do TURN)' : ''}.` : 'Limite de transmissões de tela: nenhum.');

const currentIce = () => {
  const extra = [...secretIce(), ...dynamicIce];
  return extra.length ? [...ICE, ...extra] : ICE;
};
const hasTurnConfig = !!((process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN) || process.env.ICE_URL);
if (hasTurnConfig) refreshIce();
if (process.env.TURN_SECRET && !process.env.TURN_URL) console.error('TURN: TURN_SECRET precisa de TURN_URL (ex.: turn:meu.servidor:3478). Ignorando.');
else if (process.env.TURN_SECRET) console.log('TURN próprio (coturn) ligado: credenciais temporárias geradas aqui com o segredo.');

/* ------------------------------------------------------------------ HTTP */

/*
 * Versão da interface: um resumo (hash) de todos os arquivos de app/. Muda sozinho a cada atualização do servidor.
 * O app instalado consulta /version.json ao abrir e carrega a interface daqui, então atualizar o servidor atualiza todo mundo.
 */
function computeBuild() {
  const h = crypto.createHash('sha1');
  const walk = (dir, rel = '') => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name), r = rel ? `${rel}/${name}` : name;
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full, r);
      else if (st.isFile()) { h.update(r); h.update('\0'); h.update(fs.readFileSync(full)); h.update('\0'); }
    }
  };
  try { walk(APP_DIR); } catch { return 'desconhecida'; }
  return h.digest('hex').slice(0, 8);
}
const BUILD = computeBuild();
console.log(`Versão da interface: ${BUILD}`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// ---- API de contas (JSON). CORS aberto: o app instalado fala com o servidor de outra origem; a autenticação é por token no cabeçalho, sem cookies.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600' };
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS }); res.end(JSON.stringify(obj)); }
function readJSON(req) {
  return new Promise((ok) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 4096) { ok(null); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { ok(null); } });
    req.on('error', () => ok(null));
  });
}
function readBuf(req, max) {
  return new Promise((ok) => {
    let n = 0, over = false; const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > max * 4) return req.destroy();       // quem manda muito além do limite perde a conexão
      if (n > max) { over = true; chunks.length = 0; } else if (!over) chunks.push(c); // passou do limite: descarta e deixa terminar para poder responder 413
    });
    req.on('end', () => ok(over ? null : Buffer.concat(chunks)));
    req.on('error', () => ok(null));
  });
}
const gifAt = new Map(); // uid -> hora do último envio (freio)
// Avisa quem está nas salas que a foto GIF de uma conta mudou.
function pushGif(uid, ver) {
  for (const room of rooms.values()) for (const m of room.members.values()) if (m.uid === uid) { m.gif = ver; broadcast(room, m, { t: 'avatar', id: m.id, gif: ver }); }
}
function clientIp(req) { return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?'; }
function bearer(req) { const h = String(req.headers.authorization || ''); return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; }
const REGISTRO_ABERTO = process.env.REGISTRO !== 'fechado';

async function apiConta(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (!accounts) return json(res, 503, { err: 'contas-desligadas' });
  const act = url.pathname.slice('/api/conta/'.length);
  const ip = clientIp(req);
  try {
    if (act === 'eu' && req.method === 'GET') {
      const me = accounts.byToken(bearer(req));
      return me ? json(res, 200, { me }) : json(res, 401, { err: 'sessao-invalida' });
    }
    if (req.method !== 'POST') return json(res, 405, { err: 'metodo' });
    if (act === 'avatar') { // corpo = o GIF puro
      const me = accounts.byToken(bearer(req));
      if (!me) return json(res, 401, { err: 'sessao-invalida' });
      const last = gifAt.get(me.id) || 0;
      if (Date.now() - last < 3000) return json(res, 429, { err: 'muitas-tentativas' });
      gifAt.set(me.id, Date.now());
      const buf = await readBuf(req, GIF_MAX_BYTES + 1024);
      if (!buf) return json(res, 413, { err: 'gif-grande' });
      const c = checkGif(buf);
      if (c.err) return json(res, c.err === 'gif-grande' ? 413 : 400, { err: c.err });
      const ver = accounts.setGif(me.id, buf);
      pushGif(me.id, ver);
      return json(res, 200, { gif: ver });
    }
    if (act === 'avatar-remover') {
      const me = accounts.byToken(bearer(req));
      if (!me) return json(res, 401, { err: 'sessao-invalida' });
      accounts.setGif(me.id, null); pushGif(me.id, 0);
      return json(res, 200, { gif: 0 });
    }
    const body = await readJSON(req);
    if (!body || typeof body !== 'object') return json(res, 400, { err: 'pedido-invalido' });
    let r;
    if (act === 'registrar') r = REGISTRO_ABERTO ? await accounts.register(body, ip) : { err: 'registro-fechado' };
    else if (act === 'entrar') r = await accounts.login(body, ip);
    else if (act === 'ativar') r = await accounts.activate(body, ip);
    else if (act === 'sair') { accounts.logout(bearer(req)); return json(res, 200, { ok: true }); }
    else {
      const me = accounts.byToken(bearer(req));
      if (!me) return json(res, 401, { err: 'sessao-invalida' });
      if (act === 'nome') r = accounts.rename(me.id, body.name);
      else if (act === 'senha') r = await accounts.changePass(me.id, body);
      else return json(res, 404, { err: 'nao-existe' });
    }
    return json(res, r.err ? ((r.err === 'login-invalido' || r.err === 'codigo-invalido') ? 401 : r.err === 'muitas-tentativas' ? 429 : 400) : 200, r);
  } catch (e) { console.error('conta:', e && e.message); return json(res, 500, { err: 'erro' }); }
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  if (url.pathname.startsWith('/api/conta/')) return void apiConta(req, res, url);
  if (url.pathname.startsWith('/api/avatar/') && accounts) {
    const g = accounts.getGif(parseInt(url.pathname.slice(12), 10) || 0);
    if (!g) { res.writeHead(404, CORS); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/gif', 'content-length': g.buf.length, 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=31536000, immutable', ...CORS });
    return res.end(g.buf);
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname === '/version.json') {
    // CORS aberto de propósito: o app instalado (outra origem) confere que este é um servidor da Resenha.
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify({ app: 'resenha', build: BUILD, contas: !!accounts }));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }

  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(APP_DIR, rel));
  if (!file.startsWith(APP_DIR + path.sep)) { res.writeHead(403); return res.end(); }

  let stream;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('not a file');
    const ext = path.extname(file).toLowerCase();
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'no-cache' }); return res.end(); }
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': st.size,
      etag,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    if (ext === '.html') headers['permissions-policy'] = 'camera=(self), microphone=(self), display-capture=(self)';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
  }
});

/* ------------------------------------------------------------- WebSocket */

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

const rooms = new Map(); // código -> { code, members: Map(id -> membro) }
const conns = new Set();

function broadcast(room, except, msg) {
  for (const m of room.members.values()) {
    if (m !== except && m.conn && !m.gone) m.conn.send(msg);
  }
}

// Ganhou/perdeu insígnia, trocou de nome ou foi banido: atualiza quem está nas salas agora.
const adminHooks = {
  badges(uid) { for (const room of rooms.values()) for (const m of room.members.values()) if (m.uid === uid) { m.badges = accounts.badgesOf(uid); broadcast(room, null, { t: 'badges', id: m.id, badges: m.badges }); } },
  rename(uid) { const me = accounts.pubById(uid); if (!me) return; for (const room of rooms.values()) for (const m of room.members.values()) if (m.uid === uid) { m.name = me.name; broadcast(room, null, { t: 'rename', id: m.id, name: me.name }); } },
  kick(uid) { for (const room of rooms.values()) for (const m of [...room.members.values()]) if (m.uid === uid && m.conn && !m.gone) m.conn.fail('sessao-invalida'); },
};

function dropMember(mem) {
  clearTimeout(mem.timer);
  const room = mem.room;
  if (room.members.get(mem.id) !== mem) return;
  room.members.delete(mem.id);
  broadcast(room, mem, { t: 'peer-leave', id: mem.id });
  if (room.members.size === 0) rooms.delete(room.code);
}

// Foto de perfil: o app já manda reduzida (160×160, JPEG). Aqui só se aceita imagem em data URL, de tamanho pequeno,
// para que nunca circule outra coisa (endereços, scripts, SVG) dentro desse campo. O servidor não guarda nada em disco.
const AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_AVATAR = 24000;
function cleanAvatar(a) { return typeof a === 'string' && a.length <= MAX_AVATAR && AVATAR_RE.test(a) ? a : ''; }

function cleanState(s) {
  s = s && typeof s === 'object' ? s : {};
  return { mic: s.mic !== false, cam: !!s.cam, screen: !!s.screen, viewers: Math.max(0, Math.min(99, Math.floor(Number(s.viewers)) || 0)) };
}

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragLen = 0;
    this.alive = true;
    this.leaving = false;
    this.member = null;
    this.lastSeen = Date.now();
    this.winStart = Date.now();
    this.count = 0;
    conns.add(this);
    socket.setNoDelay(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.onClose());
    socket.on('error', () => socket.destroy());
  }

  send(obj) {
    if (!this.alive || this.socket.destroyed) return;
    if (this.socket.writableLength > (1 << 20)) return this.socket.destroy();
    this.socket.write(frame(1, Buffer.from(JSON.stringify(obj))));
  }

  fail(code) {
    this.send({ t: 'error', code, max: MAX_ROOM });
    this.leaving = true;
    this.socket.write(frame(8, Buffer.alloc(0)));
    this.socket.end();
  }

  onData(chunk) {
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > (1 << 20)) return this.socket.destroy();
    while (this.alive && this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = !!(b0 & 0x80);
      const op = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (!(b1 & 0x80)) return this.socket.destroy(); // cliente sempre mascara
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MSG)) return this.socket.destroy();
        len = Number(big); off = 10;
      }
      if (len > MAX_MSG) return this.socket.destroy();
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      this.onFrame(fin, op, payload);
    }
  }

  onFrame(fin, op, payload) {
    switch (op) {
      case 0x8: // fechar
        this.socket.write(frame(8, Buffer.alloc(0)));
        this.socket.end();
        return;
      case 0x9: // ping
        this.socket.write(frame(10, payload));
        return;
      case 0xa: // pong
        return;
      case 0x1: // texto
        this.frags = [payload]; this.fragLen = payload.length;
        break;
      case 0x0: // continuação
        this.frags.push(payload); this.fragLen += payload.length;
        break;
      default: // binário e outros: ignora
        return;
    }
    if (this.fragLen > MAX_MSG) return this.socket.destroy();
    if (fin) {
      const text = Buffer.concat(this.frags).toString('utf8');
      this.frags = []; this.fragLen = 0;
      this.onMessage(text);
    }
  }

  onMessage(raw) {
    const now = Date.now();
    if (now - this.winStart > 1000) { this.winStart = now; this.count = 0; }
    if (++this.count > 100) return; // limite de mensagens por segundo
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'join') return this.join(m);

    const mem = this.member;
    if (!mem) return;
    const room = mem.room;
    switch (m.t) {
      case 'signal': {
        const to = room.members.get(String(m.to));
        if (to && to !== mem && to.conn && !to.gone) to.conn.send({ t: 'signal', from: mem.id, data: m.data });
        break;
      }
      case 'state': {
        const next = cleanState(m.state);
        if (next.screen && !mem.state.screen && MAX_SCREENS > 0) {
          const sharing = [...room.members.values()].filter((p) => p !== mem && !p.gone && p.state.screen).length;
          if (sharing >= MAX_SCREENS) { next.screen = false; this.send({ t: 'limit', what: 'screen', max: MAX_SCREENS }); }
        }
        mem.state = next;
        broadcast(room, mem, { t: 'state', id: mem.id, state: mem.state });
        break;
      }
      case 'avatar': {
        const now = Date.now();
        if (now - mem.avatarAt < 700) break; // no máximo uma troca de foto a cada 0,7 s por pessoa
        const clear = m.data === '' || m.data === null; // "remover foto"
        const next = clear ? '' : cleanAvatar(m.data);
        if (!clear && !next) break;                      // imagem inválida: ignora e mantém a atual
        mem.avatarAt = now;
        mem.avatar = next;
        broadcast(room, mem, { t: 'avatar', id: mem.id, avatar: next });
        break;
      }
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 500);
        if (text) broadcast(room, null, { t: 'chat', id: mem.id, name: mem.name, text, ts: Date.now() });
        break;
      }
      case 'leave':
        this.leaving = true;
        this.socket.write(frame(8, Buffer.alloc(0)));
        this.socket.end();
        break;
    }
  }

  join(m) {
    if (this.member) return;
    const code = String(m.room || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
    let name = String(m.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24) || 'Amigo';
    if (code.length < 3) return this.fail('codigo-invalido');
    // Conta: o nome vem do cadastro. Convidado: não pode usar o nome de quem tem conta.
    let acct = null;
    if (m.token) {
      acct = accounts && accounts.byToken(m.token);
      if (!acct) return this.fail('sessao-invalida');
      name = acct.name;
    } else if (accounts && accounts.isTaken(name)) return this.fail('nome-reservado');

    let room = rooms.get(code);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) return this.fail('servidor-cheio');
      room = { code, members: new Map() };
      rooms.set(code, room);
    }

    let mem = null;
    const wanted = typeof m.id === 'string' ? room.members.get(m.id) : null;
    if (wanted && wanted.gone && wanted.uid === (acct ? acct.id : 0)) { // voltou rápido: mantém o mesmo lugar na sala
      clearTimeout(wanted.timer);
      wanted.gone = false;
      wanted.conn = this;
      mem = wanted;
    }
    if (!mem) {
      if (room.members.size >= MAX_ROOM) {
        if (room.members.size === 0) rooms.delete(code);
        return this.fail('sala-cheia');
      }
      const id = crypto.randomBytes(4).toString('hex');
      mem = { id, name, uid: acct ? acct.id : 0, acct: !!acct, gif: acct ? acct.gif : 0, badges: acct ? acct.badges : [], room, conn: this, state: cleanState(), avatar: cleanAvatar(m.avatar), avatarAt: 0, gone: false, timer: null };
      room.members.set(id, mem);
      broadcast(room, mem, { t: 'peer-join', id, name, acct: mem.acct, uid: mem.uid, gif: mem.gif, badges: mem.badges, state: mem.state, avatar: mem.avatar });
    } else if (acct && mem.gif !== acct.gif) { // voltou rápido e a foto GIF mudou enquanto estava fora
      mem.gif = acct.gif; broadcast(room, mem, { t: 'avatar', id: mem.id, gif: mem.gif });
    } else if (m.avatar !== undefined) { // voltou rápido com outra foto: os outros precisam saber
      const next = cleanAvatar(m.avatar);
      if (next !== mem.avatar) { mem.avatar = next; broadcast(room, mem, { t: 'avatar', id: mem.id, avatar: next }); }
    }
    this.member = mem;
    const peers = [...room.members.values()]
      .filter((p) => p !== mem && !p.gone)
      .map((p) => ({ id: p.id, name: p.name, acct: !!p.acct, uid: p.uid, gif: p.gif || 0, badges: p.badges || [], state: p.state, avatar: p.avatar || '' }));
    this.send({ t: 'welcome', id: mem.id, acct: mem.acct, name: mem.name, badges: mem.badges || [], peers, ice: currentIce(), max: MAX_ROOM, limits: { screens: MAX_SCREENS }, build: BUILD });
  }

  onClose() {
    if (!this.alive) return;
    this.alive = false;
    conns.delete(this);
    const mem = this.member;
    if (!mem || mem.conn !== this) return;
    mem.conn = null;
    if (this.leaving) return dropMember(mem);
    mem.gone = true;
    mem.timer = setTimeout(() => dropMember(mem), GRACE_MS);
  }
}

server.on('upgrade', (req, socket) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key || conns.size >= MAX_CONNS) {
    return socket.destroy();
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  new Conn(socket);
});

// Batida de coração: derruba conexões mortas e mantém as vivas abertas atrás de proxies.
setInterval(() => {
  const now = Date.now();
  for (const c of conns) {
    if (now - c.lastSeen > 70000) { c.socket.destroy(); continue; }
    c.socket.write(frame(9, Buffer.alloc(0)));
  }
}, 20000).unref();

// HOST=127.0.0.1 faz o servidor aceitar só conexões deste computador (use quando um túnel ou proxy
// HTTPS fica na frente dele). O padrão aceita a rede toda.
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_PW = process.env.ADMIN_PASSWORD || '', BOT_KEY = process.env.BOT_KEY || '';
if (ADMIN_PW && ADMIN_PW.length < 10) console.error('Painel admin NÃO ligado: ADMIN_PASSWORD precisa ter pelo menos 10 caracteres.');
if (BOT_KEY && BOT_KEY.length < 24) console.error('Ponkan NÃO ligado: BOT_KEY precisa ter pelo menos 24 caracteres.');
const adminOk = ADMIN_PW.length >= 10, botOk = BOT_KEY.length >= 24;
if (accounts && (adminOk || botOk)) {
  require('./admin').start({ accounts, password: adminOk ? ADMIN_PW : '', botKey: botOk ? BOT_KEY : '', port: Number(process.env.ADMIN_PORT) || 8788, host: process.env.ADMIN_HOST || '127.0.0.1', hooks: adminHooks });
}
server.listen(PORT, HOST, () => {
  console.log(`Resenha no ar na porta ${PORT}${HOST === '0.0.0.0' ? '' : ` (somente ${HOST})`}`);
  console.log(`  neste computador: http://localhost:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`  na sua rede:      http://${i.address}:${PORT}`);
    }
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
