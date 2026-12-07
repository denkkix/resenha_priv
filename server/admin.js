'use strict';
/*
 * Resenha — painel de administração.
 * Fica em OUTRA porta (ADMIN_PORT) e, por padrão, só atende o próprio servidor (127.0.0.1): o Funnel não aponta para ela,
 * então a internet não enxerga. Para abrir de outro computador, use o Tailscale (veja o GUIA).
 * Só liga se existir ADMIN_PASSWORD. Sem dependências.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function start({ accounts, password, botKey, port, host, hooks }) {
  const page = fs.readFileSync(path.join(__dirname, 'admin.html'));
  const want = crypto.createHash('sha256').update(String(password || crypto.randomBytes(24))).digest(); // sem senha, ninguém consegue entrar no painel
  const keyHash = botKey ? crypto.createHash('sha256').update(String(botKey)).digest() : null;
  const sessions = new Map(); // token -> expira
  const fails = new Map();
  const ipOf = (req) => req.socket.remoteAddress || '?';
  const tooMany = (ip) => { const f = fails.get(ip); return !!f && f.n >= 5 && Date.now() - f.t < 10 * 60 * 1000; };
  const bad = (ip) => { const f = fails.get(ip); if (!f || Date.now() - f.t > 10 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() }); else { f.n++; f.t = Date.now(); } };
  setInterval(() => { const n = Date.now(); for (const [k, v] of sessions) if (v < n) sessions.delete(k); for (const [k, f] of fails) if (n - f.t > 600000) fails.delete(k); }, 60000).unref();

  const cookieOf = (req) => { const m = /(?:^|;\s*)adm=([A-Za-z0-9_-]{20,80})/.exec(req.headers.cookie || ''); return m ? m[1] : ''; };
  const authed = (req) => { const t = cookieOf(req); const e = t && sessions.get(t); return !!e && e > Date.now(); };
  const send = (res, code, obj, extra) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(extra || {}) }); res.end(JSON.stringify(obj)); };
  const readJSON = (req) => new Promise((ok) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > 8192) { ok(null); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch { ok(null); } });
    req.on('error', () => ok(null));
  });
  const state = () => ({ users: accounts.listUsers(), badges: accounts.listBadges() });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" };
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...sec }); return res.end(page); }
    // ---- rotas do Ponkan (bot do Discord): só com a chave, e só nesta porta (que o Funnel não enxerga)
    if (url.pathname.startsWith('/bot/')) {
      const got = crypto.createHash('sha256').update(String(req.headers['x-bot-key'] || '')).digest();
      if (!keyHash || req.method !== 'POST' || !crypto.timingSafeEqual(got, keyHash)) return send(res, 401, { err: 'chave' }, sec);
      const b = await readJSON(req);
      if (!b || typeof b !== 'object') return send(res, 400, { err: 'pedido-invalido' }, sec);
      let r;
      switch (url.pathname.slice(5)) {
        case 'conta': r = accounts.botCreate(b.discord_id, b.user); break;
        case 'codigo': r = accounts.botCode(b.discord_id); break;
        case 'quem': r = accounts.botWho(b.discord_id) || { err: 'sem-conta' }; break;
        case 'insignias': r = accounts.botBadges(b.discord_id, b.dar, b.tirar); if (r.changed) hooks.badges(r.uid); break;
        default: return send(res, 404, { err: 'nao-existe' }, sec);
      }
      return send(res, r.err ? 400 : 200, r, sec);
    }
    if (!url.pathname.startsWith('/api/')) { res.writeHead(404, sec); return res.end(); }
    const act = url.pathname.slice(5);
    try {
      if (req.method === 'GET' && act === 'estado') return authed(req) ? send(res, 200, state(), sec) : send(res, 401, { err: 'login' }, sec);
      if (req.method !== 'POST') return send(res, 405, { err: 'metodo' }, sec);
      // proteção contra pedidos vindos de outros sites: só aceita se a origem for este mesmo painel
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { err: 'origem' }, sec);
      const b = await readJSON(req);
      if (!b || typeof b !== 'object') return send(res, 400, { err: 'pedido-invalido' }, sec);
      if (act === 'entrar') {
        const ip = ipOf(req);
        if (tooMany(ip)) return send(res, 429, { err: 'muitas-tentativas' }, sec);
        const got = crypto.createHash('sha256').update(String(b.senha || '')).digest();
        if (!crypto.timingSafeEqual(got, want)) { bad(ip); return send(res, 401, { err: 'senha-errada' }, sec); }
        const t = crypto.randomBytes(32).toString('base64url'); sessions.set(t, Date.now() + 12 * 3600 * 1000);
        return send(res, 200, { ok: true }, { ...sec, 'set-cookie': `adm=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
      }
      if (!authed(req)) return send(res, 401, { err: 'login' }, sec);
      const uid = Number(b.uid) || 0, bid = Number(b.bid) || 0;
      let r = { ok: true };
      switch (act) {
        case 'sair': sessions.delete(cookieOf(req)); break;
        case 'insignia-criar': r = accounts.createBadge(b.emoji, b.nome); break;
        case 'insignia-apagar': for (const u of accounts.deleteBadge(bid)) hooks.badges(u); break;
        case 'dar': if (!accounts.grant(uid, bid)) r = { err: 'nao-existe' }; else hooks.badges(uid); break;
        case 'tirar': accounts.revoke(uid, bid); hooks.badges(uid); break;
        case 'banir': accounts.setBanned(uid, !!b.on); if (b.on) hooks.kick(uid); break;
        case 'apagar': accounts.deleteUser(uid); hooks.kick(uid); break;
        case 'senha': r = await accounts.adminSetPass(uid, b.senha); break;
        case 'nome': r = accounts.adminRename(uid, b.nome); if (!r.err) hooks.rename(uid); break;
        default: return send(res, 404, { err: 'nao-existe' }, sec);
      }
      return send(res, r.err ? 400 : 200, r.err ? r : { ...r, ...state() }, sec);
    } catch (e) { console.error('admin:', e && e.message); return send(res, 500, { err: 'erro' }, sec); }
  });
  srv.listen(port, host, () => console.log(`Painel de administração em http://${host}:${port} (fora do Funnel)`));
  return srv;
}

module.exports = { start };
