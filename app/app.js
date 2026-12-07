'use strict';
/*
 * Resenha — cliente.
 * Cada pessoa liga direto em cada outra (malha WebRTC). Cada ligação tem 4 "faixas" fixas:
 *   0 microfone · 1 câmera · 2 tela (vídeo) · 3 tela (áudio)
 * Como as faixas já existem desde o começo, ligar/desligar câmera ou tela é só trocar a faixa:
 * nunca há renegociação, e câmera + tela + voz funcionam ao mesmo tempo.
 */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const CFG = window.RESENHA_CONFIG || {};
  const isApp = location.protocol === 'tauri:' || location.protocol === 'file:' || location.hostname === 'tauri.localhost';

  /* ------------------------------------------------------------ preferências */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('resenha.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('resenha.' + k, JSON.stringify(v)); } catch { /* sem armazenamento */ } },
  };
  const prefs = Object.assign(
    { name: '', server: '', mic: '', cam: '', spk: '', camQ: 'leve', scrQ: 'equilibrado', eco: true, preview: false, stats: false, autoWatch: false, shareType: 'window', scrCodec: 'auto', hideIdle: false, fsSolo: false, shareCursor: 'auto', sfx: true, vols: {} },
    store.get('prefs', {})
  );
  const savePrefs = () => store.set('prefs', prefs);
  // Vindo do app instalado (boot.js): traz nome e qualidade na primeira vez e limpa o endereço.
  try {
    const q = new URLSearchParams(location.search).get('p');
    if (q) {
      const carry = JSON.parse(decodeURIComponent(escape(atob(q))));
      if (!store.get('prefs', null)) for (const k of ['name', 'camQ', 'scrQ', 'eco', 'preview', 'stats', 'autoWatch', 'shareType', 'scrCodec', 'hideIdle', 'fsSolo', 'shareCursor', 'sfx']) if (carry[k] !== undefined && typeof carry[k] === typeof prefs[k]) prefs[k] = carry[k];
      savePrefs();
      history.replaceState(null, '', location.pathname + location.hash);
    }
  } catch { /* ignora */ }
  if (!['window', 'browser', 'monitor-game', 'monitor'].includes(prefs.shareType)) prefs.shareType = 'window'; // a opção "janela sem som" foi removida

  // kbps é só o teto: o WebRTC mede a internet e desce sozinho se não der.
  const CAM_Q = { leve: { w: 640, h: 360, fps: 30, kbps: 800 }, normal: { w: 1280, h: 720, fps: 30, kbps: 1800 } };
  // A tela sai sempre a 60 quadros por segundo (fixo). A qualidade muda só a resolução e o teto de banda.
  const SCR_FPS = 60;
  const SCR_Q = {
    // 60 quadros por segundo pedem bem mais banda que 30: tetos baixos fazem o WebRTC cortar quadros e resolução.
    leve: { w: 1280, h: 720, fps: SCR_FPS, kbps: 2500, hint: 'motion' },
    equilibrado: { w: 1280, h: 720, fps: SCR_FPS, kbps: 4500, hint: 'motion' },
    alta: { w: 1920, h: 1080, fps: SCR_FPS, kbps: 10000, hint: 'motion' },
  };
  const scrSpec = () => ({ ...(SCR_Q[prefs.scrQ] || SCR_Q.equilibrado), pool: 30000 }); // pool: teto total de envio da tela, dividido só entre quem está assistindo
  const ROLE_MIC = 0, ROLE_CAM = 1, ROLE_SCR = 2, ROLE_SCRA = 3;

  /* ------------------------------------------------------------------ estado */
  const S = {
    ws: null, id: null, name: '', room: '', max: 13,
    ice: [{ urls: ['stun:stun.l.google.com:19302'] }],
    peers: new Map(), leaving: false, welcomed: false, retry: 0, retryTimer: 0,
    focus: null, unread: 0, chatOpen: false, maxScreens: 0, build: '', staleWarned: false,
  };
  const L = { mic: null, cam: null, scrV: null, scrA: null, scrAV: null, micOn: true }; // mídia local

  const okBadges = (l) => (Array.isArray(l) ? l.filter((b) => b && typeof b.e === 'string' && b.e.length <= 16 && typeof b.n === 'string').slice(0, 6).map((b) => ({ e: b.e, n: String(b.n).slice(0, 24) })) : []);
  let ACCT = null; // { token, user, name } — conta guardada neste aparelho
  try { const a = JSON.parse(localStorage.getItem('resenha.acct') || 'null'); if (a && typeof a.token === 'string' && a.user) ACCT = { token: a.token, user: String(a.user), name: String(a.name || a.user), id: Number(a.id) || 0, gif: Number(a.gif) || 0, badges: okBadges(a.badges) }; } catch { /* sem conta */ }
  let HELD = null; // conta guardada enquanto a pessoa entra como convidado
  const el = {};
  for (const id of ['lobby', 'room', 'joinForm', 'name', 'code', 'server', 'adv', 'lobbyErr', 'joinBtn', 'createBtn',
    'stage', 'empty', 'roomCode', 'count', 'net', 'live', 'copyInvite', 'chat', 'msgs', 'chatForm', 'chatInput',
    'bMic', 'bCam', 'bFlip', 'bIdle', 'voiceBar', 'chkSfx', 'bScr', 'bChat', 'bFs', 'bFsCams', 'bVol', 'bSet', 'bLeave', 'settings', 'selMic', 'selCam', 'selSpk', 'spkRow',
    'selCamQ', 'selScrQ', 'verInfo', 'shareDlg', 'shareHint', 'selShareType', 'selShareQ', 'selShareCursor', 'landing', 'landGuest', 'landAccount', 'lobbyBack', 'btnShareGo', 'btnShareCancel', 'gameDlg', 'btnGameGo', 'btnGameSkip', 'chkAuto', 'selScrCodec', 'chkEco', 'chkPreview', 'chkStats', 'btnDiag', 'toast', 'avatarPrev', 'lobbyAvatar', 'btnAvatarPick', 'btnAvatarClear', 'fileAvatar', 'volDlg', 'volList', 'volEmpty', 'acctDlg', 'acctForm', 'acctTitle', 'tabLogin', 'tabNew', 'tabCode', 'acCodeBox', 'acCode', 'acPassLbl', 'acUser', 'acUserHint', 'acNameBox', 'acName', 'acPass', 'acPassHint', 'acErr', 'acCancel', 'acGo', 'acctChip', 'acctChipName', 'acctOut', 'landAcctKicker', 'landAcctText', 'landAcctGo']) el[id] = document.getElementById(id);

  /* ------------------------------------------------------------------- utils */
  let toastTimer = 0;
  function toast(msg, ms = 4500) {
    el.toast.textContent = msg; el.toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
  }

  function mediaMsg(e, what) {
    if (!navigator.mediaDevices) return 'O sistema bloqueou o acesso à câmera e ao microfone. Abra a Resenha por https:// ou localhost.';
    switch (e && e.name) {
      case 'NotAllowedError': case 'SecurityError': return `Sem permissão para usar ${what}. Libere nas configurações do sistema.`;
      case 'NotFoundError': case 'OverconstrainedError': return `Não encontrei ${what}. Conecte um dispositivo e tente de novo.`;
      case 'NotReadableError': return `${what[0].toUpperCase()}${what.slice(1)} está em uso por outro programa.`;
      default: return `Não consegui abrir ${what}.`;
    }
  }

  const WORDS = ['lua', 'sol', 'mar', 'rio', 'vento', 'fogo', 'pedra', 'nuvem', 'folha', 'onda', 'trem', 'gato', 'lobo', 'pipa',
    'cacau', 'milho', 'coco', 'jade', 'ouro', 'neve', 'brisa', 'tigre', 'sapo', 'rosa', 'pixel', 'cometa', 'farol', 'ponte',
    'trigo', 'mel', 'cravo', 'areia'];
  function rand(n) { return crypto.getRandomValues(new Uint32Array(1))[0] % n; }
  function newCode() { return `${WORDS[rand(WORDS.length)]}-${WORDS[rand(WORDS.length)]}-${1000 + rand(9000)}`; }
  function cleanCode(s) { return String(s || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 40); }

  function wsURL() {
    let s = (prefs.server || CFG.server || '').trim();
    if (!s) {
      if (isApp) return '';
      return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    }
    if (/^https?:\/\//i.test(s)) s = s.replace(/^http/i, 'ws');
    if (!/^wss?:\/\//i.test(s)) {
      const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(s);
      s = `${local ? 'ws' : 'wss'}://${s}`;
    }
    return `${s.replace(/\/+$/, '')}/ws`;
  }

  const PALETTE = ['#ffb84d', '#34d1b0', '#ff7aa8', '#9b8cff', '#5cc8ff'];
  function colorFor(name) { let h = 0; for (const c of name) h = (h * 31 + c.codePointAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; }
  function initial(name) { return (Array.from(name.trim())[0] || '?').toUpperCase(); }

  /* ---------------------------------------------------------- sinalização (ws) */
  function wsSend(obj) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj)); }
  const sig = (to, data) => wsSend({ t: 'signal', to, data });

  function setNet(state) {
    el.net.dataset.state = state === 'ok' ? 'ok' : 'wait';
    el.net.textContent = state === 'ok' ? 'Conectado' : 'Reconectando…';
  }

  function connectWS() {
    const url = wsURL();
    let ws;
    try { ws = new WebSocket(url); } catch { return leave('Endereço do servidor inválido.'); }
    S.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', room: S.room, name: S.name, token: ACCT ? ACCT.token : undefined, id: S.id || undefined, avatar: S.avatar || undefined }));
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onServer(m); };
    ws.onerror = () => { /* o onclose cuida */ };
    ws.onclose = () => {
      if (S.leaving || S.ws !== ws) return;
      if (!S.welcomed && !S.id) return leave('Não consegui falar com o servidor. Confira o endereço em “Servidor”.');
      setNet('wait');
      const wait = Math.min(1000 * 2 ** S.retry++, 10000);
      clearTimeout(S.retryTimer);
      S.retryTimer = setTimeout(() => { if (!S.leaving) connectWS(); }, wait);
    };
  }

  function onServer(m) {
    switch (m.t) {
      case 'welcome': {
        if (S.id && m.id !== S.id) { for (const id of [...S.peers.keys()]) removePeer(id); } // perdemos o lugar: recomeça
        if (m.name) S.name = m.name;
        if (ACCT && m.badges) ACCT.badges = okBadges(m.badges);
        S.id = m.id; S.ice = m.ice && m.ice.length ? m.ice : S.ice; S.max = m.max || S.max;
        S.maxScreens = (m.limits && Number(m.limits.screens)) || 0;
        // O servidor foi atualizado enquanto esta janela estava aberta: avisa sem derrubar a chamada.
        if (S.build && m.build && m.build !== S.build && !S.staleWarned) {
          S.staleWarned = true;
          toast('Saiu uma versão nova da Resenha. Quando terminar a chamada, feche e abra o app (ou aperte F5 no navegador) para atualizar.', 12000);
        }
        S.hasTurn = S.ice.some((s) => [].concat(s.urls || []).some((u) => /^turns?:/i.test(u)));
        const firstWelcome = !S.welcomed;
        S.welcomed = true; S.retry = 0; setNet('ok');
        if (firstWelcome) sfx('me_join');
        const present = new Set(m.peers.map((p) => p.id));
        for (const id of [...S.peers.keys()]) if (!present.has(id)) removePeer(id);
        let nth = 0;
        for (const p of m.peers) {
          const known = S.peers.has(p.id);
          const peer = addPeer(p);
          // Em sala cheia são até 12 ligações de uma vez: escalona para não travar o PC (nem o servidor TURN) na entrada.
          if (!known || !peer.pc) { const wait = nth++ * 90; peer.q = peer.q.then(() => (wait ? new Promise((r) => setTimeout(r, wait)) : null)).then(() => offerTo(peer)).catch(warn); }
        }
        sendState(); syncTiles();
        break;
      }
      case 'peer-join': addPeer(m); sfx('join'); syncTiles(); tuneAll(); break;
      case 'peer-leave': if (S.peers.has(m.id)) sfx('leave'); removePeer(m.id); break;
      case 'signal': {
        const peer = S.peers.get(m.from) || addPeer({ id: m.from, name: 'Amigo' });
        peer.q = peer.q.then(() => handleSignal(peer, m.data)).catch(warn);
        break;
      }
      case 'limit': {
        // O servidor recusou a transmissão: já há gente demais com a tela no ar.
        if (m.what === 'screen') { stopShare(); toast(limitMsg(m.max)); }
        break;
      }
      case 'state': {
        const p = S.peers.get(m.id); if (!p) break;
        if (m.state.screen && !p.state.screen) { p.screenSince = Date.now(); S.focus = null; sfx('share'); }
        const ended = p.state.screen && !m.state.screen;
        if (ended) sfx('unshare');
        p.state = m.state;
        if (ended) p.watching = false;
        else if (p.state.screen && prefs.autoWatch && !p.watching) setWatching(p, true);
        syncTiles();
        break;
      }
      case 'avatar': {
        const p = S.peers.get(m.id); if (!p) break;
        if ('avatar' in m) p.avatar = okAvatar(m.avatar) ? m.avatar : '';
        if ('gif' in m) p.gif = Number(m.gif) || 0;
        syncTiles();
        break;
      }
      case 'badges': {
        if (m.id === S.id) { if (ACCT) setAcct({ ...ACCT, badges: okBadges(m.badges) }); syncTiles(); break; }
        const p = S.peers.get(m.id); if (!p) break;
        p.badges = okBadges(m.badges); syncTiles(); break;
      }
      case 'rename': {
        if (m.id === S.id) { S.name = String(m.name || S.name); if (ACCT) setAcct({ ...ACCT, name: S.name }); syncTiles(); break; }
        const p = S.peers.get(m.id); if (!p) break;
        p.name = String(m.name || p.name).slice(0, 24); syncTiles(); break;
      }
      case 'chat': onChat(m); break;
      case 'error': {
        if (m.max) S.max = m.max;
        const text = { 'sala-cheia': `A sala está cheia (máximo de ${S.max} pessoas).`, 'codigo-invalido': 'Esse código de sala não é válido.', 'servidor-cheio': 'O servidor está lotado agora. Tente de novo em instantes.', 'nome-reservado': 'Esse nome pertence a alguém que tem conta. Escolha outro nome ou entre na sua conta.', 'sessao-invalida': 'Sua sessão expirou. Entre na conta de novo.' }[m.code] || 'Não foi possível entrar na sala.';
        if (m.code === 'sessao-invalida') { setAcct(null); landingShow(); }
        leave(text);
        break;
      }
    }
  }
  const warn = (e) => console.warn('[resenha]', e);

  function sendState() {
    wsSend({ t: 'state', state: { mic: !!L.mic && L.micOn, cam: !!L.cam, screen: !!L.scrV, viewers: viewerCount() } });
  }
  const viewerCount = () => (L.scrV ? [...S.peers.values()].filter((p) => p.wantsScreen).length : 0);

  // Assistir / sair da transmissão de um amigo (estilo "Go Live"): o vídeo só viaja para quem pediu.
  function setWatching(p, on) {
    if (!p || p.watching === on) return;
    p.watching = on;
    sig(p.id, { ctl: 'watch', on });
    syncTiles();
  }

  /* ------------------------------------------------------------- pessoas / WebRTC */
  function addPeer(p) {
    let peer = S.peers.get(p.id);
    if (peer) { if (p.name) peer.name = p.name; if (p.acct !== undefined) peer.acct = !!p.acct; if (p.state) peer.state = p.state; if (p.avatar !== undefined) peer.avatar = okAvatar(p.avatar) ? p.avatar : ''; if (p.badges) peer.badges = okBadges(p.badges); if (p.uid) peer.uid = p.uid; if (p.gif !== undefined) peer.gif = Number(p.gif) || 0; return peer; }
    peer = {
      id: p.id, name: p.name || 'Amigo', acct: !!p.acct, uid: p.uid || 0, gif: Number(p.gif) || 0, badges: okBadges(p.badges), avatar: okAvatar(p.avatar) ? p.avatar : '', state: Object.assign({ mic: true, cam: false, screen: false, viewers: 0 }, p.state),
      pc: null, camStream: new MediaStream(), scrStream: new MediaStream(),
      offerer: false, q: Promise.resolve(), pending: [], rxVideo: true, tries: 0, rt: 0, screenSince: 0, watch: 0, stuck: false, watching: false, wantsScreen: false,
    };
    if (peer.state.screen) peer.screenSince = Date.now();
    S.peers.set(p.id, peer);
    return peer;
  }

  function removePeer(id) {
    const p = S.peers.get(id); if (!p) return;
    S.peers.delete(id);
    if (p.wantsScreen) { sendState(); renderControls(); tuneAll(); }
    clearTimeout(p.rt); clearTimeout(p.watch);
    if (p.pc) { p.pc.onicecandidate = p.pc.ontrack = p.pc.onconnectionstatechange = null; try { p.pc.close(); } catch { /* já fechada */ } }
    for (const s of [p.camStream, p.scrStream]) s.getTracks().forEach((t) => s.removeTrack(t));
    if (S.focus && S.focus.startsWith(id)) S.focus = null;
    syncTiles(); tuneAll();
  }

  function makePC(peer) {
    const pc = new RTCPeerConnection({ iceServers: S.ice, bundlePolicy: 'max-bundle' });
    peer.pc = pc;
    // Se em 15 s a ligação com este amigo não fechou, avisa em vez de ficar "conectando…" para sempre.
    clearTimeout(peer.watch); peer.stuck = false;
    peer.watch = setTimeout(() => {
      if (peer.pc !== pc || pc.connectionState === 'connected') return;
      peer.stuck = true; syncTiles();
      toast(S.hasTurn
        ? `Ainda não consegui ligar com ${peer.name}. A internet de vocês está bem fechada; vou continuar tentando.`
        : `Não consegui ligar com ${peer.name}: a internet de um de vocês bloqueia a ligação direta. Falta ligar o servidor TURN (veja o guia).`, 10000);
    }, 15000);
    pc.onicecandidate = (e) => { if (e.candidate) sig(peer.id, { candidate: e.candidate.toJSON() }); };
    pc.ontrack = (e) => onTrack(peer, e);
    pc.onconnectionstatechange = () => onConn(peer);
    return pc;
  }

  async function attachLocal(peer) {
    const ts = peer.pc.getTransceivers();
    const tracks = [L.mic, L.cam, L.scrV, L.scrA];
    await Promise.all(ts.slice(0, 4).map((t, i) => t.sender.replaceTrack(tracks[i] || null).catch(warn)));
  }

  async function offerTo(peer) {
    if (peer.pc) return;
    peer.offerer = true;
    const pc = makePC(peer);
    for (const kind of ['audio', 'video', 'video', 'audio']) pc.addTransceiver(kind, { direction: 'sendrecv' });
    preferCodec(pc);
    await attachLocal(peer);
    await pc.setLocalDescription(await pc.createOffer());
    sig(peer.id, { sdp: pc.localDescription.toJSON() });
  }

  async function handleSignal(peer, d) {
    if (!d) return;
    if (d.ctl === 'rx') { peer.rxVideo = !!d.on; tune(peer); return; }
    if (d.ctl === 'watch') {
      // Um amigo clicou em "Assistir" (ou saiu): só quem pediu recebe a tela e o som dela.
      const on = !!d.on && !!L.scrV;
      if (peer.wantsScreen !== on) { peer.wantsScreen = on; tuneAll(); sendState(); renderControls(); }
      return;
    }
    if (d.sdp) {
      if (d.sdp.type === 'offer') {
        const first = !peer.pc;
        const pc = peer.pc || makePC(peer);
        await pc.setRemoteDescription(d.sdp);
        if (first) {
          pc.getTransceivers().forEach((t) => { t.direction = 'sendrecv'; });
          preferCodec(pc);
          await attachLocal(peer);
        }
        await pc.setLocalDescription(await pc.createAnswer());
        sig(peer.id, { sdp: pc.localDescription.toJSON() });
        await flushPending(peer);
      } else if (d.sdp.type === 'answer' && peer.pc) {
        await peer.pc.setRemoteDescription(d.sdp);
        await flushPending(peer);
      }
    } else if (d.candidate) {
      if (peer.pc && peer.pc.remoteDescription) { try { await peer.pc.addIceCandidate(d.candidate); } catch { /* candidato antigo */ } }
      else peer.pending.push(d.candidate);
    }
  }

  async function flushPending(peer) {
    const list = peer.pending.splice(0);
    for (const c of list) { try { await peer.pc.addIceCandidate(c); } catch { /* ignora */ } }
  }

  function onTrack(peer, e) {
    const idx = peer.pc.getTransceivers().indexOf(e.transceiver);
    const role = idx >= 0 ? idx : (e.track.kind === 'audio' ? ROLE_MIC : ROLE_CAM);
    const stream = role < ROLE_SCR ? peer.camStream : peer.scrStream;
    stream.addTrack(e.track);
    syncTiles();
  }

  function onConn(peer) {
    const st = peer.pc && peer.pc.connectionState;
    if (st === 'connected') {
      clearTimeout(peer.rt); clearTimeout(peer.watch); peer.tries = 0; peer.stuck = false;
      tune(peer);
      if (document.hidden && prefs.eco) sig(peer.id, { ctl: 'rx', on: false });
      if (peer.watching) sig(peer.id, { ctl: 'watch', on: true });             // religou: pede a tela de novo
      else if (peer.state.screen && prefs.autoWatch) setWatching(peer, true);
    } else if ((st === 'disconnected' || st === 'failed') && peer.offerer) {
      clearTimeout(peer.rt);
      if (peer.tries < 4) peer.rt = setTimeout(() => restartIce(peer), st === 'failed' ? 300 : 4000);
    }
    syncTiles();
  }

  async function restartIce(peer) {
    const pc = peer.pc;
    if (!pc || pc.connectionState === 'connected' || pc.signalingState !== 'stable') return;
    peer.tries++;
    peer.q = peer.q.then(async () => {
      await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
      sig(peer.id, { sdp: pc.localDescription.toJSON() });
    }).catch(warn);
  }

  // Opção experimental: a tela prefere H.264, que o Windows pode codificar na placa de vídeo (alivia o processador).
  // Só vale se os dois lados escolherem H.264; senão a ligação continua em VP8, como sempre.
  function preferCodec(pc) {
    if (prefs.scrCodec !== 'h264') return;
    try {
      const t = pc.getTransceivers()[ROLE_SCR];
      const caps = RTCRtpReceiver.getCapabilities('video').codecs;
      const h = caps.filter((c) => /^video\/H264$/i.test(c.mimeType));
      if (t && t.setCodecPreferences && h.length) t.setCodecPreferences([...h, ...caps.filter((c) => !h.includes(c))]);
    } catch (e) { warn(e); }
  }

  /* Ajusta taxa de envio conforme o número de pessoas (cada uma recebe um fluxo seu) e o modo economia. */
  function tune(peer) {
    const pc = peer.pc; if (!pc) return;
    const ts = pc.getTransceivers();
    const n = Math.max(1, S.peers.size);
    const camQ = CAM_Q[prefs.camQ] || CAM_Q.leve, scrQ = scrSpec();
    const camMax = Math.max(250, Math.min(camQ.kbps, Math.floor(5000 / n))) * 1000;
    const viewers = Math.max(1, [...S.peers.values()].filter((q) => q.wantsScreen).length); // a tela só vai para quem clicou em Assistir
    const scrMax = Math.max(400, Math.min(scrQ.kbps, Math.floor(scrQ.pool / viewers))) * 1000;
    const set = (i, fn) => {
      const s = ts[i] && ts[i].sender; if (!s) return;
      try {
        const p = s.getParameters();
        if (!p.encodings || !p.encodings.length) return;
        fn(p.encodings[0]);
        s.setParameters(p).catch(() => {});
      } catch { /* ainda negociando */ }
    };
    set(ROLE_MIC, (e) => { e.maxBitrate = 40000; });
    // Sala grande: cada pessoa manda a câmera para todas as outras. Reduz quadros e resolução para caber no upload.
    const camFps = n >= 9 ? Math.min(camQ.fps, 20) : n >= 6 ? Math.min(camQ.fps, 24) : camQ.fps;
    const camScaleRaw = Math.sqrt((camQ.w * camQ.h) / Math.max(1, camMax / (0.07 * camFps)));
    const camScale = camScaleRaw < 1.1 ? 1 : Math.round(camScaleRaw * 100) / 100;
    set(ROLE_CAM, (e) => { e.maxBitrate = camMax; e.maxFramerate = camFps; e.scaleResolutionDownBy = camScale; e.active = peer.rxVideo; });
    // A tela só sai para quem clicou em "Assistir". O som dela continua mesmo com a janela do amigo minimizada.
    set(ROLE_SCR, (e) => { e.maxBitrate = scrMax; e.maxFramerate = scrQ.fps; e.active = peer.rxVideo && peer.wantsScreen; });
    set(ROLE_SCRA, (e) => { e.maxBitrate = 128000; e.active = peer.wantsScreen; });
  }
  const tuneAll = () => S.peers.forEach(tune);

  const pushTrack = (role, track) => Promise.all([...S.peers.values()].map((p) => {
    const t = p.pc && p.pc.getTransceivers()[role];
    return t ? t.sender.replaceTrack(track || null).catch(warn) : null;
  }));

  /* ---------------------------------------------------------------- mídia local */
  async function getMic() {
    const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: prefs.mic ? { ...base, deviceId: { exact: prefs.mic } } : base });
    } catch (e) {
      if (e && e.name === 'OverconstrainedError' && prefs.mic) { prefs.mic = ''; savePrefs(); return getMic(); }
      throw e;
    }
  }

  async function initMic() {
    try { L.mic = (await getMic()).getAudioTracks()[0]; L.micOn = true; }
    catch (e) { L.mic = null; L.micOn = false; toast(mediaMsg(e, 'o microfone')); }
  }

  async function toggleMic() {
    if (!L.mic) { await initMic(); if (L.mic) await pushTrack(ROLE_MIC, L.mic); }
    else { L.micOn = !L.micOn; L.mic.enabled = L.micOn; sfx(L.micOn ? 'unmute' : 'mute'); }
    sendState(); renderControls(); syncTiles();
  }

  async function setCam(on) {
    if (on) {
      const q = CAM_Q[prefs.camQ] || CAM_Q.leve;
      const video = { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps } };
      if (prefs.cam) video.deviceId = { exact: prefs.cam };
      try {
        L.cam = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks()[0];
        if ('contentHint' in L.cam) L.cam.contentHint = 'motion'; // prefere manter os quadros por segundo a nitidez
      }
      catch (e) {
        if (e && e.name === 'OverconstrainedError' && prefs.cam) { prefs.cam = ''; savePrefs(); return setCam(true); }
        toast(mediaMsg(e, 'a câmera')); return;
      }
    } else if (L.cam) { L.cam.stop(); L.cam = null; }
    await pushTrack(ROLE_CAM, L.cam);
    if (L.cam) refreshCamCount();
    tuneAll(); sendState(); syncTiles(); renderControls();
  }

  /* Virar a câmera: celular (frontal <-> traseira) ou outra webcam do PC. Troca a faixa sem renegociar a ligação. */
  async function listCams() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId); } catch { return []; }
  }
  async function refreshCamCount() { S.camCount = (await listCams()).length; renderControls(); }
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => { if (L.cam) refreshCamCount(); });

  async function flipCam() {
    if (!L.cam || S.flipping) return;
    S.flipping = true; el.bFlip.disabled = true;
    const old = L.cam; let st = {};
    try { st = old.getSettings(); } catch { /* ok */ }
    const q = CAM_Q[prefs.camQ] || CAM_Q.leve;
    const base = { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps } };
    const tries = [];
    if (st.facingMode === 'user' || st.facingMode === 'environment') tries.push({ facingMode: { exact: st.facingMode === 'user' ? 'environment' : 'user' } });
    const cams = await listCams();
    if (cams.length > 1) {
      const i = cams.findIndex((d) => d.deviceId === st.deviceId);
      const next = cams[(i + 1) % cams.length];
      if (next && next.deviceId !== st.deviceId) tries.push({ deviceId: { exact: next.deviceId } });
    }
    old.stop(); // muitos celulares não abrem duas câmeras ao mesmo tempo
    let nt = null;
    for (const c of tries) {
      try { nt = (await navigator.mediaDevices.getUserMedia({ video: { ...base, ...c } })).getVideoTracks()[0]; break; } catch { /* tenta a próxima forma */ }
    }
    if (!nt) {
      try {
        nt = (await navigator.mediaDevices.getUserMedia({ video: { ...base, ...(st.deviceId ? { deviceId: { exact: st.deviceId } } : {}) } })).getVideoTracks()[0];
        toast('Não consegui virar a câmera.');
      } catch (e) { toast(mediaMsg(e, 'a câmera')); }
    }
    L.cam = nt;
    if (nt && 'contentHint' in nt) nt.contentHint = 'motion';
    await pushTrack(ROLE_CAM, nt);
    S.flipping = false; el.bFlip.disabled = false;
    tuneAll(); sendState(); syncTiles(); renderControls();
  }

  const limitMsg = (n) => `Já há ${n} ${n === 1 ? 'pessoa transmitindo' : 'pessoas transmitindo'} a tela. Quando uma parar, você pode transmitir.`;
  const sharingNow = () => [...S.peers.values()].filter((p) => p.state.screen).length;

  const SHARE_HINT = {
    window: 'Você escolhe a janela na tela do sistema. Só o som dessa janela é compartilhado.',
    browser: 'Você escolhe a aba. O som dela vai junto.',
    'monitor-game': 'A tela toda aparece para os amigos e, em seguida, você escolhe a janela do jogo só para levar o som dela. O Discord e o resto do som do computador ficam de fora. São dois seletores do sistema, um de cada vez.',
    monitor: 'A tela toda aparece para os amigos, com TODO o som do computador: jogo, música, Discord, avisos do Windows. Só as vozes da Resenha ficam de fora (para não dar eco). Se quiser só o som de um jogo, use “Uma janela”. No seletor do sistema, deixe marcada a opção de compartilhar o áudio do sistema.',
  };
  // Só dá para mandar o som do computador inteiro se o navegador consegue tirar dele o som que a própria Resenha toca
  // (as vozes dos amigos). Sem isso os amigos ouviriam a si mesmos.
  const canRestrictOwn = () => { try { return !!navigator.mediaDevices.getSupportedConstraints().restrictOwnAudio; } catch { return false; } };
  // Tipo escolhido -> dicas que o navegador entende (ele pode ignorá-las; o som é conferido depois).
  function shareOptions(type, q) {
    const video = { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps }, displaySurface: type === 'monitor-game' ? 'monitor' : type };
    if (prefs.shareCursor === 'never') video.cursor = 'never'; // sem desenhar o mouse em cada quadro (e sem mexer no cursor do jogo)
    const o = { video, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, windowAudio: 'window', systemAudio: 'exclude' };
    if (type === 'monitor') {
      // Tela inteira: som do computador, menos o que a própria página toca (as vozes dos amigos). Sem esse filtro, sem som.
      delete o.windowAudio; o.systemAudio = 'include';
      if (canRestrictOwn()) o.audio.restrictOwnAudio = true; else o.audio = false;
    } else if (type === 'monitor-game') { o.audio = false; delete o.windowAudio; // a imagem é a tela inteira; o som vem depois, de uma janela só
    } else o.monitorTypeSurfaces = 'exclude';
    if (type === 'browser') o.selfBrowserSurface = 'exclude';
    return o;
  }
  // O navegador só aceita um pedido de captura por vez e não dá para cancelá-lo: se o Windows deixa um pendurado,
  // novas tentativas ficam presas atrás dele. O app avisa o que fazer em vez de parecer quebrado.
  const PENDING_MSG = 'Ainda há um pedido de captura em andamento. Se o seletor estiver aberto, escolha nele (ou feche-o). Se ele sumiu, o Windows travou o pedido: aperte F5 (ou feche e abra o app) e entre de novo na sala.';
  function openShareDialog() {
    if (S.sharePending) return toast(PENDING_MSG, 14000);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return toast('Este sistema não deixa compartilhar a tela.');
    if (S.maxScreens && sharingNow() >= S.maxScreens) return toast(limitMsg(S.maxScreens));
    el.selShareType.value = prefs.shareType; el.selShareQ.value = prefs.scrQ; el.selShareCursor.value = prefs.shareCursor;
    el.shareHint.textContent = SHARE_HINT[el.selShareType.value] || '';
    if (typeof el.shareDlg.showModal === 'function') el.shareDlg.showModal(); else startShare();
  }

  async function startShare() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return toast('Este sistema não deixa compartilhar a tela.');
    if (S.maxScreens && sharingNow() >= S.maxScreens) return toast(limitMsg(S.maxScreens)); // o servidor também confere
    if (S.sharePending) return toast(PENDING_MSG, 14000);
    const q = scrSpec(), type = prefs.shareType;
    let s;
    shareLog(`pedi a captura ao sistema (${type}${'audio' in shareOptions(type, q) && shareOptions(type, q).audio ? ', com áudio' : ', sem áudio'}${prefs.shareCursor === 'never' ? ', mouse oculto' : ''})`);
    const t0 = performance.now();
    // Se o sistema nunca responder (seletor travado ou escondido), a pessoa fica sem saber: avisa depois de um tempo.
    const waitMs = Number((window.RESENHA_CONFIG || {}).pickerWaitMs) || 25000;
    const hang = setTimeout(() => { shareLog(`sem resposta do sistema há ${Math.round(waitMs / 1000)} s`); toast('O Windows ainda não respondeu à escolha da janela. Se o seletor sumiu ou travou, feche-o e tente de novo (ou escolha uma aba ou a tela inteira). Se não adiantar, aperte F5 (ou feche e abra o app): enquanto o pedido ficar pendurado, nenhuma outra tela consegue ser escolhida.', 14000); }, waitMs);
    S.sharePending = true;
    try { s = await navigator.mediaDevices.getDisplayMedia(shareOptions(type, q)); } catch (e) { clearTimeout(hang); S.sharePending = false; shareLog(`o sistema respondeu com erro: ${e && e.name}`); return shareFailed(e); }
    clearTimeout(hang); S.sharePending = false;
    let pick;
    try {
      L.scrV = s.getVideoTracks()[0];
      { let st = {}; try { st = L.scrV.getSettings(); } catch { /* ok */ } shareLog(`captura recebida em ${Math.round(performance.now() - t0)} ms: ${st.displaySurface || '?'} ${st.width || '?'}×${st.height || '?'}, ${s.getAudioTracks().length ? 'com' : 'sem'} áudio${st.cursor ? ', mouse ' + st.cursor : ''}`); }
      pick = shareAudioPolicy(s, L.scrV);
      L.scrA = pick.audio;
      if ('contentHint' in L.scrV) L.scrV.contentHint = q.hint;
      L.scrV.addEventListener('ended', stopShare);
      await pushTrack(ROLE_SCR, L.scrV); await pushTrack(ROLE_SCRA, L.scrA);
      tuneAll(); sendState(); syncTiles(); renderControls();
      shareLog('transmissão no ar');
      // A captura pode "dar certo" e nunca entregar quadros (janela protegida, minimizada ou bloqueada): ninguém veria nada.
      const vt = L.scrV;
      setTimeout(() => { if (L.scrV === vt && vt.muted) { shareLog('a captura não entregou quadros em 4 s'); toast('A captura começou, mas nenhuma imagem está chegando. Essa janela pode estar protegida, minimizada ou bloqueada pelo Windows: tente outra janela ou a tela inteira.', 12000); } }, 4000);
    } catch (e) {
      s.getTracks().forEach((t) => { try { t.stop(); } catch { /* ok */ } });
      stopShare(); L.scrV = L.scrA = L.scrAV = null; renderControls();
      return shareFailed(e, 'A tela foi capturada, mas não consegui enviá-la');
    }
    if (type === 'monitor-game') return askGameAudio();
    if (!L.scrA) {
      if (pick.why === 'echo' || (type === 'monitor' && !canRestrictOwn())) toast('Sua tela está no ar, sem som: o sistema não conseguiu tirar as vozes dos amigos do som do computador (daria eco). Atualize o Edge/WebView2, ou transmita uma janela.', 12000);
      else if (type === 'monitor') toast('Sua tela está no ar, sem som: o seletor do sistema não ofereceu o som do computador (confira se a opção de compartilhar o áudio do sistema estava marcada).', 10000);
      else toast(pick.why === 'unknown' ? 'Sua tela está no ar, sem som: não consegui confirmar de onde viria o áudio.' : 'Sua tela está no ar, sem som: este sistema não ofereceu o áudio dessa janela.', 8000);
    }
  }

  // Passos da transmissão, para o diagnóstico mostrar onde parou quando "nada acontece".
  const shareSteps = [];
  function shareLog(msg) { shareSteps.push(`${new Date().toLocaleTimeString()} ${msg}`); while (shareSteps.length > 8) shareSteps.shift(); }

  // Nunca falha em silêncio: quem escolhe a janela e vê "nada acontecer" precisa ler o motivo (e ele vai no diagnóstico).
  function shareFailed(e, head = 'Não consegui compartilhar a tela') {
    const name = (e && e.name) || 'Erro', msg = String((e && e.message) || '').slice(0, 120);
    S.lastError = `${new Date().toLocaleTimeString()} transmitir tela: ${name}${msg ? ` · ${msg}` : ''}`;
    warn(e);
    if (name === 'NotAllowedError' && !/system/i.test(msg)) return toast('Compartilhamento cancelado. Se você escolheu uma janela e nada aconteceu, o navegador ou o Windows bloqueou a captura de tela: veja Configurações do Windows > Privacidade > Captura de tela.', 10000);
    if (name === 'NotAllowedError') return toast('O Windows bloqueou a captura de tela. Libere em Configurações > Privacidade e segurança > Captura de tela (ou “Aplicativos que podem capturar”).', 12000);
    if (name === 'AbortError' || name === 'NotReadableError') return toast(`${head}: o sistema não conseguiu começar a captura dessa janela (${name}). Tente outra janela, ou a tela inteira, e feche programas que também gravam a tela.`, 12000);
    toast(`${head} (${name}${msg ? `: ${msg}` : ''}).`, 12000);
  }

  /*
   * Regra do som da tela:
   *  - janela ou aba ('window'/'browser')  => o áudio dela é mantido
   *  - tela inteira ('monitor')            => som do computador, mas só se o navegador confirmar que tirou dele o som da própria
   *                                           Resenha (restrictOwnAudio); senão seria o eco das vozes dos amigos: descartado
   *  - não deu para saber o que foi escolhido => descartado, por segurança
   * O navegador recebe dicas (windowAudio, systemAudio, restrictOwnAudio), mas dicas podem ser ignoradas: por isso o app confere.
   */
  function shareAudioPolicy(stream, video) {
    const tracks = stream.getAudioTracks();
    if (!tracks.length) return { audio: null, why: 'none' };
    let surface, own;
    try { surface = video.getSettings().displaySurface; } catch { /* ok */ }
    if (surface === 'window' || surface === 'browser') return { audio: tracks[0], why: '' };
    if (surface === 'monitor') { try { own = tracks[0].getSettings().restrictOwnAudio; } catch { /* ok */ } if (own === true) return { audio: tracks[0], why: '' }; }
    for (const t of tracks) { try { t.stop(); } catch { /* ok */ } try { stream.removeTrack(t); } catch { /* ok */ } }
    return { audio: null, why: surface === 'monitor' ? 'echo' : 'unknown' };
  }

  /*
   * Tela inteira + som só de um jogo. O navegador não sabe excluir um programa (como o Discord) do som da tela inteira,
   * mas sabe pegar o som de UMA janela. Então: 1) a tela inteira vai no ar sem som; 2) a pessoa escolhe a janela do jogo
   * em um segundo seletor (precisa de outro clique: cada pedido de captura exige um gesto novo); a imagem dessa janela
   * não é usada (fica a 1 quadro por segundo, para quase não pesar) e só o som dela vai para os amigos.
   */
  function askGameAudio() {
    if (!L.scrV) return;
    if (typeof el.gameDlg.showModal === 'function') el.gameDlg.showModal(); else pickGameAudio();
  }
  function gameAudioOptions() {
    return {
      video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 1, max: 1 }, displaySurface: 'window' },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      windowAudio: 'window', systemAudio: 'exclude', monitorTypeSurfaces: 'exclude', selfBrowserSurface: 'exclude',
    };
  }
  async function pickGameAudio() {
    const main = L.scrV;
    if (!main) return;
    if (S.sharePending) return toast(PENDING_MSG, 14000);
    shareLog('pedi a janela do jogo, só para o som');
    S.sharePending = true;
    let s;
    try { s = await navigator.mediaDevices.getDisplayMedia(gameAudioOptions()); } catch (e) {
      S.sharePending = false; shareLog(`janela do som: ${e && e.name}`);
      return toast('Sua tela está no ar, sem som: você não escolheu a janela do jogo. Para tentar de novo, pare a transmissão e comece outra vez.', 10000);
    }
    S.sharePending = false;
    if (L.scrV !== main) { s.getTracks().forEach((t) => { try { t.stop(); } catch { /* ok */ } }); return; } // a transmissão acabou enquanto escolhia
    const v = s.getVideoTracks()[0], a = s.getAudioTracks()[0];
    let surface; try { surface = v && v.getSettings().displaySurface; } catch { /* ok */ }
    if (!a || (surface !== 'window' && surface !== 'browser')) {
      s.getTracks().forEach((t) => { try { t.stop(); } catch { /* ok */ } });
      shareLog(`janela do som: ${a ? `escolheram ${surface || '?'}, descartado` : 'sem áudio'}`);
      return toast(a ? 'Sua tela está no ar, sem som: a escolha leva o som do computador inteiro (com o Discord). Escolha a janela do jogo, não uma tela.' : 'Sua tela está no ar, sem som: o sistema não ofereceu o áudio dessa janela.', 12000);
    }
    L.scrAV = v; L.scrA = a;
    a.addEventListener('ended', () => { if (L.scrA === a) { L.scrA = null; pushTrack(ROLE_SCRA, null); tuneAll(); } }); // a janela do jogo fechou
    await pushTrack(ROLE_SCRA, a); tuneAll();
    shareLog('som da janela do jogo no ar');
    toast('Pronto: a tela inteira vai com o som só dessa janela.', 5000);
  }

  function stopShare() {
    if (!L.scrV) return;
    if (el.gameDlg.open) el.gameDlg.close();
    for (const t of [L.scrV, L.scrA, L.scrAV]) if (t) t.stop();
    L.scrV = L.scrA = L.scrAV = null;
    S.peers.forEach((p) => { p.wantsScreen = false; });
    pushTrack(ROLE_SCR, null); pushTrack(ROLE_SCRA, null); tuneAll();
    sendState(); syncTiles(); renderControls();
  }

  /* --------------------------------------------------------------- efeitos sonoros
     Sons curtos gerados na hora (sem arquivos, sem memória extra). [frequência Hz, início s, duração s] */
  const SFX = {
    me_join: [[523, 0, .07], [659, .07, .07], [784, .14, .13]],
    me_leave: [[784, 0, .07], [659, .07, .07], [523, .14, .13]],
    join: [[587, 0, .08], [880, .08, .13]],
    leave: [[587, 0, .08], [392, .08, .13]],
    mute: [[330, 0, .1]],
    unmute: [[523, 0, .1]],
    share: [[523, 0, .07], [659, .07, .07], [784, .14, .15]],
    unshare: [[784, 0, .07], [523, .07, .13]],
    msg: [[988, 0, .05], [1319, .05, .08]],
  };
  const sfxLast = {};
  S.sfxLog = [];
  function sfx(name) {
    if (!prefs.sfx || !SFX[name]) return;
    const now = performance.now();
    if (now - (sfxLast[name] || -1e9) < 250) return;       // várias entradas de uma vez viram um som só
    sfxLast[name] = now;
    S.sfxLog.push(name); if (S.sfxLog.length > 30) S.sfxLog.shift();
    const ctx = audioCtx(); if (!ctx) return;
    try {
      const t0 = ctx.currentTime + 0.01;
      for (const [f, at, d] of SFX[name]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t0 + at);
        g.gain.exponentialRampToValueAtTime(0.16, t0 + at + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + d);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0 + at); o.stop(t0 + at + d + 0.03);
      }
    } catch { /* sem som */ }
  }

  /* ----------------------------------------------------------------- medidor de voz */
  let actx = null;
  const meters = new Map();
  function audioCtx() {
    if (!actx) {
      try { actx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' }); } catch { return null; }
      if (prefs.spk && actx.setSinkId) actx.setSinkId(prefs.spk).catch(() => {});
    }
    if (actx.state === 'suspended') actx.resume().catch(() => {});
    return actx;
  }
  function ensureMeter(key, track) {
    const m = meters.get(key);
    if (m && m.trackId === (track && track.id)) return;
    if (m) { try { m.src.disconnect(); } catch { /* ok */ } meters.delete(key); }
    const ctx = track && audioCtx(); if (!ctx) return;
    try {
      const src = ctx.createMediaStreamSource(new MediaStream([track]));
      const an = ctx.createAnalyser(); an.fftSize = 256; an.smoothingTimeConstant = 0.3;
      src.connect(an);
      meters.set(key, { src, an, buf: new Uint8Array(an.fftSize), trackId: track.id, until: 0, on: false });
    } catch { /* sem medidor */ }
  }
  setInterval(() => {
    if (document.hidden || !meters.size) return;
    const now = performance.now();
    for (const [key, m] of meters) {
      m.an.getByteTimeDomainData(m.buf);
      let sum = 0;
      for (let i = 0; i < m.buf.length; i++) { const v = m.buf[i] - 128; sum += v * v; }
      if (Math.sqrt(sum / m.buf.length) > 4) m.until = now + 350;
      const on = now < m.until;
      if (on !== m.on) { m.on = on; const t = tiles.get(key); if (t) t.el.classList.toggle('speaking', on); const pl = pills.get(key); if (pl) pl.classList.toggle('speaking', on); }
    }
  }, 140);

  /* -------------------------------------------------------------------- telas (tiles) */
  const tiles = new Map();
  let tap = null; // último clique em um bloco (para reconhecer o duplo clique)

  function makeTile(key, kind) {
    const root = document.createElement('div');
    root.className = `tile ${kind} novideo`;
    const video = document.createElement('video');
    video.autoplay = true; video.playsInline = true;
    const avatar = document.createElement('div'); avatar.className = 'avatar';
    const tag = document.createElement('div'); tag.className = 'tag';
    const mic = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    mic.setAttribute('class', 'ic');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', '#i-mic-off');
    mic.appendChild(use);
    const label = document.createElement('span');
    tag.append(mic, label);
    const stats = document.createElement('div'); stats.className = 'stats'; stats.hidden = !prefs.stats;
    root.append(video, avatar, tag, stats);
    const t0 = { cta: null, ctaText: null, ctaBtn: null, leave: null };
    if (kind === 'screen' && key !== 'me:s') {
      const cta = document.createElement('div'); cta.className = 'cta';
      const ctaText = document.createElement('p');
      const ctaSub = document.createElement('small'); ctaSub.className = 'muted';
      const ctaBtn = document.createElement('button'); ctaBtn.type = 'button'; ctaBtn.className = 'btn primary'; ctaBtn.textContent = 'Assistir';
      cta.append(ctaText, ctaSub, ctaBtn);
      const leave = document.createElement('button'); leave.type = 'button'; leave.className = 'mini leave-stream'; leave.textContent = 'Sair da transmissão';
      root.append(cta, leave);
      Object.assign(t0, { cta, ctaText, ctaSub, ctaBtn, leave });
      const pid = key.slice(0, -2);
      ctaBtn.addEventListener('click', (e) => { e.stopPropagation(); setWatching(S.peers.get(pid), true); });
      leave.addEventListener('click', (e) => { e.stopPropagation(); setWatching(S.peers.get(pid), false); });
    }
    const fsBtn = document.createElement('button'); fsBtn.type = 'button'; fsBtn.className = 'fs-btn';
    fsBtn.title = 'Tela cheia'; fsBtn.setAttribute('aria-label', 'Tela cheia');
    const fsUse = document.createElementNS('http://www.w3.org/2000/svg', 'use'); fsUse.setAttribute('href', '#i-expand');
    const fsIc = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); fsIc.setAttribute('class', 'ic'); fsIc.appendChild(fsUse);
    fsBtn.appendChild(fsIc);
    root.appendChild(fsBtn);
    fsBtn.addEventListener('click', (e) => { e.stopPropagation(); fsToggleTile(tiles.get(key)); });
    const volBtn = document.createElement('button'); volBtn.type = 'button'; volBtn.className = 'vol-btn';
    volBtn.title = 'Volume'; volBtn.setAttribute('aria-label', 'Volume');
    const volUse = document.createElementNS('http://www.w3.org/2000/svg', 'use'); volUse.setAttribute('href', '#i-vol');
    const volIc = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); volIc.setAttribute('class', 'ic'); volIc.appendChild(volUse);
    volBtn.appendChild(volIc);
    root.appendChild(volBtn);
    volBtn.addEventListener('click', (e) => { e.stopPropagation(); openVolumes(key.replace(/:s$/, '')); });
    volBtn.addEventListener('dblclick', (e) => e.stopPropagation());
    root.addEventListener('click', (e) => {
      const now = Date.now();
      // Duplo clique = tela cheia. O 1º clique já mexeu na grade (o 2º pode cair em outro bloco), então reconhecemos pelo
      // número do clique e usamos o bloco do 1º, desfazendo o que ele fez.
      if (e.detail > 1 && tap && now - tap.at < 700) {
        const first = tap; tap = null;
        if (!FS.kind) { S.focus = first.focus; layout(); }
        fsToggleTile(tiles.get(first.key));
        return;
      }
      tap = { key, at: now, focus: S.focus };
      if (FS.kind) return;
      S.focus = (focusKey() === key) ? '-' : key; layout();
    });
    el.stage.appendChild(root);
    const t = { key, kind, el: root, video, avatar, label, mic, stats, fsBtn, fsUse, volBtn, vol: 1, mes: null, gain: null, srcTrack: null, src: null, ...t0 };
    tiles.set(key, t);
    if (prefs.spk && video.setSinkId) video.setSinkId(prefs.spk).catch(() => {});
    return t;
  }

  function dropTile(key) {
    const t = tiles.get(key); if (!t) return;
    t.video.srcObject = null; t.el.remove(); tiles.delete(key);
    try { if (t.mes) t.mes.disconnect(); if (t.gain) t.gain.disconnect(); } catch { /* ok */ }
    const m = meters.get(key); if (m) { try { m.src.disconnect(); } catch { /* ok */ } meters.delete(key); }
    statText.delete(key); last.delete(key);
  }

  function setSrc(t, stream, sig) {
    if (t.sig === sig) return;
    t.sig = sig; t.video.srcObject = stream;
    if (stream) t.video.play().catch(() => {});
  }

  function syncTiles() {
    const want = [{ key: 'me', kind: 'cam' }];
    for (const p of S.peers.values()) want.push({ key: p.id, kind: 'cam', peer: p });
    if (L.scrV && prefs.preview) want.push({ key: 'me:s', kind: 'screen' });
    for (const p of S.peers.values()) {
      if (p.state.screen && p.scrStream.getVideoTracks().length) want.push({ key: `${p.id}:s`, kind: 'screen', peer: p });
    }
    const keys = new Set(want.map((w) => w.key));
    for (const k of [...tiles.keys()]) if (!keys.has(k)) dropTile(k);
    const idleList = [];

    for (const w of want) {
      const t = tiles.get(w.key) || makeTile(w.key, w.kind);
      const p = w.peer;
      if (w.key === 'me') {
        const name = S.name || 'Você';
        setLabel(t.label, `${name} (você)`, ACCT ? ACCT.badges : []); t.label.toggleAttribute('data-guest', !ACCT);
        paintAvatar(t.avatar, name, S.avatar, selfGif());
        t.video.muted = true;
        setSrc(t, L.cam ? new MediaStream([L.cam]) : null, L.cam ? L.cam.id : '');
        t.el.classList.toggle('novideo', !L.cam);
        t.mic.style.display = (!L.mic || !L.micOn) ? '' : 'none';
        ensureMeter('me', L.mic && L.micOn ? L.mic : null);
        // Na tela cheia da transmissão a faixa mostra só quem está com câmera; o resto vira um nome na faixa de cima.
        const idle = FS.kind === 'tile' ? !L.cam : (prefs.hideIdle && !L.cam && !L.scrV);
        t.el.classList.toggle('idle-hidden', !!idle);
        if (idle && !L.scrV) idleList.push({ key: 'me', bdg: ACCT ? ACCT.badges : [], guest: !ACCT, name: `${name} (você)`, muted: !L.mic || !L.micOn, photo: S.avatar, gif: selfGif() });
      } else if (w.key === 'me:s') {
        t.label.textContent = 'Sua tela'; t.video.muted = true;
        setSrc(t, new MediaStream([L.scrV]), L.scrV.id);
        t.el.classList.remove('novideo'); t.mic.style.display = 'none';
      } else if (w.kind === 'cam') {
        const connecting = !p.pc || p.pc.connectionState !== 'connected';
        setLabel(t.label, !connecting ? p.name : `${p.name} · ${p.stuck ? 'sem conexão' : 'conectando…'}`, p.badges); t.label.toggleAttribute('data-guest', !p.acct);
        paintAvatar(t.avatar, p.name, p.avatar, peerGif(p));
        t.el.classList.add('remote');
        setSrc(t, p.camStream, p.id);
        setTileVol(t, volFor(p.name, 'v'));
        const hasVideo = p.state.cam && p.camStream.getVideoTracks().length > 0;
        t.el.classList.toggle('novideo', !hasVideo);
        t.mic.style.display = p.state.mic === false ? '' : 'none';
        ensureMeter(p.id, p.camStream.getAudioTracks()[0]);
        // Só no microfone: sem câmera e sem tela. O bloco some, mas o som continua (o vídeo escondido segue tocando).
        const idle = FS.kind === 'tile' ? !p.state.cam : (prefs.hideIdle && !p.state.cam && !p.state.screen);
        t.el.classList.toggle('idle-hidden', !!idle);
        if (idle && !p.state.screen) idleList.push({ key: p.id, bdg: p.badges, guest: !p.acct, gif: peerGif(p), name: p.name, muted: p.state.mic === false, photo: p.avatar });
      } else {
        const v = p.state.viewers || 0;
        t.label.textContent = `Tela de ${p.name}${v ? ` · ${v} assistindo` : ''}`;
        t.el.classList.add('remote');
        setSrc(t, p.watching ? p.scrStream : null, `${p.id}:s${p.watching ? 1 : 0}`);
        setTileVol(t, volFor(p.name, 's'));
        t.el.classList.toggle('locked', !p.watching);
        t.el.classList.toggle('watching', p.watching);
        t.el.classList.toggle('novideo', !p.watching);
        t.mic.style.display = 'none';
        if (t.ctaText) {
          t.ctaText.textContent = `${p.name} está transmitindo a tela`;
          t.ctaSub.textContent = v ? `${v} ${v === 1 ? 'pessoa assistindo' : 'pessoas assistindo'}` : 'Ninguém assistindo ainda';
        }
      }
    }

    const n = S.peers.size + 1;
    el.count.textContent = `${n} ${n === 1 ? 'pessoa' : 'pessoas'}`;
    const shown = [...tiles.values()].filter((t) => !t.el.classList.contains('idle-hidden')).length;
    el.empty.hidden = S.peers.size > 0 && shown > 0;
    el.empty.textContent = S.peers.size > 0 ? 'Ninguém está com câmera ou tela ligada agora. Todo mundo continua falando normalmente.' : 'Só você por aqui. Toque em “Copiar convite” e mande para seus amigos.';
    S.idleCount = idleList.length;
    if (el.volDlg.open) renderVolumes(false);
    // Tela cheia da transmissão: com "só a transmissão", some todo o resto
    const solo = FS.kind === 'tile' && !!prefs.fsSolo;
    for (const t of tiles.values()) t.el.classList.toggle('solo-hidden', solo && t !== FS.tile);
    renderVoiceBar(solo ? [] : idleList);
    renderControls();
    if (FS.kind === 'tile' && !fsCanTile(FS.tile)) fsLeave();
    layout();
  }

  const pills = new Map();
  let pillSig = '';
  function renderVoiceBar(list) {
    const sigNow = list.map((i) => `${i.key}|${bdgSig(i.bdg)}|${i.name}|${i.gif ? (stills.get(i.gif) ? 2 : 1) : 0}|${i.guest ? 1 : 0}|${i.muted ? 1 : 0}|${i.photo ? i.photo.length + i.photo.slice(-12) : ''}`).join('\n');
    el.voiceBar.hidden = !list.length;
    if (sigNow === pillSig) return;
    pillSig = sigNow; pills.clear(); el.voiceBar.textContent = '';
    if (!list.length) return;
    const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = 'Só no microfone:';
    el.voiceBar.appendChild(lbl);
    for (const i of list) {
      const pill = document.createElement('span'); pill.className = 'pill'; pill.title = i.muted ? `${i.name} (microfone desligado)` : i.name;
      if (i.muted) { const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('class', 'ic'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-mic-off'); svg.appendChild(u); pill.appendChild(svg); }
      const pa = document.createElement('span'); pa.className = 'pa'; paintAvatar(pa, i.name, i.photo, i.gif); pill.prepend(pa);
      const nm = document.createElement('span'); setLabel(nm, i.name, i.bdg); nm.toggleAttribute('data-guest', !!i.guest); pill.appendChild(nm);
      const m = meters.get(i.key); if (m && m.on) pill.classList.add('speaking');
      pills.set(i.key, pill); el.voiceBar.appendChild(pill);
    }
  }

  function focusKey() {
    if (S.focus === '-') return null;
    if (S.focus && tiles.has(S.focus)) return S.focus;
    S.focus = null;
    let best = null;
    for (const p of S.peers.values()) {
      if (tiles.has(`${p.id}:s`) && (!best || p.screenSince > best.screenSince)) best = p;
    }
    return best ? `${best.id}:s` : null;
  }

  let yOff = 0; // espaço ocupado pela faixa "Só no microfone" no topo
  function place(t, x, y, w, h) {
    t.el.style.width = `${Math.floor(w)}px`; t.el.style.height = `${Math.floor(h)}px`;
    t.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y + yOff)}px)`;
  }

  function layout() {
    yOff = el.voiceBar.hidden ? 0 : el.voiceBar.offsetHeight + 8;
    const W = el.stage.clientWidth, H = el.stage.clientHeight - yOff;
    const all = [...tiles.values()].filter((t) => !t.el.classList.contains('idle-hidden') && !t.el.classList.contains('solo-hidden'));
    if (!W || !H || !all.length) return;
    const gap = 10, fk = focusKey();
    all.forEach((t) => t.el.classList.remove('focused'));

    if (fk && all.length > 1) {
      const main = tiles.get(fk), rest = all.filter((t) => t !== main), k = rest.length;
      main.el.classList.add('focused');
      if (W >= 760) {
        let sw = 220, sh = sw * 9 / 16;
        if (k * sh + (k - 1) * gap > H) { sh = (H - (k - 1) * gap) / k; sw = sh * 16 / 9; }
        const mw = W - sw - gap;
        place(main, 0, 0, mw, H);
        rest.forEach((t, i) => place(t, mw + gap, i * (sh + gap), sw, sh));
      } else {
        let sh = 96, sw = sh * 16 / 9;
        if (k * sw + (k - 1) * gap > W) { sw = (W - (k - 1) * gap) / k; sh = sw * 9 / 16; }
        const mh = H - sh - gap;
        place(main, 0, 0, W, mh);
        rest.forEach((t, i) => place(t, i * (sw + gap), mh + gap, sw, sh));
      }
      return;
    }

    // grade: escolhe o número de colunas que dá o maior bloco 16:9
    const n = all.length;
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      let w = (W - gap * (cols - 1)) / cols, h = w * 9 / 16;
      if (h * rows + gap * (rows - 1) > H) { h = (H - gap * (rows - 1)) / rows; w = h * 16 / 9; }
      if (!best || w > best.w) best = { cols, rows, w, h };
    }
    const { cols, rows, w, h } = best;
    const oy = (H - (rows * h + (rows - 1) * gap)) / 2;
    all.forEach((t, i) => {
      const r = Math.floor(i / cols), c = i % cols;
      const inRow = r === rows - 1 ? n - r * cols : cols;
      const ox = (W - (inRow * w + (inRow - 1) * gap)) / 2;
      place(t, ox + c * (w + gap), oy + r * (h + gap), w, h);
    });
  }
  new ResizeObserver(layout).observe(el.stage);


  /* ------------------------------------------------------------------ foto de perfil */
  // A foto é escolhida no computador, recortada em quadrado e reduzida aqui mesmo (160×160, JPEG); só esse texto pequeno viaja.
  const AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
  const okAvatar = (a) => typeof a === 'string' && a.length <= 24000 && AVATAR_RE.test(a);
  S.avatar = (() => { const a = store.get('avatar', ''); return okAvatar(a) ? a : ''; })();

  // Insígnias: só emoji ao lado do nome; o nome da insígnia aparece ao passar o mouse.
  const bdgSig = (l) => (l && l.length ? l.map((b) => b.e + b.n).join(',') : '');
  function setLabel(node, text, badges) {
    node.textContent = text;
    for (const b of badges || []) { const sp = document.createElement('span'); sp.className = 'bdg'; sp.textContent = b.e; sp.title = b.n; sp.setAttribute('aria-label', `Insígnia: ${b.n}`); node.appendChild(sp); }
  }

  // Foto GIF da conta: parada (primeiro quadro) quando a pessoa está calada, animada enquanto fala.
  // Quem alterna é o CSS (classe .speaking do bloco), então não custa nada falando ou não.
  const gifUrl = (uid, ver) => (uid && ver && apiBase() ? `${apiBase()}/api/avatar/${uid}?v=${ver}` : '');
  const selfGif = () => (ACCT && ACCT.gif ? gifUrl(ACCT.id, ACCT.gif) : '');
  const peerGif = (p) => (p.acct ? gifUrl(p.uid, p.gif) : '');
  const stills = new Map(); // url do GIF -> url do quadro parado ('' = ainda preparando ou falhou)
  function stillFor(url) {
    if (stills.has(url)) return stills.get(url);
    stills.set(url, '');
    (async () => {
      try {
        const r = await fetch(url); if (!r.ok) throw new Error('http');
        const bmp = await createImageBitmap(await r.blob());
        const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height;
        cv.getContext('2d').drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
        const blob = await new Promise((ok) => cv.toBlob(ok, 'image/png'));
        stills.set(url, URL.createObjectURL(blob));
        syncTiles(); renderAvatarUI(); if (el.volDlg.open) renderVolumes(true);
      } catch { /* sem o quadro parado, fica a letra */ }
    })();
    return '';
  }

  function paintAvatar(node, name, photo, gif) {
    const still = gif ? stillFor(gif) : '';
    const v = gif && still ? `g${gif}` : photo ? `p${photo.length}${photo.slice(-20)}` : `i${name}`;
    if (node._pv === v) return;
    node._pv = v;
    if (gif && still) {
      node.textContent = ''; node.style.background = '';
      node.style.backgroundSize = 'cover'; node.style.backgroundPosition = 'center'; node.style.backgroundRepeat = 'no-repeat';
      node.style.setProperty('--still', `url("${still}")`); node.style.setProperty('--gif', `url("${gif}")`);
      node.classList.add('photo', 'gifav');
      return;
    }
    node.classList.remove('gifav'); node.style.removeProperty('--still'); node.style.removeProperty('--gif');
    if (photo) { node.textContent = ''; node.style.background = `center / cover no-repeat url("${photo}")`; node.classList.add('photo'); }
    else { node.textContent = initial(name); node.style.background = colorFor(name); node.classList.remove('photo'); }
  }

  function renderAvatarUI() {
    const nm = (el.name.value || prefs.name || '').trim() || '?';
    paintAvatar(el.avatarPrev, nm, S.avatar, selfGif());
    paintAvatar(el.lobbyAvatar, nm, S.avatar, selfGif());
    el.btnAvatarClear.disabled = !S.avatar && !(ACCT && ACCT.gif);
  }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file), im = new Image();
      im.onload = () => { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('imagem')); };
      im.src = url;
    });
  }

  async function avatarFromFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type || '') && !/\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(file.name || '')) return toast('Escolha um arquivo de imagem (JPG, PNG, WebP…).');
    if (file.size > 20 * 1024 * 1024) return toast('Essa imagem é grande demais. Escolha uma de até 20 MB.');
    const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name || '');
    let sentGif = false;
    if (isGif && ACCT) {
      if (file.size > 500 * 1024) return toast('Esse GIF é pesado demais. Escolha um de até 500 KB (e até 512 pixels).');
      try {
        const base = apiBase(); if (!base) throw new Error('sem-servidor');
        const r = await fetch(`${base}/api/conta/avatar`, { method: 'POST', headers: { authorization: `Bearer ${ACCT.token}`, 'content-type': 'image/gif' }, body: file });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return toast(j.err === 'gif-grande' ? 'Esse GIF é grande demais (até 500 KB e 512 pixels de lado).' : j.err === 'muitas-tentativas' ? 'Calma: espere uns segundos e tente de novo.' : j.err === 'sessao-invalida' ? 'Sua sessão expirou. Entre na conta de novo.' : 'O servidor não aceitou esse GIF.');
        setAcct({ ...ACCT, gif: j.gif }); sentGif = true;
      } catch { return toast('Não consegui enviar o GIF ao servidor.'); }
    }
    let img = null;
    try { img = await createImageBitmap(file); } catch { /* tenta pelo jeito antigo */ }
    if (!img) { try { img = await loadImage(file); } catch { return toast('Não consegui abrir essa imagem. Tente um JPG ou PNG.'); } }
    const w = img.width || img.naturalWidth, h = img.height || img.naturalHeight;
    if (!w || !h) return toast('Não consegui abrir essa imagem. Tente um JPG ou PNG.');
    const side = Math.min(w, h), sx = (w - side) / 2, sy = (h - side) / 2;
    let data = '';
    for (const [px, q] of [[160, 0.82], [160, 0.6], [128, 0.6], [96, 0.5]]) {
      const cv = document.createElement('canvas'); cv.width = cv.height = px;
      const g = cv.getContext('2d');
      g.fillStyle = '#1b1830'; g.fillRect(0, 0, px, px); // fundo para imagens com transparência
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, sx, sy, side, side, 0, 0, px, px);
      data = cv.toDataURL('image/jpeg', q);
      if (okAvatar(data)) break;
    }
    if (img.close) try { img.close(); } catch { /* ok */ }
    if (!okAvatar(data)) return toast('Não consegui reduzir essa imagem. Tente outra.');
    setAvatar(data);
    toast(sentGif ? 'GIF enviado! Ele se mexe quando você fala (parado, fica o primeiro quadro).' : isGif ? 'Sem conta, o GIF não anima: usei só o primeiro quadro.' : 'Foto atualizada.');
  }

  function setAvatar(data) {
    S.avatar = data || '';
    if (S.avatar) store.set('avatar', S.avatar); else { try { localStorage.removeItem('resenha.avatar'); } catch { /* ok */ } }
    renderAvatarUI();
    wsSend({ t: 'avatar', data: S.avatar });
    syncTiles();
  }

  el.btnAvatarPick.addEventListener('click', () => el.fileAvatar.click());
  el.lobbyAvatar.addEventListener('click', () => el.fileAvatar.click());
  el.fileAvatar.addEventListener('change', () => { const f = el.fileAvatar.files && el.fileAvatar.files[0]; el.fileAvatar.value = ''; avatarFromFile(f); });
  el.btnAvatarClear.addEventListener('click', async () => {
    if (ACCT && ACCT.gif) { try { const r = await api('avatar-remover', {}); if (r.status === 200) setAcct({ ...ACCT, gif: 0 }); } catch { /* o servidor segue com o GIF; tenta de novo depois */ } }
    setAvatar(''); toast('Foto removida.');
  });
  el.name.addEventListener('input', renderAvatarUI);

  /* ------------------------------------------------------------------ volume por pessoa */
  // Cada pessoa tem dois volumes: a voz (o bloco dela) e a transmissão (o bloco da tela dela). De 0 a 200%, salvo por nome.
  // Até 100% usa o volume do próprio vídeo. Acima disso o som passa por um ganho do Web Audio (o vídeo só vai até 100%).
  const VOL_MAX = 2;
  const volKey = (name) => String(name || '').trim().toLowerCase();
  const volEntry = (name) => (prefs.vols && prefs.vols[volKey(name)]) || {};
  function volFor(name, what) {
    const e = volEntry(name);
    if (e[what === 'v' ? 'mv' : 'ms']) return 0;
    const x = e[what];
    return typeof x === 'number' && isFinite(x) ? Math.max(0, Math.min(VOL_MAX, x)) : 1;
  }
  function saveVol(name, patch) {
    const k = volKey(name); if (!k) return;
    if (!prefs.vols || typeof prefs.vols !== 'object') prefs.vols = {};
    const e = Object.assign({}, prefs.vols[k], patch);
    for (const f of ['v', 's']) if (e[f] === undefined || e[f] === 1) delete e[f];
    for (const f of ['mv', 'ms']) if (!e[f]) delete e[f];
    if (Object.keys(e).length) prefs.vols[k] = e; else delete prefs.vols[k];
    savePrefs();
  }

  function setTileVol(t, vol) {
    t.vol = vol;
    const st = t.video.srcObject, tr = st && st.getAudioTracks ? st.getAudioTracks()[0] : null;
    let routed = false;
    if (vol > 1 || t.gain) {
      const ctx = audioCtx();
      if (ctx && tr) {
        // Pega a faixa de áudio direto (createMediaStreamSource) e silencia o vídeo, que continua só mostrando a imagem.
        // Não dá para usar createMediaElementSource aqui: com áudio de chamada ele sai mudo no Chromium (medido nos testes).
        try {
          if (!t.gain) { t.gain = ctx.createGain(); t.gain.connect(ctx.destination); }
          if (t.srcTrack !== tr) {
            if (t.mes) t.mes.disconnect();
            t.mes = ctx.createMediaStreamSource(new MediaStream([tr])); t.mes.connect(t.gain); t.srcTrack = tr;
          }
          t.gain.gain.value = vol; routed = true;
        } catch { /* sem Web Audio: cai no volume do próprio vídeo (até 100%) */ }
      } else if (t.mes) { try { t.mes.disconnect(); } catch { /* ok */ } t.mes = null; t.srcTrack = null; }
    }
    t.video.muted = routed;
    t.video.volume = routed ? 1 : Math.min(1, vol);
  }
  function applyVolumes() {
    for (const p of S.peers.values()) {
      const c = tiles.get(p.id); if (c) setTileVol(c, volFor(p.name, 'v'));
      const s = tiles.get(`${p.id}:s`); if (s) setTileVol(s, volFor(p.name, 's'));
    }
  }

  let volSig = '';
  function volLine(p, what, title) {
    const line = document.createElement('div'); line.className = 'vol-line';
    const lab = document.createElement('span'); lab.className = 'vol-what'; lab.textContent = title;
    const range = document.createElement('input'); range.type = 'range'; range.min = '0'; range.max = String(VOL_MAX * 100); range.step = '5';
    const stored = volEntry(p.name)[what];
    range.value = String(Math.round(Math.max(0, Math.min(VOL_MAX, typeof stored === 'number' ? stored : 1)) * 100));
    range.dataset.vol = what; range.setAttribute('aria-label', `${title} de ${p.name}`);
    const out = document.createElement('output'); out.textContent = `${range.value}%`;
    const mute = document.createElement('label'); mute.className = 'vol-mute';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.dataset.mute = what; cb.checked = !!volEntry(p.name)[what === 'v' ? 'mv' : 'ms'];
    mute.append(cb, document.createTextNode(' Silenciar'));
    range.addEventListener('input', () => { out.textContent = `${range.value}%`; saveVol(p.name, { [what]: Number(range.value) / 100 }); applyVolumes(); });
    range.addEventListener('dblclick', () => { range.value = '100'; range.dispatchEvent(new Event('input')); });
    cb.addEventListener('change', () => { saveVol(p.name, { [what === 'v' ? 'mv' : 'ms']: cb.checked }); applyVolumes(); });
    line.append(lab, range, out, mute);
    return line;
  }
  function renderVolumes(force) {
    const people = [...S.peers.values()].sort((a, b) => a.name.localeCompare(b.name));
    el.volEmpty.hidden = people.length > 0;
    const sigNow = people.map((p) => `${p.id}|${p.name}|${bdgSig(p.badges)}|${p.acct ? 1 : 0}|${p.state.screen ? 1 : 0}|${p.avatar ? p.avatar.length : 0}|${peerGif(p)}${stills.get(peerGif(p)) ? '*' : ''}`).join('\n');
    if (!force && sigNow === volSig) return;
    volSig = sigNow; el.volList.textContent = '';
    for (const p of people) {
      const row = document.createElement('div'); row.className = 'vol-person'; row.dataset.id = p.id;
      const head = document.createElement('div'); head.className = 'vol-head';
      const av = document.createElement('span'); av.className = 'pa'; paintAvatar(av, p.name, p.avatar, peerGif(p));
      const nm = document.createElement('strong'); setLabel(nm, p.name, p.badges); nm.toggleAttribute('data-guest', !p.acct);
      head.append(av, nm); row.appendChild(head);
      row.appendChild(volLine(p, 'v', 'Voz'));
      if (p.state.screen) row.appendChild(volLine(p, 's', 'Transmissão'));
      el.volList.appendChild(row);
    }
  }
  function openVolumes(personId) {
    renderVolumes(true);
    if (typeof el.volDlg.showModal === 'function' && !el.volDlg.open) el.volDlg.showModal();
    const row = personId && el.volList.querySelector(`.vol-person[data-id="${personId}"]`);
    const f = row && row.querySelector('input[type=range]');
    if (f) { try { row.scrollIntoView({ block: 'nearest' }); f.focus(); } catch { /* ok */ } }
  }
  el.bVol.addEventListener('click', () => openVolumes(null));

  /* ------------------------------------------------------------------ tela cheia */
  // Dois jeitos: de UM bloco (a transmissão ocupa tudo) ou do app inteiro (as barras viram sobreposição e somem sozinhas).
  // No navegador é tela cheia de verdade. No app instalado (WebView2) o pedido da página só preenche a janela; se o
  // instalador for o novo (que libera isso), a própria janela também vai para tela cheia. Sem suporte nenhum (iPhone),
  // sobra o "modo cinema" em CSS, que cobre a janela inteira.
  const FS = { kind: '', tile: null, native: false, win: false, timer: 0, focus: null };
  const fsNode = () => document.fullscreenElement || document.webkitFullscreenElement || null;

  function fsAsk(node) {
    const f = node.requestFullscreen || node.webkitRequestFullscreen;
    if (!f) return Promise.resolve(false);
    try { return Promise.resolve(f.call(node)).then(() => true, () => false); } catch { return Promise.resolve(false); }
  }

  // Os pedidos de entrar e sair da tela cheia vão ao navegador um de cada vez. Sem isso, sair e entrar de novo em seguida
  // faz o pedido de saída (ainda a caminho) chegar depois do de entrada e derrubar a tela cheia nova.
  let fsLine = Promise.resolve();
  let fsBusy = 0;
  const fsQueue = (fn) => {
    fsBusy++;
    const run = () => Promise.resolve().then(fn).catch(() => false).finally(() => { fsBusy--; });
    fsLine = fsLine.then(run, run);
    return fsLine;
  };

  // Janela do app (Tauri). Só funciona com o instalador novo; sem ele a chamada falha e segue só com o preenchimento da janela.
  async function fsWindow(on) {
    const ipc = window.__TAURI_INTERNALS__;
    if (!ipc || typeof ipc.invoke !== 'function') return false;
    try {
      const meta = ipc.metadata && ipc.metadata.currentWindow;
      await ipc.invoke('plugin:window|set_fullscreen', { label: (meta && meta.label) || 'main', value: on });
      return true;
    } catch { return false; }
  }

  function fsApply() {
    const k = FS.kind;
    const cl = document.body.classList;
    cl.toggle('fs-on', !!k); cl.toggle('fs-app', k === 'app'); cl.toggle('fs-tile', k === 'tile');
    tiles.forEach((t) => {
      const on = k === 'tile' && t === FS.tile;
      t.el.classList.toggle('fs-tile', on);
      t.fsBtn.title = on ? 'Sair da tela cheia' : 'Tela cheia';
      t.fsBtn.setAttribute('aria-label', t.fsBtn.title);
      t.fsUse.setAttribute('href', on ? '#i-compress' : '#i-expand');
    });
    el.bFs.setAttribute('aria-pressed', String(!!k));
    setBtn(el.bFs, k ? 'compress' : 'expand', k ? 'Sair da tela cheia' : 'Tela cheia do app (tecla F)', k ? 'on' : '');
    el.bFsCams.hidden = k !== 'tile';
    el.bFsCams.setAttribute('aria-pressed', String(!!prefs.fsSolo));
    setBtn(el.bFsCams, prefs.fsSolo ? 'cam-off' : 'cam', prefs.fsSolo ? 'Mostrar as câmeras' : 'Só a transmissão (esconder as câmeras)', prefs.fsSolo ? 'on' : '');
    if (!k) { clearTimeout(FS.timer); cl.remove('fs-idle'); }
    syncTiles(); // refaz a grade (e quem aparece) para o modo atual
  }

  // As barras somem depois de uns segundos parado e voltam ao mexer o mouse ou tocar.
  function fsPoke() {
    if (!FS.kind) return;
    document.body.classList.remove('fs-idle');
    clearTimeout(FS.timer);
    FS.timer = setTimeout(() => document.body.classList.add('fs-idle'), 2800);
  }
  ['pointermove', 'pointerdown', 'keydown', 'wheel'].forEach((ev) => document.addEventListener(ev, fsPoke, { passive: true }));

  function fsExitNative() {
    fsQueue(() => {
      if (!fsNode()) return false;
      const f = document.exitFullscreen || document.webkitExitFullscreen;
      return f ? Promise.resolve(f.call(document)).then(() => true, () => false) : false;
    });
  }

  // "tile": a transmissão fica grande e as câmeras ligadas ficam numa faixa ao lado. "app": o app inteiro, do jeito que está.
  // Nos dois casos é a página toda que vai para tela cheia; as barras viram sobreposição e somem sozinhas.
  function fsEnter(kind, tile) {
    if (FS.kind) return;
    FS.kind = kind; FS.tile = kind === 'tile' ? tile : null; FS.native = false; FS.win = false;
    FS.focus = S.focus;
    if (kind === 'tile') S.focus = tile.key;
    fsApply(); fsPoke();
    // O navegador demora um pouco para confirmar. Se a pessoa já saiu nesse meio tempo, desfaz a tela cheia que chegou atrasada.
    fsQueue(() => (FS.kind ? fsAsk(document.documentElement) : false)).then((ok) => {
      if (!ok) return;
      if (FS.kind) FS.native = !!fsNode(); else fsExitNative();
    });
    fsWindow(true).then((ok) => { if (!ok) return; if (FS.kind) FS.win = true; else fsWindow(false); });
  }

  function fsLeave() {
    if (!FS.kind) return;
    const hadWin = FS.win, was = FS.kind, foc = FS.focus;
    FS.kind = ''; FS.tile = null; FS.native = false; FS.win = false; FS.focus = null;
    if (was === 'tile') S.focus = foc === undefined ? null : foc;
    fsExitNative();
    if (hadWin) fsWindow(false);
    fsApply();
  }

  const fsCanTile = (t) => !!t && tiles.get(t.key) === t && !t.el.classList.contains('novideo') && !t.el.classList.contains('idle-hidden');
  function fsToggleTile(t) {
    if (FS.kind === 'tile') { if (t === FS.tile) fsLeave(); return; }
    if (FS.kind || !fsCanTile(t)) return;
    fsEnter('tile', t);
  }
  function fsToggleApp() { if (FS.kind) fsLeave(); else fsEnter('app'); }
  function fsToggleCams() { prefs.fsSolo = !prefs.fsSolo; savePrefs(); fsApply(); }

  // Tecla F: a transmissão que você está assistindo ocupa a tela; sem transmissão, é o app inteiro.
  function fsSmart() {
    if (FS.kind) return fsLeave();
    const fk = focusKey(), foc = fk && tiles.get(fk);
    const list = [...tiles.values()].filter((t) => t.kind === 'screen' && fsCanTile(t));
    const pick = (foc && foc.kind === 'screen' && fsCanTile(foc)) ? foc : (list.find((t) => t.key !== 'me:s') || list[0]);
    if (pick) fsEnter('tile', pick); else fsEnter('app');
  }

  // Esc no navegador/app já sai sozinho da tela cheia de verdade; aqui só cobre o modo em CSS.
  function onFsChange() {
    if (FS.kind && FS.native && !fsNode() && !fsBusy) fsLeave();
  }
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && FS.kind && !fsNode()) { fsLeave(); return; }
    if ((e.key === 'f' || e.key === 'F') && !e.repeat && !el.room.hidden) {
      const a = document.activeElement, tag = a && a.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (a && a.isContentEditable)) return;
      e.preventDefault(); fsSmart();
    }
  });

  /* ------------------------------------------------- diagnóstico da conexão */
  const last = new Map();      // amostra anterior de cada vídeo, para calcular taxas por segundo
  const statText = new Map();  // chave do tile -> texto mostrado
  let statsTimer = 0;
  const LIMITS = { none: 'nenhum', cpu: 'processador', bandwidth: 'internet', other: 'outro' };

  // Como a ligação com um amigo está de fato chegando: direta ou passando por um servidor relay (TURN).
  async function connType(pc) {
    try {
      const rep = await pc.getStats();
      const byId = new Map();
      rep.forEach((s) => byId.set(s.id, s));
      let pair = null;
      rep.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId); });
      if (!pair) rep.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
      if (!pair) return null;
      const lt = (byId.get(pair.localCandidateId) || {}).candidateType;
      const rt = (byId.get(pair.remoteCandidateId) || {}).candidateType;
      return {
        via: lt === 'relay' || rt === 'relay' ? 'por relay (TURN)' : 'direta',
        rtt: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
      };
    } catch { return null; }
  }

  async function readVideo(pc, role, dir, key, now) {
    const t = pc.getTransceivers()[role];
    const track = t && (dir === 'rx' ? t.receiver.track : t.sender.track);
    if (!track) return null;
    let r = null, src = null, codecs = new Map(), pair = null;
    (await pc.getStats(track)).forEach((s) => {
      if (s.kind === 'video' && s.type === (dir === 'rx' ? 'inbound-rtp' : 'outbound-rtp')) r = s;
      if (s.type === 'media-source' && s.kind === 'video') src = s;
      if (s.type === 'codec') codecs.set(s.id, s.mimeType || '');
      if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') pair = s;
    });
    if (!r) return null;
    const prev = last.get(key);
    last.set(key, { t: now, r });
    const o = { w: r.frameWidth || 0, h: r.frameHeight || 0, fps: Math.round(r.framesPerSecond || 0) };
    if (src && src.framesPerSecond) o.cap = Math.round(src.framesPerSecond);
    const cod = (codecs.get(r.codecId) || '').replace('video/', '');
    if (cod) o.codec = cod;
    const impl = dir === 'tx' ? r.encoderImplementation : r.decoderImplementation;
    if (impl) o.impl = impl + (r.powerEfficientEncoder || r.powerEfficientDecoder ? ' (hardware)' : '');
    if (dir === 'tx') {
      o.limit = r.qualityLimitationReason || 'none';
      if (r.targetBitrate) o.target = Math.round(r.targetBitrate / 1000);
      if (pair && pair.availableOutgoingBitrate) o.avail = Math.round(pair.availableOutgoingBitrate / 1000);
      const d = r.qualityLimitationDurations;
      if (d) { const tot = (d.bandwidth || 0) + (d.cpu || 0) + (d.none || 0) + (d.other || 0); if (tot > 3) o.durs = `internet ${Math.round(100 * (d.bandwidth || 0) / tot)}% · processador ${Math.round(100 * (d.cpu || 0) / tot)}%`; }
      if (prev) { const n = (r.nackCount || 0) - (prev.r.nackCount || 0); if (n > 0) o.nack = n; }
    } else {
      if (r.framesDropped) o.dropped = r.framesDropped;
      if (r.freezeCount) o.freezes = r.freezeCount;
    }
    if (prev) {
      const dt = (now - prev.t) / 1000 || 1;
      const b = dir === 'rx' ? 'bytesReceived' : 'bytesSent';
      o.kbps = Math.max(0, Math.round(((r[b] - prev.r[b]) * 8) / 1000 / dt));
      if (dir === 'rx') {
        const lost = Math.max(0, r.packetsLost - prev.r.packetsLost), got = r.packetsReceived - prev.r.packetsReceived;
        o.loss = lost + got > 0 ? Math.round((100 * lost) / (lost + got)) : 0;
        const n = r.jitterBufferEmittedCount - prev.r.jitterBufferEmittedCount;
        if (n > 0) o.delay = Math.round((1000 * (r.jitterBufferDelay - prev.r.jitterBufferDelay)) / n);
      }
    }
    return o;
  }

  function fmt(o, dir, role) {
    const parts = [`${o.w}×${o.h}`, `${o.fps} fps`];
    if (o.kbps !== undefined) parts.push(`${o.kbps} kbps`);
    if (dir === 'rx') {
      if (o.loss !== undefined) parts.push(`perda ${o.loss}%`);
      if (o.delay !== undefined) parts.push(`atraso ${o.delay} ms`);
    } else {
      if (o.cap) parts.push(`${role === ROLE_SCR ? 'captura' : 'webcam'} entrega ${o.cap} fps`);
      parts.push(`limite: ${LIMITS[o.limit] || o.limit}`);
      if (o.target) parts.push(`alvo ${o.target} kbps`);
      if (o.avail) parts.push(`upload estimado ${o.avail} kbps`);
      if (o.durs) parts.push(`desde o início: ${o.durs}`);
      if (o.nack) parts.push(`${o.nack} reenvios`);
    }
    if (o.codec || o.impl) parts.push(`${dir === 'tx' ? 'codificador' : 'decodificador'} ${[o.codec, o.impl].filter(Boolean).join(' / ')}`);
    if (dir === 'rx') { if (o.dropped) parts.push(`${o.dropped} quadros descartados`); if (o.freezes) parts.push(`${o.freezes} travadas`); }
    return `${dir === 'rx' ? 'recebendo' : 'enviando'} ${parts.join(' · ')}`;
  }

  // Prévia da minha câmera: quadros por segundo realmente mostrados e o tempo entre a captura e a tela.
  // Se o atraso aparece aqui, é do aplicativo/vídeo; se esse número é baixo e a imagem ainda parece atrasada, é a webcam
  // (pouca luz, efeitos do Windows, USB) que entrega a imagem tarde.
  const prev = { fps: 0, lat: null, n: 0, last: 0, t: 0, v: null };
  function watchPreview() {
    const t = tiles.get('me'), v = t && t.video;
    if (!v || !L.cam || !v.requestVideoFrameCallback || prev.v === v) return;
    prev.v = v;
    const cb = (now, md) => {
      if (prev.v !== v) return;
      if (!prefs.stats) { prev.v = null; return; }
      if (typeof md.captureTime === 'number') {
        const lat = (md.presentationTime || now) - md.captureTime;
        if (lat >= 0 && lat < 5000) prev.lat = prev.lat === null ? lat : prev.lat * 0.8 + lat * 0.2;
      }
      prev.n = md.presentedFrames;
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
  }
  function previewText(now) {
    if (!L.cam) { prev.fps = 0; prev.lat = null; prev.t = 0; return ''; }
    watchPreview();
    if (prev.t) { const dt = (now - prev.t) / 1000; if (dt > 0.5) { prev.fps = Math.round(Math.max(0, (prev.n - prev.last) / dt)); prev.last = prev.n; prev.t = now; } }
    else { prev.last = prev.n; prev.t = now; }
    const cs = L.cam.getSettings ? L.cam.getSettings() : {};
    return `prévia ${cs.width || '?'}×${cs.height || '?'} · ${prev.fps} fps${prev.lat !== null ? ` · ${Math.round(prev.lat)} ms da captura à tela` : ''}`;
  }

  async function pollStats() {
    if (document.hidden || el.room.hidden) return;
    const now = performance.now();
    const live = [];
    for (const p of S.peers.values()) {
      if (p.pc && p.pc.connectionState === 'connected') live.push(p);
      else statText.set(p.id, p.stuck ? 'sem conexão direta' : 'conectando…');
    }
    await Promise.all(live.map(async (p) => {
      try {
        const c = await connType(p.pc);
        const via = c ? `ligação ${c.via}${c.rtt !== null ? ` · ping ${c.rtt} ms` : ''}` : '';
        const join = (a) => [a, via].filter(Boolean).join(' · ');
        const cam = p.state.cam ? await readVideo(p.pc, ROLE_CAM, 'rx', p.id, now) : null;
        statText.set(p.id, join(p.state.cam ? (cam ? fmt(cam, 'rx', ROLE_CAM) : 'sem imagem') : 'câmera desligada'));
        if (p.state.screen && p.watching) {
          const scr = await readVideo(p.pc, ROLE_SCR, 'rx', `${p.id}:s`, now);
          statText.set(`${p.id}:s`, join(scr ? fmt(scr, 'rx', ROLE_SCR) : 'sem imagem'));
        }
      } catch { /* a ligação estava mudando */ }
    }));
    const pv = previewText(now);
    if (L.cam && live[0]) {
      try { const tx = await readVideo(live[0].pc, ROLE_CAM, 'tx', 'me', now); statText.set('me', [pv, tx ? fmt(tx, 'tx', ROLE_CAM) : ''].filter(Boolean).join('\n')); } catch { /* ok */ }
    } else statText.set('me', L.cam ? [pv, 'sem ninguém para receber'].join('\n') : '');
    const viewer = live.find((p) => p.wantsScreen);
    if (L.scrV && !viewer) statText.set('me:s', 'ninguém assistindo a sua tela ainda');
    else if (L.scrV && viewer) {
      try { const tx = await readVideo(viewer.pc, ROLE_SCR, 'tx', 'me:s', now); statText.set('me:s', tx ? fmt(tx, 'tx', ROLE_SCR) : ''); } catch { /* ok */ }
    } else statText.delete('me:s');
    if (prefs.stats) tiles.forEach((t) => { t.stats.textContent = statText.get(t.key) || ''; });
  }

  /* Gravador: guarda as últimas amostras da tela (a cada 2 s), mesmo com o app escondido atrás de um jogo.
     O "Copiar diagnóstico" só é tirado depois de voltar para o app, e aí o jogo já saiu da frente: sem o gravador o número não vale. */
  const hist = [];
  const HIST_MAX = 90, HIST_MS = 2000;
  async function recSample() {
    if (el.room.hidden) return;
    const watchingPeers = [...S.peers.values()].filter((p) => p.watching && p.state.screen && p.pc && p.pc.connectionState === 'connected');
    const viewer = L.scrV ? [...S.peers.values()].find((p) => p.wantsScreen && p.pc && p.pc.connectionState === 'connected') : null;
    if (!viewer && !watchingPeers.length) { last.delete('rec:tx'); return; }
    const now = performance.now(), hid = document.hidden;
    try {
      if (viewer) {
        const o = await readVideo(viewer.pc, ROLE_SCR, 'tx', 'rec:tx', now);
        if (o && o.kbps !== undefined) hist.push({ k: 'tx', hid, fps: o.fps, cap: o.cap || 0, kbps: o.kbps, lim: o.limit, w: o.w, h: o.h });
      }
      for (const p of watchingPeers) {
        const o = await readVideo(p.pc, ROLE_SCR, 'rx', `rec:rx:${p.id}`, now);
        if (o && o.kbps !== undefined) hist.push({ k: 'rx', who: p.name, hid, fps: o.fps, kbps: o.kbps, loss: o.loss || 0, frz: o.freezes || 0, w: o.w, h: o.h });
      }
    } catch { /* a ligação estava mudando */ }
    while (hist.length > HIST_MAX) hist.shift();
  }
  setInterval(recSample, HIST_MS);

  function histLines() {
    const out = [];
    const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
    const groups = new Map();
    for (const h of hist) { const key = `${h.k}|${h.who || ''}|${h.hid ? 1 : 0}`; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(h); }
    for (const [key, a] of groups) {
      if (a.length < 2) continue;
      const [k, who, hid] = key.split('|');
      const fps = a.map((h) => h.fps), pct = (f) => Math.round((100 * a.filter(f).length) / a.length);
      const where = hid === '1' ? 'app escondido (ex.: jogo na frente)' : 'app na frente';
      const head = `histórico, ${k === 'tx' ? 'enviando a sua tela' : `assistindo ${who}`}, ${where}, ${a.length * HIST_MS / 1000} s`;
      let body = `quadros por segundo min ${Math.min(...fps)} / média ${avg(fps)} / máx ${Math.max(...fps)} · ${avg(a.map((h) => h.kbps))} kbps em média · ${a[a.length - 1].w}×${a[a.length - 1].h}`;
      if (k === 'tx') body += ` · a captura entrega em média ${avg(a.map((h) => h.cap))} fps · limite: internet ${pct((h) => h.lim === 'bandwidth')}%, processador ${pct((h) => h.lim === 'cpu')}%`;
      else body += ` · perda média ${avg(a.map((h) => h.loss))}% · travadas +${Math.max(0, a[a.length - 1].frz - a[0].frz)}`;
      out.push(`${head}: ${body}`);
    }
    return out;
  }

  function setStatsOn(on) {
    prefs.stats = on; savePrefs();
    clearInterval(statsTimer); statsTimer = 0;
    if (on) { statsTimer = setInterval(pollStats, 1000); pollStats(); }
    else { last.clear(); statText.clear(); }
    tiles.forEach((t) => { t.stats.hidden = !on; if (!on) t.stats.textContent = ''; });
  }

  // Texto para colar na conversa quando algo está ruim: mostra de onde vem o problema.
  async function buildDiag() {
    const wasOn = !!statsTimer;
    await pollStats(); await new Promise((r) => setTimeout(r, 1200)); await pollStats();
    const names = new Map([['me', `${S.name} (você)`], ['me:s', 'sua tela (enviando)']]);
    S.peers.forEach((p) => { names.set(p.id, p.name); names.set(`${p.id}:s`, `tela de ${p.name}`); });
    const cs = L.cam ? L.cam.getSettings() : null;
    const lines = [
      'Resenha · diagnóstico',
      verText(),
      `sistema: ${navigator.userAgent}`,
      `pessoas na sala: ${S.peers.size + 1} · servidor TURN: ${S.hasTurn ? 'sim' : 'NÃO'}`,
      `câmera: ${cs ? `${cs.width}×${cs.height}, pedido ${cs.frameRate || '?'} fps, qualidade ${prefs.camQ}` : 'desligada'} · tela: ${prefs.scrQ}, ${scrSpec().fps} fps pedidos${L.scrV ? `, captura ${Math.round((L.scrV.getSettings().frameRate || 0))} fps` : ''} · economia: ${prefs.eco ? 'sim' : 'não'}`,
      ...[...S.peers.values()].map((p) => `ligação com ${p.name}: ${p.pc ? `${p.pc.connectionState} (ICE ${p.pc.iceConnectionState})` : 'sem ligação'}`),
      ...[...statText].map(([k, v]) => `${names.get(k) || k}: ${v}`),
      ...histLines(),
      `aplicativo: ${('__TAURI_INTERNALS__' in window || '__TAURI__' in window) ? 'instalado (Tauri/WebView2)' : 'navegador'} · captura de tela permitida pela página: ${(() => { try { return document.featurePolicy ? document.featurePolicy.allowsFeature('display-capture') : 'não sei'; } catch { return 'não sei'; } })()}`,
      ...(shareSteps.length ? [`passos da transmissão: ${shareSteps.join(' → ')}`] : []),
      ...(S.lastError ? [`último erro: ${S.lastError}`] : []),
    ];
    if (!wasOn) { last.clear(); statText.clear(); }
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------------ chat */
  function onChat(m) {
    const li = document.createElement('li');
    if (m.id === S.id) li.className = 'me';
    const b = document.createElement('b'); b.textContent = m.id === S.id ? 'Você' : m.name;
    const t = document.createElement('span'); t.textContent = m.text;
    li.append(b, t);
    el.msgs.appendChild(li);
    while (el.msgs.children.length > 200) el.msgs.firstChild.remove();
    el.msgs.scrollTop = el.msgs.scrollHeight;
    if (m.id !== S.id) sfx('msg');
    if (!S.chatOpen && m.id !== S.id) { S.unread++; renderControls(); }
  }

  function toggleChat(open) {
    S.chatOpen = open === undefined ? !S.chatOpen : open;
    el.chat.hidden = !S.chatOpen;
    if (S.chatOpen) { S.unread = 0; el.chatInput.focus(); el.msgs.scrollTop = el.msgs.scrollHeight; }
    renderControls(); layout();
  }

  /* ------------------------------------------------------------------ controles */
  function setBtn(b, icon, label, cls) {
    b.title = label; b.setAttribute('aria-label', label);
    b.querySelector('use').setAttribute('href', `#i-${icon}`);
    b.classList.remove('warn', 'on', 'share');
    if (cls) b.classList.add(cls);
  }

  function renderControls() {
    const micOn = !!L.mic && L.micOn;
    el.bMic.setAttribute('aria-pressed', String(micOn));
    setBtn(el.bMic, micOn ? 'mic' : 'mic-off', micOn ? 'Silenciar microfone' : 'Ativar microfone', micOn ? '' : 'warn');
    el.bCam.setAttribute('aria-pressed', String(!!L.cam));
    setBtn(el.bCam, L.cam ? 'cam' : 'cam-off', L.cam ? 'Desligar câmera' : 'Ligar câmera', L.cam ? 'on' : '');
    el.bFlip.hidden = !(L.cam && S.camCount > 1);
    el.bIdle.setAttribute('aria-pressed', String(!!prefs.hideIdle));
    setBtn(el.bIdle, prefs.hideIdle ? 'eye-off' : 'eye', prefs.hideIdle ? 'Mostrar quem está só no microfone' : 'Ocultar quem está só no microfone', prefs.hideIdle ? 'on' : '');
    if (prefs.hideIdle && S.idleCount) el.bIdle.dataset.badge = String(S.idleCount); else delete el.bIdle.dataset.badge;
    el.bScr.setAttribute('aria-pressed', String(!!L.scrV));
    setBtn(el.bScr, 'screen', L.scrV ? 'Parar de compartilhar a tela' : 'Compartilhar tela', L.scrV ? 'share' : '');
    el.bChat.setAttribute('aria-pressed', String(S.chatOpen));
    el.bChat.title = S.chatOpen ? 'Fechar chat' : 'Abrir chat';
    if (S.unread) el.bChat.dataset.badge = S.unread > 9 ? '9+' : String(S.unread); else delete el.bChat.dataset.badge;
    el.live.hidden = !L.scrV;
    const v = viewerCount();
    el.live.textContent = `Você está transmitindo a tela · ${v ? `${v} ${v === 1 ? 'pessoa assistindo' : 'pessoas assistindo'}` : 'ninguém assistindo ainda'}`;
  }

  async function fillDevices() {
    let list = [];
    try { list = await navigator.mediaDevices.enumerateDevices(); } catch { /* sem lista */ }
    const fill = (sel, kind, cur, none, noun) => {
      sel.textContent = '';
      sel.add(new Option(none, ''));
      let i = 0;
      for (const d of list) if (d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications') sel.add(new Option(d.label || `${noun} ${++i}`, d.deviceId));
      sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
    };
    fill(el.selMic, 'audioinput', prefs.mic, 'Padrão do sistema', 'Microfone');
    fill(el.selCam, 'videoinput', prefs.cam, 'Padrão do sistema', 'Câmera');
    fill(el.selSpk, 'audiooutput', prefs.spk, 'Padrão do sistema', 'Saída');
    el.spkRow.hidden = !(HTMLMediaElement.prototype.setSinkId);
    el.selCamQ.value = prefs.camQ; el.selScrQ.value = prefs.scrQ; el.selScrCodec.value = prefs.scrCodec;
    el.chkSfx.checked = !!prefs.sfx; el.chkAuto.checked = !!prefs.autoWatch; el.chkEco.checked = !!prefs.eco; el.chkPreview.checked = !!prefs.preview; el.chkStats.checked = !!prefs.stats;
  }

  /* ---------------------------------------------------------------- entrar / sair */
  async function startJoin(code) {
    if (!ACCT) prefs.name = el.name.value.trim().slice(0, 24) || 'Amigo';
    prefs.server = el.server.value.trim();
    savePrefs();
    if (!wsURL()) {
      el.adv.open = true; el.server.focus();
      el.lobbyErr.textContent = 'Digite o endereço do servidor no campo “Servidor”.';
      return;
    }
    el.lobbyErr.textContent = '';
    el.joinBtn.disabled = el.createBtn.disabled = true;
    S.leaving = false; S.name = ACCT ? ACCT.name : prefs.name; S.room = code; S.id = null; S.welcomed = false; S.retry = 0;
    audioCtx();                 // libera o áudio dentro do clique
    await initMic();
    el.lobby.hidden = true; el.room.hidden = false;
    el.roomCode.textContent = code; document.title = `Resenha · ${code}`;
    renderControls(); syncTiles(); connectWS();
  }

  function leave(msg) {
    fsLeave();
    S.leaving = true;
    clearTimeout(S.retryTimer);
    wsSend({ t: 'leave' });
    try { if (S.ws) S.ws.close(); } catch { /* ok */ }
    S.ws = null;
    for (const id of [...S.peers.keys()]) removePeer(id);
    for (const t of [L.mic, L.cam, L.scrV, L.scrA]) if (t) t.stop();
    L.mic = L.cam = L.scrV = L.scrA = null;
    for (const k of [...tiles.keys()]) dropTile(k);
    meters.clear(); last.clear(); statText.clear();
    if (typeof msg !== 'string' && S.welcomed) sfx('me_leave');
    if (actx) { const c = actx; actx = null; setTimeout(() => c.close().catch(() => {}), 900); } // deixa o som de saída terminar
    S.id = null; S.welcomed = false; S.focus = null; S.unread = 0; S.chatOpen = false;
    el.chat.hidden = true; el.msgs.textContent = '';
    el.room.hidden = true; el.lobby.hidden = false;
    el.joinBtn.disabled = el.createBtn.disabled = false;
    el.lobbyErr.textContent = typeof msg === 'string' ? msg : '';
    document.title = 'Resenha';
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }

  /* --------------------------------------------------------------- eventos de UI */
  el.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = cleanCode(el.code.value);
    if (code.length < 3) { el.lobbyErr.textContent = 'Digite o código da sala ou toque em “Criar sala nova”.'; el.code.focus(); return; }
    startJoin(code);
  });
  el.createBtn.addEventListener('click', () => { const c = newCode(); el.code.value = c; startJoin(c); });

  el.bMic.addEventListener('click', toggleMic);
  el.bCam.addEventListener('click', () => setCam(!L.cam));
  el.bFlip.addEventListener('click', flipCam);
  el.bIdle.addEventListener('click', () => { prefs.hideIdle = !prefs.hideIdle; savePrefs(); syncTiles(); });
  el.bScr.addEventListener('click', () => (L.scrV ? stopShare() : openShareDialog()));
  el.selShareType.addEventListener('change', () => { prefs.shareType = el.selShareType.value; savePrefs(); el.shareHint.textContent = SHARE_HINT[prefs.shareType] || ''; });
  el.selShareQ.addEventListener('change', () => { prefs.scrQ = el.selShareQ.value; el.selScrQ.value = prefs.scrQ; savePrefs(); });
  el.btnShareCancel.addEventListener('click', () => el.shareDlg.close());
  el.btnGameGo.addEventListener('click', () => { el.gameDlg.close(); pickGameAudio(); }); // o clique é o gesto que o navegador exige
  el.btnGameSkip.addEventListener('click', () => { el.gameDlg.close(); toast('Sua tela está no ar, sem som.', 5000); });
  el.selShareCursor.addEventListener('change', () => { prefs.shareCursor = el.selShareCursor.value; savePrefs(); });
  el.btnShareGo.addEventListener('click', () => { prefs.shareType = el.selShareType.value; prefs.scrQ = el.selShareQ.value; prefs.shareCursor = el.selShareCursor.value; el.selScrQ.value = prefs.scrQ; savePrefs(); el.shareDlg.close(); startShare(); });
  el.chkAuto.addEventListener('change', () => {
    prefs.autoWatch = el.chkAuto.checked; savePrefs();
    if (prefs.autoWatch) S.peers.forEach((p) => { if (p.state.screen && !p.watching) setWatching(p, true); });
  });
  el.bChat.addEventListener('click', () => toggleChat());
  el.bFs.addEventListener('click', fsToggleApp);
  el.bFsCams.addEventListener('click', fsToggleCams);
  el.bLeave.addEventListener('click', () => leave());
  el.bSet.addEventListener('click', async () => { await fillDevices(); el.settings.showModal(); });

  el.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value.trim();
    if (text) wsSend({ t: 'chat', text });
    el.chatInput.value = '';
  });

  el.copyInvite.addEventListener('click', async () => {
    const text = isApp ? S.room : `${location.origin}/#${S.room}`;
    try { await navigator.clipboard.writeText(text); toast(isApp ? `Código “${S.room}” copiado. Mande para os amigos.` : 'Convite copiado. Mande o link para os amigos.'); }
    catch { toast(`Código da sala: ${S.room}`); }
  });

  el.selMic.addEventListener('change', async () => {
    prefs.mic = el.selMic.value; savePrefs();
    if (!L.mic) return;
    const was = L.micOn; L.mic.stop();
    await initMic();
    if (L.mic) { L.micOn = was; L.mic.enabled = was; await pushTrack(ROLE_MIC, L.mic); }
    sendState(); syncTiles(); renderControls();
  });
  el.selCam.addEventListener('change', async () => { prefs.cam = el.selCam.value; savePrefs(); if (L.cam) { await setCam(false); await setCam(true); } });
  el.selSpk.addEventListener('change', () => {
    prefs.spk = el.selSpk.value; savePrefs();
    tiles.forEach((t) => t.video.setSinkId && t.video.setSinkId(prefs.spk).catch(() => {}));
    if (actx && actx.setSinkId) actx.setSinkId(prefs.spk).catch(() => {}); // o som aumentado (acima de 100%) sai pelo contexto de áudio
  });
  el.selCamQ.addEventListener('change', async () => { prefs.camQ = el.selCamQ.value; savePrefs(); if (L.cam) { await setCam(false); await setCam(true); } tuneAll(); });
  el.selScrQ.addEventListener('change', () => { prefs.scrQ = el.selScrQ.value; savePrefs(); tuneAll(); });
  el.selScrCodec.addEventListener('change', () => { prefs.scrCodec = el.selScrCodec.value; savePrefs(); toast('Vale na próxima vez que você entrar na sala, e só se o seu amigo também escolher a mesma opção.', 7000); });
  el.chkSfx.addEventListener('change', () => { prefs.sfx = el.chkSfx.checked; savePrefs(); sfx('unmute'); });
  el.chkEco.addEventListener('change', () => { prefs.eco = el.chkEco.checked; savePrefs(); if (!prefs.eco) S.peers.forEach((p) => sig(p.id, { ctl: 'rx', on: true })); });
  el.chkPreview.addEventListener('change', () => { prefs.preview = el.chkPreview.checked; savePrefs(); syncTiles(); });
  el.chkStats.addEventListener('change', () => setStatsOn(el.chkStats.checked));
  el.btnDiag.addEventListener('click', async () => {
    el.btnDiag.disabled = true; toast('Coletando dados… (2 segundos)', 3000);
    try {
      const text = await buildDiag();
      try { await navigator.clipboard.writeText(text); toast('Diagnóstico copiado. É só colar na conversa.'); }
      catch { toast('Não consegui copiar. Ligue “Mostrar estatísticas” e tire uma foto da tela.', 8000); }
    } finally { el.btnDiag.disabled = false; }
  });

  // Economia: janela minimizada/escondida => os amigos param de mandar vídeo para mim.
  // Espera 6 s antes de pedir isso: um alt-tab rápido, ou outra janela passando por cima, não deve cortar o vídeo.
  const HIDE_DELAY_MS = 6000;
  let hideTimer = 0;
  document.addEventListener('visibilitychange', () => {
    if (!prefs.eco || el.room.hidden) return;
    clearTimeout(hideTimer);
    if (document.hidden) {
      hideTimer = setTimeout(() => { if (document.hidden) S.peers.forEach((p) => sig(p.id, { ctl: 'rx', on: false })); }, HIDE_DELAY_MS);
    } else {
      S.peers.forEach((p) => sig(p.id, { ctl: 'rx', on: true }));
      layout();
    }
  });
  window.addEventListener('error', (ev) => { S.lastError = `${new Date().toLocaleTimeString()} ${String(ev.message || '').slice(0, 140)}`; });
  window.addEventListener('unhandledrejection', (ev) => { const r = ev.reason; S.lastError = `${new Date().toLocaleTimeString()} ${String((r && (r.name ? `${r.name}: ${r.message}` : r)) || '').slice(0, 140)}`; });
  window.addEventListener('pagehide', () => { if (!S.leaving) wsSend({ t: 'leave' }); });

  /* ----------------------------------------------------------------- início */
  renderAcct();
  el.server.value = prefs.server;
  const fromHash = cleanCode(location.hash.slice(1));
  if (fromHash) el.code.value = fromHash;
  el.adv.open = isApp && !prefs.server && !CFG.server;
  renderControls();


  /* ------------------------------------------------------------------ conta */
  // Quem tem conta entra com o nome da conta (ninguém mais pode usar esse nome); quem não tem entra como convidado, com uma marca.
  function apiBase() { const w = wsURL(); return w ? w.replace(/^ws/i, 'http').replace(/\/ws$/, '') : ''; }
  async function api(path, body, method) {
    const base = apiBase();
    if (!base) throw new Error('sem-servidor');
    const h = { 'content-type': 'application/json' };
    if (ACCT) h.authorization = `Bearer ${ACCT.token}`;
    const r = await fetch(`${base}/api/conta/${path}`, { method: method || (body ? 'POST' : 'GET'), headers: h, body: body ? JSON.stringify(body) : undefined });
    let j = {}; try { j = await r.json(); } catch { /* vazio */ }
    j.status = r.status;
    return j;
  }
  function setAcct(a) {
    ACCT = a; HELD = null;
    try { if (a) localStorage.setItem('resenha.acct', JSON.stringify(a)); else localStorage.removeItem('resenha.acct'); } catch { /* ok */ }
    renderAcct();
  }
  function renderAcct() {
    el.acctChip.hidden = !ACCT;
    if (ACCT) el.acctChipName.textContent = `${ACCT.name} (@${ACCT.user})`;
    el.name.readOnly = !!ACCT;
    el.name.value = ACCT ? ACCT.name : prefs.name;
    el.landAcctKicker.textContent = ACCT ? 'Sua conta' : 'Com cadastro';
    el.landAcctText.textContent = ACCT ? `Entrar como ${ACCT.name}.` : 'Seu nome só seu, ninguém se passa por você. Foto animada e insígnias vêm a seguir.';
    el.landAcctGo.textContent = ACCT ? 'Entrar →' : 'Entrar ou criar conta →';
    renderAvatarUI();
  }
  const ACERR = { 'usuario-invalido': 'O usuário precisa ter de 3 a 20 letras minúsculas, números, ponto, traço ou _.', 'usuario-reservado': 'Esse usuário não pode ser usado.', 'usuario-existe': 'Esse usuário já existe.', 'senha-fraca': 'A senha precisa ter pelo menos 8 caracteres.', 'nome-em-uso': 'Esse nome na sala já é de outra conta.', 'login-invalido': 'Usuário ou senha incorretos.', 'muitas-tentativas': 'Muitas tentativas. Espere uns minutos e tente de novo.', 'registro-fechado': 'O cadastro está fechado. Peça a sua conta a quem cuida do servidor.', 'codigo-invalido': 'Código errado, já usado ou vencido. Peça outro ao Ponkan (/conta codigo).', 'contas-desligadas': 'Este servidor não tem contas ligadas.' };
  let acctMode = 'login';
  function setAcctMode(m) {
    acctMode = m;
    const n = m === 'new', c = m === 'code';
    el.tabLogin.classList.toggle('on', m === 'login'); el.tabNew.classList.toggle('on', n); el.tabCode.classList.toggle('on', c);
    el.tabLogin.setAttribute('aria-selected', String(m === 'login')); el.tabNew.setAttribute('aria-selected', String(n)); el.tabCode.setAttribute('aria-selected', String(c));
    el.acctTitle.textContent = n ? 'Criar conta' : c ? 'Escolher a senha' : 'Entrar na conta';
    el.acGo.textContent = n ? 'Criar conta' : c ? 'Salvar senha e entrar' : 'Entrar';
    el.acUserHint.hidden = el.acNameBox.hidden = !n; el.acPassHint.hidden = !(n || c); el.acCodeBox.hidden = !c;
    el.acPassLbl.textContent = c ? 'Nova senha' : 'Senha';
    el.acPass.autocomplete = (n || c) ? 'new-password' : 'current-password';
    el.acErr.textContent = '';
  }
  function openAcct() { setAcctMode('login'); el.acUser.value = ''; el.acPass.value = ''; el.acName.value = ''; el.acCode.value = ''; el.acErr.textContent = ''; el.acctDlg.showModal(); el.acUser.focus(); }
  el.tabLogin.addEventListener('click', () => setAcctMode('login'));
  el.tabNew.addEventListener('click', () => setAcctMode('new'));
  el.tabCode.addEventListener('click', () => setAcctMode('code'));
  el.acCancel.addEventListener('click', () => el.acctDlg.close());
  el.acctForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (el.acGo.disabled) return;
    el.acGo.disabled = true; el.acErr.textContent = '';
    const keep = ACCT; ACCT = null; // o cadastro/login não manda a sessão antiga
    try {
      const body = { user: el.acUser.value.trim(), pass: el.acPass.value, name: el.acName.value.trim(), code: el.acCode.value.trim() };
      const r = await api(acctMode === 'new' ? 'registrar' : acctMode === 'code' ? 'ativar' : 'entrar', body);
      if (r.token && r.me) {
        setAcct({ token: r.token, user: r.me.user, name: r.me.name, id: r.me.id, gif: r.me.gif || 0, badges: okBadges(r.me.badges) });
        el.acctDlg.close();
        accountEnter();
      } else { ACCT = keep; el.acErr.textContent = ACERR[r.err] || 'Não deu certo. Tente de novo.'; }
    } catch (e) { ACCT = keep; el.acErr.textContent = e && e.message === 'sem-servidor' ? 'Digite o endereço do servidor (em “Servidor”, na tela de entrada) antes de usar a conta.' : 'Não consegui falar com o servidor.'; }
    el.acGo.disabled = false;
  });
  el.acctOut.addEventListener('click', () => { const t = ACCT && ACCT.token; api('sair', {}).catch(() => {}); setAcct(null); if (!t) return; toast('Você saiu da conta.'); });
  // confere se a sessão guardada ainda vale (se o servidor estiver fora do ar, mantém: a entrada confere de novo)
  if (ACCT && apiBase()) api('eu').then((r) => { if (r.status === 401) { setAcct(null); toast('Sua sessão expirou. Entre na conta de novo.'); } else if (r.me) { setAcct({ token: ACCT.token, user: r.me.user, name: r.me.name, id: r.me.id, gif: r.me.gif || 0, badges: okBadges(r.me.badges) }); } }).catch(() => {});

  // ---------- tela inicial ----------
  // Aparece ao abrir o app. Não aparece para quem chega por um link de convite (o código já vem preenchido).
  const landingOff = (() => { try { return localStorage.getItem('resenha.landing') === 'off'; } catch { return false; } })();
  function landingEnter() { el.landing.hidden = true; el.landing.classList.remove('go-b'); el.landing.classList.remove('go-a'); el.lobby.inert = false; (el.name.value ? el.code : el.name).focus(); }
  function landingShow() { if (HELD && !ACCT) { ACCT = HELD; renderAcct(); } HELD = null; el.landing.hidden = false; el.lobby.inert = true; el.landGuest.focus(); }
  el.landGuest.addEventListener('click', () => {
    if (ACCT) { HELD = ACCT; ACCT = null; renderAcct(); } // “Entrar rápido” é sem conta: a conta fica guardada e volta ao voltar para o início

    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return landingEnter();
    el.landing.classList.add('go-a'); setTimeout(landingEnter, 380); // a metade escolhida toma a tela e some
  });
  function accountEnter() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return landingEnter();
    el.landing.classList.add('go-b'); setTimeout(() => { landingEnter(); el.landing.classList.remove('go-b'); }, 380);
  }
  el.landAccount.addEventListener('click', () => (ACCT ? accountEnter() : openAcct()));
  el.lobbyBack.addEventListener('click', landingShow);
  if (landingOff || fromHash) el.landing.hidden = true; else el.lobby.inert = true;

  // gancho para testes automatizados
  setStatsOn(!!prefs.stats);
  const verText = () => (isApp ? 'Versão: interface local do app (sem atualização automática: o servidor não respondeu ou ainda não foi configurado)' : `Versão da interface: ${S.build || 'desconhecida'}`);
  if (!isApp) {
    fetch(`/version.json?t=${Date.now()}`).then((r) => r.json()).then((j) => { if (j && j.build) S.build = j.build; el.verInfo.textContent = verText(); }).catch(() => {});
  }
  el.verInfo.textContent = verText();
  window.__resenha = { S, L, tiles, prefs, buildDiag };
})();
