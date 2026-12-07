'use strict';
/*
 * Resenha — contas.
 * SQLite embutido no Node (node:sqlite, sem instalar nada) + senha com scrypt + sessão por token aleatório.
 * O banco é um único arquivo (DATA_DIR/resenha.db). Copiar esse arquivo é o backup.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SESSION_DAYS = 90;
const USER_RE = /^[a-z0-9_.-]{3,20}$/;           // nome de usuário (login): minúsculo, sem espaço
const RESERVED = new Set(['admin', 'administrador', 'resenha', 'ponkan', 'servidor', 'sistema', 'moderador', 'mod', 'suporte', 'convidado', 'sem-conta', 'amigo']);

function fold(s) { return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function cleanDisplay(s) { return String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24); }

function scrypt(pass, salt) {
  return new Promise((ok, no) => crypto.scrypt(pass, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
}

function open(dataDir) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); }
  catch { return null; } // Node antigo demais: o servidor segue só com "Entrar rápido"
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'resenha.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,          -- minúsculo, é o login
      display TEXT NOT NULL,                  -- nome mostrado na sala
      salt BLOB, hash BLOB,                   -- vazios até a pessoa criar a senha (conta pré-criada pelo Ponkan)
      discord_id TEXT UNIQUE,
      created INTEGER NOT NULL,
      banned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,                 -- só o hash SHA-256 do token fica guardado
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS badges (
      id INTEGER PRIMARY KEY,
      emoji TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_badges (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      badge_id INTEGER NOT NULL REFERENCES badges(id) ON DELETE CASCADE,
      given INTEGER NOT NULL,
      PRIMARY KEY (user_id, badge_id)
    );
  `);
  db.exec('PRAGMA foreign_keys = ON');
  // colunas novas em bancos que já existiam (foto GIF da conta)
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('gif')) db.exec('ALTER TABLE users ADD COLUMN gif BLOB');
  if (!cols.includes('setup_hash')) db.exec('ALTER TABLE users ADD COLUMN setup_hash BLOB');
  if (!cols.includes('setup_exp')) db.exec('ALTER TABLE users ADD COLUMN setup_exp INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('gif_ver')) db.exec('ALTER TABLE users ADD COLUMN gif_ver INTEGER NOT NULL DEFAULT 0');
  const q = {
    byName: db.prepare('SELECT id, username, display, salt, hash, banned, gif_ver FROM users WHERE username = ?'),
    byId: db.prepare('SELECT id, username, display, salt, hash, banned, gif_ver FROM users WHERE id = ?'),
    getGif: db.prepare('SELECT gif, gif_ver FROM users WHERE id = ?'),
    setGif: db.prepare('UPDATE users SET gif = ?, gif_ver = gif_ver + 1 WHERE id = ?'),
    insert: db.prepare('INSERT INTO users (username, display, salt, hash, created) VALUES (?, ?, ?, ?, ?)'),
    setDisplay: db.prepare('UPDATE users SET display = ? WHERE id = ?'),
    setPass: db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?'),
    addSess: db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)'),
    sess: db.prepare('SELECT s.user_id AS uid, s.expires AS expires FROM sessions s WHERE s.token = ?'),
    delSess: db.prepare('DELETE FROM sessions WHERE token = ?'),
    delUserSess: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    purge: db.prepare('DELETE FROM sessions WHERE expires < ?'),
    names: db.prepare('SELECT username, display FROM users'),
    count: db.prepare('SELECT COUNT(*) AS n FROM users'),
    badgesOf: db.prepare('SELECT b.id AS id, b.emoji AS e, b.name AS n FROM user_badges ub JOIN badges b ON b.id = ub.badge_id WHERE ub.user_id = ? ORDER BY ub.given, b.id'),
    allBadges: db.prepare('SELECT b.id AS id, b.emoji AS e, b.name AS n, (SELECT COUNT(*) FROM user_badges ub WHERE ub.badge_id = b.id) AS holders FROM badges b ORDER BY b.id'),
    addBadge: db.prepare('INSERT INTO badges (emoji, name, created) VALUES (?, ?, ?)'),
    delBadge: db.prepare('DELETE FROM badges WHERE id = ?'),
    grant: db.prepare('INSERT OR IGNORE INTO user_badges (user_id, badge_id, given) VALUES (?, ?, ?)'),
    revoke: db.prepare('DELETE FROM user_badges WHERE user_id = ? AND badge_id = ?'),
    holdersOf: db.prepare('SELECT user_id AS uid FROM user_badges WHERE badge_id = ?'),
    allUsers: db.prepare('SELECT id, username, display, discord_id, created, banned, gif_ver, (hash IS NOT NULL) AS has_pass FROM users ORDER BY created DESC'),
    setBanned: db.prepare('UPDATE users SET banned = ? WHERE id = ?'),
    delUser: db.prepare('DELETE FROM users WHERE id = ?'),
    byDiscord: db.prepare('SELECT id, username, display, hash, banned, gif_ver FROM users WHERE discord_id = ?'),
    insertBot: db.prepare('INSERT INTO users (username, display, discord_id, created) VALUES (?, ?, ?, ?)'),
    setCode: db.prepare('UPDATE users SET setup_hash = ?, setup_exp = ? WHERE id = ?'),
    getCode: db.prepare('SELECT setup_hash, setup_exp FROM users WHERE id = ?'),
    badgeByName: db.prepare('SELECT id FROM badges WHERE name = ? COLLATE NOCASE'),
    setDisplayRaw: db.prepare('UPDATE users SET display = ? WHERE id = ?'),
  };
  q.purge.run(Date.now());

  // Nomes que convidados não podem usar (para ninguém se passar por quem tem conta).
  let taken = new Set();
  const refreshTaken = () => { taken = new Set(); for (const r of q.names.all()) { taken.add(fold(r.username)); taken.add(fold(r.display)); } for (const r of RESERVED) taken.add(fold(r)); };
  refreshTaken();

  const CODE_LEN = 8, CODE_TTL_MIN = 60, CODE_ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L para não confundir
  function issueCode(uid) {
    let c = ''; for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHA[crypto.randomInt(CODE_ALPHA.length)];
    q.setCode.run(crypto.createHash('sha256').update(c).digest(), Date.now() + CODE_TTL_MIN * 60000, uid);
    return `${c.slice(0, 4)}-${c.slice(4)}`;
  }
  const hashTok = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  const badgesOf = (uid) => q.badgesOf.all(uid).slice(0, 6).map((b) => ({ id: Number(b.id), e: b.e, n: b.n }));
  const pub = (u) => ({ id: u.id, user: u.username, name: u.display, gif: u.gif_ver ? u.gif_ver : 0, badges: badgesOf(u.id) });

  // Freio simples contra tentativa de adivinhar senha: por nome de usuário e por origem.
  const fails = new Map();
  function tooMany(key) { const f = fails.get(key); return !!f && f.n >= 8 && Date.now() - f.t < 10 * 60 * 1000; }
  function fail(key) { const f = fails.get(key); if (!f || Date.now() - f.t > 10 * 60 * 1000) fails.set(key, { n: 1, t: Date.now() }); else { f.n++; f.t = Date.now(); } }
  setInterval(() => { const now = Date.now(); for (const [k, f] of fails) if (now - f.t > 10 * 60 * 1000) fails.delete(k); }, 5 * 60 * 1000).unref();

  async function newSession(uid) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    q.addSess.run(hashTok(token), uid, now, now + SESSION_DAYS * 86400000);
    return token;
  }

  function checkPass(p) { return typeof p === 'string' && p.length >= 8 && p.length <= 200; }

  return {
    count: () => q.count.get().n,
    isTaken: (name) => taken.has(fold(name)),
    byToken(token) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
      const s = q.sess.get(hashTok(token));
      if (!s || s.expires < Date.now()) return null;
      const u = q.byId.get(s.uid);
      return u && !u.banned ? pub(u) : null;
    },
    async register({ user, pass, name }, ip) {
      user = String(user || '').toLowerCase().trim();
      if (!USER_RE.test(user)) return { err: 'usuario-invalido' };
      if (RESERVED.has(user)) return { err: 'usuario-reservado' };
      if (!checkPass(pass)) return { err: 'senha-fraca' };
      const display = cleanDisplay(name) || user;
      if (tooMany('r:' + ip)) return { err: 'muitas-tentativas' };
      fail('r:' + ip); // todo cadastro conta como uma tentativa: no máximo 8 contas novas por origem a cada 10 min
      if (q.byName.get(user)) return { err: 'usuario-existe' };
      if (fold(display) !== fold(user) && taken.has(fold(display))) return { err: 'nome-em-uso' };
      const salt = crypto.randomBytes(16);
      const hash = await scrypt(pass, salt);
      let id;
      try { id = Number(q.insert.run(user, display, salt, hash, Date.now()).lastInsertRowid); }
      catch { return { err: 'usuario-existe' }; }
      refreshTaken();
      return { token: await newSession(id), me: pub(q.byId.get(id)) };
    },
    async login({ user, pass }, ip) {
      user = String(user || '').toLowerCase().trim();
      if (tooMany('u:' + user) || tooMany('i:' + ip)) return { err: 'muitas-tentativas' };
      const u = typeof pass === 'string' && pass.length <= 200 ? q.byName.get(user) : null;
      // Sempre gasta o mesmo tempo, exista a conta ou não.
      const salt = u && u.salt ? u.salt : Buffer.alloc(16);
      const got = await scrypt(String(pass || ''), salt);
      if (!u || !u.hash || u.banned || !crypto.timingSafeEqual(got, u.hash)) { fail('u:' + user); fail('i:' + ip); return { err: 'login-invalido' }; }
      return { token: await newSession(u.id), me: pub(u) };
    },
    // ---- usadas pelo painel de administração
    badgesOf,
    listBadges: () => q.allBadges.all().map((b) => ({ id: Number(b.id), e: b.e, n: b.n, holders: Number(b.holders) })),
    createBadge(emoji, name) {
      emoji = String(emoji || '').trim(); name = cleanDisplay(name);
      if (!emoji || emoji.length > 16 || !/\p{Extended_Pictographic}/u.test(emoji) || /[<>"'&]/.test(emoji)) return { err: 'emoji-invalido' };
      if (!name) return { err: 'nome-invalido' };
      try { return { id: Number(q.addBadge.run(emoji, name, Date.now()).lastInsertRowid) }; } catch { return { err: 'insignia-existe' }; }
    },
    deleteBadge(id) { const who = q.holdersOf.all(id).map((r) => Number(r.uid)); q.delBadge.run(id); return who; },
    grant(uid, bid) { if (!q.byId.get(uid)) return false; q.grant.run(uid, bid, Date.now()); return true; },
    revoke(uid, bid) { q.revoke.run(uid, bid); },
    listUsers() { return q.allUsers.all().map((u) => ({ id: Number(u.id), user: u.username, name: u.display, discord: u.discord_id || '', created: Number(u.created), banned: !!u.banned, hasPass: !!u.has_pass, gif: Number(u.gif_ver) || 0, badges: badgesOf(u.id).map((b) => b.id) })); },
    setBanned(uid, on) { q.setBanned.run(on ? 1 : 0, uid); if (on) q.delUserSess.run(uid); },
    deleteUser(uid) { q.delUser.run(uid); refreshTaken(); },
    async adminSetPass(uid, pass) {
      if (!checkPass(pass)) return { err: 'senha-fraca' };
      const salt = crypto.randomBytes(16); q.setPass.run(salt, await scrypt(pass, salt), uid); q.delUserSess.run(uid); return { ok: true };
    },
    adminRename(uid, name) { const d = cleanDisplay(name); if (!d) return { err: 'nome-invalido' }; q.setDisplayRaw.run(d, uid); refreshTaken(); return { ok: true }; },
    pubById(uid) { const u = q.byId.get(uid); return u ? pub(u) : null; },
    // ---- Ponkan (bot do Discord): cria a conta sem senha e entrega um código de uso único; a pessoa escolhe a senha no app.
    botWho(discordId) { const u = q.byDiscord.get(String(discordId)); return u ? { user: u.username, name: u.display, hasPass: !!u.hash, banned: !!u.banned } : null; },
    botCreate(discordId, user) {
      discordId = String(discordId || '');
      if (!/^\d{5,25}$/.test(discordId)) return { err: 'pedido-invalido' };
      const have = q.byDiscord.get(discordId);
      if (have) return { err: 'ja-tem-conta', user: have.username };
      user = String(user || '').toLowerCase().trim();
      if (!USER_RE.test(user)) return { err: 'usuario-invalido' };
      if (RESERVED.has(user)) return { err: 'usuario-reservado' };
      if (q.byName.get(user)) return { err: 'usuario-existe' };
      if (taken.has(fold(user))) return { err: 'nome-em-uso' };
      let id;
      try { id = Number(q.insertBot.run(user, user, discordId, Date.now()).lastInsertRowid); } catch { return { err: 'usuario-existe' }; }
      refreshTaken();
      return { user, code: issueCode(id), ttlMin: CODE_TTL_MIN };
    },
    botCode(discordId) {
      const u = q.byDiscord.get(String(discordId || ''));
      if (!u) return { err: 'sem-conta' };
      if (u.banned) return { err: 'banida' };
      return { user: u.username, code: issueCode(u.id), ttlMin: CODE_TTL_MIN, reset: !!u.hash };
    },
    // Dá/tira insígnias por cargo do Discord. Só mexe nas insígnias citadas (as dadas à mão pelo painel não são tocadas).
    botBadges(discordId, dar, tirar) {
      const u = q.byDiscord.get(String(discordId || ''));
      if (!u) return { err: 'sem-conta' };
      let changed = false;
      for (const b of Array.isArray(dar) ? dar.slice(0, 20) : []) {
        let row = q.badgeByName.get(cleanDisplay(b && b.n));
        if (!row) { const c = this.createBadge(b && b.e, b && b.n); if (c.err) continue; row = { id: c.id }; }
        if (q.grant.run(u.id, row.id, Date.now()).changes) changed = true;
      }
      for (const n of Array.isArray(tirar) ? tirar.slice(0, 20) : []) {
        const row = q.badgeByName.get(cleanDisplay(n)); if (row && q.revoke.run(u.id, row.id).changes) changed = true;
      }
      return { ok: true, uid: Number(u.id), changed };
    },
    // Ativar: usa o código (uma vez) para definir a senha — vale para a primeira senha e para "esqueci a senha".
    async activate({ user, code, pass }, ip) {
      user = String(user || '').toLowerCase().trim();
      if (tooMany('a:' + user) || tooMany('a:' + ip)) return { err: 'muitas-tentativas' };
      if (!checkPass(pass)) return { err: 'senha-fraca' };
      const u = q.byName.get(user);
      const c = u ? q.getCode.get(u.id) : null;
      const norm = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const got = crypto.createHash('sha256').update(norm).digest();
      const okCode = !!(c && c.setup_hash && c.setup_exp > Date.now() && norm.length === CODE_LEN && crypto.timingSafeEqual(got, Buffer.from(c.setup_hash)));
      if (!okCode || u.banned) { fail('a:' + user); fail('a:' + ip); return { err: 'codigo-invalido' }; }
      q.setCode.run(null, 0, u.id);                 // uso único
      const salt = crypto.randomBytes(16);
      q.setPass.run(salt, await scrypt(pass, salt), u.id);
      q.delUserSess.run(u.id);                      // derruba quem estava logado com a senha antiga
      return { token: await newSession(u.id), me: pub(q.byId.get(u.id)) };
    },
    getGif(uid) { const r = q.getGif.get(uid); return r && r.gif ? { buf: Buffer.from(r.gif), ver: r.gif_ver } : null; },
    setGif(uid, buf) { // buf = GIF já validado, ou null para remover
      q.setGif.run(buf, uid);
      return q.byId.get(uid).gif_ver;
    },
    logout(token) { if (typeof token === 'string') q.delSess.run(hashTok(token)); },
    rename(uid, name) {
      const d = cleanDisplay(name);
      if (!d) return { err: 'nome-invalido' };
      const u = q.byId.get(uid);
      if (fold(d) !== fold(u.username) && fold(d) !== fold(u.display) && taken.has(fold(d))) return { err: 'nome-em-uso' };
      q.setDisplay.run(d, uid); refreshTaken();
      return { me: pub(q.byId.get(uid)) };
    },
    async changePass(uid, { old, pass }) {
      const u = q.byId.get(uid);
      if (!checkPass(pass)) return { err: 'senha-fraca' };
      if (u.hash) {
        const got = await scrypt(String(old || ''), u.salt);
        if (!crypto.timingSafeEqual(got, u.hash)) return { err: 'login-invalido' };
      }
      const salt = crypto.randomBytes(16);
      q.setPass.run(salt, await scrypt(pass, salt), uid);
      q.delUserSess.run(uid); // trocar a senha derruba as outras sessões
      return { token: await newSession(uid), me: pub(q.byId.get(uid)) };
    },
  };
}

/*
 * Confere se o arquivo é mesmo um GIF inteiro e de tamanho razoável, andando pelos blocos dele.
 * Devolve { w, h, frames } ou { err }.
 */
const GIF_MAX_BYTES = 500 * 1024, GIF_MAX_SIDE = 512, GIF_MAX_FRAMES = 400;
function checkGif(b) {
  if (!Buffer.isBuffer(b) || b.length < 20) return { err: 'gif-invalido' };
  if (b.length > GIF_MAX_BYTES) return { err: 'gif-grande' };
  const head = b.toString('latin1', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return { err: 'gif-invalido' };
  const w = b.readUInt16LE(6), h = b.readUInt16LE(8);
  if (!w || !h) return { err: 'gif-invalido' };
  if (w > GIF_MAX_SIDE || h > GIF_MAX_SIDE) return { err: 'gif-grande' };
  let i = 13;
  if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 7) + 1));
  const skipSub = () => { for (;;) { if (i >= b.length) return false; const n = b[i++]; if (n === 0) return true; i += n; } };
  let frames = 0;
  while (i < b.length) {
    const t = b[i++];
    if (t === 0x3b) return frames > 0 && i === b.length ? { w, h, frames } : { err: 'gif-invalido' };
    if (t === 0x21) { i++; if (!skipSub()) return { err: 'gif-invalido' }; }
    else if (t === 0x2c) {
      if (i + 9 > b.length) return { err: 'gif-invalido' };
      const f = b[i + 8]; i += 9;
      if (f & 0x80) i += 3 * (1 << ((f & 7) + 1));
      i++; // tamanho mínimo do código LZW
      if (!skipSub()) return { err: 'gif-invalido' };
      if (++frames > GIF_MAX_FRAMES) return { err: 'gif-grande' };
    } else return { err: 'gif-invalido' };
  }
  return { err: 'gif-invalido' };
}

module.exports = { open, cleanDisplay, fold, checkGif, GIF_MAX_BYTES };
