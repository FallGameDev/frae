/* ============================================================================
   multiplayer.js  (shared by Tape 1 and Tape 2)           version 2
   Injected FIRST into each game page by tools/install_mp.py.

   What it does
   - Needs a signed in account (same Supabase project as Cloud).
   - Lobby: create a 5 letter code or join one. Up to 4 players. The host picks the night.
   - Realtime sync over Supabase Realtime (plain WebSocket, no library).
   - Text chat + voice chat (WebRTC, peer to peer, signalled over the same channel).
   - Shared office: every player's flashlight / lights show for everybody,
     camera viewers get a little guy icon, mask wearers are announced.
   - The HOST runs the AI. Everybody else receives its positions (snapshots)
     and sends events (like "I ran out of air") to the host.

   The two game.js files call this module (Mp.*). Nothing else needs editing.
   ========================================================================== */

const Mp = (() => {
  // ---------- settings ----------
  const MAX_PLAYERS = 4;
  const BEAT_MS = 2500;        // "I am here" message every 2.5 s
  const DROP_MS = 9000;        // forget a player after 9 s of silence
  const SNAP_MS = 200;         // host sends the game state 5 times a second
  const FLASH_MS = 1500;       // a remote flash stays lit 1.5 s unless it is refreshed
  const ICE = [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }];

  // ---------- state ----------
  const S = {
    tape: 1, code: null, me: null, createdBy: null, topic: null,
    ws: null, ref: 0, hb: 0, beatAt: 0, snapAt: 0, flashAt: 0, token: null, closing: false,
    peers: new Map(),     // id -> {id, name, seen, cam, mask, mon, night, flash:{kind: timestamp}}
    cfg: { start: null, getGame: null, getStartExtra: null, syncPaths: [], maxNight: 6, onSnap: null, onEvent: null, onFlashStart: null },
    my: { cam: null, mask: false, mon: false, night: false },   // what I last told the others
    myFlash: {},
    night: 1,             // the night the host picked in the lobby
    voice: { on: false, stream: null, muted: false, conns: new Map(), audios: new Map() },
    inited: false,
  };

  // ---------- tiny helpers ----------
  const $ = (id) => document.getElementById(id);
  const now = () => performance.now();
  const rnd = (n) => Array.from({ length: n }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ"[Math.random() * 24 | 0]).join("");
  const cfgUrl = () => (typeof CLOUD_CONFIG !== "undefined" ? CLOUD_CONFIG : { url: "", key: "" });
  const getPath = (o, p) => p.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
  const setPath = (o, p, v) => { const ks = p.split("."); const last = ks.pop(); let c = o; for (const k of ks) { if (c[k] == null) c[k] = {}; c = c[k]; } c[last] = v; };
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------- account ----------
  // The signed in player, from Cloud (tools/global.js).
  async function account() {
    try {
      if (!(window.Cloud || typeof Cloud !== "undefined") || !Cloud.signedIn()) return null;      // Cloud is the account system in global.js
      const token = await Cloud.token();                                                         // a fresh access token
      const name = (Cloud.profile && Cloud.profile.username) || "player";
      return { id: Cloud.uid(), name: String(name).slice(0, 16), token };
    } catch (e) { return null; }
  }

  async function rest(path, opts = {}) {
    const c = cfgUrl();
    const r = await fetch(c.url + "/rest/v1/" + path, {
      ...opts,
      headers: { apikey: c.key, Authorization: "Bearer " + S.token, "Content-Type": "application/json", Prefer: "return=representation", ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(await r.text());
    return r.status === 204 ? null : r.json();
  }

  // ---------- realtime socket (Supabase Realtime, Phoenix protocol v1) ----------
  function wsSend(topic, event, payload) {
    if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ topic, event, payload, ref: String(++S.ref) }));
  }
  function connect() {
    const c = cfgUrl();
    S.topic = "realtime:frae-lobby-" + S.code;
    S.ws = new WebSocket(c.url.replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + c.key + "&vsn=1.0.0");
    S.ws.onopen = () => {
      wsSend(S.topic, "phx_join", { config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [], private: false }, access_token: S.token });
      clearInterval(S.hb);
      S.hb = setInterval(() => wsSend("phoenix", "heartbeat", {}), 25000);
      send("hello", {});
    };
    S.ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.event === "broadcast" && m.payload) onMsg(m.payload.event, m.payload.payload || {});
    };
    S.ws.onclose = () => { clearInterval(S.hb); if (!S.closing && S.code) setTimeout(connect, 1500); };   // auto reconnect
  }
  // Send one message to everybody in the lobby.
  function send(type, data = {}) {
    if (!S.topic || !S.me) return;
    wsSend(S.topic, "broadcast", { type: "broadcast", event: type, payload: { ...data, from: S.me.id, name: S.me.name } });
  }

  // ---------- roster ----------
  function touch(id, name) {
    let p = S.peers.get(id);
    if (!p) {
      if (S.peers.size >= MAX_PLAYERS - 1) return null;       // lobby full
      p = { id, name, seen: now(), cam: null, mask: false, mon: false, night: false, flash: {} };
      S.peers.set(id, p);
      chatLine("", name + " joined");
      if (S.voice.on) startCall(id);
      refreshRoom();
    }
    p.seen = now(); p.name = name || p.name;
    return p;
  }
  function dropOld() {
    for (const [id, p] of S.peers) if (now() - p.seen > DROP_MS) { S.peers.delete(id); endCall(id); chatLine("", p.name + " left"); refreshRoom(); }
  }
  // Host = the lobby creator while they are here, otherwise the smallest id.
  function hostId() {
    const ids = [S.me.id, ...S.peers.keys()];
    return ids.includes(S.createdBy) ? S.createdBy : ids.sort()[0];
  }
  const isHost = () => !!S.me && hostId() === S.me.id;

  // ---------- incoming messages ----------
  function onMsg(type, d) {
    if (!S.me || d.from === S.me.id) return;
    const p = touch(d.from, d.name);
    if (!p) return;
    switch (type) {
      case "hello": send("beat", { night: S.night }); send("st", { ...S.my }); break;   // answer so the new player sees us
      case "beat": if (d.night && d.from === hostId() && S.night !== d.night) { S.night = d.night; refreshRoom(); } break;
      case "chat": chatLine(d.name, String(d.text || "").slice(0, 200)); break;
      case "st": p.cam = d.cam; p.mask = !!d.mask; p.mon = !!d.mon; p.night = !!d.night; break;   // camera, mask, monitor
      case "flash": {
        const was = p.flash[d.kind] && now() - p.flash[d.kind] < FLASH_MS;
        p.flash[d.kind] = d.on ? now() : 0;
        if (d.on && !was && S.cfg.onFlashStart) S.cfg.onFlashStart(d.kind, d.name);   // a NEW flash (the host uses it for Endo)
        break;
      }
      case "night": S.night = d.night; refreshRoom(); break;                   // host changed the night
      case "snap": if (!isHost()) applySnap(d.s); break;                        // game state from the host
      case "start": hideRoom(); S.night = d.level; if (S.cfg.start) S.cfg.start(d.level, d.seed, d.extra || {}); break;
      case "ev":                                                              // a game event: {name, arg, to?}
        if (d.to && d.to !== S.me.id) break;
        if (S.cfg.onEvent) S.cfg.onEvent(d.name, d.arg, d.from);
        break;
      case "rtc": onRtc(d); break;
    }
  }

  // ---------- public API ----------
  const api = {
    get active() { return !!S.code; },
    isHost, isClient: () => !!S.code && !isHost(),     // clients must NOT run the AI
    playerCount: () => 1 + S.peers.size,

    // What I am doing (the game calls this every update, it only sends when something changed)
    // cam = camera id or null, mask / mon = booleans, night = true while in a night
    setState(st) {
      if (!S.code) return;
      const nx = { cam: st.cam == null ? null : st.cam, mask: !!st.mask, mon: !!st.mon, night: !!st.night };
      const m = S.my;
      if (m.cam === nx.cam && m.mask === nx.mask && m.mon === nx.mon && m.night === nx.night) return;
      S.my = nx; send("st", nx);
    },
    reset() { api.setState({}); for (const k in S.myFlash) if (S.myFlash[k]) api.setFlash(k, false); },

    // Who else is looking at camera `id`
    viewers(id) { return [...S.peers.values()].filter((p) => p.night && p.cam === id).map((p) => p.name); },
    anyCams() { return [...S.peers.values()].some((p) => p.night && p.cam != null); },
    camCount() { return [...S.peers.values()].filter((p) => p.night && p.cam != null).length; },   // how many OTHER players watch a camera
    anyMonitor() { return [...S.peers.values()].some((p) => p.night && p.mon); },
    anyMask() { return [...S.peers.values()].some((p) => p.night && p.mask); },
    // true when EVERY other player in the night has the mask on (solo: true)
    allMasked() { return [...S.peers.values()].filter((p) => p.night).every((p) => p.mask); },
    maskedNames() { return [...S.peers.values()].filter((p) => p.night && p.mask).map((p) => p.name); },

    // Flash: kind = "hall" | "ventL" | "ventR" | "cam<number>" | anything. Call every update with true/false.
    setFlash(kind, on) {
      if (!S.code || !!S.myFlash[kind] === !!on) return;
      S.myFlash[kind] = !!on; send("flash", { kind, on: !!on });
    },
    // True if ANY other player is flashing that spot right now
    flashing(kind) { if (!S.code) return false; const t = now(); return [...S.peers.values()].some((p) => p.flash[kind] && t - p.flash[kind] < FLASH_MS); },

    // Game events. event() goes to everybody, toHost() only to the host.
    event(name, arg) { send("ev", { name, arg }); },
    toHost(name, arg) { send("ev", { name, arg, to: hostId() }); },

    // Draw the little guys of the OTHER players next to a camera button. (x, y) = top left.
    drawViewerIcons(ctx, x, y, camId, size = 7) {
      const n = api.viewers(camId).length; if (!n) return;
      ctx.save();
      for (let i = 0; i < n; i++) {
        const gx = x + i * (size + 2), gy = y;
        ctx.fillStyle = "#0a0618"; ctx.fillRect(gx - 1, gy - 1, size + 2, size + 2);                 // thick dark outline
        ctx.fillStyle = ["#ffd23f", "#4cc9f0", "#ff6b9d", "#7bed9f"][i % 4];
        ctx.beginPath(); ctx.arc(gx + size / 2, gy + size * 0.32, size * 0.28, 0, 7); ctx.fill();    // head
        ctx.fillRect(gx + size * 0.2, gy + size * 0.58, size * 0.6, size * 0.4);                     // body
      }
      ctx.restore();
    },
    // "NAME HAS THE MASK ON" bar at the top of the screen
    drawBanner(ctx, w) {
      const names = api.maskedNames(); if (!names.length) return;
      const t = names.join(", ") + (names.length > 1 ? " HAVE THE MASK ON" : " HAS THE MASK ON");
      ctx.save(); ctx.font = "bold 11px sans-serif"; ctx.textAlign = "center";
      const bw = ctx.measureText(t).width + 16;
      ctx.fillStyle = "#0a0618"; ctx.fillRect(w / 2 - bw / 2 - 2, 4, bw + 4, 22);
      ctx.fillStyle = "#ff6b9d"; ctx.fillRect(w / 2 - bw / 2, 6, bw, 18);
      ctx.fillStyle = "#fff"; ctx.fillText(t, w / 2, 19); ctx.restore();
    },

    // Call once per game update (30 per second): heartbeats, host snapshots, flash refresh.
    tick() {
      if (!S.code || !S.me) return;
      const t = now();
      if (t - S.beatAt > BEAT_MS) { S.beatAt = t; send("beat", { night: S.night }); dropOld(); }
      if (isHost() && t - S.snapAt > SNAP_MS) { S.snapAt = t; const s = takeSnap(); if (s) send("snap", { s }); }
      if (t - S.flashAt > 500) { S.flashAt = t; for (const k in S.myFlash) if (S.myFlash[k]) send("flash", { kind: k, on: true }); }
    },

    // Set up once per tape (the Game constructor calls it).
    init(o) {
      Object.assign(S.cfg, o); S.tape = o.tape;
      if (S.inited) return; S.inited = true;
      // no pausing in multiplayer: the others keep playing
      try { const orig = Pause.allowed.bind(Pause); Pause.allowed = (s) => (api.active ? false : orig(s)); } catch (e) {}
    },
    openLobby, showRoom, leave,
  };

  // Snapshot of the whitelisted game fields (the host sends, clients apply).
  function takeSnap() {
    const g = S.cfg.getGame && S.cfg.getGame();
    if (!g || !g.n || g.screen !== "night") return null;
    const s = {};
    for (const p of S.cfg.syncPaths) { const v = getPath(g.n, p); if (v !== undefined && typeof v !== "function") s[p] = v; }
    return s;
  }
  function applySnap(s) {
    const g = S.cfg.getGame && S.cfg.getGame();
    if (!g || !g.n || g.screen !== "night" || !s) return;
    const old = {};
    for (const p in s) { old[p] = clone(getPath(g.n, p)); setPath(g.n, p, s[p]); }
    if (S.cfg.onSnap) S.cfg.onSnap(old);                  // the game can compare old and new (camera glitches, footsteps)
  }

  // ---------- lobby (database + UI) ----------
  async function openLobby() {
    const me = await account();
    if (!me) { alert("Multiplayer needs an account. Sign in from the main menu (Settings > Account) first."); return; }
    S.me = { id: me.id, name: me.name }; S.token = me.token;
    buildUi(); $("mpMsg").textContent = "";
    if (S.code) return showRoom();
    $("mpLobby").style.display = "flex"; $("mpRoom").style.display = "none";
  }
  async function create() {
    try {
      const code = rnd(5);
      await rest("lobbies", { method: "POST", body: JSON.stringify({ code, host_id: S.me.id, tape: S.tape }) });
      S.createdBy = S.me.id; enter(code);
    } catch (e) { msg("Could not make a lobby: " + e.message); }
  }
  async function join() {
    const code = $("mpCode").value.trim().toUpperCase();
    if (code.length !== 5) return msg("Codes have 5 letters.");
    try {
      const rows = await rest("lobbies?code=eq." + code + "&select=host_id,tape");
      if (!rows.length) return msg("No lobby with that code.");
      if (rows[0].tape !== S.tape) return msg("That lobby is for Tape " + rows[0].tape + ".");
      S.createdBy = rows[0].host_id; enter(code);
    } catch (e) { msg("Could not join: " + e.message); }
  }
  function enter(code) {
    S.code = code; S.closing = false; S.peers.clear(); S.night = 1; connect();
    $("mpLobby").style.display = "none"; showRoom(); $("mpChatBtn").style.display = "block";
    chatLine("", "Lobby " + code + ". Share the code with friends!");
  }
  // Show the lobby again (the game calls this when a night ends)
  function showRoom() {
    if (!S.code || !$("mpRoom")) return;
    $("mpRoom").style.display = "flex"; refreshRoom();
  }
  async function leave() {
    S.closing = true; stopVoice(); if (S.ws) S.ws.close();
    if (S.code && S.createdBy === S.me.id) { try { await rest("lobbies?code=eq." + S.code, { method: "DELETE" }); } catch (e) {} }
    S.code = null; S.topic = null; S.peers.clear(); S.myFlash = {}; S.my = { cam: null, mask: false, mon: false, night: false };
    ["mpLobby", "mpRoom", "mpChatPanel", "mpChatBtn"].forEach((i) => $(i) && ($(i).style.display = "none"));
  }
  const hideRoom = () => { if ($("mpRoom")) $("mpRoom").style.display = "none"; };
  const msg = (t) => { $("mpMsg").textContent = t; };

  function refreshRoom() {
    if (!$("mpPlayers") || !S.me) return;
    $("mpCodeShow").textContent = S.code || "";
    $("mpPlayers").innerHTML = [S.me, ...S.peers.values()]
      .map((p) => `<div class="mpP">${p.id === hostId() ? "👑 " : ""}${esc(p.name)}${p.id === S.me.id ? " (you)" : ""}</div>`).join("");
    const host = isHost();
    $("mpStart").style.display = host ? "block" : "none";
    $("mpNightRow").style.display = host ? "flex" : "none";
    $("mpWait").style.display = host ? "none" : "block";
    $("mpNightNum").textContent = S.night;
    $("mpWait").textContent = "Waiting for the host to start night " + S.night + "...";
  }

  // ---------- text chat ----------
  function chatLine(who, text) {
    const log = $("mpLog"); if (!log) return;
    const d = document.createElement("div");
    d.className = "mpLine";
    d.innerHTML = who ? `<b>${esc(who)}:</b> ${esc(text)}` : `<i>${esc(text)}</i>`;
    log.appendChild(d); while (log.children.length > 50) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
    // a copy that fades away by itself, so chat is readable during the night without opening the panel
    const f = $("mpFloat"); if (!f) return;
    const c = d.cloneNode(true); f.appendChild(c); setTimeout(() => c.remove(), 7000);
    while (f.children.length > 4) f.removeChild(f.firstChild);
  }
  function sendChat() {
    const i = $("mpInput"); const t = i.value.trim(); if (!t) return;
    i.value = ""; chatLine(S.me.name, t); send("chat", { text: t });
  }

  // ---------- voice chat (WebRTC mesh, up to 4 people) ----------
  async function toggleVoice() {
    if (S.voice.on) { stopVoice(); return; }
    try {
      S.voice.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) { chatLine("", "Microphone blocked. Allow it in the browser to talk."); return; }
    S.voice.on = true; S.voice.muted = false; voiceBtn();
    for (const id of S.peers.keys()) startCall(id);
    send("rtc", { kind: "ready" });                   // tell the others we can talk
  }
  function stopVoice() {
    S.voice.on = false;
    if (S.voice.stream) S.voice.stream.getTracks().forEach((t) => t.stop());
    S.voice.stream = null;
    for (const id of [...S.voice.conns.keys()]) endCall(id);
    voiceBtn();
  }
  function voiceBtn() {
    const t = S.voice.on ? (S.voice.muted ? "🔇 MUTED" : "🎙 MIC ON") : "🎙 JOIN VOICE";
    if ($("mpMic")) $("mpMic").textContent = t;
    if ($("mpMic2")) $("mpMic2").textContent = S.voice.on && S.voice.muted ? "🔇" : "🎙";
  }
  function toggleMute() {
    if (!S.voice.on) return toggleVoice();
    S.voice.muted = !S.voice.muted;
    S.voice.stream.getAudioTracks().forEach((t) => (t.enabled = !S.voice.muted)); voiceBtn();
  }
  function makeConn(id) {
    let c = S.voice.conns.get(id); if (c) return c;
    c = new RTCPeerConnection({ iceServers: ICE });
    c.queue = [];
    S.voice.stream.getTracks().forEach((t) => c.addTrack(t, S.voice.stream));
    c.onicecandidate = (e) => e.candidate && send("rtc", { kind: "ice", to: id, c: e.candidate });
    c.ontrack = (e) => {
      let a = S.voice.audios.get(id);
      if (!a) { a = new Audio(); a.autoplay = true; S.voice.audios.set(id, a); }
      a.srcObject = e.streams[0]; a.play().catch(() => {});
    };
    S.voice.conns.set(id, c); return c;
  }
  // The player with the smaller id makes the offer, so both sides never offer at once.
  async function startCall(id) {
    if (!S.voice.on || S.me.id > id) return;
    const c = makeConn(id); const o = await c.createOffer();
    await c.setLocalDescription(o); send("rtc", { kind: "offer", to: id, sdp: c.localDescription });
  }
  function endCall(id) {
    const c = S.voice.conns.get(id); if (c) c.close(); S.voice.conns.delete(id);
    const a = S.voice.audios.get(id); if (a) { a.srcObject = null; S.voice.audios.delete(id); }
  }
  async function onRtc(d) {
    if (d.kind === "ready") { if (S.voice.on) startCall(d.from); return; }
    if (!S.voice.on || d.to !== S.me.id) return;
    const c = makeConn(d.from);
    try {
      if (d.kind === "offer") {
        await c.setRemoteDescription(d.sdp);
        for (const q of c.queue) await c.addIceCandidate(q); c.queue = [];
        const a = await c.createAnswer(); await c.setLocalDescription(a);
        send("rtc", { kind: "answer", to: d.from, sdp: c.localDescription });
      } else if (d.kind === "answer") {
        await c.setRemoteDescription(d.sdp);
        for (const q of c.queue) await c.addIceCandidate(q); c.queue = [];
      } else if (d.kind === "ice") {
        if (c.remoteDescription) await c.addIceCandidate(d.c); else c.queue.push(d.c);
      }
    } catch (e) { /* a bad candidate should never crash the game */ }
  }

  // ---------- keyboard: typing in our boxes must never move the game ----------
  // This listener is added before the game's own (this file loads first), in the capture phase.
  for (const ev of ["keydown", "keyup", "keypress"]) {
    window.addEventListener(ev, (e) => {
      const id = e.target && e.target.id;
      if (id !== "mpInput" && id !== "mpCode") return;
      e.stopImmediatePropagation();                       // the game never sees these keys (typing still works)
      if (ev === "keydown" && e.key === "Enter") (id === "mpInput" ? sendChat() : join());
    }, true);
  }

  // ---------- UI (chunky pop style: dark night sky, thick outlines, heavy shadows) ----------
  function buildUi() {
    if ($("mpLobby")) return;
    const css = document.createElement("style");
    css.textContent = `
      .mpOv{position:fixed;inset:0;z-index:50;display:none;align-items:center;justify-content:center;
        background:radial-gradient(circle at 30% 20%,#2b1a5e,#0b0820 70%);font-family:system-ui,sans-serif;color:#fff}
      .mpCard{background:#1b1233;border:5px solid #0a0618;border-radius:22px;box-shadow:0 10px 0 #0a0618,0 18px 30px #000a;
        padding:22px 26px;width:min(92vw,420px);display:flex;flex-direction:column;gap:12px;text-align:center}
      .mpCard h2{margin:0;font-size:26px;color:#ffd23f;text-shadow:0 3px 0 #0a0618}
      .mpB{font:800 16px system-ui;padding:12px;border:4px solid #0a0618;border-radius:14px;cursor:pointer;color:#0a0618;
        background:#4cc9f0;box-shadow:0 5px 0 #0a0618}.mpB:active{transform:translateY(4px);box-shadow:0 1px 0 #0a0618}
      .mpB.y{background:#ffd23f}.mpB.p{background:#ff6b9d}.mpB.g{background:#7bed9f}
      .mpCard input{font:800 22px system-ui;text-align:center;letter-spacing:6px;text-transform:uppercase;padding:10px;
        border:4px solid #0a0618;border-radius:14px;background:#2a1d4d;color:#fff}
      .mpP{background:#2a1d4d;border:3px solid #0a0618;border-radius:12px;padding:8px;font-weight:700}
      #mpCodeShow{font:900 38px system-ui;letter-spacing:8px;color:#4cc9f0;text-shadow:0 4px 0 #0a0618}
      #mpMsg{color:#ff6b9d;min-height:18px;font-size:13px}
      #mpNightRow{align-items:center;justify-content:center;gap:12px;font-weight:800}
      #mpNightRow .mpB{padding:4px 14px}#mpNightNum{font:900 26px system-ui;color:#ffd23f;min-width:26px}
      /* chat: a small button on the right edge so it never covers the mask / camera bars */
      #mpChatBtn{position:fixed;right:8px;top:40%;z-index:60;display:none;border:4px solid #0a0618;border-radius:14px;background:#ffd23f;
        box-shadow:0 4px 0 #0a0618;font:800 14px system-ui;padding:6px 10px;cursor:pointer}
      #mpFloat{position:fixed;right:8px;top:calc(40% + 48px);z-index:60;width:min(260px,50vw);display:flex;flex-direction:column;gap:3px;
        pointer-events:none;font:12px system-ui;color:#fff}
      #mpFloat .mpLine,#mpLog .mpLine{background:#1b1233dd;border:2px solid #0a0618;border-radius:10px;padding:3px 7px}
      #mpChatPanel{position:fixed;right:8px;top:calc(40% + 48px);z-index:61;width:min(280px,70vw);display:none;flex-direction:column;gap:5px;
        background:#1b1233;border:4px solid #0a0618;border-radius:16px;box-shadow:0 6px 0 #0a0618;padding:8px;font:12px system-ui;color:#fff}
      #mpLog{max-height:140px;overflow:auto;display:flex;flex-direction:column;gap:3px}
      #mpChatPanel .row{display:flex;gap:4px}
      #mpInput{flex:1;min-width:0;border:3px solid #0a0618;border-radius:10px;padding:6px;background:#2a1d4d;color:#fff;font:13px system-ui}
      #mpChatPanel button{border:3px solid #0a0618;border-radius:10px;background:#4cc9f0;font-weight:800;cursor:pointer;padding:3px 8px}`;
    document.head.appendChild(css);
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div id="mpLobby" class="mpOv"><div class="mpCard">
        <h2>MULTIPLAYER</h2>
        <button class="mpB y" id="mpMake">CREATE LOBBY</button>
        <div>or join a friend</div>
        <input id="mpCode" maxlength="5" placeholder="CODE">
        <button class="mpB g" id="mpJoin">JOIN</button>
        <div id="mpMsg"></div>
        <button class="mpB p" id="mpBack">BACK</button>
      </div></div>
      <div id="mpRoom" class="mpOv"><div class="mpCard">
        <h2>LOBBY</h2><div id="mpCodeShow"></div>
        <div id="mpPlayers" style="display:flex;flex-direction:column;gap:6px"></div>
        <div id="mpNightRow" style="display:none"><button class="mpB" id="mpNM">-</button>NIGHT <span id="mpNightNum">1</span><button class="mpB" id="mpNP">+</button></div>
        <button class="mpB y" id="mpStart">START NIGHT</button>
        <div id="mpWait"></div>
        <button class="mpB" id="mpMic">🎙 JOIN VOICE</button>
        <button class="mpB p" id="mpLeave">LEAVE</button>
      </div></div>
      <button id="mpChatBtn">💬</button>
      <div id="mpFloat"></div>
      <div id="mpChatPanel"><div id="mpLog"></div>
        <div class="row"><input id="mpInput" maxlength="200" placeholder="chat..."><button id="mpSend">SEND</button><button id="mpMic2">🎙</button></div></div>`;
    document.body.appendChild(wrap);
    $("mpMake").onclick = create; $("mpJoin").onclick = join;
    $("mpBack").onclick = () => ($("mpLobby").style.display = "none");
    $("mpLeave").onclick = leave; $("mpSend").onclick = sendChat;
    $("mpMic").onclick = toggleMute; $("mpMic2").onclick = toggleMute;
    $("mpChatBtn").onclick = () => { const p = $("mpChatPanel"); p.style.display = p.style.display === "flex" ? "none" : "flex"; if (p.style.display === "flex") $("mpInput").focus(); };
    const setNight = (d) => { S.night = Math.max(1, Math.min(S.cfg.maxNight || 6, S.night + d)); refreshRoom(); send("night", { night: S.night }); };
    $("mpNM").onclick = () => setNight(-1); $("mpNP").onclick = () => setNight(1);
    $("mpStart").onclick = () => {
      if (!isHost()) return;
      const extra = (S.cfg.getStartExtra && S.cfg.getStartExtra()) || {};
      const seed = Date.now() % 1e9;
      send("start", { level: S.night, seed, extra }); hideRoom();
      if (S.cfg.start) S.cfg.start(S.night, seed, extra);
    };
  }

  return api;
})();
