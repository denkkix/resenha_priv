'use strict';
/*
 * Teste de ponta a ponta da Resenha.
 *  1) servidor: salas, repasse de sinais, sala cheia, mensagem grande, reconexão com e sem tempo de tolerância
 *  2) navegador: 3 pessoas em Chromium de verdade (câmera/microfone de teste) — voz, câmera, tela, chat, economia, reconexão
 * Uso: node test/e2e.cjs      (variável SHOTS=<pasta> salva capturas de tela)
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = 8800 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
// Os testes antigos preenchem a entrada direto: nos contextos deles a tela inicial já vem dispensada. Os testes dela usam rawContext.
{
  const pw = (() => { try { return require('playwright'); } catch { return null; } })();
  if (pw) {
    const launch = pw.chromium.launch.bind(pw.chromium);
    pw.chromium.launch = async (...a) => {
      const b = await launch(...a);
      const nc = b.newContext.bind(b);
      b.rawContext = nc;
      b.newContext = async (o) => { const c = await nc(o); await c.addInitScript(() => { try { localStorage.setItem('resenha.landing', 'off'); } catch { /* ok */ } }); return c; };
      return b;
    };
  }
}
const SHOTS = process.env.SHOTS || '';
let pass = 0, fail = 0;
const failures = [];

function check(ok, msg, extra) {
  if (ok) { pass++; console.log(`  ok   ${msg}`); }
  else { fail++; failures.push(msg); console.log(`  FALHA ${msg}${extra ? ' -> ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- servidor */
function startServer(extraEnv = {}, port = PORT, quiet = false) {
  const dataDir = extraEnv.DATA_DIR || fs.mkdtempSync(path.join(require('os').tmpdir(), 'resenha-db-'));
  const p = spawn('node', ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, PORT: String(port), ICE_SERVERS: '[]', GRACE_MS: '3000', DATA_DIR: dataDir, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.logs = ''; p.dataDir = dataDir;
  return new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => { p.logs += d; if (String(d).includes('no ar')) resolve(p); });
    p.stderr.on('data', (d) => { p.logs += d; if (!quiet) process.stderr.write(d); });
    p.on('exit', (c) => reject(new Error('servidor saiu: ' + c)));
    setTimeout(() => reject(new Error('servidor não subiu')), 5000);
  });
}

function raw(room, name, id, port = PORT, extra = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const c = { ws, msgs: [], waiters: [], closed: false };
    ws.onmessage = (e) => { const m = JSON.parse(e.data); c.msgs.push(m); c.waiters = c.waiters.filter((w) => !w(m)); };
    ws.onclose = () => { c.closed = true; };
    c.next = (pred, ms = 2500) => new Promise((res, rej) => {
      const hit = c.msgs.find(pred); if (hit) return res(hit);
      const to = setTimeout(() => rej(new Error('timeout')), ms);
      c.waiters.push((m) => { if (pred(m)) { clearTimeout(to); res(m); return true; } return false; });
    });
    c.send = (o) => ws.send(JSON.stringify(o));
    ws.onopen = () => { c.send({ t: 'join', room, name, id, ...extra }); resolve(c); };
  });
}

async function serverTests() {
  console.log('\n== Servidor ==');
  const a = await raw('sala-teste', 'Ana');
  const wa = await a.next((m) => m.t === 'welcome');
  check(wa.peers.length === 0 && /^[0-9a-f]{8}$/.test(wa.id), 'primeira pessoa recebe id e lista vazia');

  const b = await raw('SALA-TESTE', 'Bia'); // código não diferencia maiúsculas
  const wb = await b.next((m) => m.t === 'welcome');
  check(wb.peers.length === 1 && wb.peers[0].id === wa.id, 'segunda pessoa vê a primeira (código sem diferença de maiúsculas)');
  const pj = await a.next((m) => m.t === 'peer-join');
  check(pj.id === wb.id && pj.name === 'Bia', 'primeira pessoa é avisada de quem entrou');

  b.send({ t: 'signal', to: wa.id, data: { sdp: { type: 'offer', sdp: 'x' } } });
  const sg = await a.next((m) => m.t === 'signal');
  check(sg.from === wb.id && sg.data.sdp.type === 'offer', 'sinal chega ao destino com o remetente certo');

  b.send({ t: 'signal', to: 'inexistente', data: {} });
  b.send({ t: 'chat', text: 'oi'.repeat(400) });
  const ch = await a.next((m) => m.t === 'chat');
  check(ch.text.length === 500 && ch.name === 'Bia', 'chat chega a todos e é limitado a 500 caracteres');

  b.send({ t: 'state', state: { mic: false, cam: true, screen: true, extra: 'x' } });
  const st = await a.next((m) => m.t === 'state');
  check(st.state.mic === false && st.state.cam === true && !('extra' in st.state), 'estado (mic/câmera/tela) é repassado e limpo');

  // reconexão rápida mantém o lugar e ninguém é avisado de saída
  b.ws.close();
  await sleep(400);
  const b2 = await raw('sala-teste', 'Bia', wb.id);
  const wb2 = await b2.next((m) => m.t === 'welcome');
  check(wb2.id === wb.id, 'voltar dentro do prazo mantém o mesmo id');
  check(!a.msgs.some((m) => m.t === 'peer-leave'), 'quem ficou não vê saída durante a reconexão rápida');
  check(wb2.peers.some((p) => p.id === wa.id), 'ao voltar, recebe a lista atual da sala');

  // sair de vez
  b2.send({ t: 'leave' });
  const pl = await a.next((m) => m.t === 'peer-leave');
  check(pl.id === wb.id, 'sair avisa os outros na hora');

  // queda sem voltar: só avisa depois do prazo (3 s no teste)
  const c = await raw('sala-teste', 'Caio');
  const wc = await c.next((m) => m.t === 'welcome');
  await a.next((m) => m.t === 'peer-join' && m.id === wc.id);
  c.ws.close();
  const t0 = Date.now();
  const pl2 = await a.next((m) => m.t === 'peer-leave' && m.id === wc.id, 6000);
  const dt = Date.now() - t0;
  check(pl2 && dt >= 2500 && dt < 5000, `queda sem volta é avisada após o prazo (${dt} ms)`);

  // sala cheia (13)
  const fillers = [];
  for (let i = 0; i < 12; i++) { const f = await raw('sala-cheia', 'P' + i); await f.next((m) => m.t === 'welcome'); fillers.push(f); }
  const last = await raw('sala-cheia', 'Treze'); const lw = await last.next((m) => m.t === 'welcome');
  check(lw && lw.max === 13 && lw.peers.length === 12, 'a 13ª pessoa entra (o servidor avisa o máximo de 13)');
  const over = await raw('sala-cheia', 'Catorze');
  const er = await over.next((m) => m.t === 'error');
  check(er.code === 'sala-cheia', 'a 14ª pessoa é recusada com “sala-cheia”');

  // código inválido
  const bad = await raw('x', 'Zé');
  const eb = await bad.next((m) => m.t === 'error');
  check(eb.code === 'codigo-invalido', 'código curto demais é recusado');

  // mensagem enorme derruba só quem mandou
  const big = await raw('sala-grande', 'Gigante'); await big.next((m) => m.t === 'welcome');
  big.send({ t: 'chat', text: 'a'.repeat(70000) });
  await sleep(500);
  check(big.closed, 'mensagem acima de 64 KB derruba a conexão');
  check(!a.closed, 'os outros clientes não são afetados');

  // lixo no meio não derruba o servidor
  const junk = await raw('sala-lixo', 'Lixo'); await junk.next((m) => m.t === 'welcome');
  junk.ws.send('isso não é json'); junk.ws.send('{"t":123}'); junk.ws.send('null');
  await sleep(200);
  const ping = await fetch(`${BASE}/health`).then((r) => r.text());
  check(ping === 'ok' && !junk.closed, 'mensagens inválidas são ignoradas e o servidor continua de pé');

  for (const x of [a, ...fillers, last, over, junk]) try { x.ws.close(); } catch { /* ok */ }
}


/* ---------------------------------------------------- TURN (Cloudflare de mentira) */
const http = require('http');

function mockCloudflare() {
  const m = { reqs: [], mode: 'ok', user: 'u1', server: null, port: 0 };
  m.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      m.reqs.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body });
      if (m.mode === 'fail') { res.writeHead(500); return res.end('erro'); }
      if (m.mode === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ iceServers: [] })); }
      const turn = {
        urls: ['stun:stun.cloudflare.com:53', 'turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp',
          'turns:turn.cloudflare.com:5349?transport=tcp'],
        username: m.user, credential: 'cred-' + m.user,
      };
      let out;
      if (req.url.startsWith('/v1/turn/')) out = { iceServers: m.mode === 'object' ? turn : [{ urls: ['stun:stun.cloudflare.com:3478'] }, turn] };
      else out = [{ urls: ['stun:stun.relay.example:3478'] }, turn]; // estilo Metered: lista direto
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => m.server.listen(0, '127.0.0.1', () => { m.port = m.server.address().port; resolve(m); }));
}

async function iceOf(port, room = 'ice-' + Math.random().toString(36).slice(2, 8)) {
  const c = await raw(room, 'T', undefined, port);
  const w = await c.next((x) => x.t === 'welcome');
  c.ws.close();
  return w.ice;
}
const turnEntry = (ice) => ice.find((s) => (s.urls || []).some((u) => /^turns?:/.test(u)));

async function turnTests() {
  console.log('\n== TURN (Cloudflare simulada) ==');
  const cf = await mockCloudflare();
  const base = `http://127.0.0.1:${cf.port}`;
  const TOKEN = 'token-secreto-123';
  const staticIce = JSON.stringify([{ urls: ['stun:estatico.example:3478'] }]);
  const procs = [];
  try {
    // 1) caminho feliz: busca, formato do pedido, filtro da porta 53, sem vazar o token
    const p1 = PORT + 101;
    procs.push(await startServer({ CF_TURN_KEY_ID: 'chave123', CF_TURN_API_TOKEN: TOKEN, CF_API_BASE: base, ICE_SERVERS: staticIce, ICE_TTL_S: '3600', ICE_REFRESH_MS: '900', ICE_RETRY_MS: '300' }, p1, true));
    await sleep(300);
    const r0 = cf.reqs[0] || {};
    check(r0.method === 'POST' && r0.url === '/v1/turn/keys/chave123/credentials/generate-ice-servers', 'TURN: pede as credenciais no endereço certo da Cloudflare', `${r0.method} ${r0.url}`);
    check(r0.auth === `Bearer ${TOKEN}`, 'TURN: envia o token no cabeçalho Authorization');
    check(JSON.parse(r0.body || '{}').ttl === 3600, 'TURN: pede credenciais com validade (ttl) definida', r0.body);
    let ice = await iceOf(p1);
    check(ice[0] && ice[0].urls[0] === 'stun:estatico.example:3478', 'TURN: os servidores fixos continuam na frente da lista');
    const t1 = turnEntry(ice);
    check(!!t1 && t1.username === 'u1' && t1.credential === 'cred-u1', 'TURN: o cliente recebe usuário e senha temporários do relay');
    check(t1 && t1.urls.some((u) => u.startsWith('turns:')) && t1.urls.some((u) => u.includes(':3478?transport=udp')), 'TURN: mantém UDP 3478 e TURN sobre TLS');
    check(!ice.some((x) => (x.urls || []).some((u) => /:53(\?|$)/.test(u))), 'TURN: endereços da porta 53 (bloqueada nos navegadores) são removidos');
    check(!JSON.stringify(ice).includes(TOKEN) && !procs[0].logs.includes(TOKEN), 'TURN: o token da API nunca vai para os clientes nem para o log');

    // 2) renovação: credenciais novas passam a valer sozinhas
    cf.user = 'u2';
    await sleep(1300);
    ice = await iceOf(p1);
    check((turnEntry(ice) || {}).username === 'u2', 'TURN: as credenciais são renovadas sozinhas');

    // 3) a Cloudflare cai: continua com as últimas credenciais e volta quando ela volta
    cf.mode = 'fail';
    await sleep(1300);
    ice = await iceOf(p1);
    check((turnEntry(ice) || {}).username === 'u2', 'TURN: se a renovação falhar, segue com as credenciais anteriores');
    check(/não consegui buscar/.test(procs[0].logs), 'TURN: a falha aparece no log do servidor');
    cf.mode = 'ok'; cf.user = 'u3';
    await sleep(900);
    ice = await iceOf(p1);
    check((turnEntry(ice) || {}).username === 'u3', 'TURN: quando a Cloudflare volta, o servidor se recupera sozinho');

    // 4) já nasce com a Cloudflare fora do ar: sala funciona só com STUN e o relay entra depois
    cf.mode = 'fail';
    const p2 = PORT + 102;
    procs.push(await startServer({ CF_TURN_KEY_ID: 'chave123', CF_TURN_API_TOKEN: TOKEN, CF_API_BASE: base, ICE_SERVERS: staticIce, ICE_RETRY_MS: '300' }, p2, true));
    await sleep(300);
    ice = await iceOf(p2);
    check(!turnEntry(ice) && ice.length === 1, 'TURN: com a Cloudflare fora do ar na partida, a sala abre só com STUN');
    cf.mode = 'object'; cf.user = 'u4';
    await sleep(900);
    ice = await iceOf(p2);
    check((turnEntry(ice) || {}).username === 'u4', 'TURN: aceita a resposta da Cloudflare com um único objeto e entra depois');

    // 5) resposta vazia não apaga nada nem derruba o servidor
    cf.mode = 'empty';
    const p3 = PORT + 103;
    procs.push(await startServer({ CF_TURN_KEY_ID: 'chave123', CF_TURN_API_TOKEN: TOKEN, CF_API_BASE: base, ICE_SERVERS: staticIce, ICE_RETRY_MS: '300' }, p3, true));
    await sleep(300);
    ice = await iceOf(p3);
    check(ice.length === 1 && /nenhum servidor utilizável/.test(procs[2].logs), 'TURN: resposta sem servidores é registrada e ignorada');

    // 6) outro serviço (ICE_URL, ex.: Metered): GET numa lista pronta
    cf.mode = 'ok'; cf.user = 'm1'; cf.reqs.length = 0;
    const p4 = PORT + 104;
    procs.push(await startServer({ ICE_URL: `${base}/api/ice?apiKey=abc`, ICE_SERVERS: staticIce }, p4, true));
    await sleep(300);
    ice = await iceOf(p4);
    const g = cf.reqs.find((r) => r.url.startsWith('/api/ice'));
    check(g && g.method === 'GET' && g.url === '/api/ice?apiKey=abc', 'TURN: ICE_URL é buscado por GET', g ? `${g.method} ${g.url}` : 'nenhum pedido');
    check((turnEntry(ice) || {}).username === 'm1' && ice.some((s) => s.urls.includes('stun:stun.relay.example:3478')), 'TURN: lista no formato do Metered é aceita');

    // 7) coturn próprio com segredo compartilhado (sem nenhum serviço externo)
    const p5 = PORT + 105, SECRET = 'segredo-do-coturn-xyz';
    procs.push(await startServer({ TURN_URL: 'turn:203.0.113.7:3478?transport=udp, turn:203.0.113.7:3478?transport=tcp', TURN_SECRET: SECRET, ICE_SERVERS: staticIce, ICE_TTL_S: '7200' }, p5, true));
    ice = await iceOf(p5);
    const own = turnEntry(ice);
    const expiry = own ? Number(own.username.split(':')[0]) : 0, nowS = Math.floor(Date.now() / 1000);
    check(!!own && /^\d+:resenha$/.test(own.username) && Math.abs(expiry - (nowS + 7200)) < 30, 'coturn próprio: usuário temporário "<validade>:resenha" com a validade pedida', own && own.username);
    const want = own ? require('crypto').createHmac('sha1', SECRET).update(own.username).digest('base64') : '';
    check(!!own && own.credential === want, 'coturn próprio: senha = base64(HMAC-SHA1(segredo, usuário)), o formato que o coturn confere');
    check(own && own.urls.length === 2 && own.urls[1] === 'turn:203.0.113.7:3478?transport=tcp', 'coturn próprio: aceita lista de endereços (UDP e TCP) e limpa espaços');
    check(!JSON.stringify(ice).includes(SECRET) && !procs[4].logs.includes(SECRET), 'coturn próprio: o segredo nunca vai para os clientes nem para o log');
    check(ice[0].urls[0] === 'stun:estatico.example:3478', 'coturn próprio: os servidores fixos continuam na frente');
  } finally {
    for (const p of procs) try { p.kill(); } catch { /* ok */ }
    cf.server.close();
  }
}

/* --------------------------------------------------------------- navegador */
function stubScreen() {
  // Simula o seletor de tela (que não existe sem interface): canvas animado + tom de áudio.
  navigator.mediaDevices.getDisplayMedia = async (opts) => {
    window.__asked = JSON.stringify(opts);
    (window.__askedAll = window.__askedAll || []).push(JSON.parse(JSON.stringify(opts || {})));
    if (window.__reject) { const [n, m] = window.__reject; throw new DOMException(m, n); } // simula falhas do sistema
    const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 720;
    const g = cv.getContext('2d'); let x = 0;
    setInterval(() => { g.fillStyle = '#123'; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#fc4'; g.fillRect((x += 12) % 1200, 300, 80, 80); g.fillStyle = '#fff'; g.font = '48px sans-serif'; g.fillText('TELA COMPARTILHADA', 60, 120); }, 40);
    const vs = cv.captureStream(25);
    const ctx = new AudioContext(); const osc = ctx.createOscillator(); osc.frequency.value = 440;
    const dst = ctx.createMediaStreamDestination(); osc.connect(dst); osc.start();
    const vt = vs.getVideoTracks()[0];
    const at = dst.stream.getAudioTracks()[0];
    // Como o Chrome novo: se pediram restrictOwnAudio e ele sabe fazer, a faixa de áudio informa isso nas configurações
    if (opts && opts.audio && opts.audio.restrictOwnAudio === true && !window.__ignoreOwn) { const ga = at.getSettings.bind(at); at.getSettings = () => ({ ...ga(), restrictOwnAudio: true }); }
    if (window.__muted) Object.defineProperty(vt, 'muted', { get: () => true });
    // O que o navegador devolve: por padrão o tipo pedido (janela, aba ou tela inteira); window.__surface força outro (null = não informa)
    if (window.__surface !== null) { const surf = window.__surface === undefined ? ((opts && opts.video && opts.video.displaySurface) || 'window') : window.__surface; const gs = vt.getSettings.bind(vt); vt.getSettings = () => ({ ...gs(), displaySurface: surf }); }
    return new MediaStream(opts && opts.audio === false ? [vt] : [vt, at]); // sem áudio pedido, o navegador não entrega
  };
  const sc0 = navigator.mediaDevices.getSupportedConstraints.bind(navigator.mediaDevices);
  navigator.mediaDevices.getSupportedConstraints = () => ({ ...sc0(), restrictOwnAudio: window.__noRestrict ? undefined : true });
}

// Liga/desliga a transmissão como a pessoa faria: botão -> janela de escolha -> "Transmitir".
async function toggleShare(p) {
  await p.click('#bScr');
  if (await p.evaluate(() => document.getElementById('shareDlg').open)) await p.click('#btnShareGo');
}
// Sem 'manual', o amigo assiste sozinho (preferência "assistir automaticamente"); com 'manual', só ao clicar em "Assistir".
const seedAuto = () => () => { try { const k = 'resenha.prefs'; const v = JSON.parse(localStorage.getItem(k) || '{}'); if (v.autoWatch === undefined) { v.autoWatch = true; localStorage.setItem(k, JSON.stringify(v)); } } catch { /* ok */ } };

async function openPeer(browser, name, code, manual = false, extra = null, init = null, beforeJoin = null) {
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'], viewport: { width: 1100, height: 700 } });
  await ctx.addInitScript(stubScreen);
  if (!manual) await ctx.addInitScript(seedAuto());
  if (init) await ctx.addInitScript(init);
  if (extra) await ctx.addInitScript((e) => { try { const k = 'resenha.prefs'; const v = JSON.parse(localStorage.getItem(k) || '{}'); localStorage.setItem(k, JSON.stringify({ ...v, ...e })); } catch { /* ok */ } }, extra);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(BASE + '/');
  if (beforeJoin) await beforeJoin(page);
  await page.fill('#name', name);
  await page.fill('#code', code);
  await page.click('#joinBtn');
  await page.waitForSelector('#room:not([hidden])');
  const id = await page.waitForFunction(() => window.__resenha.S.id, null, { timeout: 8000 }).then((h) => h.jsonValue());
  return { page, ctx, errors, name, id };
}

const bytes = (page, peerId, role) => page.evaluate(async ([pid, r]) => {
  const p = window.__resenha.S.peers.get(pid); if (!p || !p.pc) return -1;
  const tr = p.pc.getTransceivers()[r]; if (!tr) return -1;
  let n = 0; (await p.pc.getStats(tr.receiver.track)).forEach((s) => { if (s.type === 'inbound-rtp') n += s.bytesReceived; });
  return n;
}, [peerId, role]);

async function growing(page, peerId, role, ms = 1500) {
  const a = await bytes(page, peerId, role); await sleep(ms); const b = await bytes(page, peerId, role);
  return { a, b, ok: b > a && a >= 0 };
}
const until = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout }).then(() => true).catch(() => false);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };

async function browserTests() {
  console.log('\n== Navegador (3 pessoas) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--autoplay-policy=no-user-gesture-required'],
  });
  const code = 'teste-' + Math.floor(Math.random() * 9000 + 1000);
  const A = await openPeer(browser, 'Ana', code);
  const B = await openPeer(browser, 'Bruno', code);
  const C = await openPeer(browser, 'Carla', code);
  const all = [A, B, C];

  if (SHOTS) {
    const lp = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await lp.goto(BASE + '/'); await shot(lp, '1-entrada'); await lp.setViewportSize({ width: 390, height: 780 }); await shot(lp, '1b-entrada-celular'); await lp.close();
  }

  const connected = (n) => { const ps = [...window.__resenha.S.peers.values()]; return ps.length === n && ps.every((p) => p.pc && p.pc.connectionState === 'connected') && window.__resenha.tiles.size === n + 1; };
  for (const p of all) check(await until(p.page, connected, 2), `${p.name}: conectado às outras 2 pessoas`);

  // voz
  for (const p of all) for (const q of all) if (p !== q) {
    const g = await growing(p.page, q.id, 0, 800);
    check(g.ok, `${p.name} recebe a voz de ${q.name}`, JSON.stringify(g));
  }

  // câmera do Bruno
  await B.page.click('#bCam');
  for (const p of [A, C]) {
    const ok = await until(p.page, (id) => { const t = window.__resenha.tiles.get(id); return t && !t.el.classList.contains('novideo') && t.video.videoWidth > 0; }, B.id);
    check(ok, `${p.name} vê a câmera do Bruno`);
  }

  // tela da Ana, com a câmera do Bruno ligada ao mesmo tempo
  await toggleShare(A.page);
  for (const p of [B, C]) {
    const ok = await until(p.page, (id) => { const t = window.__resenha.tiles.get(id + ':s'); return t && t.video.videoWidth > 0; }, A.id);
    check(ok, `${p.name} vê a tela da Ana`);
    check(await until(p.page, (id) => window.__resenha.tiles.get(id + ':s').el.classList.contains('focused'), A.id, 3000), `${p.name}: a tela da Ana vira o destaque`);
    const g = await growing(p.page, A.id, 3, 1200);
    check(g.ok, `${p.name} recebe o som da tela da Ana`, JSON.stringify(g));
  }
  const camWhileShare = await growing(C.page, B.id, 1, 1500);
  check(camWhileShare.ok, 'câmera do Bruno segue chegando na Carla enquanto a Ana compartilha a tela');
  const voiceWhileShare = await growing(C.page, A.id, 0, 1000);
  check(voiceWhileShare.ok, 'voz da Ana segue chegando na Carla durante a transmissão');
  check(await A.page.evaluate(() => !document.getElementById('live').hidden), 'Ana vê o aviso “você está transmitindo”');
  await sleep(600);
  await shot(B.page, '2-sala-tela-em-destaque');

  // silenciar
  await A.page.click('#bMic');
  check(await until(B.page, (id) => window.__resenha.S.peers.get(id).state.mic === false, A.id, 4000), 'silenciar a Ana aparece para os outros');

  // regra do som: só o da janela; nunca o do computador inteiro
  const asked = JSON.parse(await A.page.evaluate(() => window.__asked));
  check(asked.windowAudio === 'window' && asked.systemAudio === 'exclude' && asked.video.displaySurface === 'window', 'a tela pede ao navegador só o áudio da janela (windowAudio) e nenhum som do sistema (systemAudio)', JSON.stringify(asked));
  check(await A.page.evaluate(() => !!window.__resenha.L.scrA && window.__resenha.L.scrV.getSettings().displaySurface === 'window'), 'janela escolhida: o som dela é mantido');
  await toggleShare(A.page); await sleep(500);
  for (const [surface, aud, txt] of [['monitor', false, /daria eco/], ['browser', true, null], [undefined, false, /não consegui confirmar/]]) {
    await A.page.evaluate((s) => { window.__surface = s === undefined ? null : s; document.getElementById('toast').hidden = true; }, surface === undefined ? null : surface);
    await toggleShare(A.page); await sleep(600);
    const r = await A.page.evaluate(() => ({ live: !!window.__resenha.L.scrV, audio: !!window.__resenha.L.scrA, tx: !!window.__resenha.S.peers.values().next().value.pc.getTransceivers()[3].sender.track, toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent }));
    const nome = surface === undefined ? 'sem informar o que foi escolhido' : surface === 'monitor' ? 'tela inteira' : 'aba do navegador';
    check(r.live && r.audio === aud && r.tx === aud, `${nome}: ${aud ? 'o som é mantido' : 'o som NÃO é compartilhado (descartado e nada sai para os amigos)'}`, JSON.stringify(r));
    if (txt) check(txt.test(r.toast), `${nome}: o app explica por que está sem som`, r.toast);
    await toggleShare(A.page); await sleep(400);
  }
  await A.page.evaluate(() => { window.__surface = undefined; });
  await toggleShare(A.page);
  check(await until(A.page, () => !!window.__resenha.L.scrA, null, 5000), 'voltando a escolher uma janela, o som volta');
  check((await growing(B.page, A.id, 2, 1500)).ok, 'o vídeo da tela volta a chegar nos amigos');

  // estatísticas da conexão (desligadas por padrão; Ana e Bruno ligam)
  check(await C.page.evaluate(() => [...window.__resenha.tiles.values()].every((t) => t.stats.hidden)), 'estatísticas vêm desligadas por padrão');
  for (const p of [A, B]) {
    await p.page.click('#bSet'); await sleep(200);
    await p.page.click('#chkStats'); await p.page.keyboard.press('Escape');
  }
  check(await until(A.page, (id) => { const t = window.__resenha.tiles.get(id); return t && !t.stats.hidden && /recebendo \d+×\d+ · \d+ fps/.test(t.stats.textContent) && /ligação direta/.test(t.stats.textContent); }, B.id, 6000),
    'Ana vê no vídeo do Bruno: resolução, quadros por segundo e que a ligação é direta');
  check(await until(B.page, () => /enviando \d+×\d+ · \d+ fps.*limite:/.test(window.__resenha.tiles.get('me').stats.textContent), null, 6000),
    'Bruno vê o que ele mesmo está enviando (fps, limite) na sua câmera');
  check(await until(B.page, (id) => { const t = window.__resenha.tiles.get(id + ':s'); return t && /recebendo/.test(t.stats.textContent); }, A.id, 6000), 'a tela da Ana também mostra estatísticas');
  check(await until(A.page, async () => /sua tela \(enviando\).*alvo \d+ kbps.*codificador VP8/.test(await window.__resenha.buildDiag()), null, 10000), 'quem transmite vê alvo de envio e o codificador usado (para achar a causa de um fps baixo)', await A.page.evaluate(async () => (await window.__resenha.buildDiag()).split('\n').filter((l) => /sua tela/.test(l)).join(' | ')));
  check(await until(B.page, (id) => /recebendo.*decodificador/.test(window.__resenha.tiles.get(id + ':s').stats.textContent), A.id, 8000), 'quem assiste vê o decodificador');
  check(await A.page.evaluate(async () => /codificador/.test(await window.__resenha.buildDiag())), 'o diagnóstico copiado inclui o codificador');
  check(await until(B.page, () => /prévia \d+×\d+ · \d+ fps · \d+ ms da captura à tela/.test(window.__resenha.tiles.get('me').stats.textContent), null, 8000),
    'a prévia da própria câmera mostra resolução, fps e o atraso da captura até a tela', await B.page.evaluate(() => window.__resenha.tiles.get('me').stats.textContent));
  const prevLat = await B.page.evaluate(() => Number((window.__resenha.tiles.get('me').stats.textContent.match(/(\d+) ms da captura/) || [])[1]));
  check(prevLat >= 0 && prevLat < 300, 'o atraso da prévia no app é pequeno (< 300 ms) no teste', String(prevLat));
  await shot(B.page, '2b-estatisticas');
  await B.page.click('#bSet'); await sleep(200);
  await B.page.click('#btnDiag');
  check(await until(B.page, () => /Diagnóstico copiado/.test(document.getElementById('toast').textContent), null, 8000), 'botão “Copiar diagnóstico” avisa que copiou');
  const diag = await B.page.evaluate(() => navigator.clipboard.readText()).catch((e) => String(e));
  check(/Resenha · diagnóstico/.test(diag) && /servidor TURN: NÃO/.test(diag) && /ligação com Ana: connected/.test(diag) && /ligação direta/.test(diag) && /tela de Ana/.test(diag),
    'o diagnóstico copiado traz TURN sim/não, estado de cada ligação, tipo de ligação e estatísticas', diag.slice(0, 300));
  check(!/[0-9a-f]{8}:s|undefined|NaN/.test(diag), 'o diagnóstico não mostra ids internos, undefined nem NaN', diag);
  await B.page.keyboard.press('Escape');
  for (const p of [A, B]) { await p.page.click('#bSet'); await sleep(200); await p.page.click('#chkStats'); await p.page.keyboard.press('Escape'); }
  check(await A.page.evaluate(() => [...window.__resenha.tiles.values()].every((t) => t.stats.hidden && t.stats.textContent === '')), 'desligar as estatísticas limpa o texto dos vídeos');

  // chat
  await B.page.click('#bChat');
  await B.page.fill('#chatInput', 'olá, pessoal <b>teste</b>');
  await B.page.press('#chatInput', 'Enter');
  for (const p of [A, C, B]) {
    const ok = await until(p.page, () => [...document.querySelectorAll('#msgs li')].some((li) => li.textContent.includes('olá, pessoal <b>teste</b>')), null, 4000);
    check(ok, `${p.name} recebe a mensagem (e o HTML aparece como texto)`);
  }
  check(await until(A.page, () => document.getElementById('bChat').dataset.badge === '1', null, 3000), 'Ana vê 1 mensagem não lida no botão do chat');
  check(await B.page.evaluate(() => document.querySelectorAll('#msgs b').length > 0 && !document.querySelector('#msgs li b b')), 'mensagem não injeta HTML');

  // economia: Carla minimiza => os outros param de mandar vídeo para ela (só depois de 6 s escondida)
  const hideC = () => C.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
  const showC = () => C.page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  const rxFlag = (page) => page.evaluate((id) => { const p = window.__resenha.S.peers.get(id); return [p.rxVideo, p.pc.getTransceivers()[2].sender.getParameters().encodings[0].active]; }, C.id);
  await hideC(); await sleep(2000);
  check(JSON.stringify(await rxFlag(A.page)) === '[true,true]', 'modo economia: esconder a janela por pouco tempo (alt-tab) não corta o vídeo');
  await showC(); await sleep(5000); // o prazo de 6 s já teria vencido se o cronômetro não fosse cancelado
  check(JSON.stringify(await rxFlag(A.page)) === '[true,true]', 'modo economia: voltar antes de 6 s cancela o pedido para parar');
  await hideC();
  const paused = await until(A.page, (id) => { const p = window.__resenha.S.peers.get(id); return p.rxVideo === false && p.pc.getTransceivers()[2].sender.getParameters().encodings[0].active === false; }, C.id, 10000);
  check(paused, 'modo economia: depois de 6 s minimizada, a Ana para de enviar vídeo/tela para a Carla');
  const toB = await B.page.evaluate((id) => window.__resenha.S.peers.get(id).pc.getTransceivers()[1].sender.getParameters().encodings[0].active, A.id);
  check(toB === true, 'modo economia: o envio para quem está olhando não é afetado');
  await showC();
  check(await until(A.page, (id) => window.__resenha.S.peers.get(id).rxVideo === true, C.id, 4000), 'ao voltar, o vídeo é retomado na hora');
  const resumed = await growing(C.page, A.id, 2, 1500);
  check(resumed.ok, 'a tela da Ana volta a chegar na Carla');

  // queda do servidor de sinalização: ligações já abertas continuam e o lugar é mantido
  const idBefore = C.id;
  await C.page.evaluate(() => window.__resenha.S.ws.close());
  const back = await until(C.page, () => window.__resenha.S.ws && window.__resenha.S.ws.readyState === 1 && window.__resenha.S.retry === 0 && window.__resenha.S.welcomed, null, 8000);
  check(back, 'Carla reconecta sozinha ao servidor');
  check(await C.page.evaluate(() => window.__resenha.S.id) === idBefore, 'Carla mantém o mesmo lugar na sala');
  await sleep(500);
  check(await A.page.evaluate((id) => window.__resenha.S.peers.has(id) && window.__resenha.S.peers.get(id).pc.connectionState === 'connected', C.id), 'a chamada com a Carla não caiu para a Ana');
  check((await growing(C.page, B.id, 1, 1200)).ok, 'câmera do Bruno continua chegando na Carla depois da reconexão');

  // quadros por segundo da tela: fixo em 60, em qualquer qualidade (sem opção para mudar)
  const encOf = (page, pid) => page.evaluate((id) => { const e = window.__resenha.S.peers.get(id).pc.getTransceivers()[2].sender.getParameters().encodings[0]; return [e.maxFramerate, e.maxBitrate]; }, pid);
  const setQ = async (v) => { await A.page.click('#bSet'); await sleep(200); await A.page.selectOption('#selScrQ', v); await A.page.keyboard.press('Escape'); await sleep(300); };
  check(await A.page.evaluate(() => !document.getElementById('selScrFps')), 'não existe mais opção de quadros por segundo (120/144 removidos)');
  const brs = {};
  for (const q of ['leve', 'equilibrado', 'alta']) {
    await setQ(q);
    const [f, br] = await encOf(A.page, B.id); brs[q] = br;
    check(f === 60 && (await encOf(A.page, C.id))[0] === 60, `tela: qualidade “${q}” envia sempre 60 quadros por segundo`, String(f));
  }
  check(brs.leve < brs.equilibrado && brs.equilibrado <= brs.alta, 'tela: qualidade maior libera mais banda', JSON.stringify(brs));
  await setQ('equilibrado');
  check((await A.page.evaluate(() => window.__resenha.L.scrV.readyState)) === 'live', 'tela: trocar a qualidade no meio não derruba a transmissão');
  check((await growing(B.page, A.id, 2, 1200)).ok, 'tela: o vídeo continua chegando depois de trocar a qualidade');
  check(await A.page.evaluate(() => window.__resenha.S.maxScreens === 0), 'servidor sem relay com cota: sem limite de transmissões de tela');

  // fim da transmissão
  await toggleShare(A.page);
  for (const p of [B, C]) check(await until(p.page, (id) => !window.__resenha.tiles.has(id + ':s'), A.id, 5000), `${p.name}: tela da Ana some ao parar`);
  await sleep(500);
  await shot(A.page, '3-sala-grade');

  // ajustes
  await A.page.click('#bSet'); await sleep(300); await shot(A.page, '4-ajustes');
  const opts = await A.page.evaluate(() => ({ mic: document.getElementById('selMic').options.length, cam: document.getElementById('selCam').options.length }));
  check(opts.mic >= 1 && opts.cam >= 1, 'ajustes listam microfones e câmeras', JSON.stringify(opts));
  await A.page.keyboard.press('Escape');

  // celular
  await C.page.setViewportSize({ width: 390, height: 780 }); await sleep(400);
  await shot(C.page, '5-sala-celular');
  await C.page.setViewportSize({ width: 1100, height: 700 });

  // memória (aproximada: todos os Chromium juntos, 3 pessoas, câmera + chamada ativas)
  try {
    const rss = execSync("ps -eo rss,args | grep -E 'chrom' | grep -v grep | awk '{s+=$1} END {print int(s/1024)}'").toString().trim();
    const heaps = [];
    for (const p of all) heaps.push(Math.round(await p.page.evaluate(() => performance.memory.usedJSHeapSize / 1048576)));
    console.log(`  info  RAM total dos 3 navegadores de teste (com o motor completo do Chrome): ~${rss} MB; memória JS de cada página da Resenha: ${heaps.join(' / ')} MB`);
  } catch { /* sem ps */ }

  // sair
  await B.page.click('#bLeave');
  check(await until(B.page, () => !document.getElementById('lobby').hidden), 'Bruno volta à tela de entrada ao sair');
  check(await B.page.evaluate(() => window.__resenha.S.peers.size === 0 && window.__resenha.tiles.size === 0 && !window.__resenha.L.mic && !window.__resenha.L.cam), 'ao sair, câmera, microfone e ligações são liberados');
  for (const p of [A, C]) check(await until(p.page, () => window.__resenha.S.peers.size === 1 && window.__resenha.tiles.size === 2, null, 5000), `${p.name} vê que o Bruno saiu`);

  // sala cheia pelo navegador
  const extra = [];
  const fcode = 'cheia-' + Math.floor(Math.random() * 9000 + 1000);
  for (let i = 0; i < 13; i++) { const w = await raw(fcode, 'F' + i); await w.next((m) => m.t === 'welcome'); extra.push(w); }
  const D = await browser.newContext({ permissions: ['camera', 'microphone'] }).then((c) => c.newPage());
  await D.goto(BASE + '/'); await D.fill('#name', 'Dani'); await D.fill('#code', fcode); await D.click('#joinBtn');
  check(await until(D, () => !document.getElementById('lobby').hidden && /cheia/.test(document.getElementById('lobbyErr').textContent), null, 6000), 'sala cheia: a interface volta à entrada com aviso claro');
  extra.forEach((w) => w.ws.close());

  for (const p of all) check(p.errors.length === 0, `${p.name}: nenhum erro no console`, p.errors.slice(0, 3).join(' | '));
  await browser.close();
}



async function limitServerTests() {
  console.log('\n== Limite de transmissões de tela (servidor) ==');
  const port = PORT + 110;
  const srv = await startServer({ MAX_SCREENS: '2' }, port, true);
  try {
    const cs = [];
    for (const n of ['A', 'B', 'C', 'D']) { const c = await raw('limite-sala', n, undefined, port); const w = await c.next((m) => m.t === 'welcome'); c.id = w.id; c.welcome = w; cs.push(c); }
    const [a, b, c, d] = cs;
    check(a.welcome.limits && a.welcome.limits.screens === 2, 'boas-vindas informam o limite de 2 transmissões');
    a.send({ t: 'state', state: { mic: true, cam: false, screen: true } });
    await b.next((m) => m.t === 'state' && m.id === a.id && m.state.screen === true);
    b.send({ t: 'state', state: { mic: true, cam: false, screen: true } });
    await a.next((m) => m.t === 'state' && m.id === b.id && m.state.screen === true);
    check(true, 'duas pessoas conseguem transmitir a tela ao mesmo tempo');
    c.send({ t: 'state', state: { mic: true, cam: true, screen: true } });
    const lim = await c.next((m) => m.t === 'limit');
    check(lim.what === 'screen' && lim.max === 2, 'a terceira transmissão é recusada com aviso ao pedinte');
    await sleep(300);
    const seen = d.msgs.filter((m) => m.t === 'state' && m.id === c.id);
    check(seen.length === 1 && seen[0].state.screen === false && seen[0].state.cam === true, 'os outros não veem a terceira tela; a câmera dela segue valendo', JSON.stringify(seen));
    a.send({ t: 'state', state: { mic: false, cam: false, screen: true } });
    await sleep(300);
    check(!a.msgs.some((m) => m.t === 'limit'), 'quem já está transmitindo não é barrado ao mudar câmera/microfone');
    a.send({ t: 'state', state: { mic: true, cam: false, screen: false } });
    await c.next((m) => m.t === 'state' && m.id === a.id && m.state.screen === false);
    c.msgs.length = 0;
    c.send({ t: 'state', state: { mic: true, cam: false, screen: true } });
    await d.next((m) => m.t === 'state' && m.id === c.id && m.state.screen === true);
    check(!c.msgs.some((m) => m.t === 'limit'), 'quando uma tela para, a próxima pessoa consegue transmitir');
    // simultâneo: duas tentativas ao mesmo tempo para a última vaga
    b.send({ t: 'state', state: { mic: true, cam: false, screen: false } });
    await c.next((m) => m.t === 'state' && m.id === b.id && m.state.screen === false);
    a.msgs.length = 0; d.msgs.length = 0;
    a.send({ t: 'state', state: { mic: true, cam: false, screen: true } });
    d.send({ t: 'state', state: { mic: true, cam: false, screen: true } });
    await sleep(500);
    const denied = [a, d].filter((x) => x.msgs.some((m) => m.t === 'limit')).length;
    check(denied === 1, 'duas tentativas ao mesmo tempo para a última vaga: só uma passa', String(denied));
    cs.forEach((x) => x.ws.close());
  } finally { srv.kill(); }

  // limite automático conforme o tipo de relay
  const lim = async (env, off) => { const p = await startServer({ ...env }, PORT + off, true); try { const c = await raw('auto-' + off, 'T', undefined, PORT + off); const w = await c.next((m) => m.t === 'welcome'); c.ws.close(); return { screens: w.limits.screens, log: p.logs }; } finally { p.kill(); } };
  const dead = { CF_API_BASE: 'http://127.0.0.1:1', ICE_RETRY_MS: '60000' };
  const cf = await lim({ CF_TURN_KEY_ID: 'k', CF_TURN_API_TOKEN: 't', ...dead }, 111);
  check(cf.screens === 2 && /no máximo 2 pessoas/.test(cf.log), 'com Cloudflare configurada, o limite automático é 2 transmissões');
  const mt = await lim({ ICE_URL: 'http://127.0.0.1:1/x', ICE_RETRY_MS: '60000' }, 112);
  check(mt.screens === 2, 'com ICE_URL (serviço com cota) o limite automático também é 2');
  const own = await lim({ TURN_URL: 'turn:203.0.113.7:3478', TURN_SECRET: 'x' }, 113);
  check(own.screens === 0 && /nenhum/.test(own.log), 'com coturn próprio (sem cota) não há limite');
  const none = await lim({}, 114);
  check(none.screens === 0, 'sem TURN nenhum, não há limite');
  const off = await lim({ CF_TURN_KEY_ID: 'k', CF_TURN_API_TOKEN: 't', MAX_SCREENS: '0', ...dead }, 115);
  check(off.screens === 0, 'MAX_SCREENS=0 tira o limite mesmo com Cloudflare');
  const five = await lim({ MAX_SCREENS: '5' }, 116);
  check(five.screens === 5, 'MAX_SCREENS=5 define o limite manualmente');
  const bad = await lim({ CF_TURN_KEY_ID: 'k', CF_TURN_API_TOKEN: 't', MAX_SCREENS: 'dois', ...dead }, 117);
  check(bad.screens === 2 && /não é um número/.test(bad.log), 'MAX_SCREENS inválido é avisado e mantém o limite automático');
}

/* --------------------------------------------- limite de telas no navegador */
async function limitBrowserTests() {
  console.log('\n== Limite de transmissões de tela (navegador) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const port = PORT + 120;
  const srv = await startServer({ MAX_SCREENS: '2' }, port, true);
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const code = 'lim-' + Math.floor(Math.random() * 9000 + 1000);
    const open = async (name) => {
      const ctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1100, height: 700 } });
      await ctx.addInitScript(stubScreen); await ctx.addInitScript(seedAuto());
      const page = await ctx.newPage(); page.on('pageerror', (e) => console.log('  erro de página:', e));
      await page.goto(`http://127.0.0.1:${port}/`); await page.fill('#name', name); await page.fill('#code', code); await page.click('#joinBtn');
      await page.waitForSelector('#room:not([hidden])'); await page.waitForFunction(() => window.__resenha.S.id, null, { timeout: 8000 });
      return page;
    };
    const A = await open('Ana'), B = await open('Bruno'), C = await open('Carla');
    for (const p of [A, B, C]) await p.waitForFunction(() => window.__resenha.S.peers.size === 2, null, { timeout: 15000 });
    check(await C.evaluate(() => window.__resenha.S.maxScreens) === 2, 'o app recebe o limite de transmissões do servidor');
    await toggleShare(A); await toggleShare(B);
    check(await until(C, () => [...window.__resenha.S.peers.values()].filter((p) => p.state.screen).length === 2, null, 8000), 'Ana e Bruno transmitem a tela ao mesmo tempo');
    await toggleShare(C); await sleep(400);
    const msg = await C.evaluate(() => ({ live: !!window.__resenha.L.scrV, toast: document.getElementById('toast').textContent, hidden: document.getElementById('toast').hidden }));
    check(!msg.live && !msg.hidden && /Já há 2 pessoas transmitindo a tela/.test(msg.toast), 'Carla é avisada antes mesmo de abrir o seletor de tela', JSON.stringify(msg));
    // contorna a checagem do app para provar que o servidor também barra
    await C.evaluate(() => { window.__resenha.S.maxScreens = 0; document.getElementById('toast').hidden = true; });
    await toggleShare(C);
    check(await until(C, () => !window.__resenha.L.scrV && /Já há 2 pessoas/.test(document.getElementById('toast').textContent), null, 6000), 'se o app deixar passar, o servidor recusa e o app desliga a transmissão da Carla');
    check(await A.evaluate(() => { const ps = [...window.__resenha.S.peers.values()]; const c = ps.find((p) => p.name === 'Carla'); return c && !c.state.screen; }), 'Carla não aparece como transmitindo para os outros');
    await toggleShare(B);
    check(await until(C, () => [...window.__resenha.S.peers.values()].filter((p) => p.state.screen).length === 1, null, 5000), 'Bruno para de transmitir');
    await C.evaluate(() => { window.__resenha.S.maxScreens = 2; });
    await toggleShare(C);
    check(await until(C, () => !!window.__resenha.L.scrV, null, 5000), 'com uma vaga livre, a Carla consegue transmitir');
    check(await until(A, () => [...window.__resenha.S.peers.values()].filter((p) => p.state.screen).length === 1 && window.__resenha.S.peers.size === 2, null, 5000), 'a tela da Carla aparece para a Ana');
  } finally { await browser.close(); srv.kill(); }
}


/* ------------------------------------------------ atualização automática do app */
async function updateTests() {
  console.log('\n== Atualização automática ==');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resenha-upd-'));
  const srcApp = path.join(__dirname, '..', 'app');
  const copyApp = (name) => { const d = path.join(tmp, name); fs.cpSync(srcApp, d, { recursive: true }); return d; };
  const getJson = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { r, j: await r.json().catch(() => null) }; };
  const servers = [];
  try {
    // --- servidor: versão da interface
    const dirA = copyApp('servidor');
    const p1 = PORT + 130;
    servers.push(await startServer({ APP_DIR: dirA }, p1, true));
    const v1 = await getJson(p1, '/version.json');
    check(v1.j && v1.j.app === 'resenha' && /^[0-9a-f]{8}$/.test(v1.j.build), '/version.json informa app e versão da interface (8 caracteres)', JSON.stringify(v1.j));
    check(v1.r.headers.get('access-control-allow-origin') === '*' && /no-store/.test(v1.r.headers.get('cache-control')), '/version.json libera o app instalado (CORS) e nunca é guardado em cache');
    const c = await raw('upd-sala', 'Ana', undefined, p1); const w = await c.next((m) => m.t === 'welcome'); c.ws.close();
    check(w.build === v1.j.build, 'as boas-vindas trazem a mesma versão');
    const css = await fetch(`http://127.0.0.1:${p1}/style.css`); const et = css.headers.get('etag');
    const again = await fetch(`http://127.0.0.1:${p1}/style.css`, { headers: { 'if-none-match': et } });
    check(!!et && again.status === 304, 'arquivos da interface usam ETag: segunda abertura responde 304 (rápida)');
    servers[0].kill(); await sleep(300);
    servers.push(await startServer({ APP_DIR: dirA }, p1 + 1, true));
    check((await getJson(p1 + 1, '/version.json')).j.build === v1.j.build, 'mesma interface => mesma versão, mesmo após reiniciar');
    servers[1].kill(); await sleep(300);
    fs.appendFileSync(path.join(dirA, 'app.js'), '\n// mudança\n');
    servers.push(await startServer({ APP_DIR: dirA }, p1 + 2, true));
    const v2 = await getJson(p1 + 2, '/version.json');
    check(v2.j.build !== v1.j.build, 'qualquer mudança nos arquivos muda a versão', `${v1.j.build} -> ${v2.j.build}`);

    // --- app instalado (file://): passa a mostrar a interface do servidor
    let chromium;
    try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando a parte do navegador'); return; }
    const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
    try {
      const srvPort = p1 + 3;
      servers.push(await startServer({}, srvPort, true));
      const installed = (name, serverHost) => {
        const d = copyApp(name);
        fs.writeFileSync(path.join(d, 'config.js'), `window.RESENHA_CONFIG = { server: ${JSON.stringify(serverHost)} };\n`);
        fs.writeFileSync(path.join(d, 'index.html'), fs.readFileSync(path.join(d, 'index.html'), 'utf8').replace('<title>Resenha</title>', '<title>Resenha INSTALADA ANTIGA</title>'));
        return d;
      };
      const open = async (dir, seed) => {
        const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
        if (seed) await ctx.addInitScript((sd) => { if (location.protocol === 'file:') localStorage.setItem('resenha.prefs', JSON.stringify(sd)); }, seed);
        const page = await ctx.newPage();
        await page.goto('file://' + path.join(dir, 'index.html'));
        return { page, ctx };
      };

      let t = await open(installed('inst-ok', `127.0.0.1:${srvPort}`), { name: 'Zé da Silva', scrQ: 'alta', cam: 'id-que-nao-deve-ir' });
      check(await until(t.page, () => location.protocol === 'http:', null, 8000), 'app instalado com servidor configurado passa a abrir a interface do servidor');
      await t.page.waitForFunction(() => window.__resenha, null, { timeout: 8000 });
      check(await t.page.evaluate(() => document.title === 'Resenha'), 'a interface mostrada é a do servidor (não a cópia antiga instalada)');
      const pr = await t.page.evaluate(() => ({ name: window.__resenha.prefs.name, q: window.__resenha.prefs.scrQ, cam: window.__resenha.prefs.cam, url: location.search }));
      check(pr.name === 'Zé da Silva' && pr.q === 'alta' && pr.cam === '' && pr.url === '', 'nome e qualidade vão junto; dispositivos não; o endereço fica limpo', JSON.stringify(pr));
      const ver = await t.page.evaluate(() => fetch('/version.json').then((r) => r.json()));
      check(await until(t.page, (b) => document.getElementById('verInfo').textContent.includes(b), ver.build, 4000), 'ajustes mostram a versão da interface', ver.build);
      await t.ctx.close();

      t = await open(installed('inst-morto', '127.0.0.1:1'));
      const t0 = Date.now();
      check(await until(t.page, () => getComputedStyle(document.documentElement).visibility === 'visible' && !document.getElementById('lobby').hidden, null, 6000), 'servidor fora do ar: o app volta a mostrar a cópia local');
      const waited = Date.now() - t0;
      check(await t.page.evaluate(() => location.protocol === 'file:' && document.title.includes('ANTIGA') && /local/.test(document.getElementById('verInfo').textContent)), 'servidor fora do ar: continua na cópia local e avisa que não há atualização', `${waited} ms`);
      await t.ctx.close();

      const other = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end('{"app":"outro"}'); });
      await new Promise((r) => other.listen(0, '127.0.0.1', r));
      t = await open(installed('inst-outro', `127.0.0.1:${other.address().port}`));
      await sleep(1500);
      check(await t.page.evaluate(() => location.protocol === 'file:' && getComputedStyle(document.documentElement).visibility === 'visible'), 'endereço que não é um servidor da Resenha: não troca de interface');
      await t.ctx.close(); other.close();

      t = await open(installed('inst-vazio', ''));
      await sleep(600);
      check(await t.page.evaluate(() => location.protocol === 'file:' && getComputedStyle(document.documentElement).visibility === 'visible' && document.getElementById('adv').open), 'sem servidor configurado: mostra a tela local pedindo o endereço, sem espera');
      await t.ctx.close();

      // --- aviso de versão nova com a janela aberta
      const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
      const pg = await ctx.newPage();
      await pg.goto(`http://127.0.0.1:${srvPort}/`); await pg.fill('#name', 'Rui'); await pg.fill('#code', 'versao-' + Math.floor(Math.random() * 9000 + 1000)); await pg.click('#joinBtn');
      await pg.waitForFunction(() => window.__resenha.S.id && window.__resenha.S.build, null, { timeout: 8000 });
      check(await pg.evaluate(() => !document.getElementById('toast').textContent.includes('versão nova') || document.getElementById('toast').hidden), 'versão igual: nenhum aviso');
      await pg.evaluate(() => { window.__resenha.S.build = 'antiga00'; window.__resenha.S.ws.close(); });
      check(await until(pg, () => /Saiu uma versão nova/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 9000), 'servidor atualizado com a janela aberta: avisa para reabrir, sem derrubar a chamada');
      check(await pg.evaluate(() => window.__resenha.S.welcomed && !document.getElementById('room').hidden), 'a pessoa continua na sala depois do aviso');
      await ctx.close();
    } finally { await browser.close(); }
  } finally { servers.forEach((x) => { try { x.kill(); } catch { /* ok */ } }); fs.rmSync(tmp, { recursive: true, force: true }); }
}


/* ------------------------------------------------ "Assistir" e janela de escolha */
async function watchTests() {
  console.log('\n== Transmissão estilo Discord (Assistir, escolha antes de transmitir) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const code = 'watch-' + Math.floor(Math.random() * 9000 + 1000);
    const A = await openPeer(browser, 'Ana', code, true);   // quem transmite
    const B = await openPeer(browser, 'Bruno', code, true); // só assiste se clicar
    const C = await openPeer(browser, 'Carla', code);       // assiste sozinha (preferência ligada)
    for (const p of [A, B, C]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 2, null, { timeout: 15000 });
    const asked = () => A.page.evaluate(() => JSON.parse(window.__asked));
    const dlg = (page) => page.evaluate(() => document.getElementById('shareDlg').open);

    // janela de escolha: abre, tem as 3 opções, cancelar não transmite
    await A.page.click('#bScr');
    check(await dlg(A.page), 'ao clicar em compartilhar, abre a janela de escolha em vez de já capturar');
    check(await A.page.evaluate(() => [...document.getElementById('selShareType').options].map((o) => o.value).join()) === 'window,browser,monitor-game,monitor', 'a janela oferece: janela, aba, tela inteira + som do jogo e tela inteira com todo o som (a opção sem som saiu)');
    check(await A.page.evaluate(() => document.getElementById('shareHint').textContent.length > 10), 'a janela explica como fica o som da opção escolhida');
    await shot(A.page, '7b-janela-transmitir');
    await A.page.click('#btnShareCancel');
    check(!(await dlg(A.page)) && await A.page.evaluate(() => !window.__resenha.L.scrV), 'cancelar não começa a transmitir');

    // falhas do seletor nunca ficam em silêncio
    for (const [n, m, re] of [['AbortError', 'Could not start video source', /não conseguiu começar a captura.*AbortError/], ['NotAllowedError', 'Permission denied by system', /Windows bloqueou a captura/], ['NotAllowedError', 'Permission denied', /Compartilhamento cancelado/], ['TypeError', 'algo estranho', /TypeError: algo estranho/]]) {
      await A.page.evaluate((r) => { window.__reject = r; document.getElementById('toast').hidden = true; }, [n, m]);
      await toggleShare(A.page);
      check(await until(A.page, (src) => { const t = document.getElementById('toast'); return !t.hidden && new RegExp(src).test(t.textContent); }, re.source, 3000), `falha ${n} (“${m}”) mostra um aviso claro`, await A.page.evaluate(() => document.getElementById('toast').textContent));
      check(await A.page.evaluate(() => !window.__resenha.L.scrV), `falha ${n}: não fica "transmitindo" sem transmitir`);
    }
    // seletor que nunca responde: avisa; captura sem quadros: avisa
    await A.page.evaluate(() => { window.RESENHA_CONFIG.pickerWaitMs = 1200; window.__reject = null; const orig = navigator.mediaDevices.getDisplayMedia; window.__orig = orig; navigator.mediaDevices.getDisplayMedia = () => new Promise(() => {}); document.getElementById('toast').hidden = true; });
    await A.page.click('#bScr'); await A.page.click('#btnShareGo');
    check(await until(A.page, () => /ainda não respondeu/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 4000), 'seletor que nunca responde: o app avisa');
    // com o pedido pendurado, nova tentativa não abre outro pedido: explica o que fazer
    await A.page.evaluate(() => { document.getElementById('toast').hidden = true; });
    await A.page.click('#bScr');
    check(await until(A.page, () => /Ainda há um pedido de captura em andamento/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 3000), 'pedido pendurado: nova tentativa explica o que fazer (F5)');
    check(await A.page.evaluate(() => !document.getElementById('shareDlg').open), 'pedido pendurado: não abre outra janela de escolha');
    await A.page.evaluate(() => { window.__resenha.S.sharePending = false; });
    await A.page.evaluate(() => { navigator.mediaDevices.getDisplayMedia = window.__orig; window.__muted = true; document.getElementById('toast').hidden = true; });
    await toggleShare(A.page);
    check(await until(A.page, () => /nenhuma imagem está chegando/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 8000), 'captura que não entrega quadros: o app avisa');
    check(await A.page.evaluate(async () => /passos da transmissão: .*captura recebida em \d+ ms: window.*transmissão no ar.*não entregou quadros/.test(await window.__resenha.buildDiag())), 'o diagnóstico mostra os passos da transmissão');
    check(await A.page.evaluate(async () => /aplicativo: navegador · captura de tela permitida/.test(await window.__resenha.buildDiag())), 'o diagnóstico diz se é o app instalado ou o navegador');
    await A.page.evaluate(() => { window.__muted = false; }); await toggleShare(A.page); await sleep(300);
    check(await A.page.evaluate(async () => /último erro: .*TypeError · algo estranho/.test(await window.__resenha.buildDiag())), 'o último erro de transmissão vai no diagnóstico');
    await A.page.evaluate(() => { window.__reject = null; });

    // tela inteira: com o som do computador (sem as vozes da Resenha), e o app lembra a escolha
    await A.page.click('#bScr'); await A.page.selectOption('#selShareType', 'monitor'); await A.page.selectOption('#selShareQ', 'alta');
    check(await A.page.evaluate(() => /áudio do sistema/.test(document.getElementById('shareHint').textContent)), 'tela inteira: a dica explica o som do computador e a caixa do sistema');
    await A.page.click('#btnShareGo');
    check(await until(A.page, () => !!window.__resenha.L.scrV, null, 5000), 'tela inteira: transmissão começa');
    let o = await asked();
    check(o.video.displaySurface === 'monitor' && o.video.frameRate.max === 60 && o.systemAudio === 'include' && o.windowAudio === undefined && o.monitorTypeSurfaces === undefined && o.audio && o.audio.restrictOwnAudio === true, 'tela inteira: pede o som do sistema SEM o som da própria Resenha (restrictOwnAudio) e 60 fps', JSON.stringify(o));
    check(await A.page.evaluate(() => window.__resenha.prefs.scrQ === 'alta' && window.__resenha.prefs.shareType === 'monitor'), 'o app lembra o tipo e a qualidade escolhidos');
    check(await A.page.evaluate(() => !!window.__resenha.L.scrA && window.__resenha.L.scrV.getSettings().displaySurface === 'monitor'), 'tela inteira: o som do computador é mantido');
    check(await A.page.evaluate(() => !!window.__resenha.S.peers.values().next().value.pc.getTransceivers()[3].sender.track), 'tela inteira: o som sai para os amigos');
    check((await growing(C.page, A.id, 3, 1500)).ok, 'tela inteira: a Carla recebe o som da tela');
    check(await A.page.evaluate(() => !document.getElementById('toast') || document.getElementById('toast').hidden || !/sem som/.test(document.getElementById('toast').textContent)), 'tela inteira com som: sem aviso de erro');
    await toggleShare(A.page); await sleep(300);

    // tela inteira, mas o navegador não sabe tirar o som da Resenha: não pede som (evita eco) e explica
    await A.page.evaluate(() => { window.__noRestrict = true; document.getElementById('toast').hidden = true; });
    await toggleShare(A.page);
    check(await until(A.page, () => !!window.__resenha.L.scrV, null, 5000), 'tela inteira sem filtro: a imagem sai mesmo assim');
    o = await asked();
    check(o.audio === false && o.video.displaySurface === 'monitor', 'tela inteira sem restrictOwnAudio: não pede som algum', JSON.stringify(o));
    check(await A.page.evaluate(() => !window.__resenha.L.scrA), 'tela inteira sem filtro: nenhum áudio é enviado');
    check(await until(A.page, () => /daria eco/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 3000), 'tela inteira sem filtro: o app explica por que está sem som');
    await toggleShare(A.page); await sleep(300);
    await A.page.evaluate(() => { window.__noRestrict = false; });

    // o navegador aceita o pedido mas não confirma o filtro nas configurações: som descartado
    await A.page.evaluate(() => { window.__ignoreOwn = true; document.getElementById('toast').hidden = true; });
    await toggleShare(A.page);
    check(await until(A.page, () => !!window.__resenha.L.scrV, null, 5000), 'tela inteira, filtro não confirmado: a imagem sai');
    check(await A.page.evaluate(() => !window.__resenha.L.scrA && !window.__resenha.S.peers.values().next().value.pc.getTransceivers()[3].sender.track), 'tela inteira, filtro não confirmado: o som é descartado (nada sai para os amigos)');
    check(await until(A.page, () => /daria eco/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 3000), 'tela inteira, filtro não confirmado: o app explica');
    await toggleShare(A.page); await sleep(300);
    await A.page.evaluate(() => { window.__ignoreOwn = false; });

    // o seletor do sistema não ofereceu som (caixa desmarcada): imagem sai e o aviso é outro
    await A.page.evaluate(() => { const g = navigator.mediaDevices.getDisplayMedia; window.__gdm = g; navigator.mediaDevices.getDisplayMedia = async (op) => g({ ...op, audio: false }); document.getElementById('toast').hidden = true; });
    await toggleShare(A.page);
    check(await until(A.page, () => /não ofereceu o som do computador/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 4000), 'tela inteira com a caixa de áudio do sistema desmarcada: o app avisa');
    await A.page.evaluate(() => { navigator.mediaDevices.getDisplayMedia = window.__gdm; });
    await toggleShare(A.page); await sleep(300);

    // tela inteira + som só de um jogo (sem Discord): dois passos
    const startGame = async () => { await A.page.evaluate(() => { document.getElementById('toast').hidden = true; }); await A.page.click('#bScr'); await A.page.selectOption('#selShareType', 'monitor-game'); await A.page.click('#btnShareGo'); return until(A.page, () => !!window.__resenha.L.scrV && document.getElementById('gameDlg').open, null, 5000); };
    const gameTx = () => A.page.evaluate(() => !!window.__resenha.S.peers.values().next().value.pc.getTransceivers()[3].sender.track);
    await A.page.evaluate(() => { window.__askedAll = []; });
    await A.page.click('#bScr'); await A.page.selectOption('#selShareType', 'monitor-game');
    check(await A.page.evaluate(() => /Discord/.test(document.getElementById('shareHint').textContent)), 'tela inteira + som do jogo: a dica explica que o Discord fica de fora');
    await A.page.click('#btnShareGo');
    check(await until(A.page, () => !!window.__resenha.L.scrV && document.getElementById('gameDlg').open, null, 5000), 'tela inteira + som do jogo: a tela entra no ar e abre o 2º passo');
    let all = await A.page.evaluate(() => window.__askedAll);
    check(all.length === 1 && all[0].video.displaySurface === 'monitor' && all[0].audio === false && all[0].windowAudio === undefined && all[0].monitorTypeSurfaces === undefined, '1º passo: pede a tela inteira, sem som', JSON.stringify(all));
    check(await A.page.evaluate(() => !window.__resenha.L.scrA && window.__resenha.L.scrV.getSettings().displaySurface === 'monitor') && !(await gameTx()), '1º passo: a tela está no ar, ainda sem som');
    await A.page.click('#btnGameGo');
    check(await until(A.page, () => !!window.__resenha.L.scrA, null, 5000), '2º passo: o som da janela escolhida chega');
    all = await A.page.evaluate(() => window.__askedAll);
    check(all.length === 2 && all[1].video.displaySurface === 'window' && all[1].video.frameRate.max === 1 && all[1].windowAudio === 'window' && all[1].systemAudio === 'exclude' && all[1].monitorTypeSurfaces === 'exclude', '2º passo: pede só uma janela, com o som dela, a 1 quadro por segundo e nenhum som do sistema', JSON.stringify(all[1]));
    check(await gameTx() && await A.page.evaluate(() => window.__resenha.L.scrV.getSettings().displaySurface === 'monitor'), 'o som da janela sai para os amigos e a imagem continua sendo a tela inteira');
    check((await growing(C.page, A.id, 3, 1500)).ok, 'a Carla recebe o som do jogo');
    check(await A.page.evaluate(() => !!window.__resenha.L.scrAV && !document.getElementById('gameDlg').open), 'a captura da janela fica guardada (para o som continuar) e o 2º passo fecha');
    await A.page.evaluate(() => { window.__resenha.L.scrA.dispatchEvent(new Event('ended')); }); // a janela do jogo fechou
    check(await until(A.page, () => !window.__resenha.L.scrA && !!window.__resenha.L.scrV, null, 2000) && !(await gameTx()), 'se a janela do jogo fecha, o som para e a tela continua no ar');
    await toggleShare(A.page); await sleep(300);
    check(await A.page.evaluate(() => !window.__resenha.L.scrV && !window.__resenha.L.scrAV), 'parar a transmissão solta também a captura da janela do jogo');

    // pular o 2º passo
    check(await startGame(), 'pular: 2º passo abre');
    await A.page.click('#btnGameSkip');
    check(await A.page.evaluate(() => !document.getElementById('gameDlg').open && !!window.__resenha.L.scrV && !window.__resenha.L.scrA && /sem som/.test(document.getElementById('toast').textContent)), 'pular: segue no ar sem som e avisa');
    await toggleShare(A.page); await sleep(300);

    // no 2º passo escolheram uma tela: seria o som do computador inteiro (com o Discord): descartado
    check(await startGame(), 'tela no 2º passo: 2º passo abre');
    await A.page.evaluate(() => { window.__surface = 'monitor'; document.getElementById('toast').hidden = true; });
    await A.page.click('#btnGameGo');
    check(await until(A.page, () => /Discord/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 4000), 'tela no 2º passo: o app avisa que isso levaria o Discord');
    check(await A.page.evaluate(() => !window.__resenha.L.scrA && !!window.__resenha.L.scrV) && !(await gameTx()), 'tela no 2º passo: o som é descartado e nada sai para os amigos');
    await A.page.evaluate(() => { window.__surface = undefined; });
    await toggleShare(A.page); await sleep(300);

    // cancelou o seletor do 2º passo
    check(await startGame(), 'cancelar: 2º passo abre');
    await A.page.evaluate(() => { window.__reject = ['NotAllowedError', 'Permission denied']; document.getElementById('toast').hidden = true; });
    await A.page.click('#btnGameGo');
    check(await until(A.page, () => /não escolheu a janela do jogo/.test(document.getElementById('toast').textContent) && !document.getElementById('toast').hidden, null, 4000), 'cancelar o seletor do som: o app explica');
    check(await A.page.evaluate(() => !!window.__resenha.L.scrV && !window.__resenha.L.scrA && !window.__resenha.S.sharePending), 'cancelar o seletor do som: a tela segue no ar');
    await A.page.evaluate(() => { window.__reject = null; });
    await toggleShare(A.page); await sleep(300);

    // a tela acaba com o 2º passo aberto: ele fecha junto
    check(await startGame(), 'fim da tela com o 2º passo aberto: abre');
    await A.page.evaluate(() => { window.__resenha.L.scrV.dispatchEvent(new Event('ended')); });
    check(await until(A.page, () => !window.__resenha.L.scrV && !document.getElementById('gameDlg').open, null, 2000), 'se a tela acaba, o 2º passo fecha sozinho');

    // quem tinha “janela sem som” salva volta para “janela”
    {
      const L = await openPeer(browser, 'Legado', 'LEG' + Math.floor(Math.random() * 9000 + 1000), true, { shareType: 'window-silent' });
      check(await L.page.evaluate(() => window.__resenha.prefs.shareType === 'window'), 'preferência antiga “janela sem som” vira “janela”');
      await L.page.click('#bScr');
      check(await L.page.evaluate(() => document.getElementById('selShareType').value === 'window'), 'a janela de escolha abre em “Uma janela”');
      await L.ctx.close();
    }

    // aba: não oferece a própria aba e mantém o som; janela: exclui telas inteiras
    await A.page.click('#bScr'); await A.page.selectOption('#selShareType', 'browser'); await A.page.click('#btnShareGo');
    await until(A.page, () => !!window.__resenha.L.scrV, null, 5000);
    o = await asked();
    check(o.video.displaySurface === 'browser' && o.selfBrowserSurface === 'exclude' && o.windowAudio === 'window', 'aba: pede a aba, sem a própria Resenha, com o som dela', JSON.stringify(o));
    await toggleShare(A.page); await sleep(300);
    await A.page.click('#bScr'); await A.page.selectOption('#selShareType', 'window'); await A.page.selectOption('#selShareQ', 'equilibrado'); await A.page.click('#btnShareGo');
    await until(A.page, () => !!window.__resenha.L.scrV, null, 5000);
    o = await asked();
    check(o.video.displaySurface === 'window' && o.monitorTypeSurfaces === 'exclude' && o.windowAudio === 'window' && o.systemAudio === 'exclude', 'janela: pede janela, esconde telas inteiras e só o som dela', JSON.stringify(o));

    // bloco "Assistir"
    for (const p of [B, C]) check(await until(p.page, (id) => { const q = window.__resenha.S.peers.get(id); return q && q.state.screen; }, A.id, 5000), `${p.name} vê que a Ana está transmitindo`);
    check(await until(C.page, (id) => window.__resenha.tiles.get(id + ':s').video.videoWidth > 0, A.id, 8000), 'Carla (assistir automático) recebe a tela');
    const blockB = await B.page.evaluate((id) => { const t = window.__resenha.tiles.get(id + ':s'); const cs = (e) => getComputedStyle(e).display; return { locked: t.el.classList.contains('locked'), cta: cs(t.cta), leave: cs(t.leave), text: t.cta.textContent, hasStream: !!t.video.srcObject }; }, A.id);
    check(blockB.locked && blockB.cta !== 'none' && blockB.leave === 'none' && !blockB.hasStream && /Ana está transmitindo a tela/.test(blockB.text) && /Assistir/.test(blockB.text), 'Bruno vê o bloco “Ana está transmitindo a tela” com o botão Assistir, sem vídeo', JSON.stringify(blockB));
    const idle = await growing(B.page, A.id, 2, 1500);
    const idleA = await growing(B.page, A.id, 3, 800);
    check(!idle.ok && !idleA.ok, 'sem clicar em Assistir, nenhum vídeo nem som da tela chega ao Bruno', JSON.stringify([idle, idleA]));
    check((await growing(C.page, A.id, 2, 1500)).ok && (await growing(C.page, A.id, 3, 1200)).ok, 'a Carla, que assiste, recebe vídeo e som da tela');
    check(await until(B.page, (id) => window.__resenha.S.peers.get(id).state.viewers === 1, A.id, 5000), 'o contador mostra 1 pessoa assistindo (Bruno vê)');
    check(await A.page.evaluate(() => /1 pessoa assistindo/.test(document.getElementById('live').textContent)), 'Ana vê “1 pessoa assistindo” no aviso de transmissão');
    check(await B.page.evaluate((id) => /1 pessoa assistindo/.test(window.__resenha.tiles.get(id + ':s').cta.textContent), A.id), 'o bloco mostra quantas pessoas estão assistindo');

    await shot(B.page, '7a-bloco-assistir');
    // Bruno clica em Assistir
    await B.page.click('.tile.screen .cta button');
    check(await until(B.page, (id) => window.__resenha.tiles.get(id + ':s').video.videoWidth > 0, A.id, 8000), 'clicou em Assistir: o vídeo chega');
    check((await growing(B.page, A.id, 2, 1500)).ok && (await growing(B.page, A.id, 3, 1200)).ok, 'Bruno passa a receber vídeo e som da tela');
    check(await until(A.page, () => /2 pessoas assistindo/.test(document.getElementById('live').textContent), null, 5000), 'Ana vê “2 pessoas assistindo”');
    check(await B.page.evaluate((id) => { const t = window.__resenha.tiles.get(id + ':s'); return getComputedStyle(t.cta).display === 'none' && getComputedStyle(t.leave).display !== 'none'; }, A.id), 'assistindo: some o botão Assistir e aparece “Sair da transmissão”');

    check(await A.page.evaluate(() => [...window.__resenha.S.peers.values()].every((p) => p.pc.getTransceivers()[2].sender.getParameters().encodings[0].maxBitrate === 4500000)), 'com 2 assistindo em Equilibrada, cada um tem teto de 4,5 Mbps (e 60 fps)');
    check(await until(A.page, async () => /histórico, enviando a sua tela, app na frente, \d+ s: quadros por segundo min \d+ \/ média \d+ \/ máx \d+.*captura entrega em média \d+ fps.*limite: internet \d+%/.test(await window.__resenha.buildDiag()), null, 20000), 'o diagnóstico de quem transmite traz o histórico (fps mín/média/máx, captura, limite)');
    check(await until(B.page, async () => /histórico, assistindo Ana, app na frente, \d+ s: quadros por segundo min .*perda média \d+%.*travadas \+\d+/.test(await window.__resenha.buildDiag()), null, 20000), 'o diagnóstico de quem assiste traz o histórico (fps, perda, travadas)');
    // simula o jogo na frente (app escondido): as amostras continuam sendo gravadas, separadas das de "app na frente"
    await A.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); });
    check(await until(A.page, async () => /histórico, enviando a sua tela, app escondido \(ex\.: jogo na frente\), \d+ s:/.test((await window.__resenha.buildDiag())), null, 20000), 'com o app escondido o gravador continua medindo e separa essas amostras');
    await A.page.evaluate(() => { delete document.hidden; });
    // Bruno sai
    await B.page.click('.tile.screen .leave-stream');
    check(await until(A.page, () => /1 pessoa assistindo/.test(document.getElementById('live').textContent), null, 5000), 'Bruno saiu: volta a 1 pessoa assistindo');
    await sleep(800);
    check(!(await growing(B.page, A.id, 2, 1500)).ok, 'depois de sair, o vídeo para de chegar ao Bruno');
    check((await growing(C.page, A.id, 2, 1200)).ok, 'a Carla continua assistindo normalmente');

    // preferência "assistir automaticamente" ligada na hora
    await B.page.evaluate(() => { document.getElementById('bSet').click(); });
    await B.page.check('#chkAuto');
    check(await until(B.page, (id) => window.__resenha.S.peers.get(id).watching === true, A.id, 3000), 'ligar “assistir automaticamente” já começa a assistir a transmissão em andamento');
    await B.page.evaluate(() => document.getElementById('settings').close());

    // a Ana para: tudo zera
    await toggleShare(A.page);
    check(await until(B.page, (id) => { const q = window.__resenha.S.peers.get(id); return q && !q.state.screen && !q.watching && !window.__resenha.tiles.has(id + ':s'); }, A.id, 5000), 'ao parar, o bloco some e ninguém fica “assistindo”');
    check(await A.page.evaluate(() => [...window.__resenha.S.peers.values()].every((p) => !p.wantsScreen)), 'a Ana zera os espectadores');

    // transmite de novo: Bruno (agora automático) assiste sem clicar; Carla também
    await A.page.click('#bScr'); await A.page.click('#btnShareGo');
    check(await until(B.page, (id) => { const t = window.__resenha.tiles.get(id + ':s'); return t && t.video.videoWidth > 0; }, A.id, 8000), 'nova transmissão: Bruno, com “automático”, recebe sem clicar');
    check(await until(A.page, () => /2 pessoas assistindo/.test(document.getElementById('live').textContent), null, 6000), 'nova transmissão: 2 pessoas assistindo');

    // servidor: contador de espectadores vem limitado (0..99, inteiro)
    check(await A.page.evaluate(() => { const v = window.__resenha.S.peers.values().next().value.state.viewers; return Number.isInteger(v) && v >= 0 && v <= 99; }), 'o servidor repassa o contador como inteiro entre 0 e 99');

    for (const p of [A, B, C]) check(p.errors.length === 0, `${p.name}: sem erros no console`, p.errors.join(' | '));
    await shot(B.page, '7-assistir');
  } finally { await browser.close(); }
}


/* ------------------------------------------------ codificador H.264 (experimental) */
async function codecTests() {
  console.log('\n== Codificador da tela (H.264 opcional) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    for (const [label, pa, pb, want] of [['os dois escolhem H.264', 'h264', 'h264', 'H264'], ['só um escolhe H.264', 'h264', 'auto', null], ['padrão (nenhum escolhe)', 'auto', 'auto', 'VP8']]) {
      const code = 'cod-' + Math.floor(Math.random() * 90000);
      const A = await openPeer(browser, 'Ana', code, false, { scrCodec: pa });
      const B = await openPeer(browser, 'Bruno', code, false, { scrCodec: pb });
      for (const p of [A, B]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 1, null, { timeout: 15000 });
      await toggleShare(A.page);
      check(await until(B.page, (id) => window.__resenha.tiles.get(id + ':s') && window.__resenha.tiles.get(id + ':s').video.videoWidth > 0, A.id, 10000), `${label}: a tela chega ao amigo`);
      check((await growing(B.page, A.id, 2, 1500)).ok, `${label}: o vídeo da tela está fluindo`);
      const diag = await A.page.evaluate(async () => (await window.__resenha.buildDiag()).split('\n').filter((l) => /sua tela/.test(l)).join(' '));
      if (want) check(new RegExp(`codificador ${want}`).test(diag), `${label}: a tela usa ${want}`, diag);
      else check(/codificador (VP8|H264)/.test(diag), `${label}: ligação funciona com codec ${(diag.match(/codificador (\w+)/) || [])[1]}`, diag);
      check(A.errors.length === 0 && B.errors.length === 0, `${label}: sem erros no console`, [...A.errors, ...B.errors].join(' | '));
      await A.page.context().close(); await B.page.context().close();
    }
  } finally { await browser.close(); }
}


/* ------------------------------------------------ ocultar quem só fala, virar câmera, efeitos sonoros */
function facingStub() {
  // Celular de mentira: a câmera "user" é a 1ª e a "environment" é a 2ª; reporta o facingMode como um celular reportaria.
  window.__facing = 'user';
  const md = navigator.mediaDevices, orig = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    if (c && c.video) {
      if (window.__block) throw new DOMException('bloqueado', 'NotReadableError');
      const v = typeof c.video === 'object' ? { ...c.video } : {};
      const want = v.facingMode && v.facingMode.exact; delete v.facingMode;
      if (want) {
        const cams = (await md.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        const pick = cams[0]; if (!pick || cams.length < 2) throw new DOMException('x', 'OverconstrainedError'); // 2 "câmeras" no celular de mentira, mesmo dispositivo de teste
        v.deviceId = { exact: pick.deviceId }; window.__facing = want;
      }
      const s = await orig({ ...c, video: v });
      const t = s.getVideoTracks()[0]; const gs = t.getSettings.bind(t); const f = window.__facing;
      t.getSettings = () => ({ ...gs(), facingMode: f });
      return s;
    }
    return orig(c);
  };
}

async function featTests() {
  console.log('\n== Novidades: efeitos sonoros, ocultar quem só fala, virar câmera ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream=device-count=2', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const code = 'nov-' + Math.floor(Math.random() * 90000);
    const A = await openPeer(browser, 'Ana', code), B = await openPeer(browser, 'Bruno', code), C = await openPeer(browser, 'Carla', code);
    for (const p of [A, B, C]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 2, null, { timeout: 15000 });
    const log = (p) => p.page.evaluate(() => [...window.__resenha.S.sfxLog]);

    // ---- efeitos sonoros
    let l = await log(A);
    check(l[0] === 'me_join' && l.filter((x) => x === 'join').length >= 1, 'som de entrada seu e de quem chega depois', l.join());
    await A.page.click('#bMic'); await sleep(300); await A.page.click('#bMic'); await sleep(300);
    l = await log(A); check(l.includes('mute') && l.includes('unmute'), 'som ao silenciar e ao reativar o microfone', l.join());
    await B.page.click('#bChat'); await B.page.fill('#chatInput', 'oi'); await B.page.press('#chatInput', 'Enter');
    check(await until(A.page, () => window.__resenha.S.sfxLog.includes('msg'), null, 4000), 'som quando chega mensagem de outra pessoa');
    await toggleShare(C.page);
    check(await until(A.page, () => window.__resenha.S.sfxLog.includes('share'), null, 5000), 'som quando alguém começa a transmitir');
    await toggleShare(C.page);
    check(await until(A.page, () => window.__resenha.S.sfxLog.includes('unshare'), null, 5000), 'som quando a transmissão termina');
    // desligar os sons de verdade silencia
    await A.page.click('#bSet'); await A.page.waitForFunction(() => document.getElementById('settings').open); await A.page.uncheck('#chkSfx'); await A.page.evaluate(() => document.getElementById('settings').close());
    const n0 = (await log(A)).length;
    await B.page.fill('#chatInput', 'outra'); await B.page.press('#chatInput', 'Enter'); await sleep(800);
    check((await log(A)).length === n0, 'com “Efeitos sonoros” desligado, nenhum som é tocado');
    check(await A.page.evaluate(() => JSON.parse(localStorage.getItem('resenha.prefs')).sfx === false), 'a escolha dos sons fica salva');
    await A.page.click('#bSet'); await A.page.waitForFunction(() => document.getElementById('settings').open); await A.page.check('#chkSfx'); await A.page.evaluate(() => document.getElementById('settings').close());

    // ---- ocultar quem está só no microfone
    const vis = (p, sel) => p.page.evaluate((s2) => [...document.querySelectorAll(s2)].filter((e) => getComputedStyle(e).display !== 'none').length, sel);
    check(await vis(A, '.tile.cam') === 3, 'por padrão todos aparecem (3 blocos)');
    await A.page.click('#bIdle');
    check(await until(A.page, () => document.querySelectorAll('.tile.idle-hidden').length === 3, null, 3000), 'o botão oculta quem não tem câmera nem tela (3 blocos)');
    check(await A.page.evaluate(() => !document.getElementById('voiceBar').hidden && [...document.querySelectorAll('#voiceBar .pill')].map((e) => e.lastElementChild.textContent).sort().join() === 'Ana (você),Bruno,Carla'), 'uma faixa lista quem está só no microfone');
    check(await A.page.evaluate(() => document.getElementById('bIdle').dataset.badge === '3' && document.getElementById('bIdle').getAttribute('aria-pressed') === 'true'), 'o botão mostra quantos estão ocultos');
    check(await A.page.evaluate(() => !document.getElementById('empty').hidden && /Ninguém está com câmera/.test(document.getElementById('empty').textContent)), 'sem ninguém visível, o app explica');
    check((await growing(A.page, B.id, 0, 1500)).ok, 'o áudio de quem está oculto continua chegando');
    check(await A.page.evaluate((id) => { const v = window.__resenha.tiles.get(id).video; return !!v.srcObject && !v.paused; }, B.id), 'o som dos ocultos continua tocando');
    await shot(A.page, '8a-so-voz');
    await B.page.click('#bCam');
    check(await until(A.page, (id) => !window.__resenha.tiles.get(id).el.classList.contains('idle-hidden') && window.__resenha.S.peers.get(id).state.cam, B.id, 6000), 'quem liga a câmera volta a aparecer');
    check(await A.page.evaluate(() => [...document.querySelectorAll('#voiceBar .pill')].map((e) => e.lastElementChild.textContent).sort().join() === 'Ana (você),Carla' && document.getElementById('bIdle').dataset.badge === '2'), 'a faixa e o contador se atualizam (sai o Bruno)');
    await toggleShare(C.page);
    check(await until(A.page, (id) => !window.__resenha.tiles.get(id).el.classList.contains('idle-hidden'), C.id, 6000), 'quem transmite tela também fica à vista');
    await toggleShare(C.page);
    await A.page.click('#bIdle');
    check(await until(A.page, () => document.querySelectorAll('.tile.idle-hidden').length === 0 && document.getElementById('voiceBar').hidden, null, 3000), 'desligar o botão mostra todo mundo de novo');
    check(await A.page.evaluate(() => JSON.parse(localStorage.getItem('resenha.prefs')).hideIdle === false), 'a escolha de ocultar fica salva');
    await A.page.click('#bIdle'); await A.page.click('#bIdle');

    // ---- virar a câmera (2 webcams de teste, sem facingMode: alterna pelo dispositivo)
    check(await until(B.page, () => !document.getElementById('bFlip').hidden, null, 4000), 'com 2 câmeras, o botão de virar aparece ao ligar a câmera');
    check(await A.page.evaluate(() => document.getElementById('bFlip').hidden), 'sem a câmera ligada, o botão de virar não aparece');
    { const g0 = await growing(A.page, B.id, 1, 2500); check(g0.ok, 'antes de virar, o vídeo da câmera de Bruno chega aos amigos', JSON.stringify(g0)); }
    const dev0 = await B.page.evaluate(() => window.__resenha.L.cam.getSettings().deviceId);
    await B.page.click('#bFlip');
    check(await until(B.page, (d) => window.__resenha.L.cam && window.__resenha.L.cam.getSettings().deviceId !== d && window.__resenha.L.cam.readyState === 'live', dev0, 6000), 'virar troca para a outra câmera');
    check(await B.page.evaluate(() => [...window.__resenha.S.peers.values()].every((p) => p.pc.getTransceivers()[1].sender.track === window.__resenha.L.cam)), 'a nova câmera já está sendo enviada a todos (sem renegociar)');
    // (a 2ª câmera de teste do Chromium não entrega quadros ao codificador, mesmo fora do app; por isso aqui só se confere a troca da faixa)
    await B.page.click('#bFlip');
    check(await until(B.page, (d) => window.__resenha.L.cam && window.__resenha.L.cam.getSettings().deviceId === d && window.__resenha.L.cam.readyState === 'live', dev0, 6000), 'virar de novo volta para a primeira câmera');
    check((await growing(A.page, B.id, 1, 2500)).ok, 'de volta à primeira câmera, os amigos recebem o vídeo');
    await B.page.click('#bCam');
    check(await until(B.page, () => document.getElementById('bFlip').hidden, null, 3000), 'com a câmera desligada, o botão some');

    // ---- virar a câmera de um "celular" (frontal <-> traseira)
    const D = await openPeer(browser, 'Davi', code, false, null, facingStub);
    await D.page.waitForFunction(() => window.__resenha.S.peers.size === 3, null, { timeout: 15000 });
    await D.page.click('#bCam');
    check(await until(D.page, () => window.__resenha.L.cam && !document.getElementById('bFlip').hidden, null, 6000), 'celular: câmera ligada e botão de virar visível');
    check(await D.page.evaluate(() => window.__resenha.L.cam.getSettings().facingMode === 'user'), 'celular: começa na câmera frontal');
    await D.page.click('#bFlip');
    check(await until(D.page, () => window.__resenha.L.cam && window.__resenha.L.cam.getSettings().facingMode === 'environment', null, 6000), 'celular: vira para a câmera traseira');
    check((await growing(A.page, D.id, 1, 1500)).ok, 'celular: os amigos recebem a câmera traseira');
    await D.page.click('#bFlip');
    check(await until(D.page, () => window.__resenha.L.cam && window.__resenha.L.cam.getSettings().facingMode === 'user', null, 6000), 'celular: vira de volta para a frontal');
    // se a troca falhar, a câmera não fica num estado quebrado
    await D.page.evaluate(() => { window.__block = true; });
    await D.page.click('#bFlip');
    check(await until(D.page, () => !window.__resenha.L.cam && document.getElementById('bFlip').hidden && !window.__resenha.S.flipping, null, 6000), 'se a câmera não abrir, o app fica com a câmera desligada e sem travar o botão');
    check(await until(A.page, (id) => window.__resenha.S.peers.get(id).state.cam === false, D.id, 4000), 'os amigos são avisados que a câmera desligou');
    await D.page.evaluate(() => { window.__block = false; });
    await D.page.click('#bCam');
    check(await until(D.page, () => !!window.__resenha.L.cam, null, 6000), 'depois, ligar a câmera funciona normalmente');

    // ---- sair
    await C.page.click('#bLeave');
    check(await until(A.page, () => window.__resenha.S.sfxLog.includes('leave'), null, 4000), 'som quando alguém sai da sala');
    check(await C.page.evaluate(() => window.__resenha.S.sfxLog.includes('me_leave')), 'som ao sair da sala');
    for (const p of [A, B, C, D]) check(p.errors.length === 0, `${p.name}: sem erros no console`, p.errors.slice(0, 3).join(' | '));
    await shot(A.page, '8-ocultar');
  } finally { await browser.close(); }
}


/* ------------------------------------------------ sala cheia: 13 pessoas */
// Esta máquina de testes tem 2 núcleos: 13 navegadores completos (156 ligações) não cabem nela (a carga passa de 50).
// Por isso: 7 navegadores de verdade ligados entre si + 6 membros simulados só para ocupar vagas (a interface vê 13 pessoas).
async function fsTests() {
  console.log('\n== Tela cheia (bloco, app inteiro, tecla F, sem suporte do navegador, janela do app) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const code = 'tc-' + Math.floor(Math.random() * 90000);
    const A = await openPeer(browser, 'Ana', code), B = await openPeer(browser, 'Bruno', code);
    for (const p of [A, B]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 1, null, { timeout: 15000 });
    const pg = A.page, sid = B.id + ':s';
    const st = () => pg.evaluate(() => ({
      app: document.body.classList.contains('fs-app'), tile: document.body.classList.contains('fs-tile'), idle: document.body.classList.contains('fs-idle'),
      native: !!document.fullscreenElement, nativeRoot: document.fullscreenElement === document.documentElement,
      pressed: document.getElementById('bFs').getAttribute('aria-pressed'),
    }));
    const rectOf = (sel) => pg.evaluate((s2) => { const r = document.querySelector(s2).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; }, sel);

    // botão na barra existe e começa desligado; sem transmissão, o bloco com câmera apagada não oferece tela cheia
    check(await pg.evaluate(() => !!document.getElementById('bFs') && document.getElementById('bFs').getAttribute('aria-pressed') === 'false'), 'a barra tem o botão de tela cheia do app');
    check(await pg.evaluate(() => [...document.querySelectorAll('.tile .fs-btn')].every((b) => getComputedStyle(b).display === 'none')), 'bloco sem imagem não mostra o botão de tela cheia');

    // transmissão chega
    await toggleShare(B.page);
    check(await until(pg, (k) => { const t = window.__resenha.tiles.get(k); return !!t && !t.el.classList.contains('novideo') && !!t.video.srcObject; }, sid, 15000), 'a transmissão aparece para quem assiste');

    // câmeras ligadas dos dois lados (é o que a faixa ao lado da transmissão deve mostrar)
    await pg.click('#bCam'); await B.page.click('#bCam');
    check(await until(pg, (id) => { const t = window.__resenha.tiles.get(id); return !!t && !t.el.classList.contains('novideo'); }, B.id, 15000), 'a câmera do Bruno chega para a Ana');
    await sleep(400);
    const normalRect = await rectOf('.tile.screen'), focusBefore = await pg.evaluate(() => window.__resenha.S.focus);
    const dump = (pp) => pp.evaluate(() => [document.body.className, !!document.fullscreenElement, ...[...document.querySelectorAll('.tile')].map((e) => e.className.replace('tile ', '') + ':' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height))].join(' | '));
    const wake = async () => { await pg.mouse.move(500, 300); await pg.mouse.move(520, 320); };

    // ---- botão do bloco
    await pg.hover('.tile.screen'); await sleep(350);
    check(await pg.evaluate(() => { const b = document.querySelector('.tile.screen .fs-btn'); const c = getComputedStyle(b); return c.display !== 'none' && Number(c.opacity) > 0.9; }), 'passando o mouse no bloco da transmissão aparece o botão de tela cheia');
    await pg.click('.tile.screen .fs-btn');
    check(await until(pg, () => document.body.classList.contains('fs-tile'), null, 3000), 'o botão coloca a transmissão em tela cheia');
    await sleep(400);
    let r = await rectOf('.tile.screen');
    check(r.h > normalRect.h + 60 && r.w >= normalRect.w, 'a transmissão fica maior (aproveita a tela toda)', `${JSON.stringify(normalRect)} -> ${JSON.stringify(r)}`);
    const strip = await pg.evaluate(() => [...document.querySelectorAll('.tile.cam')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => { const b = e.getBoundingClientRect(); return { x: Math.round(b.x), w: Math.round(b.width) }; }));
    check(strip.length === 2 && strip.every((s2) => s2.x >= r.x + r.w && s2.w > 150), 'as duas câmeras ligadas aparecem numa faixa ao lado da transmissão', JSON.stringify(strip));
    await until(pg, () => !!document.fullscreenElement, null, 3000);
    let s0 = await st();
    check(s0.nativeRoot, 'pediu tela cheia de verdade ao navegador', JSON.stringify(s0));
    check(await pg.evaluate(() => !document.getElementById('bFsCams').hidden), 'aparece o botão para esconder as câmeras');
    check(await pg.evaluate(() => getComputedStyle(document.querySelector('.tile.screen video')).objectFit === 'contain'), 'a imagem não é cortada (cabe inteira)');
    check(await pg.evaluate(() => document.getElementById('bFs').title === 'Sair da tela cheia' && getComputedStyle(document.querySelector('.tile.screen .fs-btn')).display === 'none'), 'o botão da barra vira “Sair da tela cheia” (o do vídeo some, para não ficar atrás da barra)');
    check(await until(pg, () => document.body.classList.contains('fs-idle'), null, 5000), 'parado por uns segundos, os botões somem');
    await pg.mouse.move(300, 300); await pg.mouse.move(330, 320);
    check(await until(pg, () => !document.body.classList.contains('fs-idle'), null, 2000), 'mexer o mouse traz os botões de volta');
    check((await growing(pg, B.id, 2, 1500)).ok, 'a transmissão continua chegando em tela cheia');
    await shot(pg, '9a-tela-cheia-bloco');

    // só a transmissão: o botão esconde as câmeras, e a escolha fica salva
    await wake(); await pg.click('#bFsCams'); await sleep(300);
    check(await pg.evaluate(() => [...document.querySelectorAll('.tile.cam')].every((e) => getComputedStyle(e).display === 'none') && getComputedStyle(document.querySelector('.tile.screen')).display !== 'none'), '“só a transmissão” esconde as câmeras e mantém o vídeo');
    check(await pg.evaluate(() => JSON.parse(localStorage.getItem('resenha.prefs')).fsSolo === true && document.getElementById('bFsCams').getAttribute('aria-pressed') === 'true'), 'a escolha fica salva e o botão fica marcado');
    check((await growing(pg, B.id, 0, 1200)).ok, 'o som de quem está com a câmera escondida continua chegando');
    await shot(pg, '9a2-so-transmissao');
    await wake(); await pg.click('#bFsCams'); await sleep(300);
    check(await pg.evaluate(() => [...document.querySelectorAll('.tile.cam')].filter((e) => getComputedStyle(e).display !== 'none').length === 2), 'desligar de novo traz as câmeras de volta');

    // quem está sem câmera não ocupa a faixa; aparece só o nome na faixa de cima
    await wake(); await pg.click('#bCam'); await sleep(500);
    check(await pg.evaluate(() => { const me = window.__resenha.tiles.get('me'); return me.el.classList.contains('idle-hidden') && [...document.querySelectorAll('#voiceBar .pill')].map((e) => e.lastElementChild.textContent).join() === 'Ana (você)'; }), 'quem desliga a câmera sai da faixa e vira só um nome em cima');
    await wake(); await pg.click('#bCam'); await sleep(500);
    check(await pg.evaluate(() => !window.__resenha.tiles.get('me').el.classList.contains('idle-hidden')), 'ligando a câmera de novo, volta para a faixa');
    // quem transmite sem câmera também não vira um bloco vazio na faixa (o vídeo já o representa)
    await B.page.click('#bCam'); await sleep(700);
    check(await pg.evaluate((id) => window.__resenha.tiles.get(id).el.classList.contains('idle-hidden') && ![...document.querySelectorAll('#voiceBar .pill')].some((e) => /Bruno/.test(e.textContent)), B.id), 'quem transmite sem câmera não ocupa a faixa nem aparece como “só microfone”');
    await B.page.click('#bCam');
    check(await until(pg, (id) => !window.__resenha.tiles.get(id).el.classList.contains('idle-hidden'), B.id, 6000), 'quando liga a câmera, volta para a faixa');

    await wake(); await pg.click('#bFs');
    check(await until(pg, () => !document.body.classList.contains('fs-tile') && !document.fullscreenElement, null, 3000), 'o botão da barra sai da tela cheia');
    await sleep(400);
    r = await rectOf('.tile.screen');
    check(Math.abs(r.w - normalRect.w) <= 2 && Math.abs(r.h - normalRect.h) <= 2, 'ao sair, tudo volta ao tamanho normal', JSON.stringify({ normalRect, r }));
    check(await pg.evaluate((f) => window.__resenha.S.focus === f && document.querySelectorAll('.tile.idle-hidden, .tile.solo-hidden').length === 0, focusBefore), 'ao sair, o destaque e quem aparece voltam como estavam');

    // ---- duplo clique e tecla F
    await pg.dblclick('.tile.screen', { position: { x: 80, y: 80 } });
    check(await until(pg, () => document.body.classList.contains('fs-tile'), null, 3000), 'duplo clique no vídeo entra em tela cheia');
    await pg.dblclick('.tile.screen', { position: { x: 80, y: 80 } });
    check(await until(pg, () => !document.body.classList.contains('fs-tile'), null, 3000), 'duplo clique de novo sai');
    await pg.keyboard.press('f');
    check(await until(pg, () => document.body.classList.contains('fs-tile'), null, 3000), 'tecla F com transmissão no ar coloca a transmissão em tela cheia');
    await pg.keyboard.press('f');
    check(await until(pg, () => !document.body.classList.contains('fs-tile') && !document.fullscreenElement, null, 3000), 'tecla F de novo sai', await dump(pg));
    // sair e entrar de novo bem rápido (o pedido de saída do navegador ainda pode estar a caminho) não pode derrubar a tela cheia nova
    let flick = 0;
    for (let i = 0; i < 6; i++) {
      await pg.keyboard.press('f');
      await until(pg, () => document.body.classList.contains('fs-tile') && !!document.fullscreenElement, null, 3000);
      await pg.keyboard.press('f');
      await pg.keyboard.press('f');
      await pg.waitForTimeout(450);
      if (await pg.evaluate(() => document.body.classList.contains('fs-tile') && !!document.fullscreenElement)) flick++;
      await pg.keyboard.press('f');
      await until(pg, () => !document.body.classList.contains('fs-tile') && !document.fullscreenElement, null, 3000);
    }
    check(flick === 6, 'sair e entrar de novo logo em seguida mantém a tela cheia (6 de 6)', `${flick} de 6`);
    // apertar F duas vezes bem rápido (antes de o navegador confirmar) não pode deixar a tela cheia presa
    await pg.keyboard.press('f'); await pg.keyboard.press('f'); await sleep(1200);
    check(await pg.evaluate(() => !document.fullscreenElement && !document.body.classList.contains('fs-tile') && !document.body.classList.contains('fs-app') && !document.querySelector('.tile.fs-tile')), 'F duas vezes seguidas não deixa a tela cheia presa');
    check(await pg.evaluate(() => { const b = document.getElementById('bChat').getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!e && !!e.closest('#bChat'); }), 'depois de sair da tela cheia a barra de botões volta a receber cliques', await pg.evaluate(() => { const b = document.getElementById('bChat').getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return (e ? e.outerHTML.slice(0, 80) : 'nada') + ' | ' + document.body.className + ' | ' + [...document.querySelectorAll('.tile')].map((t) => t.className + ':' + JSON.stringify(t.getBoundingClientRect())).join(' ; '); }));
    await pg.click('#bChat'); await pg.focus('#chatInput'); await pg.keyboard.type('fff');
    check(await pg.evaluate(() => document.getElementById('chatInput').value === 'fff') && !(await st()).tile, 'digitar “f” no chat não ativa a tela cheia');
    await pg.fill('#chatInput', ''); await pg.click('#bChat');

    // ---- transmissão termina com o bloco em tela cheia
    await pg.click('.tile.screen .fs-btn');
    check(await until(pg, () => document.body.classList.contains('fs-tile') && !!document.fullscreenElement, null, 3000), 'entra em tela cheia de novo');
    await pg.evaluate(() => document.fullscreenElement && document.exitFullscreen()); // é o que o navegador faz quando se aperta Esc
    check(await until(pg, () => !document.body.classList.contains('fs-tile') && !document.querySelector('.tile.fs-tile'), null, 3000), 'Esc (o navegador sai por conta própria): o app acompanha e volta ao normal');
    await pg.click('.tile.screen .fs-btn');
    check(await until(pg, () => document.body.classList.contains('fs-tile'), null, 3000), 'entra de novo depois do Esc');
    await toggleShare(B.page);
    check(await until(pg, () => !document.body.classList.contains('fs-tile') && !document.fullscreenElement && !document.querySelector('.tile.fs-tile'), null, 8000), 'se a transmissão acaba, sai da tela cheia sozinho');

    // ---- app inteiro
    const normal = await rectOf('#stage');
    await pg.click('#bFs');
    check(await until(pg, () => document.body.classList.contains('fs-app'), null, 3000), 'o botão da barra coloca o app inteiro em tela cheia');
    await until(pg, () => !!document.fullscreenElement, null, 3000);
    s0 = await st();
    check(s0.native && s0.pressed === 'true', 'pediu tela cheia de verdade e o botão fica marcado', JSON.stringify(s0));
    await sleep(400);
    const big = await rectOf('#stage');
    check(big.h > normal.h + 80, 'a área das pessoas cresce (barras viram sobreposição)', `${normal.h} -> ${big.h}`);
    check(await pg.evaluate(() => getComputedStyle(document.querySelector('.controls')).position === 'fixed'), 'a barra de botões flutua por cima');
    const gone = await until(pg, () => document.body.classList.contains('fs-idle'), null, 5000); await sleep(400);
    check(gone && await pg.evaluate(() => getComputedStyle(document.querySelector('.controls')).opacity === '0'), 'as barras somem sozinhas depois de uns segundos');
    await pg.mouse.move(400, 400); await pg.mouse.move(420, 420);
    check(await until(pg, () => !document.body.classList.contains('fs-idle') && getComputedStyle(document.querySelector('.controls')).opacity === '1', null, 2000), 'mexer o mouse traz a barra de volta');
    await shot(pg, '9b-tela-cheia-app');
    await pg.keyboard.press('f');
    check(await until(pg, () => !document.body.classList.contains('fs-app') && !document.fullscreenElement, null, 3000), 'tecla F sem transmissão alterna o app inteiro (sai)');
    check((await rectOf('#stage')).h === normal.h, 'ao sair, o tamanho volta ao normal');
    await pg.keyboard.press('f');
    check(await until(pg, () => document.body.classList.contains('fs-app'), null, 3000), 'tecla F sem transmissão entra em tela cheia do app');
    await until(pg, () => !!document.fullscreenElement, null, 3000);
    await pg.evaluate(() => document.fullscreenElement && document.exitFullscreen());
    check(await until(pg, () => !document.body.classList.contains('fs-app') && document.getElementById('bFs').getAttribute('aria-pressed') === 'false', null, 3000), 'Esc no app inteiro: o app acompanha e volta ao normal');
    await pg.keyboard.press('f');
    check(await until(pg, () => document.body.classList.contains('fs-app'), null, 3000), 'entra de novo depois do Esc (app inteiro)');
    await pg.evaluate(() => document.getElementById('bLeave').click());
    check(await until(pg, () => !document.body.classList.contains('fs-app') && !document.fullscreenElement, null, 4000), 'sair da sala também sai da tela cheia');
    check(A.errors.length === 0 && B.errors.length === 0, 'sem erros na página', A.errors.concat(B.errors).join(' | '));

    // ---- navegador sem tela cheia (iPhone): fica o modo em CSS
    const code2 = 'tc2-' + Math.floor(Math.random() * 90000);
    const noFs = () => { for (const k of ['requestFullscreen', 'webkitRequestFullscreen']) { try { Element.prototype[k] = undefined; } catch { /* ok */ } } };
    const C = await openPeer(browser, 'Carla', code2, false, null, noFs), D = await openPeer(browser, 'Dan', code2);
    for (const p of [C, D]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 1, null, { timeout: 15000 });
    await toggleShare(D.page);
    check(await until(C.page, (k) => { const t = window.__resenha.tiles.get(k); return !!t && !t.el.classList.contains('novideo'); }, D.id + ':s', 15000), 'chega a transmissão (navegador sem tela cheia)');
    await C.page.hover('.tile.screen'); await C.page.click('.tile.screen .fs-btn');
    await sleep(300);
    const rc = await C.page.evaluate(() => { const r = document.querySelector('.tile.screen').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), cls: document.querySelector('.tile.screen').classList.contains('fs-tile'), native: !!document.fullscreenElement }; });
    check(rc.cls && !rc.native && rc.w > 900 && rc.h > 520, 'sem suporte, o modo cinema também aproveita a janela inteira', JSON.stringify(rc) + ' ' + await dump(C.page));
    await C.page.keyboard.press('Escape');
    check(await until(C.page, () => !document.querySelector('.tile.fs-tile') && !document.body.classList.contains('fs-tile'), null, 2000), 'Esc sai do modo cinema');
    await C.page.click('#bFs');
    check(await until(C.page, () => document.body.classList.contains('fs-app'), null, 2000) && !(await C.page.evaluate(() => !!document.fullscreenElement)), 'app inteiro também funciona sem suporte');
    await C.page.keyboard.press('Escape');
    check(await until(C.page, () => !document.body.classList.contains('fs-app'), null, 2000), 'Esc sai do app em modo cinema');
    check(C.errors.length === 0 && D.errors.length === 0, 'sem erros na página (sem suporte)', C.errors.concat(D.errors).join(' | '));

    // ---- dentro do app instalado: a janela também vai para tela cheia (quando o instalador novo permite)
    const code3 = 'tc3-' + Math.floor(Math.random() * 90000);
    const tauri = () => { window.__tauriCalls = []; window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' } }, invoke: (c, a) => { window.__tauriCalls.push([c, a]); return Promise.resolve(); } }; };
    const E = await openPeer(browser, 'Edu', code3, false, null, tauri);
    await E.page.click('#bFs'); await sleep(400);
    let calls = await E.page.evaluate(() => window.__tauriCalls);
    check(calls.some((c) => c[0] === 'plugin:window|set_fullscreen' && c[1].value === true && c[1].label === 'main'), 'no app, a janela é colocada em tela cheia', JSON.stringify(calls));
    await E.page.click('#bFs'); await sleep(400);
    calls = await E.page.evaluate(() => window.__tauriCalls);
    check(calls.length === 2 && calls[1][1].value === false, 'ao sair, a janela volta ao normal', JSON.stringify(calls));
    const code4 = 'tc4-' + Math.floor(Math.random() * 90000);
    const tauriNo = () => { window.__tauriCalls = []; window.__TAURI_INTERNALS__ = { invoke: (c, a) => { window.__tauriCalls.push([c, a]); return Promise.reject(new Error('not allowed')); } }; };
    const F = await openPeer(browser, 'Fabi', code4, false, null, tauriNo);
    await F.page.click('#bFs'); await sleep(400);
    check((await F.page.evaluate(() => document.body.classList.contains('fs-app'))), 'instalador antigo (permissão negada): continua funcionando em tela cheia dentro da janela');
    await F.page.click('#bFs'); await sleep(400);
    calls = await F.page.evaluate(() => window.__tauriCalls);
    check(calls.length === 1 && !(await F.page.evaluate(() => document.body.classList.contains('fs-app'))), 'permissão negada não gera chamadas repetidas nem erro', JSON.stringify(calls));
    check(E.errors.length === 0 && F.errors.length === 0, 'sem erros na página (app)', E.errors.concat(F.errors).join(' | '));
  } finally { await browser.close(); }
}

async function cursorTests() {
  console.log('\n== Mouse na transmissão (ocultar o cursor da captura) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const A = await openPeer(browser, 'Ana', 'cur-' + Math.floor(Math.random() * 90000));
    const asked = () => A.page.evaluate(() => JSON.parse(window.__asked));
    const start = async (val) => {
      await A.page.click('#bScr'); await A.page.waitForFunction(() => document.getElementById('shareDlg').open);
      if (val) await A.page.selectOption('#selShareCursor', val);
      await A.page.click('#btnShareGo');
      return until(A.page, () => !!window.__resenha.L.scrV, null, 6000);
    };
    const stop = async () => { await A.page.click('#bScr'); return until(A.page, () => !window.__resenha.L.scrV, null, 6000); };

    await A.page.click('#bScr'); await A.page.waitForFunction(() => document.getElementById('shareDlg').open);
    check(await A.page.evaluate(() => document.getElementById('selShareCursor').value === 'auto'), 'o diálogo começa com o mouse no padrão (mostrar)');
    await A.page.click('#btnShareCancel');
    check(await start(null) && (await asked()).video.cursor === undefined, 'padrão: nenhuma restrição de cursor é pedida ao sistema', await A.page.evaluate(() => window.__asked));
    check(await stop(), 'a transmissão para');
    check(await start('never') && (await asked()).video.cursor === 'never', '“Ocultar” pede ao sistema que não capture o mouse', await A.page.evaluate(() => window.__asked));
    check(await A.page.evaluate(() => JSON.parse(localStorage.getItem('resenha.prefs')).shareCursor === 'never'), 'a escolha fica salva');
    const diag = await A.page.evaluate(async () => String(await window.__resenha.buildDiag()));
    check(/mouse oculto/.test(diag), 'o diagnóstico registra que o mouse foi ocultado', (diag.match(/passos da transmissão[^\n]*/) || ['sem linha de passos'])[0].slice(0, 200));
    check(await stop(), 'a transmissão para de novo');
    await A.page.click('#bScr'); await A.page.waitForFunction(() => document.getElementById('shareDlg').open);
    check(await A.page.evaluate(() => document.getElementById('selShareCursor').value === 'never'), 'ao reabrir o diálogo, a escolha anterior aparece marcada');
    await A.page.selectOption('#selShareCursor', 'auto'); await A.page.click('#btnShareGo'); await until(A.page, () => !!window.__resenha.L.scrV, null, 6000);
    check((await asked()).video.cursor === undefined, 'voltando para “Mostrar”, o pedido volta ao padrão');
    check(A.errors.length === 0, 'sem erros na página', A.errors.join(' | '));
  } finally { await browser.close(); }
}

async function avatarServerTests() {
  console.log('\n== Servidor: foto de perfil ==');
  const good = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD' + 'A'.repeat(200) + '==';
  const a = await raw('sala-foto', 'Ana', undefined, PORT, { avatar: good });
  await a.next((m) => m.t === 'welcome');
  const b = await raw('sala-foto', 'Bia');
  const wb = await b.next((m) => m.t === 'welcome');
  check(wb.peers.length === 1 && wb.peers[0].avatar === good, 'quem entra depois recebe a foto de quem já estava');
  const pj = await a.next((m) => m.t === 'peer-join');
  check(pj.avatar === '', 'quem entra sem foto chega com foto vazia');

  // troca durante a chamada
  b.send({ t: 'avatar', data: good });
  const up = await a.next((m) => m.t === 'avatar' && m.id === wb.id);
  check(up.avatar === good, 'trocar a foto avisa os outros na hora');
  const c = await raw('sala-foto', 'Caio');
  const wc = await c.next((m) => m.t === 'welcome');
  check(wc.peers.find((p) => p.id === wb.id).avatar === good, 'quem chega depois vê a foto já trocada');

  // limite de ritmo: trocas em sequência rápida são ignoradas
  const good2 = good.replace('AAAA', 'BBBB');
  b.send({ t: 'avatar', data: good2 });
  await sleep(300);
  check(!a.msgs.some((m) => m.t === 'avatar' && m.avatar === good2), 'trocas em sequência rápida são ignoradas');
  await sleep(600);
  b.send({ t: 'avatar', data: good2 });
  check((await a.next((m) => m.t === 'avatar' && m.avatar === good2)).avatar === good2, 'depois do intervalo, a troca passa');

  // só imagem pequena em data URL; o resto é ignorado e a foto atual continua
  const bads = {
    'endereço': 'https://exemplo.com/foto.jpg', 'script': 'javascript:alert(1)', 'svg': 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'html': 'data:text/html;base64,PGgxPmE8L2gxPg==', 'aspas': 'data:image/png;base64,AAAA"onerror="x', 'grande': 'data:image/jpeg;base64,' + 'A'.repeat(24100),
    'número': 12345, 'objeto': { a: 1 },
  };
  const avCount = () => a.msgs.filter((m) => m.t === 'avatar' && m.id === wb.id).length;
  const before = avCount();
  for (const v of Object.values(bads)) b.send({ t: 'avatar', data: v });
  await sleep(500);
  check(avCount() === before, `${Object.keys(bads).length} tipos de foto inválida (endereço, script, SVG, HTML, aspas, grande demais…) são ignorados`);
  const f = await raw('sala-foto', 'Fabi');
  const wf = await f.next((m) => m.t === 'welcome');
  check(wf.peers.find((p) => p.id === wb.id).avatar === good2, 'depois das tentativas inválidas a foto atual continua a mesma');
  await sleep(750);
  b.send({ t: 'avatar', data: '' });
  check((await a.next((m) => m.t === 'avatar' && m.id === wb.id && m.avatar === '')).avatar === '', 'remover a foto (texto vazio) avisa os outros');

  // entrar já com foto inválida
  const d = await raw('sala-foto', 'Duda', undefined, PORT, { avatar: 'javascript:alert(1)' });
  await d.next((m) => m.t === 'welcome');
  const pj2 = await a.next((m) => m.t === 'peer-join' && m.name === 'Duda');
  check(pj2.avatar === '', 'entrar com foto inválida resulta em foto vazia');
  // voltar rápido com outra foto avisa os outros
  const e = await raw('sala-foto', 'Edu', undefined, PORT, { avatar: good });
  const we = await e.next((m) => m.t === 'welcome');
  e.ws.close(); await sleep(400);
  const e2 = await raw('sala-foto', 'Edu', we.id, PORT, { avatar: good2 });
  await e2.next((m) => m.t === 'welcome');
  check((await a.next((m) => m.t === 'avatar' && m.id === we.id && m.avatar === good2)).avatar === good2, 'voltar rápido com outra foto avisa os outros');
  for (const x of [a, b, c, d, e2, f]) { try { x.ws.close(); } catch { /* ok */ } }
}

// PNGs de teste feitos num navegador de verdade (canvas), para escolher "do computador" sem depender de arquivos no disco.
async function makePng(browser, kind) {
  const pg = await browser.newPage();
  const b64 = await pg.evaluate((k) => {
    const c = document.createElement('canvas'), g = c.getContext('2d');
    if (k === 'wide') { c.width = 300; c.height = 100; g.fillStyle = '#f00'; g.fillRect(0, 0, 150, 100); g.fillStyle = '#00f'; g.fillRect(150, 0, 150, 100); }
    else if (k === 'transparent') { c.width = 64; c.height = 64; }
    else { c.width = 200; c.height = 200; g.fillStyle = '#3c3'; g.fillRect(0, 0, 200, 200); }
    return c.toDataURL('image/png').split(',')[1];
  }, kind);
  await pg.close();
  return { name: `${kind}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') };
}
const pixel = (page, dataUrl, x, y) => page.evaluate(async ([u, px, py]) => {
  const im = new Image(); im.src = u; await im.decode();
  const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
  const g = c.getContext('2d'); g.drawImage(im, 0, 0);
  return Array.from(g.getImageData(px, py, 1, 1).data);
}, [dataUrl, x, y]);


// ---------------------------------------------------------------------------------------------------------------------
// Tela inicial (divisão na diagonal)
// ---------------------------------------------------------------------------------------------------------------------
async function landingTests() {
  console.log('\n== Tela inicial ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const shots = process.env.SHOTS || '';
  try {
    const open = async (opts = {}, url = '/') => {
      const ctx = await browser.rawContext({ viewport: { width: 1100, height: 700 }, ...opts });
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + url);
      return { ctx, page, errors };
    };
    const cut = (page) => page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('landing')).getPropertyValue('--cut')));
    const at = (page, x, y) => page.evaluate(([a, b]) => { const e = document.elementFromPoint(a, b); const h = e && e.closest('button'); return h ? h.id : (e ? e.className || e.tagName : null); }, [x, y]);

    const { ctx, page, errors } = await open();
    check(await page.evaluate(() => !document.getElementById('landing').hidden && document.getElementById('lobby').inert), 'ao abrir, a tela inicial aparece e a entrada fica por baixo, inativa');
    check(await page.evaluate(() => /Entrar rápido/.test(document.getElementById('landGuest').textContent) && /Minha conta/.test(document.getElementById('landAccount').textContent)), 'as duas escolhas: “Entrar rápido” e “Minha conta”');
    await page.mouse.move(-1, -1); await page.waitForTimeout(700); check(Math.abs(await cut(page) - 50) < 0.5, 'em repouso a divisão fica no meio');
    check((await at(page, 120, 80)) === 'landGuest' && (await at(page, 980, 620)) === 'landAccount', 'cada lado responde ao clique só na sua parte (a diagonal é respeitada)');
    check((await at(page, 560, 20)) === 'landAccount' && (await at(page, 540, 20)) === 'landGuest' && (await at(page, 540, 680)) === 'landGuest' && (await at(page, 560, 680)) === 'landAccount' ? false : true, 'a linha de corte é inclinada: perto do centro, em cima e embaixo, os lados trocam de dono');
    if (shots) await page.screenshot({ path: `${shots}/land-idle.png` });

    await page.hover('#landGuest', { position: { x: 120, y: 300 } }); await page.waitForTimeout(700);
    check((await cut(page)) > 60, 'mouse no lado esquerdo: ele cresce');
    check(await page.evaluate(() => getComputedStyle(document.getElementById('landAccount')).filter !== 'none'), 'o outro lado escurece');
    check((await at(page, 650, 350)) === 'landGuest', 'o lado que cresceu passa a ocupar o espaço novo');
    if (shots) await page.screenshot({ path: `${shots}/land-hover-a.png` });
    await page.hover('#landAccount', { position: { x: 900, y: 300 } }); await page.waitForTimeout(700);
    check((await cut(page)) < 40, 'mouse no lado direito: ele cresce');
    if (shots) await page.screenshot({ path: `${shots}/land-hover-b.png` });
    await page.reload(); await page.keyboard.press('Tab');
    await page.waitForTimeout(700);
    check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'landGuest') && (await cut(page)) > 60, 'o teclado faz o mesmo que o mouse (foco no lado esquerdo)');
    await page.keyboard.press('Tab'); await page.waitForTimeout(700);
    check((await cut(page)) < 40, 'Tab passa para o lado direito');

    await page.click('#landAccount', { position: { x: 900, y: 300 } });
    check(await until(page, () => document.getElementById('acctDlg').open, null, 3000) && await page.evaluate(() => !document.getElementById('landing').hidden), '“Minha conta” abre a janela de conta e a tela inicial continua atrás');
    await page.click('#acCancel');
    check(await page.evaluate(() => !document.getElementById('acctDlg').open), '“Cancelar” fecha a janela de conta');

    await page.click('#landGuest', { position: { x: 120, y: 300 } });
    check(await until(page, () => document.getElementById('landing').hidden, null, 3000), '“Entrar rápido”: a tela inicial some');
    check(await page.evaluate(() => !document.getElementById('lobby').inert && document.activeElement && document.activeElement.id === 'name'), 'a entrada fica ativa e o cursor vai para o nome');
    await page.fill('#name', 'Rápido'); await page.fill('#code', 'ini-' + Math.floor(Math.random() * 9000 + 1000)); await page.click('#joinBtn');
    check(await until(page, () => !document.getElementById('room').hidden, null, 6000), 'dá para entrar numa sala depois de escolher “Entrar rápido”');
    check(errors.length === 0, 'sem erros no console da tela inicial', errors.join(' | '));
    await ctx.close();

    // voltar para o início
    { const t = await open(); await t.page.click('#landGuest', { position: { x: 120, y: 300 } }); await until(t.page, () => document.getElementById('landing').hidden, null, 3000);
      await t.page.click('#lobbyBack');
      check(await t.page.evaluate(() => !document.getElementById('landing').hidden && document.getElementById('lobby').inert), '“← Início” volta para a tela inicial');
      await t.ctx.close(); }

    // link de convite e dispensa guardada
    { const t = await open({}, '/#lua-vento-4821');
      check(await t.page.evaluate(() => document.getElementById('landing').hidden && !document.getElementById('lobby').inert && document.getElementById('code').value === 'lua-vento-4821'), 'link de convite: pula a tela inicial e já traz o código');
      await t.ctx.close(); }
    { const t = await open({ storageState: { cookies: [], origins: [{ origin: BASE, localStorage: [{ name: 'resenha.landing', value: 'off' }] }] } });
      check(await t.page.evaluate(() => document.getElementById('landing').hidden), 'a dispensa guardada (resenha.landing=off) pula a tela inicial');
      await t.ctx.close(); }

    // sem animações
    { const t = await open({ reducedMotion: 'reduce' });
      await t.page.click('#landGuest', { position: { x: 120, y: 300 } });
      check(await t.page.evaluate(() => document.getElementById('landing').hidden), 'com “reduzir animações” ligado, a troca é imediata');
      await t.ctx.close(); }

    // celular em pé
    { const t = await open({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
      check((await at(t.page, 195, 120)) === 'landGuest' && (await at(t.page, 195, 700)) === 'landAccount', 'celular: as escolhas ficam uma em cima da outra');
      check(await t.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'celular: sem rolagem para os lados');
      if (shots) await t.page.screenshot({ path: `${shots}/land-mobile.png` });
      await t.page.tap('#landGuest', { position: { x: 100, y: 100 } });
      check(await until(t.page, () => document.getElementById('landing').hidden, null, 3000), 'celular: tocar em “Entrar rápido” entra');
      await t.ctx.close(); }
  } finally { await browser.close(); }
}


// GIF animado de verdade (LZW feito à mão) para os testes: n quadros w×h, cada um de uma cor.
function makeGif(w, h, colors) {
  const out = [Buffer.from('GIF89a'), Buffer.from([w & 255, w >> 8, h & 255, h >> 8, 0xf7, 0, 0])];
  const pal = Buffer.alloc(768); colors.forEach((c, i) => { pal[i * 3] = c[0]; pal[i * 3 + 1] = c[1]; pal[i * 3 + 2] = c[2]; });
  out.push(pal, Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0]));
  const lzw = (idx) => { // min code size 8; só emite códigos literais e limpa a tabela de tempos em tempos
    const bits = []; let acc = 0, n = 0, width = 9, next = 258;
    const put = (c) => { acc |= c << n; n += width; while (n >= 8) { bits.push(acc & 255); acc >>= 8; n -= 8; } };
    put(256);
    for (const v of idx) { put(v); next++; if (next >= 511) { put(256); next = 258; } }
    put(257); if (n > 0) bits.push(acc & 255);
    return Buffer.from(bits);
  };
  colors.forEach((_, f) => {
    out.push(Buffer.from([0x21, 0xf9, 4, 0x04, 10, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, 0, 8]));
    const data = lzw(new Array(w * h).fill(f));
    for (let i = 0; i < data.length; i += 255) { const part = data.subarray(i, i + 255); out.push(Buffer.from([part.length]), part); }
    out.push(Buffer.from([0]));
  });
  out.push(Buffer.from([0x3b]));
  return Buffer.concat(out);
}

/* ---------------------------------------------------------------- contas */
const api = async (port, route, body, token) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/conta/${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

async function accountServerTests() {
  console.log('\n== Servidor: contas ==');
  const P = PORT + 150;
  let srv = await startServer({}, P, true);
  try {
    const r1 = await api(P, 'registrar', { user: 'Lyah', pass: 'senha-bem-boa', name: 'Lyah ✨' });
    check(r1.status === 200 && r1.token && r1.me.user === 'lyah' && r1.me.name === 'Lyah ✨', 'cadastro cria a conta (usuário em minúsculo) e já devolve a sessão');
    check((await api(P, 'registrar', { user: 'LYAH', pass: 'outra-senha-1' })).err === 'usuario-existe', 'usuário repetido (mesmo com outra caixa) é recusado');
    check((await api(P, 'registrar', { user: 'ab', pass: 'senha-bem-boa' })).err === 'usuario-invalido', 'usuário curto demais é recusado');
    check((await api(P, 'registrar', { user: 'a b c', pass: 'senha-bem-boa' })).err === 'usuario-invalido', 'usuário com espaço é recusado');
    check((await api(P, 'registrar', { user: 'admin', pass: 'senha-bem-boa' })).err === 'usuario-reservado', 'usuário reservado (admin) é recusado');
    check((await api(P, 'registrar', { user: 'carol', pass: 'curta' })).err === 'senha-fraca', 'senha com menos de 8 caracteres é recusada');
    check((await api(P, 'registrar', { user: 'carol', pass: 'senha-bem-boa', name: 'lyah' })).err === 'nome-em-uso', 'nome na sala igual ao de outra conta é recusado');
    check((await api(P, 'registrar', { user: '<b>x', pass: 'senha-bem-boa' })).err === 'usuario-invalido', 'usuário com símbolos é recusado');

    const bad = await api(P, 'entrar', { user: 'lyah', pass: 'senha errada' });
    check(bad.status === 401 && bad.err === 'login-invalido' && !bad.token, 'senha errada não entra');
    const nobody = await api(P, 'entrar', { user: 'ninguem', pass: 'senha-bem-boa' });
    check(nobody.status === 401 && nobody.err === 'login-invalido', 'usuário que não existe recebe a mesma resposta (não revela quem tem conta)');
    const ok = await api(P, 'entrar', { user: 'LYAH', pass: 'senha-bem-boa' });
    check(ok.status === 200 && ok.token && ok.token !== r1.token, 'entrar com a senha certa devolve uma sessão nova');
    check((await api(P, 'eu', undefined, ok.token)).me.user === 'lyah', 'a sessão identifica a conta');
    check((await api(P, 'eu', undefined, 'x'.repeat(43))).status === 401, 'sessão inventada não vale');
    check((await api(P, 'registrar', { user: 'x', pass: 'y' })).err === 'usuario-invalido' && (await fetch(`http://127.0.0.1:${P}/api/conta/registrar`, { method: 'POST', body: 'x'.repeat(9000) }).then((r) => r.status).catch(() => 0)) !== 200, 'pedido enorme ou torto não passa');

    // entrar numa sala
    const acc = await raw('sala-conta', 'Qualquer Nome', undefined, P, { token: ok.token });
    const wa = await acc.next((m) => m.t === 'welcome');
    check(wa.acct === true && wa.name === 'Lyah ✨', 'ao entrar com a sessão, o nome é o da conta (o nome enviado é ignorado)');
    const guest = await raw('sala-conta', 'Visitante', undefined, P);
    const wg = await guest.next((m) => m.t === 'welcome');
    check(wg.acct === false && wg.peers[0].acct === true && wg.peers[0].name === 'Lyah ✨', 'convidado entra sem marca de conta e vê quem tem conta');
    check((await acc.next((m) => m.t === 'peer-join')).acct === false, 'quem tem conta vê o convidado marcado como sem conta');

    // nomes de quem tem conta ficam protegidos
    for (const [nm, why] of [['lyah', 'o usuário'], ['LYAH ✨', 'o nome na sala com outra caixa'], ['Lyah', 'o nome sem o enfeite'], ['Ádmin', 'nome reservado com acento']]) {
      const g = await raw('sala-conta', nm, undefined, P);
      const e = await g.next((m) => m.t === 'error' || m.t === 'welcome');
      check(e.t === 'error' && e.code === 'nome-reservado', `convidado não pode usar ${why} (${nm})`);
    }
    const inv = await raw('sala-conta', 'Fulano', undefined, P, { token: 'sessao-que-nao-existe-123456' });
    check((await inv.next((m) => m.t === 'error' || m.t === 'welcome')).code === 'sessao-invalida', 'sessão inválida na entrada é recusada com aviso claro');

    // quem é convidado não toma o lugar de uma conta que caiu
    acc.ws.close(); await sleep(300);
    const thief = await raw('sala-conta', 'Visitante2', wa.id, P);
    const wt = await thief.next((m) => m.t === 'welcome');
    check(wt.id !== wa.id, 'convidado não consegue assumir o lugar de uma conta que caiu');
    const back = await raw('sala-conta', 'x', wa.id, P, { token: ok.token });
    check((await back.next((m) => m.t === 'welcome')).id === wa.id, 'a própria conta, voltando logo, mantém o lugar');

    // trocar nome e senha
    const ren = await api(P, 'nome', { name: 'Lyah Nova' }, ok.token);
    check(ren.me && ren.me.name === 'Lyah Nova', 'trocar o nome mostrado funciona');
    check((await api(P, 'nome', { name: 'Visitante' }, ok.token)).me.name === 'Visitante', 'nome de ex-convidado que ninguém usa pode ser escolhido');
    const pw = await api(P, 'senha', { old: 'senha-bem-boa', pass: 'senha-nova-123' }, ok.token);
    check(pw.token && (await api(P, 'eu', undefined, r1.token)).status === 401 && (await api(P, 'eu', undefined, pw.token)).status === 200, 'trocar a senha derruba as outras sessões e mantém a nova');
    check((await api(P, 'senha', { old: 'errada', pass: 'outra-senha-1' }, pw.token)).err === 'login-invalido', 'trocar a senha exige a senha atual');
    check((await api(P, 'entrar', { user: 'lyah', pass: 'senha-bem-boa' })).status === 401 && (await api(P, 'entrar', { user: 'lyah', pass: 'senha-nova-123' })).status === 200, 'a senha antiga deixa de valer');

    // o banco guarda hash, não a senha
    const dbBytes = fs.readdirSync(srv.dataDir).map((f) => fs.readFileSync(path.join(srv.dataDir, f))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
    check(dbBytes.length > 0 && !dbBytes.includes('senha-bem-boa') && !dbBytes.includes('senha-nova-123'), 'a senha não fica escrita em nenhum arquivo do banco');
    check(!dbBytes.includes(pw.token), 'a sessão também não fica guardada em texto');

    // sair
    check((await api(P, 'sair', {}, pw.token)).ok === true && (await api(P, 'eu', undefined, pw.token)).status === 401, 'sair invalida a sessão');

    // sobrevive a reinício
    const keep = await api(P, 'entrar', { user: 'lyah', pass: 'senha-nova-123' });
    const dir = srv.dataDir; srv.kill(); await sleep(500);
    srv = await startServer({ DATA_DIR: dir }, P, true);
    check((await api(P, 'eu', undefined, keep.token)).me.user === 'lyah', 'depois de reiniciar o servidor, a conta e a sessão continuam');
    check((await api(P, 'entrar', { user: 'lyah', pass: 'senha-nova-123' })).status === 200, 'depois de reiniciar, o login continua funcionando');

    // tentativas demais
    for (let i = 0; i < 8; i++) await api(P, 'entrar', { user: 'lyah', pass: 'chute' + i });
    const blocked = await api(P, 'entrar', { user: 'lyah', pass: 'senha-nova-123' });
    check(blocked.status === 429 && blocked.err === 'muitas-tentativas', 'depois de 8 senhas erradas, o login é travado por uns minutos (mesmo com a senha certa)');
  } finally { srv.kill(); }

  // cadastro fechado
  const P2 = PORT + 151;
  const s2 = await startServer({ REGISTRO: 'fechado' }, P2, true);
  try { check((await api(P2, 'registrar', { user: 'novo', pass: 'senha-bem-boa' })).err === 'registro-fechado', 'com REGISTRO=fechado ninguém cria conta sozinho'); } finally { s2.kill(); }
  // contas desligadas: o servidor segue só com entrada rápida
  const P3 = PORT + 152;
  const s3 = await startServer({ CONTAS: 'off' }, P3, true);
  try {
    check((await api(P3, 'entrar', { user: 'a', pass: 'b' })).status === 503, 'com CONTAS=off a API de contas responde que está desligada');
    const g = await raw('sala-off', 'Lyah', undefined, P3);
    check((await g.next((m) => m.t === 'welcome')).acct === false, 'com CONTAS=off a entrada rápida continua igual');
  } finally { s3.kill(); }
}

async function accountBrowserTests() {
  console.log('\n== Contas no navegador ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const code = 'conta-' + Math.floor(Math.random() * 9000 + 1000);
    const user = 'u' + Math.floor(Math.random() * 90000 + 10000);
    const ctx = await browser.rawContext({ permissions: ['camera', 'microphone'], viewport: { width: 1100, height: 700 } });
    await ctx.addInitScript(stubScreen);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/');
    check(await page.evaluate(() => /Entrar ou criar conta/.test(document.getElementById('landAcctGo').textContent)), 'sem conta, o lado direito oferece “Entrar ou criar conta”');
    await page.click('#landAccount', { position: { x: 900, y: 300 } });
    check(await until(page, () => document.getElementById('acctDlg').open, null, 3000), '“Minha conta” abre a janela de conta');
    await page.fill('#acUser', user); await page.fill('#acPass', 'curta'); await page.click('#tabNew');
    await page.click('#acGo');
    check(await until(page, () => /pelo menos 8/.test(document.getElementById('acErr').textContent), null, 3000), 'senha curta mostra o aviso em português na própria janela');
    await page.fill('#acPass', 'senha-forte-123'); await page.fill('#acName', 'Dona ' + user);
    await page.click('#acGo');
    check(await until(page, () => document.getElementById('landing').hidden && !document.getElementById('acctDlg').open, null, 4000), 'criar a conta fecha a janela e leva à entrada');
    check(await page.evaluate((u) => document.getElementById('name').readOnly && document.getElementById('name').value === 'Dona ' + u && !document.getElementById('acctChip').hidden, user), 'o nome vira o da conta (travado) e aparece “Conta: …”');
    await page.fill('#code', code);

    const guest = await openPeer(browser, 'Visitante ' + user, code);
    await page.click('#joinBtn');
    await page.waitForSelector('#room:not([hidden])');
    check(await until(page, () => window.__resenha.S.peers.size === 1 && window.__resenha.S.name.startsWith('Dona'), null, 8000), 'a conta entra na sala com o nome da conta');
    check(await until(page, () => { const g = [...document.querySelectorAll('[data-guest]')]; return g.length === 1 && /Visitante/.test(g[0].textContent); }, null, 5000), 'na tela de quem tem conta, só o convidado leva a marca');
    check(await until(guest.page, () => { const t = [...document.querySelectorAll('[data-guest]')]; return t.some((x) => /você/.test(x.textContent)) && !t.some((x) => /Dona/.test(x.textContent)); }, null, 5000), 'o convidado vê a si mesmo marcado, e a conta dos outros sem marca');
    check(await page.evaluate(() => window.__resenha.S.peers.values().next().value.acct === false), 'o app sabe quem é convidado');
    await guest.ctx.close();

    // volta ao navegador: a sessão fica guardada
    await page.close();
    const p2 = await ctx.newPage(); await p2.goto(BASE + '/');
    check(await p2.evaluate(() => document.getElementById('landAcctKicker').textContent === 'Sua conta' && /Entrar como Dona/.test(document.getElementById('landAcctText').textContent)), 'ao reabrir, a tela inicial já reconhece a conta');
    await p2.click('#landAccount', { position: { x: 900, y: 300 } });
    check(await until(p2, () => document.getElementById('landing').hidden && !document.getElementById('lobby').inert, null, 3000), 'com a conta guardada, “Minha conta” entra direto');
    await p2.click('#lobbyBack');
    await p2.click('#landGuest', { position: { x: 120, y: 300 } });
    check(await until(p2, () => document.getElementById('landing').hidden, null, 3000) && await p2.evaluate(() => !document.getElementById('name').readOnly && !document.getElementById('acctChip').hidden === false), '“Entrar rápido” com conta guardada entra como convidado (nome livre)');
    await p2.click('#lobbyBack');
    check(await p2.evaluate(() => /Entrar como Dona/.test(document.getElementById('landAcctText').textContent) && document.getElementById('name').readOnly), 'voltar ao início traz a conta de volta');
    await p2.click('#landAccount', { position: { x: 900, y: 300 } });
    await until(p2, () => document.getElementById('landing').hidden, null, 3000);
    await p2.click('#acctOut');
    check(await p2.evaluate(() => document.getElementById('acctChip').hidden && !document.getElementById('name').readOnly) && !(await p2.evaluate(() => localStorage.getItem('resenha.acct'))), '“Sair da conta” limpa a sessão do aparelho');

    // login em outro aparelho
    await p2.click('#lobbyBack'); await p2.click('#landAccount', { position: { x: 900, y: 300 } });
    await p2.fill('#acUser', user.toUpperCase()); await p2.fill('#acPass', 'errada-errada'); await p2.click('#acGo');
    check(await until(p2, () => /incorretos/.test(document.getElementById('acErr').textContent), null, 3000), 'login com senha errada mostra “Usuário ou senha incorretos.”');
    await p2.fill('#acPass', 'senha-forte-123'); await p2.click('#acGo');
    check(await until(p2, () => document.getElementById('landing').hidden && document.getElementById('name').readOnly, null, 4000), 'login com a senha certa entra na conta');
    check(errors.length === 0, 'sem erros no console', errors.join(' | '));
    await ctx.close();
  } finally { await browser.close(); }
}


async function gifServerTests() {
  console.log('\n== Servidor: foto GIF da conta ==');
  const P = PORT + 153;
  let srv = await startServer({}, P, true);
  const up = (token, body) => fetch(`http://127.0.0.1:${P}/api/conta/avatar`, { method: 'POST', headers: { 'content-type': 'image/gif', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  try {
    const A = await api(P, 'registrar', { user: 'gifa', pass: 'senha-bem-boa' });
    const gif = makeGif(64, 48, [[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
    check(gif.length > 100 && gif.length < 20000, `GIF de teste gerado (${gif.length} bytes)`);
    check((await up('', gif)).status === 401, 'sem sessão, não dá para enviar GIF');
    const r1 = await up(A.token, gif);
    check(r1.status === 200 && r1.gif === 1, 'GIF válido é aceito e ganha versão 1');
    const g = await fetch(`http://127.0.0.1:${P}/api/avatar/${A.me.id}?v=1`);
    const body = Buffer.from(await g.arrayBuffer());
    check(g.status === 200 && g.headers.get('content-type') === 'image/gif' && body.equals(gif), 'o GIF volta idêntico, como image/gif');
    check(/immutable/.test(g.headers.get('cache-control')) && g.headers.get('x-content-type-options') === 'nosniff' && g.headers.get('access-control-allow-origin') === '*', 'vem com cache longo, nosniff e CORS');
    check((await fetch(`http://127.0.0.1:${P}/api/avatar/99999`)).status === 404, 'conta sem GIF dá 404');
    check((await up(A.token, gif)).status === 429, 'dois envios seguidos são segurados (3 s entre envios)');
    await sleep(3100);
    check((await up(A.token, Buffer.from('<svg onload=alert(1)>'.padEnd(40)))).err === 'gif-invalido', 'arquivo que não é GIF é recusado');
    await sleep(3100);
    check((await up(A.token, gif.subarray(0, gif.length - 5))).err === 'gif-invalido', 'GIF cortado no meio é recusado');
    await sleep(3100);
    check((await up(A.token, makeGif(600, 10, [[1, 2, 3]]))).err === 'gif-grande', 'GIF com mais de 512 pixels de lado é recusado');
    await sleep(3100);
    check((await up(A.token, Buffer.concat([gif.subarray(0, gif.length - 1), Buffer.alloc(520 * 1024), Buffer.from([0x3b])]))).status === 413, 'GIF com mais de 500 KB é recusado');
    check((await api(P, 'eu', undefined, A.token)).me.gif === 1, 'a conta guarda a versão atual do GIF (1)');

    // quem está na sala é avisado
    const a = await raw('sala-gif', 'x', undefined, P, { token: A.token });
    const wa = await a.next((m) => m.t === 'welcome');
    const o = await raw('sala-gif', 'Outro', undefined, P);
    const wo = await o.next((m) => m.t === 'welcome');
    check(wo.peers[0].uid === A.me.id && wo.peers[0].gif === 1, 'quem entra depois recebe o código do GIF de quem tem conta');
    await sleep(3100);
    const gif2 = makeGif(32, 32, [[9, 9, 9], [200, 200, 0]]);
    const pr = o.next((m) => m.t === 'avatar' && m.id === wa.id);
    await up(A.token, gif2);
    check((await pr).gif === 2, 'trocar o GIF avisa todo mundo da sala na hora (versão 2)');
    await sleep(3100);
    const pr2 = o.next((m) => m.t === 'avatar' && m.id === wa.id && m.gif === 0);
    check((await api(P, 'avatar-remover', {}, A.token)).gif === 0, 'remover o GIF responde versão 0');
    { const m2 = await pr2, st = (await fetch(`http://127.0.0.1:${P}/api/avatar/${A.me.id}`)).status; check(m2.gif === 0 && st === 404, 'remover avisa a sala e o arquivo some', JSON.stringify([m2, st])); }
    await sleep(3100);
    await up(A.token, gif);
    const dir = srv.dataDir; srv.kill(); await sleep(500);
    srv = await startServer({ DATA_DIR: dir }, P, true);
    const again = await fetch(`http://127.0.0.1:${P}/api/avatar/${A.me.id}`);
    check(again.status === 200 && Buffer.from(await again.arrayBuffer()).equals(gif), 'depois de reiniciar o servidor, o GIF continua lá');
  } finally { srv.kill(); }
}

async function gifBrowserTests() {
  console.log('\n== Foto GIF no navegador ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const gifPath = path.join(require('os').tmpdir(), `resenha-teste-${process.pid}.gif`);
    fs.writeFileSync(gifPath, makeGif(48, 48, [[255, 80, 80], [80, 80, 255]]));
    const code = 'gif-' + Math.floor(Math.random() * 9000 + 1000);
    const user = 'g' + Math.floor(Math.random() * 90000 + 10000);
    const ctx = await browser.rawContext({ permissions: ['camera', 'microphone'], viewport: { width: 1100, height: 700 } });
    await ctx.addInitScript(stubScreen);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/');
    // Sem conta, o GIF vira só o primeiro quadro
    await page.click('#landGuest', { position: { x: 120, y: 300 } });
    await page.setInputFiles('#fileAvatar', gifPath);
    check(await until(page, () => /primeiro quadro/.test(document.getElementById('toast').textContent), null, 4000), 'sem conta, o GIF não anima e o app avisa');
    await page.evaluate(() => document.getElementById('settings').showModal());
    await page.click('#btnAvatarClear'); await page.evaluate(() => document.getElementById('settings').close());
    await page.click('#lobbyBack');
    // Com conta
    await page.click('#landAccount', { position: { x: 900, y: 300 } }); await page.click('#tabNew');
    await page.fill('#acUser', user); await page.fill('#acPass', 'senha-forte-123'); await page.click('#acGo');
    await until(page, () => document.getElementById('landing').hidden, null, 4000);
    await page.setInputFiles('#fileAvatar', gifPath);
    check(await until(page, () => /GIF enviado/.test(document.getElementById('toast').textContent), null, 5000), 'com conta, o GIF é enviado ao servidor');
    check(await until(page, () => document.getElementById('lobbyAvatar').classList.contains('gifav'), null, 5000), 'a prévia mostra o GIF (quadro parado)');
    await page.fill('#code', code);
    const guest = await openPeer(browser, 'Visitante', code);
    await page.click('#joinBtn');
    await page.waitForSelector('#room:not([hidden])');
    const probe = (pg) => pg.evaluate(() => {
      const av = document.querySelector('.avatar.gifav'); const tile = av && av.closest('.tile');
      if (!av) return null;
      const bg = () => getComputedStyle(av).backgroundImage;
      const quiet = bg();
      tile.classList.add('speaking'); const talk = bg(); tile.classList.remove('speaking');
      return { cls: av.className, quiet, talk };
    });
    check(await until(guest.page, () => !!document.querySelector('.avatar.gifav'), null, 8000), 'o convidado vê a foto GIF de quem tem conta');
    const pr = await probe(guest.page);
    check(!!pr && /^url\("blob:/.test(pr.quiet) && /\/api\/avatar\/\d+\?v=1/.test(pr.talk), 'calado: quadro parado (blob); falando: o GIF animado do servidor', JSON.stringify(pr));
    const mine = await page.evaluate(() => { const av = document.querySelector('.tile:not(.remote) .avatar'); return av && av.className; });
    check(/gifav/.test(mine || ''), 'a própria pessoa também vê o seu GIF');
    // remover
    await page.click('#btnSettings').catch(() => {});
    check(errors.length === 0, 'sem erros no console', errors.join(' | '));
    await guest.ctx.close(); await ctx.close();
    fs.unlinkSync(gifPath);
  } finally { await browser.close(); }
}


async function adminTests() {
  console.log('\n== Painel de administração e insígnias ==');
  const P = PORT + 154, AP = PORT + 155, PW = 'senha-do-painel-123';
  let srv = await startServer({ ADMIN_PASSWORD: PW, ADMIN_PORT: String(AP) }, P, true);
  const A = (route, body, cookie, extra) => fetch(`http://127.0.0.1:${AP}/api/${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(extra || {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({ status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], ...(await r.json().catch(() => ({}))) }));
  try {
    check((await fetch(`http://127.0.0.1:${AP}/`)).status === 200, 'o painel responde na porta separada');
    check((await fetch(`http://127.0.0.1:${P}/`).then((r) => r.text())).indexOf('Administração') < 0 && (await fetch(`http://127.0.0.1:${P}/api/estado`)).status === 404, 'o painel NÃO existe na porta pública do site');
    check((await A('estado')).status === 401, 'sem entrar, o painel não mostra nada');
    check((await A('insignia-criar', { emoji: '🏆', nome: 'x' })).status === 401, 'sem entrar, não dá para criar insígnia');
    const wrong = await A('entrar', { senha: 'errada' });
    check(wrong.status === 401 && !wrong.cookie, 'senha errada do painel não entra');
    const ok = await A('entrar', { senha: PW });
    check(ok.status === 200 && /^adm=/.test(ok.cookie), 'senha certa entra e entrega o cookie');
    const ck = ok.cookie;
    const hdr = await fetch(`http://127.0.0.1:${AP}/api/entrar`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ senha: PW }) });
    check(/HttpOnly/i.test(hdr.headers.get('set-cookie')) && /SameSite=Strict/i.test(hdr.headers.get('set-cookie')), 'o cookie é HttpOnly e SameSite=Strict');
    check((await A('insignia-criar', { emoji: '🏆', nome: 'Fundador' }, ck, { origin: 'http://evil.example' })).status === 403, 'pedido vindo de outro site é recusado');

    const u1 = await api(P, 'registrar', { user: 'maria', pass: 'senha-bem-boa', name: 'Maria' });
    const u2 = await api(P, 'registrar', { user: 'joao', pass: 'senha-bem-boa', name: 'João' });
    check((await A('insignia-criar', { emoji: 'abc', nome: 'x' }, ck)).err === 'emoji-invalido', 'só aceita emoji de verdade (texto comum é recusado)');
    check((await A('insignia-criar', { emoji: '<b>🏆', nome: 'x' }, ck)).err === 'emoji-invalido', 'emoji com símbolos de HTML é recusado');
    check((await A('insignia-criar', { emoji: '🏆', nome: '   ' }, ck)).err === 'nome-invalido', 'insígnia sem nome é recusada');
    const c1 = await A('insignia-criar', { emoji: '🏆', nome: 'Fundador' }, ck);
    check(c1.status === 200 && c1.badges.length === 1 && c1.badges[0].e === '🏆' && c1.users.length === 2, 'criar insígnia funciona e devolve a lista');
    check((await A('insignia-criar', { emoji: '🎮', nome: 'FUNDADOR' }, ck)).err === 'insignia-existe', 'nome de insígnia repetido é recusado');
    const c2 = await A('insignia-criar', { emoji: '🎮', nome: 'Gamer' }, ck);
    const bid1 = c1.badges[0].id, bid2 = c2.badges.find((b) => b.n === 'Gamer').id;

    // ao vivo: quem está na sala recebe a insígnia na hora
    const m = await raw('sala-bdg', 'x', undefined, P, { token: u1.token });
    const wm = await m.next((x) => x.t === 'welcome');
    const g = await raw('sala-bdg', 'Visitante', undefined, P);
    const wg = await g.next((x) => x.t === 'welcome');
    check(Array.isArray(wm.badges) && wm.badges.length === 0 && wg.peers[0].badges.length === 0, 'sem insígnia, a lista vem vazia');
    const live = g.next((x) => x.t === 'badges' && x.id === wm.id && x.badges.length === 1);
    const liveSelf = m.next((x) => x.t === 'badges' && x.id === wm.id && x.badges.length === 1);
    const d = await A('dar', { uid: u1.me.id, bid: bid1 }, ck);
    check(d.status === 200 && d.users.find((u) => u.user === 'maria').badges.includes(bid1), 'dar insígnia funciona');
    const lv = await live;
    check(lv.badges[0].e === '🏆' && lv.badges[0].n === 'Fundador', 'os outros da sala recebem a insígnia na hora (emoji + nome)');
    check((await liveSelf).badges.length === 1, 'a própria pessoa também recebe');
    await A('dar', { uid: u1.me.id, bid: bid2 }, ck);
    const late = await raw('sala-bdg', 'Tarde', undefined, P);
    const wl = await late.next((x) => x.t === 'welcome');
    check(wl.peers.find((p) => p.id === wm.id).badges.map((b) => b.n).join() === 'Fundador,Gamer', 'quem entra depois já vê as insígnias (na ordem em que foram dadas)');
    check((await api(P, 'eu', undefined, u1.token)).me.badges.length === 2, 'a conta vê as próprias insígnias ao abrir o app');
    check((await A('dar', { uid: 9999, bid: bid1 }, ck)).err === 'nao-existe', 'dar para conta que não existe é recusado');
    const t1 = g.next((x) => x.t === 'badges' && x.id === wm.id && x.badges.length === 1);
    await A('tirar', { uid: u1.me.id, bid: bid2 }, ck);
    check((await t1).badges[0].n === 'Fundador', 'tirar insígnia avisa a sala');
    const t2 = g.next((x) => x.t === 'badges' && x.id === wm.id && x.badges.length === 0);
    const del = await A('insignia-apagar', { bid: bid1 }, ck);
    check(del.badges.length === 1 && (await t2), 'apagar a insígnia tira de todo mundo, ao vivo');

    // nome
    const rn = g.next((x) => x.t === 'rename' && x.id === wm.id);
    check((await A('nome', { uid: u1.me.id, nome: 'Maria Souza' }, ck)).status === 200 && (await rn).name === 'Maria Souza', 'renomear pelo painel atualiza a sala');

    // senha, ban e apagar
    check((await A('senha', { uid: u2.me.id, senha: 'curta' }, ck)).err === 'senha-fraca', 'nova senha curta é recusada');
    check((await A('senha', { uid: u2.me.id, senha: 'senha-nova-1234' }, ck)).status === 200 && (await api(P, 'eu', undefined, u2.token)).status === 401 && (await api(P, 'entrar', { user: 'joao', pass: 'senha-nova-1234' })).status === 200, 'nova senha pelo painel derruba as sessões antigas e vale para entrar');
    const kicked = m.next((x) => x.t === 'error' && x.code === 'sessao-invalida');
    check((await A('banir', { uid: u1.me.id, on: true }, ck)).users.find((u) => u.user === 'maria').banned === true && !!(await kicked), 'banir derruba a pessoa da sala na hora');
    check((await api(P, 'entrar', { user: 'maria', pass: 'senha-bem-boa' })).status === 401 && (await api(P, 'eu', undefined, u1.token)).status === 401, 'conta banida não entra nem com a sessão antiga');
    await A('banir', { uid: u1.me.id, on: false }, ck);
    check((await api(P, 'entrar', { user: 'maria', pass: 'senha-bem-boa' })).status === 200, 'desbanir libera de novo');
    const ap = await A('apagar', { uid: u2.me.id }, ck);
    check(ap.users.length === 1 && (await api(P, 'entrar', { user: 'joao', pass: 'senha-nova-1234' })).status === 401, 'apagar a conta tira ela do banco');
    const g2 = await raw('sala-bdg2', 'João', undefined, P);
    check((await g2.next((x) => x.t === 'welcome' || x.t === 'error')).t === 'welcome', 'depois de apagada, o nome volta a ficar livre para convidados');

    // sair e freio
    await A('sair', {}, ck);
    check((await A('estado', undefined, ck)).status === 401, 'sair invalida o cookie');
    for (let i = 0; i < 5; i++) await A('entrar', { senha: 'chute' + i });
    check((await A('entrar', { senha: PW })).status === 429, 'depois de 5 senhas erradas o painel trava por uns minutos');

    // sobrevive a reinício
    const dir = srv.dataDir; srv.kill(); await sleep(500);
    srv = await startServer({ DATA_DIR: dir, ADMIN_PASSWORD: PW, ADMIN_PORT: String(AP) }, P, true);
    check((await api(P, 'entrar', { user: 'maria', pass: 'senha-bem-boa' })).me.name === 'Maria Souza', 'depois de reiniciar, nome e contas continuam');
  } finally { srv.kill(); }
  // sem senha ou com senha curta: painel desligado
  const P2 = PORT + 156;
  const s2 = await startServer({ ADMIN_PORT: String(PORT + 157) }, P2, true);
  try { check(await fetch(`http://127.0.0.1:${PORT + 157}/`).then(() => false, () => true), 'sem ADMIN_PASSWORD o painel simplesmente não liga'); } finally { s2.kill(); }
  const P3 = PORT + 158;
  const s3 = await startServer({ ADMIN_PASSWORD: 'curta', ADMIN_PORT: String(PORT + 159) }, P3, true);
  try { check(await fetch(`http://127.0.0.1:${PORT + 159}/`).then(() => false, () => true), 'senha de painel curta demais: o painel não liga'); } finally { s3.kill(); }
}

async function badgeBrowserTests() {
  console.log('\n== Insígnias no navegador ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const P = PORT + 160, AP = PORT + 161, PW = 'senha-do-painel-123';
  const srv = await startServer({ ADMIN_PASSWORD: PW, ADMIN_PORT: String(AP) }, P, true);
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const url = `http://127.0.0.1:${P}`;
    const user = 'b' + Math.floor(Math.random() * 90000 + 10000);
    const ctx = await browser.rawContext({ permissions: ['camera', 'microphone'], viewport: { width: 1100, height: 700 } });
    await ctx.addInitScript(stubScreen);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url + '/');
    await page.click('#landAccount', { position: { x: 900, y: 300 } }); await page.click('#tabNew');
    await page.fill('#acUser', user); await page.fill('#acPass', 'senha-forte-123'); await page.click('#acGo');
    await until(page, () => document.getElementById('landing').hidden, null, 4000);
    await page.fill('#code', 'bdg-sala');
    const gctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1100, height: 700 } });
    const guest = await gctx.newPage();
    await guest.goto(url + '/#bdg-sala'); await guest.fill('#name', 'Visitante'); await guest.click('#joinBtn');
    await page.click('#joinBtn'); await page.waitForSelector('#room:not([hidden])');
    await until(guest, () => document.querySelectorAll('.tile').length >= 2, null, 8000);

    // painel de verdade, no navegador
    const adm = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    const aerr = []; adm.on('pageerror', (e) => aerr.push(String(e)));
    await adm.goto(`http://127.0.0.1:${AP}/`);
    check(await until(adm, () => !document.getElementById('login').classList.contains('hide'), null, 4000), 'o painel abre pedindo a senha');
    await adm.fill('#pw', 'errada-errada'); await adm.click('#fLogin button');
    check(await until(adm, () => /Senha errada/.test(document.getElementById('lmsg').textContent), null, 3000), 'senha errada mostra o aviso');
    await adm.fill('#pw', PW); await adm.click('#fLogin button');
    check(await until(adm, () => !document.getElementById('app').classList.contains('hide'), null, 4000), 'senha certa abre o painel');
    await adm.fill('#bEmoji', '🏆'); await adm.fill('#bName', 'Fundador <b>x</b>'); await adm.click('#fBadge button');
    check(await until(adm, () => /Fundador/.test(document.getElementById('badges').textContent), null, 4000), 'criar insígnia pelo painel aparece na lista');
    check(await adm.evaluate(() => !document.querySelector('#badges b') && document.getElementById('badges').textContent.includes('Fundador bx/b')), 'nome com HTML perde os símbolos < > e nunca vira HTML');
    check(await until(adm, (u) => [...document.querySelectorAll('#rows tr')].some((r) => r.textContent.includes('@' + u)), user, 4000), 'a conta nova aparece em “Pessoas”');
    await adm.evaluate((u) => { const row = [...document.querySelectorAll('#rows tr')].find((r) => r.textContent.includes('@' + u)); const sel = row.querySelector('select'); sel.value = sel.options[1].value; sel.dispatchEvent(new Event('change')); }, user);
    check(await until(adm, (u) => [...document.querySelectorAll('#rows tr')].some((r) => r.textContent.includes('@' + u) && r.querySelector('.chip')), user, 4000), 'dar a insígnia pelo painel funciona');

    check(await until(guest, () => !!document.querySelector('.bdg'), null, 6000), 'na sala, o convidado vê o emoji ao lado do nome, ao vivo');
    const info = await guest.evaluate(() => { const b = document.querySelector('.bdg'); return { t: b.textContent, title: b.title, inLabel: !!b.closest('.label, .tlabel, [class*=label]') || !!b.parentElement }; });
    check(info.t === '🏆' && info.title === 'Fundador bx/b', 'o emoji tem o nome da insígnia como texto de hover (title)', JSON.stringify(info));
    check(await until(page, () => !!document.querySelector('.bdg'), null, 4000), 'a própria pessoa vê a sua insígnia');
    await page.evaluate(() => { document.getElementById('volDlg') && 0; });
    // banir derruba da sala
    await adm.evaluate((u) => { const row = [...document.querySelectorAll('#rows tr')].find((r) => r.textContent.includes('@' + u)); [...row.querySelectorAll('button')].find((b) => b.textContent === 'Banir').click(); }, user);
    check(await until(page, () => document.getElementById('room').hidden || /sess/i.test(document.getElementById('toast').textContent), null, 6000), 'banir pelo painel tira a pessoa da sala');
    check(errors.length === 0 && aerr.length === 0, 'sem erros no console do app e do painel', errors.concat(aerr).join(' | '));
    await ctx.close(); await gctx.close();
  } finally { await browser.close(); srv.kill(); }
}


async function ponkanTests() {
  console.log('\n== Ponkan (contas pelo Discord) ==');
  const P = PORT + 170, BP = PORT + 171, KEY = 'chave-do-ponkan-0123456789-abcdef';
  const srv = await startServer({ BOT_KEY: KEY, ADMIN_PORT: String(BP), REGISTRO: 'fechado' }, P, true);
  const bot = (route, body, key) => fetch(`http://127.0.0.1:${BP}/bot/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key === null ? {} : { 'x-bot-key': key || KEY }) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  try {
    check((await bot('conta', { discord_id: '123456789012345678', user: 'ana' }, null)).status === 401, 'sem a chave do bot, as rotas do Ponkan respondem 401');
    check((await bot('conta', { discord_id: '123456789012345678', user: 'ana' }, 'chave-errada-chave-errada-chave')).status === 401, 'com chave errada, também 401');
    check([404, 405].includes((await fetch(`http://127.0.0.1:${P}/bot/conta`, { method: 'POST', headers: { 'x-bot-key': KEY }, body: JSON.stringify({ discord_id: '12345678901', user: 'intruso' }) })).status), 'as rotas do bot NÃO existem na porta pública');
    check((await fetch(`http://127.0.0.1:${BP}/api/estado`).then((r) => r.status)) === 401, 'o painel não entra só porque o bot está ligado (sem ADMIN_PASSWORD ninguém loga nele)');
    check((await api(P, 'registrar', { user: 'solta', pass: 'senha-bem-boa' })).err === 'registro-fechado', 'com REGISTRO=fechado só o Ponkan cria contas');
    const c = await bot('conta', { discord_id: '123456789012345678', user: 'Ana' });
    check(c.status === 200 && c.user === 'ana' && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c.code) && c.ttlMin === 60, 'criar conta pelo bot devolve usuário e código');
    check((await bot('conta', { discord_id: '123456789012345678', user: 'ana2' })).err === 'ja-tem-conta', 'um Discord só tem uma conta');
    check((await bot('conta', { discord_id: 'abc', user: 'x1234' })).status === 400, 'discord_id torto é recusado');
    const dbBytes = fs.readdirSync(srv.dataDir).map((f) => fs.readFileSync(path.join(srv.dataDir, f))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
    check(!dbBytes.includes(c.code.replace('-', '')), 'o código não fica guardado em texto no banco');
    // convidado não pode usar o nome da conta criada pelo bot
    const g = await raw('sala-bot', 'Ana', undefined, P);
    check((await g.next((m) => m.t === 'error' || m.t === 'welcome')).code === 'nome-reservado', 'o nome da conta criada pelo Ponkan já fica protegido');
    // tentativas de adivinhar o código
    let last;
    for (let i = 0; i < 9; i++) last = await api(P, 'ativar', { user: 'ana', code: 'AAAA-AAA' + i, pass: 'senha-bem-boa' });
    check(last.err === 'muitas-tentativas', 'depois de 8 códigos errados, a ativação trava por uns minutos');
    const ok = await api(P, 'ativar', { user: 'ana', code: c.code, pass: 'senha-bem-boa' });
    check(ok.err === 'muitas-tentativas', 'e trava mesmo com o código certo (freio contra adivinhação)');
  } finally { srv.kill(); }

  // Módulo Python do Ponkan contra um servidor de verdade
  const py = (() => { try { return require('child_process').spawnSync('python3', ['--version']).status === 0; } catch { return false; } })();
  if (!py) { console.log('  python3 não encontrado; pulando o módulo do Ponkan'); return; }
  const P2 = PORT + 172, BP2 = PORT + 173;
  const s2 = await startServer({ BOT_KEY: KEY, ADMIN_PORT: String(BP2) }, P2, true);
  try {
    const r = require('child_process').spawnSync('python3', ['-I', path.join(__dirname, 'ponkan_test.py')], {
      env: { PATH: process.env.PATH, PUB_PORT: String(P2), BOT_PORT: String(BP2), RESENHA_URL: `http://127.0.0.1:${BP2}`, RESENHA_BOT_KEY: KEY, BADGE_ROLES: '900000000000000001:🏆:Fundador;900000000000000002:🎮:Gamer', PYTHONIOENCODING: 'utf-8' },
      encoding: 'utf8', timeout: 60000,
    });
    const lines = String(r.stdout || '').split('\n').filter(Boolean);
    for (const l of lines) check(l.startsWith('ok - '), l.replace(/^(ok|FALHA) - /, ''));
    check(r.status === 0 && lines.length >= 22, `o script do Ponkan rodou até o fim (${lines.length} verificações)`, String(r.stderr || '').slice(-400));
  } finally { s2.kill(); }
}


async function ponkanBrowserTests() {
  console.log('\n== Aba “Tenho um código” no navegador ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const P = PORT + 174, BP = PORT + 175, KEY = 'chave-do-ponkan-0123456789-abcdef';
  const srv = await startServer({ BOT_KEY: KEY, ADMIN_PORT: String(BP) }, P, true);
  const browser = await chromium.launch();
  try {
    const mk = (u) => fetch(`http://127.0.0.1:${BP}/bot/conta`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bot-key': KEY }, body: JSON.stringify({ discord_id: String(900000000000000000n + BigInt(Math.floor(Math.random() * 1e9))), user: u }) }).then((r) => r.json());
    const ctx = await browser.rawContext({ viewport: { width: 900, height: 640 } });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${P}/`);
    await page.click('#landAccount', { position: { x: 800, y: 300 } }); await page.click('#tabCode');
    check(await page.evaluate(() => !document.getElementById('acCodeBox').hidden && document.getElementById('acGo').textContent === 'Salvar senha e entrar' && document.getElementById('acNameBox').hidden), 'a aba “Tenho um código” mostra o campo do código');
    const c = await mk('zeca');
    await page.fill('#acUser', 'zeca'); await page.fill('#acCode', 'AAAA-BBBB'); await page.fill('#acPass', 'minha-senha-123'); await page.click('#acGo');
    check(await until(page, () => /Código errado/.test(document.getElementById('acErr').textContent), null, 3000), 'código errado mostra o aviso e manda pedir outro');
    await page.fill('#acCode', c.code.toLowerCase()); await page.click('#acGo');
    check(await until(page, () => document.getElementById('landing').hidden && document.getElementById('name').readOnly && document.getElementById('name').value === 'zeca', null, 4000), 'código certo: define a senha e já entra na conta');
    check(errors.length === 0, 'sem erros no console', errors.join(' | '));
    await ctx.close();
  } finally { await browser.close(); srv.kill(); }
}

async function profileTests() {
  console.log('\n== Foto de perfil (escolher do computador) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const wide = await makePng(browser, 'wide'), green = await makePng(browser, 'green'), transp = await makePng(browser, 'transparent');
    const code = 'foto-' + Math.floor(Math.random() * 90000);
    const stored = (pg) => pg.evaluate(() => { try { return JSON.parse(localStorage.getItem('resenha.avatar') || '""'); } catch { return ''; } });

    // ---- escolher na tela de entrada, antes de entrar
    let lobbyOk = false;
    const A = await openPeer(browser, 'Ana', code, false, null, null, async (pg) => {
      check(await pg.evaluate(() => { const b = document.getElementById('lobbyAvatar'); return !!b && b.offsetParent !== null; }), 'a tela de entrada tem o botão de foto');
      await pg.setInputFiles('#fileAvatar', wide);
      lobbyOk = await until(pg, () => !!localStorage.getItem('resenha.avatar') && document.getElementById('lobbyAvatar').classList.contains('photo'), null, 6000);
    });
    check(lobbyOk, 'escolher uma imagem na tela de entrada mostra a foto no botão e guarda no computador');
    let av = await stored(A.page);
    check(/^data:image\/jpeg;base64,/.test(av) && av.length <= 24000, 'a foto é reduzida para um JPEG pequeno', `${av.length} caracteres`);
    const p1 = await pixel(A.page, av, 15, 80), p2 = await pixel(A.page, av, 145, 80), dim = await A.page.evaluate(async (u) => { const im = new Image(); im.src = u; await im.decode(); return [im.width, im.height]; }, av);
    check(dim[0] === dim[1] && dim[0] <= 160, 'o resultado é quadrado e de até 160 pixels', JSON.stringify(dim));
    check(p1[0] > 200 && p1[2] < 80 && p2[2] > 200 && p2[0] < 80, 'imagem larga é recortada no centro (metade vermelha, metade azul)', JSON.stringify([p1, p2]));
    check(await A.page.evaluate((id) => { const t = window.__resenha.tiles.get('me'); return t.avatar.classList.contains('photo') && /url\(/.test(t.avatar.style.background); }), 'a foto aparece no próprio bloco');

    // ---- quem entra depois vê a foto
    const B = await openPeer(browser, 'Bruno', code, false, { hideIdle: true });
    for (const p of [A, B]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 1, null, { timeout: 15000 });
    check(await until(B.page, ([id, a]) => { const p = window.__resenha.S.peers.get(id); return !!p && p.avatar === a; }, [A.id, av], 6000), 'quem entra depois recebe a foto de quem já estava');
    check(await B.page.evaluate((id) => { const t = window.__resenha.tiles.get(id); return t.avatar.classList.contains('photo') && /url\(/.test(t.avatar.style.background); }, A.id) || await B.page.evaluate(() => !!document.querySelector('#voiceBar .pa.photo')), 'a foto aparece no bloco (ou no nome, para quem está só no microfone)');
    check(await until(B.page, () => !!document.querySelector('#voiceBar .pa.photo'), null, 4000), 'quem fica só no microfone aparece na faixa de nomes com a foto');

    // ---- trocar pelo diálogo de ajustes; os outros veem na hora
    await A.page.click('#bSet'); await A.page.waitForFunction(() => document.getElementById('settings').open);
    check(await A.page.evaluate(() => document.getElementById('avatarPrev').classList.contains('photo') && !document.getElementById('btnAvatarClear').disabled), 'Ajustes mostra a foto atual e deixa remover');
    await A.page.setInputFiles('#fileAvatar', green);
    check(await until(A.page, (old) => { const a = localStorage.getItem('resenha.avatar'); return !!a && JSON.parse(a) !== old; }, av, 6000), 'escolher outra imagem em Ajustes troca a foto');
    const av2 = await stored(A.page);
    check(await until(B.page, ([id, a]) => window.__resenha.S.peers.get(id).avatar === a, [A.id, av2], 4000), 'os amigos recebem a nova foto na hora');
    check(await A.page.evaluate(() => document.getElementById('toast').textContent.includes('Foto atualizada')), 'avisa “Foto atualizada”');

    // ---- transparência vira fundo escuro, não preto puro nem quebrado
    await A.page.setInputFiles('#fileAvatar', transp);
    check(await until(A.page, (old) => JSON.parse(localStorage.getItem('resenha.avatar')) !== old, av2, 6000), 'imagem transparente também funciona');
    const pt = await pixel(A.page, await stored(A.page), 80, 80);
    check(pt[3] === 255 && pt[0] < 70 && pt[2] < 90, 'transparência ganha um fundo escuro', JSON.stringify(pt));

    // ---- arquivos que não servem não mexem na foto
    const before = await stored(A.page);
    await A.page.setInputFiles('#fileAvatar', { name: 'carta.txt', mimeType: 'text/plain', buffer: Buffer.from('oi') });
    check(await until(A.page, () => /imagem/i.test(document.getElementById('toast').textContent), null, 3000), 'arquivo que não é imagem avisa');
    await A.page.setInputFiles('#fileAvatar', { name: 'quebrada.png', mimeType: 'image/png', buffer: Buffer.from('isto não é um png') });
    check(await until(A.page, () => /Não consegui abrir/.test(document.getElementById('toast').textContent), null, 4000), 'imagem quebrada avisa');
    check((await stored(A.page)) === before, 'a foto não muda quando o arquivo não serve');

    // ---- continua depois de fechar e abrir
    await A.page.evaluate(() => document.getElementById('settings').close());
    await A.page.reload();
    check(await A.page.evaluate(() => document.getElementById('lobbyAvatar').classList.contains('photo')), 'depois de reabrir o app a foto continua lá');
    await A.page.fill('#name', 'Ana'); await A.page.fill('#code', code); await A.page.click('#joinBtn');
    await A.page.waitForSelector('#room:not([hidden])');
    const idA2 = await A.page.waitForFunction(() => window.__resenha.S.id, null, { timeout: 8000 }).then((h) => h.jsonValue());
    check(await until(B.page, ([id, a]) => { const p = window.__resenha.S.peers.get(id); return !!p && p.avatar === a; }, [idA2, before], 8000), 'ao voltar para a sala, a foto é enviada de novo');

    // ---- remover
    await A.page.click('#bSet'); await A.page.waitForFunction(() => document.getElementById('settings').open);
    await A.page.click('#btnAvatarClear');
    check(await until(B.page, (id) => window.__resenha.S.peers.get(id).avatar === '', idA2, 4000), 'remover a foto avisa os amigos');
    check(await A.page.evaluate(() => localStorage.getItem('resenha.avatar') === null && document.getElementById('btnAvatarClear').disabled && !document.getElementById('avatarPrev').classList.contains('photo')), 'a foto some do computador e do Ajustes');
    check(await until(B.page, () => ![...document.querySelectorAll('#voiceBar .pa')].some((e) => e.classList.contains('photo')), null, 3000), 'a faixa de nomes volta para a inicial');

    check(A.errors.length === 0 && B.errors.length === 0, 'sem erros na página', A.errors.concat(B.errors).join(' | '));
  } finally { await browser.close(); }
}

async function volumeTests() {
  console.log('\n== Volume de cada pessoa e de cada transmissão ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const code = 'vol-' + Math.floor(Math.random() * 90000);
    const A = await openPeer(browser, 'Ana', code), B = await openPeer(browser, 'Bruno', code);
    for (const p of [A, B]) await p.page.waitForFunction(() => window.__resenha.S.peers.size === 1, null, { timeout: 15000 });
    const pg = A.page;
    const vols = () => pg.evaluate(() => JSON.parse(localStorage.getItem('resenha.prefs') || '{}').vols || {});
    const tileInfo = (key) => pg.evaluate((k) => { const t = window.__resenha.tiles.get(k); return t ? { v: t.video.volume, g: t.gain ? Number(t.gain.gain.value.toFixed(3)) : null } : null; }, key);
    const setSlider = (what, value) => pg.evaluate(([w, v]) => { const r = document.querySelector(`#volList input[type=range][data-vol="${w}"]`); r.value = String(v); r.dispatchEvent(new Event('input', { bubbles: true })); }, [what, value]);

    // ---- painel
    check(await pg.evaluate(() => !!document.getElementById('bVol')), 'a barra tem o botão de volume');
    await pg.click('#bVol');
    check(await until(pg, () => document.getElementById('volDlg').open, null, 2000), 'o botão abre o painel de volumes');
    check(await pg.evaluate(() => document.querySelectorAll('#volList .vol-person').length === 1 && document.querySelectorAll('#volList input[type=range]').length === 1 && /Bruno/.test(document.querySelector('#volList .vol-person').textContent)), 'lista cada pessoa da sala com o volume da voz');
    check(await pg.evaluate(() => { const r = document.querySelector('#volList input[type=range]'); return r.value === '100' && r.max === '200' && r.min === '0'; }), 'começa em 100% e vai de 0 a 200%');

    // transmissão aparece no painel (que está aberto) como segundo controle
    await toggleShare(B.page);
    check(await until(pg, () => document.querySelectorAll('#volList input[type=range]').length === 2, null, 8000), 'quando a pessoa começa a transmitir, aparece o volume da transmissão no painel aberto');

    // ---- voz: até 100% usa o volume do vídeo
    await setSlider('v', 50);
    check((await tileInfo(B.id)).v === 0.5 && (await tileInfo(B.id)).g === null, '50% muda o volume do vídeo da pessoa (sem Web Audio)', JSON.stringify(await tileInfo(B.id)));
    check((await vols()).bruno && (await vols()).bruno.v === 0.5, 'o volume fica salvo pelo nome', JSON.stringify(await vols()));
    // acima de 100% passa pelo ganho
    await setSlider('v', 150);
    const i150 = await tileInfo(B.id);
    check(i150.v === 1 && i150.g === 1.5, '150% aumenta o som (ganho 1,5)', JSON.stringify(i150));
    await setSlider('v', 80);
    const i80 = await tileInfo(B.id);
    check(i80.g === 0.8 && i80.v === 1, 'depois de aumentar, voltar a 80% continua funcionando (ganho 0,8)', JSON.stringify(i80));

    // ---- transmissão: volume separado da voz
    const sKey = B.id + ':s';
    check(await until(pg, (k) => !!window.__resenha.tiles.get(k) && !!window.__resenha.tiles.get(k).video.srcObject, sKey, 10000), 'a transmissão chega (assistindo automático)');
    await setSlider('s', 30);
    check((await tileInfo(sKey)).v === 0.3 && (await tileInfo(B.id)).g === 0.8, 'o volume da transmissão é separado do da voz', JSON.stringify([await tileInfo(sKey), await tileInfo(B.id)]));
    // o som realmente muda: mede o nível na saída do ganho (tom contínuo da transmissão de teste)
    await setSlider('s', 150);
    const level = () => pg.evaluate(async (k) => {
      const t = window.__resenha.tiles.get(k);
      if (!t.gain) return -1;
      if (!t.probe) { t.probe = t.gain.context.createAnalyser(); t.probe.fftSize = 2048; t.gain.connect(t.probe); }
      const buf = new Float32Array(t.probe.fftSize); let acc = 0, n = 0;
      for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 60)); t.probe.getFloatTimeDomainData(buf); let s2 = 0; for (const x of buf) s2 += x * x; acc += Math.sqrt(s2 / buf.length); n++; }
      return acc / n;
    }, sKey);
    await sleep(500);
    await setSlider('s', 50); await sleep(300); const lo = await level();
    await setSlider('s', 200); await sleep(300); const hi = await level();
    const dbg = await pg.evaluate(async (k) => {
      const t = window.__resenha.tiles.get(k), tr = t.video.srcObject && t.video.srcObject.getAudioTracks();
      const out = { ctx: t.gain && t.gain.context.state, paused: t.video.paused, muted: t.video.muted, tracks: tr ? tr.map((x) => x.readyState + '/' + x.muted + '/' + x.enabled) : null, vol: t.video.volume, g: t.gain && t.gain.gain.value };
      if (tr && tr[0]) { // sinal direto da faixa (sem passar pelo ganho)
        const c = new AudioContext(); const an = c.createAnalyser(); c.createMediaStreamSource(new MediaStream([tr[0]])).connect(an);
        const buf = new Float32Array(an.fftSize); let acc = 0;
        for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 60)); an.getFloatTimeDomainData(buf); let s2 = 0; for (const x of buf) s2 += x * x; acc += Math.sqrt(s2 / buf.length); }
        out.trackRms = Number((acc / 6).toFixed(4)); c.close();
      }
      return out;
    }, sKey);
    check(lo > 0.01 && hi > lo * 3 && hi < lo * 5.5, `o nível do som segue o controle (50% → ${lo.toFixed(3)}, 200% → ${hi.toFixed(3)}, deve ser ~4×)`, JSON.stringify(dbg));
    // silenciar
    await pg.evaluate(() => { const c = document.querySelector('#volList input[data-mute="s"]'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); });
    check((await tileInfo(sKey)).g === 0 && (await vols()).bruno.ms === true, 'silenciar a transmissão zera o som dela e fica salvo', JSON.stringify(await tileInfo(sKey)));
    check((await tileInfo(B.id)).g === 0.8, 'e não mexe na voz');
    await pg.evaluate(() => { const c = document.querySelector('#volList input[data-mute="s"]'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); });
    check((await tileInfo(sKey)).g === 2, 'reativar volta ao volume anterior (200%)', JSON.stringify(await tileInfo(sKey)));
    // dois cliques voltam a 100% e limpam o que estava salvo
    await setSlider('s', 100);
    await pg.dblclick('#volList input[data-vol="v"]');
    check(await pg.evaluate(() => document.querySelector('#volList input[data-vol="v"]').value === '100'), 'dois cliques no controle voltam a 100%');
    check(JSON.stringify(await vols()) === '{}', 'quando tudo volta a 100% nada fica salvo', JSON.stringify(await vols()));

    // ---- persiste: valores salvos valem ao voltar para a sala
    await setSlider('v', 170); await setSlider('s', 40);
    await pg.evaluate(() => document.getElementById('volDlg').close());
    await pg.reload();
    await pg.fill('#name', 'Ana'); await pg.fill('#code', code); await pg.click('#joinBtn');
    await pg.waitForSelector('#room:not([hidden])');
    const idB = B.id;
    check(await until(pg, () => [...window.__resenha.S.peers.values()].some((p) => p.name === 'Bruno'), null, 10000), 'voltou para a sala e vê o Bruno');
    const nb = await pg.evaluate(() => [...window.__resenha.S.peers.values()].find((p) => p.name === 'Bruno').id);
    check(await until(pg, (id) => { const t = window.__resenha.tiles.get(id); return !!t && !!t.gain && Math.abs(t.gain.gain.value - 1.7) < 0.001; }, nb, 6000), 'ao voltar, o volume salvo da voz (170%) é aplicado sozinho');
    check(await until(pg, (id) => { const t = window.__resenha.tiles.get(id + ':s'); return !!t && Math.abs(t.video.volume - 0.4) < 0.001; }, nb, 10000), 'e o da transmissão (40%) também');

    // ---- o botão no bloco abre o painel já na pessoa
    await pg.evaluate(() => document.getElementById('volDlg').open && document.getElementById('volDlg').close());
    await pg.hover(`.tile.remote:not(.screen)`); await sleep(300);
    await pg.click('.tile.remote:not(.screen) .vol-btn');
    check(await until(pg, () => document.getElementById('volDlg').open && document.activeElement && document.activeElement.dataset.vol === 'v', null, 3000), 'o botão no bloco abre o painel com o foco no volume daquela pessoa');
    check(await pg.evaluate(() => { const r = document.querySelector('#volList .vol-person'); return r.contains(document.activeElement); }), 'e é o controle da pessoa certa');

    check(A.errors.length === 0 && B.errors.length === 0, 'sem erros na página', A.errors.concat(B.errors).join(' | '));
  } finally { await browser.close(); }
}

async function bigRoomTests() {
  console.log('\n== Sala com 13 pessoas (7 navegadores reais + 6 membros simulados) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  const sims = [];
  try {
    const code = 'treze-' + Math.floor(Math.random() * 90000);
    const people = [];
    for (let i = 0; i < 7; i++) {
      const p = await openPeer(browser, 'P' + (i + 1), code);
      await p.page.setViewportSize({ width: 800, height: 500 });
      people.push(p);
    }
    const ok = await Promise.all(people.map((p) => until(p.page, () => { const ps = [...window.__resenha.S.peers.values()]; return ps.length === 6 && ps.every((q) => q.pc && q.pc.connectionState === 'connected'); }, null, 60000)));
    check(ok.every(Boolean), '7 navegadores reais ficam ligados entre si (42 ligações)');
    for (let i = 0; i < 6; i++) { const w = await raw(code, 'Sim' + (i + 1)); await w.next((m) => m.t === 'welcome'); sims.push(w); }
    const first = people[0], last = people[6];
    check(await until(first.page, () => window.__resenha.S.peers.size === 12, null, 8000), 'a interface vê 12 amigos (13 pessoas na sala)');
    check(await first.page.evaluate(() => document.getElementById('count').textContent === '13 pessoas'), 'o contador mostra “13 pessoas”');
    check(await first.page.evaluate(() => window.__resenha.tiles.size === 13), 'a grade mostra 13 blocos');
    const geo = await first.page.evaluate(() => [...window.__resenha.tiles.values()].map((t) => t.el.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })));
    const overlap = geo.some((a, i) => geo.some((b, j) => j > i && a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1));
    check(!overlap && geo.every((g) => g.w > 60 && g.h > 30), 'os 13 blocos cabem sem se sobrepor (e com tamanho útil)', JSON.stringify(geo[0]));
    check((await growing(first.page, last.id, 0, 1500)).ok && (await growing(last.page, first.id, 0, 1500)).ok, 'a voz da 1ª chega à 7ª e a da 7ª chega à 1ª, com 13 na sala');

    // com 12 amigos na sala a câmera se adapta (mesmo regra para quem tem ligação)
    await first.page.click('#bCam');
    await until(first.page, () => !!window.__resenha.L.cam, null, 8000);
    await sleep(1500);
    const enc = await first.page.evaluate(() => [...window.__resenha.S.peers.values()].filter((p) => p.pc).map((p) => p.pc.getTransceivers()[1].sender.getParameters().encodings[0]).map((e) => ({ br: e.maxBitrate, fps: e.maxFramerate, sc: e.scaleResolutionDownBy })));
    check(enc.length >= 6 && enc.every((e) => e.fps === 20 && e.br === 416000), 'com 12 amigos a câmera cai para 20 quadros e ~416 kbps por ligação', JSON.stringify(enc[0]));
    check((await growing(last.page, first.id, 1, 2000)).ok, 'o vídeo da câmera chega a outra pessoa da sala');
    await first.page.evaluate(() => { const s = document.getElementById('selCamQ'); s.value = 'normal'; s.dispatchEvent(new Event('change')); });
    await sleep(2500);
    const enc2 = await first.page.evaluate(() => [...window.__resenha.S.peers.values()].filter((p) => p.pc).map((p) => p.pc.getTransceivers()[1].sender.getParameters().encodings[0].scaleResolutionDownBy));
    check(enc2.length >= 6 && enc2.every((v) => v >= 1.5 && v <= 2.2), 'em qualidade “normal” a resolução é reduzida para caber (≈1,8×)', JSON.stringify(enc2.slice(0, 2)));
    await first.page.evaluate(() => { const s = document.getElementById('selCamQ'); s.value = 'leve'; s.dispatchEvent(new Event('change')); });

    // a 14ª é recusada com aviso claro
    const ex = await browser.newContext({ permissions: ['camera', 'microphone'] }).then((c) => c.newPage());
    await ex.goto(BASE + '/'); await ex.fill('#name', 'Catorze'); await ex.fill('#code', code); await ex.click('#joinBtn');
    check(await until(ex, () => !document.getElementById('lobby').hidden && /cheia.*13/.test(document.getElementById('lobbyErr').textContent), null, 8000), 'a 14ª pessoa vê “sala cheia (máximo de 13)”');

    // alguém sai: a vaga é liberada
    await people[5].page.click('#bLeave');
    check(await until(first.page, () => window.__resenha.S.peers.size === 11, null, 8000), 'quando alguém sai, os outros veem 11 amigos');
    for (const p of people) check(p.errors.length === 0, `${p.name}: sem erros no console`, p.errors.slice(0, 2).join(' | '));
  } finally { sims.forEach((w) => { try { w.ws.close(); } catch { /* ok */ } }); await browser.close(); }
}

/* ------------------------------------------- rede que bloqueia a ligação direta */
async function blockedTests() {
  console.log('\n== Rede sem ligação direta (simulada) ==');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  playwright não encontrado; pulando'); return; }
  // Esta opção impede o WebRTC de usar UDP: é o que acontece com internet que só deixa passar HTTPS.
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
  const code = 'bloq-' + Math.floor(Math.random() * 9000 + 1000);
  const A = await openPeer(browser, 'Ana', code);
  const B = await openPeer(browser, 'Bruno', code);
  const peerState = (page) => page.evaluate(() => { const p = [...window.__resenha.S.peers.values()][0]; return p ? { stuck: p.stuck, st: p.pc && p.pc.connectionState, label: [...window.__resenha.tiles.values()].map((t) => t.el.textContent).join(' | ') } : null; });
  await sleep(2000);
  const early = await peerState(B.page);
  check(early && early.stuck === false && /conectando/.test(early.label), 'sem ligação ainda: o vídeo do amigo diz “conectando…”', JSON.stringify(early));
  check(await until(B.page, () => [...window.__resenha.S.peers.values()].some((p) => p.stuck), null, 25000), 'passados ~15 s sem conectar, o app marca a ligação como travada');
  const late = await peerState(B.page);
  check(late && /sem conexão/.test(late.label), 'o vídeo do amigo passa a dizer “sem conexão”', JSON.stringify(late));
  check(await B.page.evaluate(() => { const t = document.getElementById('toast'); return !t.hidden && /bloqueia a ligação direta.*TURN/.test(t.textContent); }), 'aparece um aviso dizendo que falta o servidor TURN');
  const hasTurn = await B.page.evaluate(() => window.__resenha.S.hasTurn);
  check(hasTurn === false, 'sem TURN configurado, o app sabe que não há relay');
  await shot(B.page, '6-sem-conexao');
  await browser.close();
}

/* ---------------------------------------------------------------------- */
(async () => {
  const srv = await startServer();
  try {
    const only = process.env.ONLY || '';
    if (!only || only === 'server') { await serverTests(); await avatarServerTests(); }
    if (!only || only === 'acct') { await accountServerTests(); await accountBrowserTests(); await gifServerTests(); await gifBrowserTests(); await adminTests(); await badgeBrowserTests(); await ponkanTests(); await ponkanBrowserTests(); }
    if (!only || only === 'turn') await turnTests();
    if (!only || only === 'browser') await browserTests();
    if (!only || only === 'blocked') await blockedTests();
    if (!only || only === 'watch') await watchTests();
    if (!only || only === 'codec') await codecTests();
    if (!only || only === 'feat') await featTests();
    if (!only || only === 'fs') await fsTests();
    if (!only || only === 'cursor') await cursorTests();
    if (!only || only === 'land') await landingTests();
    if (!only || only === 'prof') await profileTests();
    if (!only || only === 'vol') await volumeTests();
    if (!only || only === 'big') await bigRoomTests();
    if (!only || only === 'update') await updateTests();
    if (!only || only === 'limit') { await limitServerTests(); await limitBrowserTests(); }
  } catch (e) {
    fail++; failures.push('exceção: ' + e.message); console.error(e);
  } finally {
    srv.kill();
  }
  console.log(`\n${pass} ok, ${fail} falhas`);
  if (fail) { console.log('Falhas:\n - ' + failures.join('\n - ')); process.exit(1); }
})();
