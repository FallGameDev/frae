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

/* ============================================================================
   Muffle: makes the music sound like it is playing in the next room
   (a low-pass filter on the music bus). Used while the Settings and Multiplayer
   menus are open. Muffle.on() / Muffle.off(); it fades in and out by itself.
   ========================================================================== */
(() => {
  const q = new URLSearchParams(location.search);
  if (!q.get("via") || q.get("file")) return;
  let file = 1; try { file = localStorage.getItem("frae-file") || 1; } catch (e) {}
  q.set("file", file); history.replaceState(null, "", location.pathname + "?" + q);
})();

const Muffle = (() => {
  let filter = null;
  // Put the filter between the music bus and the master volume (once, the first time it is needed)
  function setup() {
    if (filter) return true;
    if (typeof Sound === "undefined" || !Sound.ctx || !Sound.musicBus || !Sound.master) return false;
    filter = Sound.ctx.createBiquadFilter();
    filter.type = "lowpass"; filter.frequency.value = 22000; filter.Q.value = 0.7;
    Sound.musicBus.disconnect();
    Sound.musicBus.connect(filter);
    filter.connect(Sound.master);
    return true;
  }
  function to(freq) {
    if (!setup()) return;
    const t = Sound.ctx.currentTime;
    filter.frequency.cancelScheduledValues(t);
    filter.frequency.setTargetAtTime(freq, t, 0.12);      // a smooth fade, not a click
  }
  // Each menu has its own name, so closing one menu does not un-muffle the music while another is still open
  const open = new Set();
  const update = () => to(open.size ? 380 : 22000);
  return { on(who = "menu") { open.add(who); update(); }, off(who = "menu") { open.delete(who); update(); } };
})();

const Mp = (() => {
  // ---------- settings ----------
  const MAX_PLAYERS = 20;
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
    // in the PUBLIC lobby FallGameDev is always the host when he is there
    if (S.code === "PUBLIC") { const boss = [S.me, ...S.peers.values()].find((p) => p.name?.toLowerCase() === "fallgamedev"); if (boss) return boss.id; }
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
      case "chat": chatLine(d.name, String(d.text || "").slice(0, 200), d.from, d.hue); break;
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
    get code() { return S.code; },      // lobby code, so one troll can hit the whole lobby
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
    },
    openLobby, showRoom, leave,
    // voice chat goes quieter while a phone call plays
    duckVoice(level) { for (const a of S.voice.audios.values()) if (a.volume !== level) a.volume = level; },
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
  // The music is muffled while one of the multiplayer menus is open
  function syncMuffle() {
    const open = (id) => $(id) && $(id).style.display === "flex";
    if (open("mpLobby") || open("mpRoom")) Muffle.on("multiplayer"); else Muffle.off("multiplayer");
  }
  async function openLobby() {
    const me = await account();
    buildUi(); $("mpMsg").textContent = "";
    if (!me) {                                            // not signed in: say so inside the menu (no browser pop-up)
      $("mpActions").style.display = "none";
      $("mpMsg").textContent = "YOU NEED AN ACCOUNT TO PLAY WITH FRIENDS. SIGN IN FROM THE TAPE MENU: SETTINGS > ACCOUNT.";
      $("mpLobby").style.display = "flex"; $("mpRoom").style.display = "none"; syncMuffle();
      return;
    }
    $("mpActions").style.display = "flex";
    S.me = { id: me.id, name: me.name }; S.token = me.token;
    if (S.code) return showRoom();
    $("mpLobby").style.display = "flex"; $("mpRoom").style.display = "none"; syncMuffle();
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
    $("mpRoom").style.display = "flex"; refreshRoom(); syncMuffle();
  }
  async function leave() {
    S.closing = true; stopVoice(); if (S.ws) S.ws.close();
    if (S.code && S.createdBy === S.me.id) { try { await rest("lobbies?code=eq." + S.code, { method: "DELETE" }); } catch (e) {} }
    S.code = null; S.topic = null; S.peers.clear(); S.myFlash = {}; S.my = { cam: null, mask: false, mon: false, night: false };
    ["mpLobby", "mpRoom", "mpChatPanel", "mpChatBtn"].forEach((i) => $(i) && ($(i).style.display = "none"));
    syncMuffle();
  }
  const hideRoom = () => { if ($("mpRoom")) $("mpRoom").style.display = "none"; syncMuffle(); };
  const msg = (t) => { $("mpMsg").textContent = t; };

  function refreshRoom() {
    if (!$("mpPlayers") || !S.me) return;
    $("mpCodeShow").textContent = S.code || "";
    $("mpPlayers").innerHTML = [S.me, ...S.peers.values()]
      .map((p) => `<div class="mpP"><span>${esc(p.name)}${p.id === S.me.id ? " (you)" : ""}</span><span class="mpTag">${p.id === hostId() ? "HOST" : ""}</span></div>`).join("");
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
    i.value = ""; chatLine(S.me.name, t, S.me.id); send("chat", { text: t });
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
    const t = S.voice.on ? (S.voice.muted ? "MUTED" : "MIC ON") : "JOIN VOICE";
    if ($("mpMic")) { $("mpMic").textContent = t; $("mpMic").classList.toggle("on", S.voice.on && !S.voice.muted); }
    if ($("mpMic2")) { $("mpMic2").textContent = S.voice.on ? (S.voice.muted ? "MUTED" : "MIC") : "MIC"; $("mpMic2").classList.toggle("on", S.voice.on && !S.voice.muted); }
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
      if (id !== "mpInput" && id !== "mpCode" && !e.target?.closest?.("#mpLogin")) return;
      e.stopImmediatePropagation();                       // the game never sees these keys (typing still works)
      if (ev === "keydown" && e.key === "Enter") { if (id === "mpInput") sendChat(); else if (id === "mpCode") join(); }
    }, true);
  }

  // ---------- UI: the game's own look ----------
  // Black panels inside the game frame, Share Tech Mono, white lines, grey buttons that
  // turn orange when picked (same as the Settings panel). Sizes use --u = 1 game pixel.
  function buildUi() {
    if ($("mpLobby")) return;
    const u = (n) => `calc(var(--u, 1px) * ${n})`;
    const css = document.createElement("style");
    css.textContent = `
      .mpOv{position:absolute;inset:0;z-index:6;display:none;flex-direction:column;align-items:center;justify-content:center;gap:${u(9)};
        background:#000;color:#fff;font-family:"Share Tech Mono",monospace;font-size:${u(13)};animation:mpFade .35s;user-select:none}
      @keyframes mpFade{from{opacity:0}}
      .mpOv h2{font-size:${u(22)};font-weight:normal}
      .mpVcr{position:absolute;left:${u(14)};top:${u(12)};font-family:"VCR OSD Mono","Share Tech Mono",monospace;font-size:${u(13)};color:#f7931e;letter-spacing:.1em}
      .mpVcr i{font-style:normal;color:#ff2a3c;animation:mpRec 1s steps(2) infinite}
      @keyframes mpRec{50%{opacity:0}}
      .mpB{font-family:"Sans Serif",sans-serif;font-size:${u(15)};color:#fff;background:#666;border:${u(2)} solid #666;padding:${u(4)} ${u(22)};cursor:pointer;min-width:${u(150)}}
      .mpB:hover{border-color:#fff;background:#777}
      .mpB:active{transform:translateY(${u(1)})}
      .mpB.on{background:#f7931e;border-color:#f7931e}.mpB.on:hover{border-color:#fff}
      .mpB.small{min-width:0;padding:${u(2)} ${u(10)};font-size:${u(12)}}
      .mpCol{display:flex;flex-direction:column;align-items:center;gap:${u(8)}}
      .mpDim{color:#8a8a99;font-size:${u(10)};letter-spacing:.12em}
      .mpOv input{font-family:"Share Tech Mono",monospace;font-size:${u(18)};text-align:center;letter-spacing:.35em;text-transform:uppercase;
        width:${u(150)};padding:${u(4)};background:#111;color:#fff;border:${u(2)} solid #fff;outline:none}
      .mpOv input:focus{border-color:#f7931e}
      #mpMsg{color:#ff2a3c;font-size:${u(10)};min-height:${u(12)};max-width:${u(340)};text-align:center;line-height:1.4}
      #mpCodeShow{font-family:"VCR OSD Mono","Share Tech Mono",monospace;font-size:${u(38)};letter-spacing:.3em;padding-left:.3em}
      #mpPlayers{display:flex;flex-direction:column;gap:${u(5)};width:${u(250)}}
      .mpP{display:flex;justify-content:space-between;border:${u(2)} solid #fff;padding:${u(3)} ${u(9)}}
      .mpTag{color:#f7931e}
      #mpNightRow{display:none;align-items:center;gap:${u(12)}}
      #mpNightNum{display:inline-block;min-width:${u(18)};text-align:center;color:#f7931e}
      #mpWait{color:#8a8a99;font-size:${u(10)}}
      /* chat: a small button at the right edge, so it never covers the mask / camera bars */
      #mpChatBtn{position:absolute;right:${u(6)};top:38%;z-index:5;display:none;font-family:"Share Tech Mono",monospace;font-size:${u(9)};
        color:#fff;background:#000;border:${u(2)} solid #fff;padding:${u(2)} ${u(7)};cursor:pointer}
      #mpChatBtn:hover{background:#222}
      #mpFloat{position:absolute;right:${u(6)};top:calc(38% + ${u(24)});z-index:5;width:${u(190)};display:flex;flex-direction:column;gap:${u(2)};pointer-events:none;
        font-family:"Share Tech Mono",monospace;font-size:${u(9)}}
      #mpFloat .mpLine,#mpLog .mpLine{background:rgba(0,0,0,.72);border-left:${u(2)} solid #f7931e;padding:${u(1)} ${u(5)};text-shadow:1px 1px 0 #000}
      #mpChatPanel{position:absolute;right:${u(6)};top:calc(38% + ${u(24)});z-index:5;width:${u(210)};display:none;flex-direction:column;gap:${u(4)};
        background:#000;border:${u(2)} solid #fff;padding:${u(5)};font-family:"Share Tech Mono",monospace;font-size:${u(9)}}
      #mpLog{max-height:${u(110)};overflow:auto;display:flex;flex-direction:column;gap:${u(2)}}
      #mpChatPanel .row{display:flex;gap:${u(3)}}
      #mpChatPanel input{flex:1;min-width:0;font-family:inherit;font-size:${u(10)};text-align:left;letter-spacing:0;text-transform:none;width:auto;
        background:#111;color:#fff;border:${u(2)} solid #fff;padding:${u(3)};outline:none}
      #mpChatPanel input:focus{border-color:#f7931e}
      #mpChatPanel button{font-family:inherit;font-size:${u(9)};color:#fff;background:#666;border:${u(2)} solid #666;padding:${u(2)} ${u(6)};cursor:pointer}
      #mpChatPanel button:hover{border-color:#fff}#mpChatPanel button.on{background:#f7931e;border-color:#f7931e}`;
    document.head.appendChild(css);
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div id="mpLobby" class="mpOv">
        <div class="mpVcr">PLAY &#9654; <i>&#9679;</i></div>
        <h2>MULTIPLAYER</h2>
        <div id="mpActions" class="mpCol">
          <button class="mpB on" id="mpMake">CREATE LOBBY</button>
          <div class="mpDim">OR JOIN A FRIEND</div>
          <input id="mpCode" maxlength="6" placeholder="CODE" autocomplete="off" spellcheck="false">
          <button class="mpB" id="mpJoin">JOIN</button>
        </div>
        <div id="mpMsg"></div>
        <button class="mpB" id="mpBack">BACK</button>
      </div>
      <div id="mpRoom" class="mpOv">
        <div class="mpVcr">PLAY &#9654; <i>&#9679;</i></div>
        <div class="mpDim">LOBBY CODE</div>
        <div id="mpCodeShow"></div>
        <div id="mpPlayers"></div>
        <div id="mpNightRow"><button class="mpB small" id="mpNM">-</button><span>NIGHT <span id="mpNightNum">1</span></span><button class="mpB small" id="mpNP">+</button></div>
        <button class="mpB on" id="mpStart">START NIGHT</button>
        <div id="mpWait"></div>
        <button class="mpB" id="mpMic">JOIN VOICE</button>
        <button class="mpB" id="mpLeave">LEAVE</button>
      </div>
      <button id="mpChatBtn">CHAT</button>
      <div id="mpFloat"></div>
      <div id="mpChatPanel"><div id="mpLog"></div>
        <div class="row"><input id="mpInput" maxlength="200" placeholder="say something..." autocomplete="off"><button id="mpSend">SEND</button><button id="mpMic2">MIC</button></div></div>`;
    // inside the game frame, so it has the game's size and --u
    const host = document.getElementById("frame") || document.body;
    while (wrap.firstChild) host.appendChild(wrap.firstChild);
    $("mpMake").onclick = create; $("mpJoin").onclick = join;
    $("mpBack").onclick = () => { $("mpLobby").style.display = "none"; syncMuffle(); };
    $("mpLeave").onclick = leave; $("mpSend").onclick = sendChat;
    $("mpMic").onclick = toggleMute; $("mpMic2").onclick = toggleMute;
    $("mpChatBtn").onclick = () => { const p = $("mpChatPanel"); p.style.display = p.style.display === "flex" ? "none" : "flex"; if (p.style.display === "flex") $("mpInput").focus(); };
    const setNight = (d) => { S.night = Math.max(1, Math.min(S.cfg.maxNight || 6, S.night + d)); refreshRoom(); send("night", { night: S.night }); };
    $("mpNM").onclick = () => setNight(-1); $("mpNP").onclick = () => setNight(1);
    $("mpStart").onclick = () => {
      if (!isHost()) return;
      const extra = (S.cfg.getStartExtra && S.cfg.getStartExtra()) || {};
      const seed = Date.now() % 1e9;
      S.round = { level: S.night, seed, extra };           // kept for late joiners
      send("start", { level: S.night, seed, extra }); hideRoom();
      if (S.cfg.start) S.cfg.start(S.night, seed, extra);
    };
  }

  // ================= spectate, revive, profile pictures =================
  const REVIVE_COST = 500;               // must match supabase/revive.sql
  let dead = false, revived = false, watching = null, killAt = -1e9, frameAt = 0, meter = null;
  const frames = new Map(), heard = new Map();
  let myPfp = ""; try { myPfp = localStorage.getItem("frae-pfp") || ""; } catch (e) {}
  const face = (img) => /^data:image\/(jpeg|png);base64,[A-Za-z0-9+\/=]+$/.test(img || "") ? `<img src="${img}">` : `<img src="${DEFAULT_PFP}">`;

  function ui() {
    if ($("mpSpec") || !$("frame")) return;
    const u = (n) => `calc(var(--u,1px)*${n})`, st = document.createElement("style");
    st.textContent = `
    #mpSpec{position:absolute;inset:0;z-index:4;display:none;flex-direction:column;align-items:center;justify-content:center;gap:${u(6)};background:#000;color:#fff;font:${u(13)} "VCR OSD Mono","Share Tech Mono",monospace}
    #mpView{width:${u(360)};aspect-ratio:4/3;object-fit:contain;border:${u(2)} solid #fff}
    #mpSpec button{font:inherit;color:#fff;background:#666;border:${u(2)} solid #666;padding:${u(3)} ${u(10)};cursor:pointer}
    #mpSpec button:hover{border-color:#fff}
    #mpVoices{position:absolute;left:${u(6)};top:30%;z-index:7;pointer-events:none;color:#fff;font:${u(10)} "Share Tech Mono",monospace}
    #mpVoices div{display:flex;align-items:center;gap:${u(4)};background:#000;border:${u(2)} solid #fff;padding:${u(2)};margin-bottom:${u(3)}}
    #mpVoices .talk{border-color:#f7931e}
    #mpVoices img,#mpVoices em{width:${u(18)};height:${u(18)};font-style:normal;text-align:center;background:#f7931e}`;
    document.head.appendChild(st);
    const box = document.createElement("div");
    box.innerHTML = `<div id="mpSpec"><div id="mpWho"></div><img id="mpView" alt=""><div><button id="mpNext">NEXT PLAYER</button> <button id="mpRevive">REVIVE (${REVIVE_COST} XP)</button></div><div id="mpNote"></div></div><div id="mpVoices"></div>`;
    while (box.firstChild) $("frame").appendChild(box.firstChild);
    $("mpNext").onclick = () => { const a = alive(); watching = a[(a.indexOf(watching) + 1) % a.length]; showView(); };
    $("mpRevive").onclick = revive;
  }
  const alive = () => [...S.peers.values()].filter((p) => p.night && !p.dead).map((p) => p.id);
  function showView() {
    if (!dead) return;
    const a = alive(); if (!a.includes(watching)) watching = a[0];
    const p = S.peers.get(watching);
    send("watch", { id: watching });
    $("mpWho").textContent = p ? "WATCHING " + p.name : "WAITING...";
    if (frames.get(watching)) $("mpView").src = frames.get(watching);
  }
  function setDead(v) {
    dead = v; ui(); revived = revivesUsed >= rules.revives;
    if ($("mpSpec")) { $("mpSpec").style.display = v ? "flex" : "none"; $("mpRevive").style.display = revived || isGuest() ? "none" : ""; $("mpNote").textContent = ""; }
    send("life", { dead: v }); showView();
  }
  async function revive() {
    if (!dead || revived) return;
    revived = true;                                   // blocks double clicks
    try {
      const me = await account(); S.token = me.token;
      await rest("rpc/mp_revive", { method: "POST", body: "{}" });
      revivesUsed++; setDead(false);
    } catch (e) { revived = false; $("mpNote").textContent = "NOT ENOUGH XP (OR revive.sql HAS NOT BEEN RUN)"; }
  }
  // The game calls this when someone gets caught. true = the round goes on.
  api.kill = (who) => {
    if (!S.code) return false;
    if (now() - killAt < 6000) return true;           // one attack = one victim
    const ids = [...(dead ? [] : [S.me.id]), ...alive()];
    if (ids.length <= 1) return false;                // last one standing: normal game over
    killAt = now();
    const bare = ids.filter((id) => !(id === S.me.id ? S.my.mask : S.peers.get(id).mask));
    const pool = bare.length ? bare : ids;
    const victim = isHost() ? pool[Math.random() * pool.length | 0] : S.me.id;
    if (victim === S.me.id) setDead(true); else send("ev", { name: "die", to: victim });
    return true;
  };
  api.die = () => { if (!dead) setDead(true); };
  api.endRound = () => { if (dead) setDead(false); };
  Object.defineProperty(api, "dead", { get: () => dead });

  const baseMsg = onMsg;
  onMsg = (type, d) => {
    if (type === "start") { revivesUsed = 0; api.endRound(); for (const p of S.peers.values()) p.dead = false; }
    const fresh = !S.peers.has(d.from);   // first message from this player
    baseMsg(type, d);
    const p = S.peers.get(d.from); if (!p) return;
    if (type === "hello" || fresh) send("pfp", { img: myPfp });   // swap pictures both ways
    if (type === "hello" || type === "pfp") p.pfp = d.img || p.pfp;
    if (type === "life") { p.dead = !!d.dead; showView(); }
    if (type === "watch") p.watch = d.id;
    if (type === "frame") { frames.set(d.from, d.img); if (d.from === watching) showView(); }
  };

  const baseReset = api.reset, baseTick = api.tick;
  api.reset = () => { api.endRound(); baseReset(); };
  api.tick = () => {
    baseTick(); ui();
    // only send my screen while somebody is spectating (3 small pictures a second)
    if (!S.code || dead || !S.my.night || now() - frameAt < 330 || ![...S.peers.values()].some((p) => p.dead && p.watch === S.me.id)) return;
    frameAt = now();
    const src = document.querySelector("#frame canvas"); if (!src) return;
    const c = document.createElement("canvas"); c.width = 320; c.height = Math.round(320 * src.height / src.width);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    send("frame", { img: c.toDataURL("image/jpeg", 0.5) });
  };

  // ---------- who is talking ----------
  function loud(id, stream) {
    if (!stream || !Sound.ctx) return 0;
    let h = heard.get(id);
    if (!h || h.stream !== stream) { const an = Sound.ctx.createAnalyser(); an.fftSize = 256; Sound.ctx.createMediaStreamSource(stream).connect(an); h = { stream, an, buf: new Uint8Array(256) }; heard.set(id, h); }
    h.an.getByteTimeDomainData(h.buf);
    // average loudness (0 to 1), turned into 0 to 4 waves. Change these numbers to tune it.
    const vol = Math.sqrt(h.buf.reduce((a, v) => a + ((v - 128) / 128) ** 2, 0) / h.buf.length);
    //      quiet         room voice    raised voice  rec center kid
    return [0.015, 0.06, 0.14, 0.28].filter((min) => vol > min).length;
  }
  // speaker icon: one wave per loudness level
  const speaker = (level) => `<svg viewBox="0 0 30 20" style="width:calc(var(--u,1px)*18);height:calc(var(--u,1px)*12)" fill="none" stroke="#f7931e" stroke-width="2" stroke-linecap="round">
    <path d="M1 7h4l5-5v16l-5-5H1z" fill="#fff" stroke="none"/>
    ${["M13 7q3 3 0 6", "M17 5q5 5 0 10", "M21 3q7 7 0 14", "M25 1q9 9 0 18"].slice(0, level).map((d) => `<path d="${d}"/>`).join("")}</svg>`;

  setInterval(() => {
    const el = $("mpVoices"); if (!el) return;
    el.innerHTML = !S.code ? "" : [S.me, ...S.peers.values()].map((p) => {
      const mine = p.id === S.me.id;
      const talk = mine ? (S.voice.muted ? 0 : loud(p.id, S.voice.stream)) : loud(p.id, S.voice.audios.get(p.id)?.srcObject);
      return `<div class="${talk ? "talk" : ""}">${face(mine ? myPfp : p.pfp)}<span>${esc(p.name)}${p.dead || (mine && dead) ? " (dead)" : ""} ${talk ? speaker(talk) : ""}</span></div>`;
    }).join("");
  }, 150);

  // opening the multiplayer menu loads the picture saved on the account
  const baseLobby = api.openLobby;
  api.openLobby = async () => {
    await baseLobby();
    try {
      const me = await account(); if (!me) return;
      const rows = await rest("profiles?id=eq." + me.id + "&select=pfp");
      // a different account on this device must not keep the last player's picture
      myPfp = rows[0]?.pfp || "";
      if (S.code) send("pfp", { img: myPfp });
    } catch (e) { /* no pfp column yet: keep the one on this device */ }
  };

  // mask banner in the game's VHS style
  api.drawBanner = (ctx, w) => {
    const names = api.maskedNames(); if (!names.length) return;
    const t = names.join(" + ").toUpperCase() + (names.length > 1 ? " HAVE" : " HAS") + " THE MASK ON";
    ctx.save(); ctx.font = '11px "VCR OSD Mono", "Share Tech Mono", monospace'; ctx.textAlign = "center";
    const bw = ctx.measureText(t).width + 18;
    ctx.fillStyle = "#000"; ctx.fillRect(w / 2 - bw / 2, 6, bw, 19);
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.strokeRect(w / 2 - bw / 2, 6, bw, 19);
    ctx.fillStyle = "#f7931e"; ctx.fillText(t, w / 2, 20); ctx.restore();
  };

  // ================= guests, invite links, quick chat =================
  const SITE = "https://fallgamedev.github.io/frae/";
  let guest = null, heardBeat = false;
  try { guest = JSON.parse(sessionStorage.getItem("frae-guest") || "null"); } catch (e) {}

  // Guest names: Noun + Adjective + 4 digits
  const pickOne = (a) => a[Math.random() * a.length | 0];
  function makeGuest() {
    const name = pickOne(["FriedRice", "Noodle", "Pancake", "Dumpling", "Waffle", "Taco", "Muffin", "Pickle", "Nugget", "Pizza"]) +
      pickOne(["Sleepy", "Sneaky", "Spicy", "Crispy", "Sweaty", "Brave", "Goofy", "Mighty", "Soggy", "Jumpy"]) + (1000 + Math.random() * 9000 | 0);
    guest = { id: "guest-" + Math.random().toString(36).slice(2, 10), name };
    try { sessionStorage.setItem("frae-guest", JSON.stringify(guest)); } catch (e) {}
  }
  const signedIn = () => typeof Cloud !== "undefined" && Cloud.signedIn();
  const isGuest = () => !signedIn() && !!guest;
  const baseAccount = account;
  account = async () => (signedIn() ? baseAccount() : guest ? { ...guest, token: cfgUrl().key } : null);

  // ---------- word filter (guests only): one rice bowl per letter of a bad word ----------
  const BAD = new RegExp("\\b(" + JSON.parse(atob("WyIyZzFjIiwgIjIgZ2lybHMgMSBjdXAiLCAiYWNyb3RvbW9waGlsaWEiLCAiYWxhYmFtYSBob3QgcG9ja2V0IiwgImFsYXNrYW4gcGlwZWxpbmUiLCAiYW5hbCIsICJhbmlsaW5ndXMiLCAiYW51cyIsICJhcGVzaGl0IiwgImFyc2Vob2xlIiwgImFzcyIsICJhc3Nob2xlIiwgImFzc211bmNoIiwgImF1dG8gZXJvdGljIiwgImF1dG9lcm90aWMiLCAiYmFiZWxhbmQiLCAiYmFieSBiYXR0ZXIiLCAiYmFieSBqdWljZSIsICJiYWxsIGdhZyIsICJiYWxsIGdyYXZ5IiwgImJhbGwga2lja2luZyIsICJiYWxsIGxpY2tpbmciLCAiYmFsbCBzYWNrIiwgImJhbGwgc3Vja2luZyIsICJiYW5nYnJvcyIsICJiYW5nYnVzIiwgImJhcmViYWNrIiwgImJhcmVseSBsZWdhbCIsICJiYXJlbmFrZWQiLCAiYmFzdGFyZCIsICJiYXN0YXJkbyIsICJiYXN0aW5hZG8iLCAiYmJ3IiwgImJkc20iLCAiYmVhbmVyIiwgImJlYW5lcnMiLCAiYmVhdmVyIGNsZWF2ZXIiLCAiYmVhdmVyIGxpcHMiLCAiYmVhc3RpYWxpdHkiLCAiYmVzdGlhbGl0eSIsICJiaWcgYmxhY2siLCAiYmlnIGJyZWFzdHMiLCAiYmlnIGtub2NrZXJzIiwgImJpZyB0aXRzIiwgImJpbWJvcyIsICJiaXJkbG9jayIsICJiaXRjaCIsICJiaXRjaGVzIiwgImJsYWNrIGNvY2siLCAiYmxvbmRlIGFjdGlvbiIsICJibG9uZGUgb24gYmxvbmRlIGFjdGlvbiIsICJibG93am9iIiwgImJsb3cgam9iIiwgImJsb3cgeW91ciBsb2FkIiwgImJsdWUgd2FmZmxlIiwgImJsdW1wa2luIiwgImJvbGxvY2tzIiwgImJvbmRhZ2UiLCAiYm9uZXIiLCAiYm9vYiIsICJib29icyIsICJib290eSBjYWxsIiwgImJyb3duIHNob3dlcnMiLCAiYnJ1bmV0dGUgYWN0aW9uIiwgImJ1a2tha2UiLCAiYnVsbGR5a2UiLCAiYnVsbGV0IHZpYmUiLCAiYnVsbHNoaXQiLCAiYnVuZyBob2xlIiwgImJ1bmdob2xlIiwgImJ1c3R5IiwgImJ1dHQiLCAiYnV0dGNoZWVrcyIsICJidXR0aG9sZSIsICJjYW1lbCB0b2UiLCAiY2FtZ2lybCIsICJjYW1zbHV0IiwgImNhbXdob3JlIiwgImNhcnBldCBtdW5jaGVyIiwgImNhcnBldG11bmNoZXIiLCAiY2hvY29sYXRlIHJvc2VidWRzIiwgImNpYWxpcyIsICJjaXJjbGVqZXJrIiwgImNsZXZlbGFuZCBzdGVhbWVyIiwgImNsaXQiLCAiY2xpdG9yaXMiLCAiY2xvdmVyIGNsYW1wcyIsICJjbHVzdGVyZnVjayIsICJjb2NrIiwgImNvY2tzIiwgImNvcHJvbGFnbmlhIiwgImNvcHJvcGhpbGlhIiwgImNvcm5ob2xlIiwgImNvb24iLCAiY29vbnMiLCAiY3JlYW1waWUiLCAiY3VtIiwgImN1bW1pbmciLCAiY3Vtc2hvdCIsICJjdW1zaG90cyIsICJjdW5uaWxpbmd1cyIsICJjdW50IiwgImRhcmtpZSIsICJkYXRlIHJhcGUiLCAiZGF0ZXJhcGUiLCAiZGVlcCB0aHJvYXQiLCAiZGVlcHRocm9hdCIsICJkZW5kcm9waGlsaWEiLCAiZGljayIsICJkaWxkbyIsICJkaW5nbGViZXJyeSIsICJkaW5nbGViZXJyaWVzIiwgImRpcnR5IHBpbGxvd3MiLCAiZGlydHkgc2FuY2hleiIsICJkb2dnaWUgc3R5bGUiLCAiZG9nZ2llc3R5bGUiLCAiZG9nZ3kgc3R5bGUiLCAiZG9nZ3lzdHlsZSIsICJkb2cgc3R5bGUiLCAiZG9sY2V0dCIsICJkb21pbmF0aW9uIiwgImRvbWluYXRyaXgiLCAiZG9tbWVzIiwgImRvbmtleSBwdW5jaCIsICJkb3VibGUgZG9uZyIsICJkb3VibGUgcGVuZXRyYXRpb24iLCAiZHAgYWN0aW9uIiwgImRyeSBodW1wIiwgImR2ZGEiLCAiZWF0IG15IGFzcyIsICJlY2NoaSIsICJlamFjdWxhdGlvbiIsICJlcm90aWMiLCAiZXJvdGlzbSIsICJlc2NvcnQiLCAiZXVudWNoIiwgImZhZyIsICJmYWdnb3QiLCAiZmVjYWwiLCAiZmVsY2giLCAiZmVsbGF0aW8iLCAiZmVsdGNoIiwgImZlbWFsZSBzcXVpcnRpbmciLCAiZmVtZG9tIiwgImZpZ2dpbmciLCAiZmluZ2VyYmFuZyIsICJmaW5nZXJpbmciLCAiZmlzdGluZyIsICJmb290IGZldGlzaCIsICJmb290am9iIiwgImZyb3R0aW5nIiwgImZ1Y2siLCAiZnVjayBidXR0b25zIiwgImZ1Y2tpbiIsICJmdWNraW5nIiwgImZ1Y2t0YXJkcyIsICJmdWRnZSBwYWNrZXIiLCAiZnVkZ2VwYWNrZXIiLCAiZnV0YW5hcmkiLCAiZ2FuZ2JhbmciLCAiZ2FuZyBiYW5nIiwgImdheSBzZXgiLCAiZ2VuaXRhbHMiLCAiZ2lhbnQgY29jayIsICJnaXJsIG9uIiwgImdpcmwgb24gdG9wIiwgImdpcmxzIGdvbmUgd2lsZCIsICJnb2F0Y3giLCAiZ29hdHNlIiwgImdvZCBkYW1uIiwgImdva2t1biIsICJnb2xkZW4gc2hvd2VyIiwgImdvb2Rwb29wIiwgImdvbyBnaXJsIiwgImdvcmVnYXNtIiwgImdyb3BlIiwgImdyb3VwIHNleCIsICJnLXNwb3QiLCAiZ3VybyIsICJoYW5kIGpvYiIsICJoYW5kam9iIiwgImhhcmQgY29yZSIsICJoYXJkY29yZSIsICJoZW50YWkiLCAiaG9tb2Vyb3RpYyIsICJob25rZXkiLCAiaG9va2VyIiwgImhvcm55IiwgImhvdCBjYXJsIiwgImhvdCBjaGljayIsICJob3cgdG8ga2lsbCIsICJob3cgdG8gbXVyZGVyIiwgImh1Z2UgZmF0IiwgImh1bXBpbmciLCAiaW5jZXN0IiwgImludGVyY291cnNlIiwgImphY2sgb2ZmIiwgImphaWwgYmFpdCIsICJqYWlsYmFpdCIsICJqZWxseSBkb251dCIsICJqZXJrIG9mZiIsICJqaWdhYm9vIiwgImppZ2dhYm9vIiwgImppZ2dlcmJvbyIsICJqaXp6IiwgImp1Z2dzIiwgImtpa2UiLCAia2luYmFrdSIsICJraW5rc3RlciIsICJraW5reSIsICJrbm9iYmluZyIsICJsZWF0aGVyIHJlc3RyYWludCIsICJsZWF0aGVyIHN0cmFpZ2h0IGphY2tldCIsICJsZW1vbiBwYXJ0eSIsICJsaXZlc2V4IiwgImxvbGl0YSIsICJsb3ZlbWFraW5nIiwgIm1ha2UgbWUgY29tZSIsICJtYWxlIHNxdWlydGluZyIsICJtYXN0dXJiYXRlIiwgIm1hc3R1cmJhdGluZyIsICJtYXN0dXJiYXRpb24iLCAibWVuYWdlIGEgdHJvaXMiLCAibWlsZiIsICJtaXNzaW9uYXJ5IHBvc2l0aW9uIiwgIm1vbmciLCAibW90aGVyZnVja2VyIiwgIm1vdW5kIG9mIHZlbnVzIiwgIm1yIGhhbmRzIiwgIm11ZmYgZGl2ZXIiLCAibXVmZmRpdmluZyIsICJuYW1ibGEiLCAibmF3YXNoaSIsICJuZWdybyIsICJuZW9uYXppIiwgIm5pZ2dhIiwgIm5pZ2dlciIsICJuaWcgbm9nIiwgIm5pbXBob21hbmlhIiwgIm5pcHBsZSIsICJuaXBwbGVzIiwgIm5zZnciLCAibnNmdyBpbWFnZXMiLCAibnVkZSIsICJudWRpdHkiLCAibnV0dGVuIiwgIm55bXBobyIsICJueW1waG9tYW5pYSIsICJvY3RvcHVzc3kiLCAib21vcmFzaGkiLCAib25lIGN1cCB0d28gZ2lybHMiLCAib25lIGd1eSBvbmUgamFyIiwgIm9yZ2FzbSIsICJvcmd5IiwgInBhZWRvcGhpbGUiLCAicGFraSIsICJwYW50aWVzIiwgInBhbnR5IiwgInBlZG9iZWFyIiwgInBlZG9waGlsZSIsICJwZWdnaW5nIiwgInBlbmlzIiwgInBob25lIHNleCIsICJwaWVjZSBvZiBzaGl0IiwgInBpa2V5IiwgInBpc3NpbmciLCAicGlzcyBwaWciLCAicGlzc3BpZyIsICJwbGF5Ym95IiwgInBsZWFzdXJlIGNoZXN0IiwgInBvbGUgc21va2VyIiwgInBvbnlwbGF5IiwgInBvb2YiLCAicG9vbiIsICJwb29udGFuZyIsICJwdW5hbnkiLCAicG9vcCBjaHV0ZSIsICJwb29wY2h1dGUiLCAicG9ybiIsICJwb3JubyIsICJwb3Jub2dyYXBoeSIsICJwcmluY2UgYWxiZXJ0IHBpZXJjaW5nIiwgInB0aGMiLCAicHViZXMiLCAicHVzc3kiLCAicXVlYWYiLCAicXVlZWYiLCAicXVpbSIsICJyYWdoZWFkIiwgInJhZ2luZyBib25lciIsICJyYXBlIiwgInJhcGluZyIsICJyYXBpc3QiLCAicmVjdHVtIiwgInJldmVyc2UgY293Z2lybCIsICJyaW1qb2IiLCAicmltbWluZyIsICJyb3N5IHBhbG0iLCAicm9zeSBwYWxtIGFuZCBoZXIgNSBzaXN0ZXJzIiwgInJ1c3R5IHRyb21ib25lIiwgInNhZGlzbSIsICJzYW50b3J1bSIsICJzY2F0IiwgInNjaGxvbmciLCAic2Npc3NvcmluZyIsICJzZW1lbiIsICJzZXgiLCAic2V4Y2FtIiwgInNleG8iLCAic2V4eSIsICJzZXh1YWwiLCAic2V4dWFsbHkiLCAic2V4dWFsaXR5IiwgInNoYXZlZCBiZWF2ZXIiLCAic2hhdmVkIHB1c3N5IiwgInNoZW1hbGUiLCAic2hpYmFyaSIsICJzaGl0IiwgInNoaXRibGltcCIsICJzaGl0dHkiLCAic2hvdGEiLCAic2hyaW1waW5nIiwgInNrZWV0IiwgInNsYW50ZXllIiwgInNsdXQiLCAicyZtIiwgInNtdXQiLCAic25hdGNoIiwgInNub3diYWxsaW5nIiwgInNvZG9taXplIiwgInNvZG9teSIsICJzcGFzdGljIiwgInNwaWMiLCAic3Bsb29nZSIsICJzcGxvb2dlIG1vb3NlIiwgInNwb29nZSIsICJzcHJlYWQgbGVncyIsICJzcHVuayIsICJzdHJhcCBvbiIsICJzdHJhcG9uIiwgInN0cmFwcGFkbyIsICJzdHJpcCBjbHViIiwgInN0eWxlIGRvZ2d5IiwgInN1Y2siLCAic3Vja3MiLCAic3VpY2lkZSBnaXJscyIsICJzdWx0cnkgd29tZW4iLCAic3dhc3Rpa2EiLCAic3dpbmdlciIsICJ0YWludGVkIGxvdmUiLCAidGFzdGUgbXkiLCAidGVhIGJhZ2dpbmciLCAidGhyZWVzb21lIiwgInRocm9hdGluZyIsICJ0aHVtYnppbGxhIiwgInRpZWQgdXAiLCAidGlnaHQgd2hpdGUiLCAidGl0IiwgInRpdHMiLCAidGl0dGllcyIsICJ0aXR0eSIsICJ0b25ndWUgaW4gYSIsICJ0b3BsZXNzIiwgInRvc3NlciIsICJ0b3dlbGhlYWQiLCAidHJhbm55IiwgInRyaWJhZGlzbSIsICJ0dWIgZ2lybCIsICJ0dWJnaXJsIiwgInR1c2h5IiwgInR3YXQiLCAidHdpbmsiLCAidHdpbmtpZSIsICJ0d28gZ2lybHMgb25lIGN1cCIsICJ1bmRyZXNzaW5nIiwgInVwc2tpcnQiLCAidXJldGhyYSBwbGF5IiwgInVyb3BoaWxpYSIsICJ2YWdpbmEiLCAidmVudXMgbW91bmQiLCAidmlhZ3JhIiwgInZpYnJhdG9yIiwgInZpb2xldCB3YW5kIiwgInZvcmFyZXBoaWxpYSIsICJ2b3lldXIiLCAidm95ZXVyd2ViIiwgInZveXVlciIsICJ2dWx2YSIsICJ3YW5rIiwgIndldGJhY2siLCAid2V0IGRyZWFtIiwgIndoaXRlIHBvd2VyIiwgIndob3JlIiwgIndvcmxkc2V4IiwgIndyYXBwaW5nIG1lbiIsICJ3cmlua2xlZCBzdGFyZmlzaCIsICJ4eCIsICJ4eHgiLCAieWFvaSIsICJ5ZWxsb3cgc2hvd2VycyIsICJ5aWZmeSIsICJ6b29waGlsaWEiLCAiXHVkODNkXHVkZDk1IiwgImNyYXAiLCAiZGFtbiIsICJoZWxsIiwgInd0ZiIsICJzdGZ1IiwgImR1bWJhc3MiXQ==")).sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")(s|es|ing|ed)?\\b", "gi");
  const BOWL = `<svg viewBox="0 0 12 12" width="1em" height="1em" style="vertical-align:-.1em"><path d="M2 6a4 3.5 0 0 1 8 0z" fill="#fff"/><path d="M1 6h10a5 5 0 0 1-10 0z" fill="#ff2a3c"/></svg>`;
  const clean = (text) => (isGuest() ? esc(text).replace(BAD, (w) => BOWL.repeat(w.length)) : esc(text));

  // Chat colors: see playerHue() in global.js. Signed in players can re-roll theirs on the tape menu.
  const myHue = () => (signedIn() ? Global.data.chat.color : "");
  const colorSend = send;                       // chat messages carry my picked color to the others
  send = (type, data = {}) => colorSend(type, type === "chat" || type === "quick" ? { ...data, hue: myHue() } : data);

  chatLine = (who, text, id, hue) => {
    const log = $("mpLog"), f = $("mpFloat"); if (!log || !f) return;
    const d = document.createElement("div"); d.className = "mpLine";
    d.innerHTML = who ? `<b>${clean(who)}:</b> ${clean(text)}` : `<i>${clean(text)}</i>`;
    if (who && id) {
      const mine = id === S.me?.id, color = chatColor(playerHue(id, mine ? myHue() : hue));
      d.querySelector("b").style.color = color;
      d.style.borderLeftColor = color;
      if (mine) {                                        // MY messages: two strips and all bold
        d.style.borderLeft = `calc(var(--u,1px)*6) double ${color}`;
        d.style.fontWeight = "bold";
      }
    }
    log.appendChild(d); while (log.children.length > 50) log.firstChild.remove();
    log.scrollTop = log.scrollHeight;
    const c = d.cloneNode(true); f.appendChild(c); setTimeout(() => c.remove(), 7000);
    while (f.children.length > 4) f.firstChild.remove();
  };

  // ---------- quick chat ----------
  // Messages travel as numbers, so a guest can never send typed words.
  const WHO = () => S.tape === 2
    ? ["Toy Eddy", "Toy Cheddy", "Toy Weddy", "Withered Eddy", "Withered Cheddy", "Withered Weddy", "Withered Endo", "Meyg", "the Puppet", "Peepeepoopoo Monster", "Golden Eddie"]
    : ["Eddie", "Weddy", "Cheddy", "Endo", "Golden Eddie"];
  const ROOMS = () => S.tape === 2
    ? ["Party Room 1", "Party Room 2", "Party Room 3", "Party Room 4", "Left Air Vent", "Right Air Vent", "Main Hall", "Parts/Service", "Show Stage", "Game Area", "Prize Corner", "Kid's Cove"].map((r, i) => `Cam ${i + 1} (${r})`)
    : ["CAM1A (Show Stage)", "CAM1B (Dining Area)", "CAM1C (Pirate Cove)", "CAM2A (West Hall)", "CAM2B (W. Hall Corner)", "CAM3 (Supply Closet)", "CAM4A (East Hall)", "CAM4B (E. Hall Corner)", "CAM5 (Backstage)", "CAM6 (Kitchen)", "CAM7 (Restrooms)"];
  // Among Us style: category -> sentence -> fill in the blank -> sent.
  // {who} = animatronic, {room} = camera, {player} = someone in the lobby
  const CATS = () => ({
    MONSTERS: ["I saw {who}!", "{who} is on {room}", "{who} is at the door!", "Where is {who}?", "{who} got me!"],
    CAMERAS: ["Check {room}", "{room} is clear", "What is on {room}?", "Watch the cams!"],
    OFFICE: ["Hide!", "Help!", ...(S.tape === 2 ? ["Mask on!", "Flash the hall!", "Check the vents!", "Wind the music box!"] : ["Close the left door!", "Close the right door!", "Check the lights!", "Save power!"])],
    TEAM: ["{player}, watch the cams", "{player}, look out!", "Nice one, {player}", "{player} is dead", "I'm dead!", "Revive me!"],
    REPLIES: ["Yes", "No", "I got it", "I don't know", "Sorry", "Nice!", "GG"],
  });
  const QUICK = () => Object.values(CATS()).flat();          // a message is sent as its number in this list
  const everyone = () => [S.me, ...S.peers.values()];
  const BLANKS = {                                            // what can go in each blank: [value, label]
    who: () => WHO().map((t, i) => [i, t]),
    room: () => ROOMS().map((t, i) => [i, t]),
    player: () => everyone().map((p) => [p.id, p.name]),
  };
  const quickText = (q) => (QUICK()[q.i] || "")
    .replace("{who}", WHO()[q.who] || "someone").replace("{room}", ROOMS()[q.room] || "the cams")
    .replace("{player}", everyone().find((p) => p.id === q.player)?.name || "someone");

  function sendQuick(q) { chatLine(S.me.name, quickText(q), S.me.id); send("quick", q); }

  // draws one page of the menu into #mpQuick
  function quickPage(title, items, back) {
    const box = $("mpQuick"); box.textContent = "";
    const head = document.createElement("div"); head.textContent = title; head.style.cssText = "width:100%;color:#f7931e";
    box.appendChild(head);
    for (const [label, act] of back ? [["< BACK", back], ...items] : items) {
      const b = document.createElement("button"); b.textContent = label; b.onclick = act;
      b.style.cssText = "font:inherit;color:#fff;background:#222;border:2px solid #fff;padding:3px 6px;cursor:pointer";
      box.appendChild(b);
    }
  }
  const quickHome = () => quickPage("QUICK CHAT", Object.entries(CATS()).map(([name]) => [name, () => quickCat(name)]));
  const quickCat = (name) => quickPage(name, CATS()[name].map((t) => [t.replace(/\{(\w+)\}/g, "___"), () => quickFill(name, { i: QUICK().indexOf(t) })]), quickHome);
  // ask for each blank in turn, then send
  function quickFill(cat, q) {
    const blank = [...QUICK()[q.i].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).find((k) => !(k in q));
    if (!blank) { sendQuick(q); return quickHome(); }
    quickPage(quickText(q).replace(/someone|the cams/, "___"), BLANKS[blank]().map(([v, t]) => [t, () => quickFill(cat, { ...q, [blank]: v })]), () => quickCat(cat));
  }

  function chatUi() {
    const panel = $("mpChatPanel"); if (!panel) return;
    if (!$("mpQuick")) {
      const box = document.createElement("div"); box.id = "mpQuick";
      box.style.cssText = "display:flex;flex-wrap:wrap;gap:3px;max-height:calc(var(--u,1px)*110);overflow:auto";
      panel.appendChild(box); quickHome();
    }
    // guests: no typing and no voice
    const off = isGuest() ? "none" : "";
    for (const id of ["mpInput", "mpSend", "mpMic", "mpMic2"]) if ($(id)) $(id).style.display = off;
  }

  // ---------- lobbies without the database: the code is just the channel name ----------
  create = () => { S.createdBy = S.me.id; enter(rnd(5)); };
  join = () => joinCode($("mpCode").value);
  function joinCode(raw) {
    const code = String(raw).trim().toUpperCase();
    if (!/^[A-Z]{5}$/.test(code)) return msg("Codes have 5 letters.");
    S.createdBy = null; heardBeat = false; enter(code);
    setTimeout(() => {
      if (S.code !== code || heardBeat) return;
      leave(); $("mpLobby").style.display = "flex"; syncMuffle(); msg("Nobody is in lobby " + code + ". Ask for a new link.");
    }, 7000);
  }
  leave = async () => {
    S.closing = true; stopVoice(); if (S.ws) S.ws.close();
    S.code = null; S.topic = null; S.peers.clear(); S.myFlash = {}; S.my = { cam: null, mask: false, mon: false, night: false };
    ["mpLobby", "mpRoom", "mpChatPanel", "mpChatBtn"].forEach((i) => $(i) && ($(i).style.display = "none"));
    syncMuffle();
  };
  api.leave = leave;

  const gSend = send;
  send = (type, data = {}) => gSend(type, type === "beat" ? { ...data, by: S.createdBy, tape: S.tape } : data);
  const gMsg = onMsg;
  onMsg = (type, d) => {
    if (!S.me || d.from === S.me.id) return;
    const theirGuest = String(d.from).startsWith("guest-");
    if (theirGuest && (type === "chat" || type === "rtc")) return;      // guests: quick chat only, no voice
    if (type === "rtc" && isGuest()) return;
    if (type === "beat") {
      if (d.tape && d.tape !== S.tape) {
        // joining from the main menu: this lobby is for the other chapter, so hop over
        if (!heardBeat && !S.createdBy) location.replace("../" + d.tape + "/?via=" + S.code);
        return;
      }
      heardBeat = true; if (d.by) S.createdBy = d.by;
    }
    gMsg(type, d);
    if (type === "hello") send("beat", { night: S.night, by: S.createdBy, tape: S.tape });
    if (type === "quick") { const t = quickText(d); if (t) chatLine(d.name, t, d.from, d.hue); }
  };
  const baseCall = startCall;
  startCall = (id) => (isGuest() || id.startsWith("guest-") ? null : baseCall(id));

  // ---------- invite link button ----------
  const gRoom = refreshRoom;
  refreshRoom = () => {
    gRoom();
    if (!$("mpInvite") && $("mpPlayers")) {
      const b = document.createElement("button"); b.id = "mpInvite"; b.className = "mpB"; b.textContent = "COPY INVITE LINK";
      b.onclick = async () => {
        const link = SITE + S.tape + "?via=" + S.code;
        try { await navigator.clipboard.writeText(link); b.textContent = "COPIED!"; } catch (e) { prompt("Copy this link:", link); }
        setTimeout(() => (b.textContent = "COPY INVITE LINK"), 2000);
      };
      $("mpPlayers").after(b);
    }
    chatUi();
  };

  // ---------- the log in screen ----------
  function loginScreen(done) {
    if ($("mpLogin")) return;
    let mode = "in";
    const el = document.createElement("div"); el.id = "mpLogin";
    el.style.cssText = "position:fixed;inset:0;z-index:1000;background:#000;color:#fff;display:flex;align-items:center;justify-content:center;overflow:auto;font-family:'VCR OSD Mono','Share Tech Mono',monospace";
    el.innerHTML = `<style>#mpLogin form{display:flex;flex-direction:column;gap:12px;width:min(320px,88vw);text-align:center}
      #mpLogin h1{font-size:28px;font-weight:normal;color:#f7931e}
      #mpLogin input,#mpLogin button{font:inherit;font-size:16px;padding:10px;border:2px solid #fff;background:#111;color:#fff}
      #mpLogin button{cursor:pointer;background:#666;border-color:#666}#mpLogin button:hover{border-color:#fff}
      #mpLogin button.go{background:#f7931e;border-color:#f7931e}#mpLogin p{min-height:1.2em;font-size:13px;color:#ff2a3c}</style>
      <form><h1></h1><input name="user" placeholder="username"><input name="email" type="email" placeholder="email" autocomplete="email">
      <input name="pass" type="password" placeholder="password"><p></p><button class="go" type="submit"></button>
      <button type="button" data-a="swap"></button><button type="button" data-a="guest">USE GUEST</button><button type="button" data-a="back">BACK</button></form>`;
    document.body.appendChild(el);
    const form = el.querySelector("form"), q = (c) => el.querySelector(c);
    for (const ev of ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "click"]) el.addEventListener(ev, (e) => e.stopPropagation());
    const draw = () => {
      q("h1").textContent = mode === "in" ? "LOG IN" : "SIGN UP";
      q(".go").textContent = mode === "in" ? "LOG IN" : "CREATE ACCOUNT";
      q("[data-a=swap]").textContent = mode === "in" ? "SIGN UP" : "I HAVE AN ACCOUNT";
      form.user.style.display = mode === "in" ? "none" : ""; q("p").textContent = "";
    };
    const finish = () => { el.remove(); done(); };
    q("[data-a=swap]").onclick = () => { mode = mode === "in" ? "up" : "in"; draw(); };
    q("[data-a=guest]").onclick = () => { if (!guest) makeGuest(); finish(); };
    q("[data-a=back]").onclick = () => el.remove();
    form.onsubmit = async (e) => {
      e.preventDefault(); q("p").textContent = "Working...";
      try {
        if (mode === "in") await Cloud.signIn(form.email.value.trim(), form.pass.value);
        else if ((await Cloud.signUp(form.email.value.trim(), form.pass.value, form.user.value.trim())).confirm) {
          mode = "in"; draw(); q("p").textContent = "Check your email to confirm, then open the invite link again."; return;
        }
        finish();
      } catch (err) { q("p").textContent = err.message; }
    };
    draw();
  }
  const gLobby = api.openLobby;
  api.openLobby = async () => (signedIn() || guest ? gLobby() : loginScreen(gLobby));

  // came in from an invite link: log in if needed, then go straight into that lobby
  const gInit = api.init;
  api.init = (o) => {
    gInit(o);
    const q = new URLSearchParams(location.search), via = q.get("via"), make = q.get("mp") === "create";
    if ((!via && !make) || api.invited) return; api.invited = true;
    const go = async () => { await api.openLobby(); if (S.me && $("mpLobby")) via ? joinCode(via) : create(); };
    setTimeout(() => (signedIn() || guest ? go() : loginScreen(go)), 600);
  };

  // a hidden tab stops the game loop, so "I am here" also runs on its own timer
  setInterval(() => {
    if (!S.code || !S.me || now() - S.beatAt < BEAT_MS) return;
    S.beatAt = now(); send("beat", { night: S.night }); dropOld();
  }, 1000);

  // ================= lobby settings and player controls =================
  const DEFAULTS = { late: "on", waiting: "on", chat: "separate", revives: 1, voice: "on", guests: "on", max: 4, silenced: [], banned: [] };
  let rules = structuredClone(DEFAULTS), revivesUsed = 0;
  const muted = new Set();                       // players only I muted
  const OPTIONS = [                              // key, label, [value, text]
    ["late", "LATE JOINING", [["on", "On"], ["off", "Off"]]],
    ["waiting", "WAITING ROOM", [["on", "On (join next night)"], ["off", "Off (jump right in)"]]],
    ["chat", "CHAT", [["both", "Both (waiting + playing)"], ["separate", "Separate"], ["lobby", "Lobby only"], ["never", "Never"]]],
    ["revives", "REVIVES PER NIGHT", [[0, "Off"], [1, "1"], [3, "3"]]],
    ["voice", "VOICE CHAT", [["on", "On"], ["off", "Off"]]],
    ["guests", "GUESTS", [["on", "Allowed"], ["off", "Not allowed"]]],
    ["max", "MAX PLAYERS", "slider"],          // 2 to 20 in steps of 2
  ];
  const shareRules = () => send("rules", { rules });
  const note = (t) => chatLine("", t);

  // can a message from someone (playing or waiting) reach someone else?
  const chatOk = (theyPlay, iPlay) => rules.chat === "both" || (rules.chat === "separate" && !!theyPlay === !!iPlay) || (rules.chat === "lobby" && !theyPlay && !iPlay);

  function removed(why) { leave(); $("mpLobby").style.display = "flex"; syncMuffle(); msg(why); }
  function kick(id, ban, why) {
    if (ban && !rules.banned.includes(id)) rules.banned.push(id);
    send("kick", { to: id, why: why || (ban ? "You were banned from this lobby." : "You were kicked from the lobby.") });
    S.peers.delete(id); shareRules(); refreshRoom();
  }

  const rSend = send;
  send = (type, data = {}) => {
    if (type === "chat" || type === "quick") {
      if (rules.silenced.includes(S.me.id)) return note("The host silenced you.");
      if (rules.chat === "never" || (rules.chat === "lobby" && S.my.night)) return note("Chat is off right now.");
    }
    return rSend(type, data);
  };

  const rMsg = onMsg;
  onMsg = (type, d) => {
    if (!S.me || d.from === S.me.id || rules.banned.includes(d.from) && !isHost()) return;
    const fromHost = d.from === hostId();
    if (type === "kick") { if (d.to === S.me.id && fromHost) removed(d.why); return; }
    if (type === "rules") {
      if (!fromHost) return;
      rules = { ...DEFAULTS, ...d.rules }; rules.banned.forEach((id) => S.peers.delete(id)); refreshRoom(); drawSettings(); return;
    }
    if (type === "late") { if (d.to === S.me.id && fromHost) { hideRoom(); S.night = d.level; S.cfg.start?.(d.level, d.seed, d.extra || {}); } return; }
    if (isHost() && rules.banned.includes(d.from)) return void (type === "hello" && kick(d.from, true));
    if (type === "chat" || type === "quick") {
      if (muted.has(d.from) || rules.silenced.includes(d.from) || !chatOk(S.peers.get(d.from)?.night, S.my.night)) return;
    }
    if (type === "rtc" && rules.voice === "off") return;
    rMsg(type, d);
    if (type !== "hello" || !isHost()) return;
    // a new player just arrived: check the door rules
    if (rules.guests === "off" && d.from.startsWith("guest-")) return kick(d.from, false, "This lobby does not allow guests.");
    if (S.peers.size + 1 > rules.max) return kick(d.from, false, "That lobby is full.");
    shareRules();
    if (!S.my.night) return;                                   // no night running
    if (rules.late === "off") return kick(d.from, false, "That night already started and late joining is off.");
    if (rules.waiting === "off" && S.round) send("late", { to: d.from, ...S.round });
  };

  // muted, silenced, or voice turned off
  setInterval(() => {
    if (!S.code || !S.me) return;
    for (const [id, a] of S.voice.audios) a.muted = rules.voice === "off" || muted.has(id) || rules.silenced.includes(id);
    const mine = rules.voice === "off" || rules.silenced.includes(S.me.id);
    S.voice.stream?.getAudioTracks().forEach((t) => (t.enabled = !mine && !S.voice.muted));
  }, 300);

  // ---------- settings window ----------
  function drawSettings() {
    const el = $("mpRules"); if (!el) return;
    const host = isHost();
    el.innerHTML = `<div><h2>LOBBY SETTINGS</h2>${OPTIONS.map(([key, label, list]) =>
      `<label>${label}${list === "slider" ? `<input type="range" data-k="${key}" min="2" max="20" step="2" value="${rules[key]}" ${host ? "" : "disabled"} oninput="this.nextElementSibling.textContent=this.value"><b>${rules[key]}</b>` : `<select data-k="${key}" ${host ? "" : "disabled"}>${list.map(([v, t]) => `<option value="${v}" ${rules[key] === v ? "selected" : ""}>${t}</option>`).join("")}</select>`}</label>`).join("")}
      ${host && rules.banned.length ? '<button data-a="unban">UNBAN EVERYONE</button>' : ""}<button data-a="close">CLOSE</button></div>`;
    el.querySelectorAll("[data-k]").forEach((sel) => (sel.onchange = () => {
      const k = sel.dataset.k; rules[k] = typeof DEFAULTS[k] === "number" ? +sel.value : sel.value; shareRules();
    }));
    el.querySelector("[data-a=close]").onclick = () => el.remove();
    const un = el.querySelector("[data-a=unban]"); if (un) un.onclick = () => { rules.banned = []; shareRules(); drawSettings(); };
  }
  function openSettings() {
    if ($("mpRules")) return;
    const el = document.createElement("div"); el.id = "mpRules";
    el.style.cssText = "position:fixed;inset:0;z-index:999;background:#000d;color:#fff;display:flex;overflow:auto;font:15px 'VCR OSD Mono','Share Tech Mono',monospace";
    document.body.appendChild(el);
    for (const ev of ["mousedown", "pointerdown", "touchstart", "click"]) el.addEventListener(ev, (e) => e.stopPropagation());
    if (!$("mpRulesCss")) document.head.insertAdjacentHTML("beforeend", `<style id="mpRulesCss">#mpRules>div{margin:auto;width:min(380px,90vw);display:flex;flex-direction:column;gap:10px;padding:16px;border:2px solid #fff;background:#000}
      #mpRules h2{font-weight:normal;color:#f7931e;text-align:center}#mpRules label{display:flex;justify-content:space-between;align-items:center;gap:8px}
      #mpRules select,#mpRules button,.mpCtl button{font:inherit;color:#fff;background:#333;border:2px solid #666;padding:4px;cursor:pointer}
      .mpCtl{display:flex;gap:3px}.mpCtl button{font-size:10px;padding:2px 4px}.mpCtl button.on{background:#f7931e}</style>`);
    drawSettings();
  }

  // ---------- buttons next to each player ----------
  const rRoom = refreshRoom;
  refreshRoom = () => {
    rRoom();
    const list = $("mpPlayers"); if (!list || !S.me) return;
    if (!$("mpSet")) {
      const b = document.createElement("button"); b.id = "mpSet"; b.className = "mpB"; b.onclick = openSettings;
      list.after(b);
    }
    $("mpSet").textContent = isHost() ? "EDIT LOBBY SETTINGS" : "VIEW LOBBY SETTINGS";
    [...S.peers.values()].forEach((p, i) => {
      const row = list.children[i + 1]; if (!row) return;           // row 0 is me
      const ctl = document.createElement("span"); ctl.className = "mpCtl";
      const add = (text, on, act) => { const b = document.createElement("button"); b.textContent = text; if (on) b.className = "on"; b.onclick = () => { act(); refreshRoom(); }; ctl.appendChild(b); };
      add("MUTE", muted.has(p.id), () => (muted.has(p.id) ? muted.delete(p.id) : muted.add(p.id)));
      if (isHost()) {
        add("SILENCE", rules.silenced.includes(p.id), () => { rules.silenced = rules.silenced.includes(p.id) ? rules.silenced.filter((x) => x !== p.id) : [...rules.silenced, p.id]; shareRules(); });
        add("KICK", false, () => kick(p.id, false));
        add("BAN", false, () => kick(p.id, true));
      }
      row.appendChild(ctl);
    });
    if (S.round && !isHost() && !S.my.night) $("mpWait").textContent = "Waiting room: you join when the next night starts.";
  };
  // a fresh lobby starts with the normal settings
  const rCreate = create, rJoin = joinCode;
  create = () => { rules = structuredClone(DEFAULTS); muted.clear(); S.round = null; rCreate(); };
  joinCode = (c) => { rules = structuredClone(DEFAULTS); muted.clear(); S.round = null; rJoin(c); };

  // ================= phones and tablets =================
  const isTouch = matchMedia("(pointer: coarse)").matches;
  const PANELS = ["mpLobby", "mpRoom", "mpChatBtn", "mpChatPanel", "mpVoices"];
  function phoneUi() {
    if ($("mpPhone") || !$("mpRoom")) return;
    document.head.insertAdjacentHTML("beforeend", `<style id="mpPhone">
      #mpChatBtn,#mpChatPanel{z-index:50!important}
      @media (pointer: coarse){
        /* out of the small game frame and onto the whole screen, with finger sized buttons */
        #mpLobby,#mpRoom,#mpChatBtn,#mpChatPanel,#mpVoices{--u:1.5px;position:fixed!important}
        #mpLobby,#mpRoom{inset:0!important;width:auto!important;height:auto!important;overflow:auto;z-index:40!important;justify-content:safe center!important}
        #mpChatBtn{top:auto!important;right:8px!important;bottom:calc(8px + env(safe-area-inset-bottom,0px));min-height:44px;font-size:15px!important}
        #mpChatPanel{top:auto!important;left:8px;right:8px!important;bottom:calc(60px + env(safe-area-inset-bottom,0px));width:auto!important;max-height:65vh;overflow:auto;background:#000;border:2px solid #fff;padding:6px}
        #mpVoices{left:4px!important;top:4px!important;--u:1px;z-index:45!important}
        #mpRoom button,#mpLobby button,#mpChatPanel button,#mpSpec button,#mpRules button,#mpRules select{min-height:42px;font-size:15px!important;touch-action:manipulation}
        #mpQuick{max-height:45vh!important;gap:6px!important}
        #mpChatPanel input{min-height:42px;font-size:16px!important}
        .mpCtl button{min-height:36px!important;font-size:12px!important}
        .mpP{flex-wrap:wrap;gap:6px;max-width:94vw}
      }
      #mpTurn{display:none}
      @media (pointer: coarse) and (orientation: portrait){
        #mpTurn.on{display:block;position:fixed;top:calc(40px + env(safe-area-inset-top,0px));left:0;right:0;text-align:center;color:#f7931e;font:16px "Share Tech Mono",monospace;pointer-events:none;z-index:30}
      }</style>`);
    document.body.insertAdjacentHTML("beforeend", '<div id="mpTurn">Turn your phone sideways for a bigger view</div>');
    if (isTouch) for (const id of PANELS) if ($(id)) document.body.appendChild($(id));
  }
  setInterval(() => { phoneUi(); $("mpTurn")?.classList.toggle("on", !!(S.code && S.my.night)); }, 300);

  // ================= the PUBLIC lobby (only open on event days) =================
  // Add new events here. Times are Eastern (-05:00 in winter, -04:00 in summer).
  const EVENTS = [
    // opens = people can join, starts = Night 1 begins by itself (3 PM Eastern)
    { opens: "2027-01-01T14:30:00-05:00", starts: "2027-01-01T15:00:00-05:00", closes: "2027-01-02T00:00:00-05:00", tape: 2, slots: 8 },
  ];
  const liveEvent = () => EVENTS.find((e) => Date.now() >= Date.parse(e.opens) && Date.now() < Date.parse(e.closes));
  const nextEvent = () => EVENTS.filter((e) => Date.parse(e.opens) > Date.now()).sort((a, b) => Date.parse(a.opens) - Date.parse(b.opens))[0];
  const publicRules = (e) => ({ ...structuredClone(DEFAULTS), max: e.slots });

  // the "not today" screen with a countdown
  function countdown() {
    if ($("mpSoon")) return;
    const el = document.createElement("div"); el.id = "mpSoon";
    el.style.cssText = "position:fixed;inset:0;z-index:998;background:#000;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:16px;font:18px 'VCR OSD Mono','Share Tech Mono',monospace";
    el.innerHTML = '<div style="color:#f7931e;font-size:30px">PUBLIC LOBBY</div><div></div><div style="font-size:34px"></div><button style="font:inherit;color:#fff;background:#666;border:2px solid #fff;padding:8px 18px;cursor:pointer">BACK</button>';
    document.body.appendChild(el);
    for (const ev of ["mousedown", "pointerdown", "touchstart", "click"]) el.addEventListener(ev, (e) => e.stopPropagation());
    const [, when, clock, back] = el.children;
    const tick = () => {
      if (liveEvent()) { clearInterval(timer); el.remove(); return joinCode("PUBLIC"); }   // it just opened
      const e = nextEvent();
      if (!e) { when.textContent = "No event is scheduled yet. Check back soon!"; clock.textContent = ""; return; }
      let t = Math.floor((Date.parse(e.opens) - Date.now()) / 1000);
      const d = Math.floor(t / 86400), h = Math.floor(t / 3600) % 24, m = Math.floor(t / 60) % 60;
      when.textContent = "Next event: " + new Date(e.opens).toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" }) + " (Tape " + e.tape + ", " + e.slots + " slots)";
      clock.textContent = d + "d " + h + "h " + m + "m " + (t % 60) + "s";
    };
    const timer = setInterval(tick, 1000);
    back.onclick = () => { clearInterval(timer); el.remove(); };
    tick();
  }

  const pJoin = joinCode;
  joinCode = (raw) => {
    if (String(raw).trim().toUpperCase() !== "PUBLIC") return pJoin(raw);
    const e = liveEvent();
    if (!e) return countdown();
    if (S.tape !== e.tape) return void (location.href = "../" + e.tape + "/?via=PUBLIC");
    rules = publicRules(e); muted.clear(); S.round = null; S.createdBy = null; enter("PUBLIC");
  };
  // only FallGameDev can change settings or kick in PUBLIC
  const pRoom = refreshRoom;
  refreshRoom = () => {
    pRoom();
    if (S.code !== "PUBLIC" || S.me.name.toLowerCase() === "fallgamedev") return;
    if ($("mpSet")) $("mpSet").textContent = "VIEW LOBBY SETTINGS";
    document.querySelectorAll(".mpCtl button").forEach((b) => b.textContent !== "MUTE" && b.remove());
  };
  const pSettings = drawSettings;
  drawSettings = () => {
    pSettings();
    if (S.code === "PUBLIC" && S.me.name.toLowerCase() !== "fallgamedev") document.querySelectorAll("#mpRules [data-k], #mpRules [data-a=unban]").forEach((x) => (x.disabled = true));
  };

  // ================= the stream page (public/index.html) =================
  // It listens in on PUBLIC only. It is never a player and never takes a slot.
  const obsLinks = new Map();                 // stream page id -> voice connection
  let obsWatch = null, obsAt = 0;
  async function obsVoice(id) {
    const old = obsLinks.get(id);
    if (!S.voice.stream || (old && !["failed", "closed", "disconnected"].includes(old.connectionState))) return;
    const c = new RTCPeerConnection({ iceServers: ICE }); obsLinks.set(id, c);
    S.voice.stream.getTracks().forEach((t) => c.addTrack(t, S.voice.stream));
    await c.setLocalDescription(await c.createOffer());
    setTimeout(() => send("obsRtc", { to: id, sdp: c.localDescription }), 1500);   // after the network paths are found
  }
  const oMsg = onMsg;
  onMsg = (type, d) => {
    if (!String(d.from).startsWith("obs-")) return oMsg(type, d);
    if (S.code !== "PUBLIC") return;
    if (type === "obsHello") { obsWatch = d.watch; send("obsHere", { dead, night: !!S.my.night }); obsVoice(d.from); }
    if (type === "obsRtc" && d.to === S.me.id) obsLinks.get(d.from)?.setRemoteDescription(d.sdp).catch(() => {});
  };
  const oSend = send;          // quick chat also carries its words, for the stream page
  send = (type, data = {}) => oSend(type, type === "quick" ? { ...data, txt: quickText(data) } : data);
  setInterval(() => {          // my screen, only while the stream is showing me
    if (S.code !== "PUBLIC" || obsWatch !== S.me.id || dead || !S.my.night || now() - obsAt < 330) return;
    obsAt = now();
    const src = document.querySelector("#frame canvas"); if (!src) return;
    const c = document.createElement("canvas"); c.width = 640; c.height = Math.round(640 * src.height / src.width);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    send("obsFrame", { img: c.toDataURL("image/jpeg", 0.6) });
  }, 100);
  const oRoom = refreshRoom;
  refreshRoom = () => { oRoom(); if (S.code === "PUBLIC" && $("mpWait") && !S.my.night) $("mpWait").textContent = "PUBLIC is streamed live: screens, voices and chat."; };

  // ================= PUBLIC runs itself =================
  let pubLevel = 1, pubBegun = false, pubNextAt = 0, pubIdle = 0, pubIn = 0;
  const playing = () => S.my.night || [...S.peers.values()].some((p) => p.night);
  function pubStart(level) {
    pubBegun = true; pubNextAt = 0; pubIdle = 0; pubLevel = S.night = level;
    $("mpStart").onclick();                       // the same thing the host's button does
  }
  // the game calls this after 6 AM. true = stay put, the next night is coming
  api.won = (level) => {
    if (S.code !== "PUBLIC" || level >= 6) return false;
    pubLevel = level + 1; pubNextAt = now() + 1500;   // a moment so everyone has finished 6 AM
    return true;
  };
  setInterval(() => {
    if (S.code !== "PUBLIC") { pubBegun = false; pubNextAt = 0; pubLevel = 1; pubIdle = 0; pubIn = 0; return; }
    if (!pubIn) pubIn = now();
    const e = liveEvent(); if (!e) return;
    const left = Math.ceil((Date.parse(e.starts) - Date.now()) / 1000);
    if ($("mpStart")) $("mpStart").style.display = "none";          // nobody starts it by hand
    if ($("mpWait") && !S.my.night) $("mpWait").textContent = left > 0
      ? "Night 1 starts in " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "Waiting for the next night...";
    if (playing()) { pubBegun = true; pubIdle = 0; }
    // wait a few seconds after joining, to hear whether a night is already running
    if (!isHost() || left > 0 || now() - pubIn < 6000) return;
    if (pubNextAt) { if (now() >= pubNextAt) pubStart(pubLevel); }
    else if (!pubBegun) pubStart(1);
    else if (!playing()) {                        // everyone got caught: try that night again
      pubIdle = pubIdle || now();
      if (now() - pubIdle > 20000) pubStart(pubLevel);
    }
  }, 500);
  const autoMsg = onMsg;
  onMsg = (type, d) => { if (type === "start" || type === "late") { pubLevel = d.level; pubBegun = true; pubNextAt = 0; } autoMsg(type, d); };

  // ================= recording PUBLIC (only players who agree) =================
  // Each player records their OWN screen and OWN mic and uploads it in 20 second parts.
  let agreed = null, rec = null;
  function askToRecord() {
    if ($("mpAsk")) return;
    const el = document.createElement("div"); el.id = "mpAsk";
    el.style.cssText = "position:fixed;inset:0;z-index:1001;background:#000;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center;padding:20px;font:18px 'VCR OSD Mono','Share Tech Mono',monospace";
    el.innerHTML = '<div style="color:#ff2a3c;font-size:28px">RECORDING</div><div style="max-width:520px">FallGameDev records PUBLIC to make a YouTube video. That means your game screen, your name on screen and your mic (if it is on). If you are under 13, ask a parent first.</div><button>YES, RECORD ME</button><button>NO, JUST PLAY</button>';
    document.body.appendChild(el);
    for (const ev of ["mousedown", "pointerdown", "touchstart", "click"]) el.addEventListener(ev, (e) => e.stopPropagation());
    el.querySelectorAll("button").forEach((b, n) => { b.style.cssText = "font:inherit;color:#fff;background:#666;border:2px solid #fff;padding:8px 18px;cursor:pointer"; b.onclick = () => { agreed = n === 0; el.remove(); }; });
  }
  async function upload(path, blob) {
    const c = cfgUrl(), token = signedIn() ? await Cloud.token() : c.key;
    for (let tries = 0; tries < 3; tries++) {
      const r = await fetch(c.url + "/storage/v1/object/recordings/" + path, { method: "POST", headers: { apikey: c.key, Authorization: "Bearer " + token, "Content-Type": "video/mp4" }, body: blob }).catch(() => null);
      if (r?.ok) return;
    }
    console.warn("recording part was not saved (run supabase/recordings.sql, or storage is full)");
  }
  function recStart() {
    const type = "video/mp4;codecs=avc1.42E01E,mp4a.40.2", src = document.querySelector("#frame canvas");
    if (!src || !window.MediaRecorder?.isTypeSupported(type) || !Sound.ctx) return;    // Firefox cannot make MP4
    const canvas = document.createElement("canvas"); canvas.width = 480; canvas.height = 360;
    const g = canvas.getContext("2d"), draw = () => g.drawImage(src, 0, 0, 480, 360);
    draw();
    // a silent track is always there, so players without a mic still join up cleanly
    const out = Sound.ctx.createMediaStreamDestination(), hum = Sound.ctx.createConstantSource(); hum.offset.value = 0; hum.connect(out); hum.start();
    const stream = new MediaStream([...canvas.captureStream(15).getVideoTracks(), ...out.stream.getAudioTracks()]);
    const mr = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 350000, audioBitsPerSecond: 48000 });
    const day = liveEvent().opens.slice(0, 10), who = S.me.name.replace(/[^A-Za-z0-9]/g, "") || "player";
    const folder = day + "/" + Date.now() + "_" + S.me.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) + "_" + who;
    let part = 0, mic = null;
    mr.ondataavailable = (e) => e.data.size && upload(folder + "/" + String(part++).padStart(5, "0") + ".mp4", e.data);
    const timer = setInterval(() => {
      draw();
      if (!mic && S.voice.stream) { mic = Sound.ctx.createMediaStreamSource(S.voice.stream); mic.connect(out); }   // MY mic only
    }, 66);
    mr.start(20000);
    rec = { stop: () => { clearInterval(timer); mr.stop(); hum.stop(); } };
  }
  setInterval(() => {
    if (S.code !== "PUBLIC") agreed = null;
    else if (agreed === null) askToRecord();
    const want = S.code === "PUBLIC" && agreed === true && S.my.night && !!liveEvent();
    if (want && !rec) recStart();
    else if (!want && rec) { rec.stop(); rec = null; }
  }, 1000);

  return api;
})();
