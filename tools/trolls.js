/* trolls.js (both tapes): session IDs + the dev's stream trolls.
   Pasted in LAST by the build scripts. Needs supabase/trolls.sql. */
(() => {
  const SID = crypto.randomUUID ? crypto.randomUUID() :
    "10000000-1000-4000-8000-100000000000".replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
  const ROOT = "../trolls/";
  const jim = new Image(); jim.src = ROOT + "jimothy.webp";
  const song = new Audio(ROOT + "jimothy.mp3"); song.preload = "none";
  let cams = false, hall = "off", hallTime = 0, busy = false;

  // Calls a database function. keepalive lets the goodbye finish while the page closes.
  const rpc = (name, body, keepalive) => fetch(CLOUD_CONFIG.url + "/rest/v1/rpc/" + name, {
    method: "POST", keepalive, body: JSON.stringify(body),
    headers: { apikey: CLOUD_CONFIG.key, "Content-Type": "application/json" } });

  /* ---------- the troll death screen ---------- */
  function kill(kind) {
    const game = Pause.game;
    if (!game) return;
    hall = "off";
    const lol = () => "lol".repeat(5 + Math.floor(Math.random() * 21));      // 5 to 25 lols
    const slides = kind.endsWith("jim")
      ? [{ title: "Jimothy", text: ["I... don't know how you died to him... the dev just trolled you I guess"] }]
      : Array.from({ length: 6 }, () => ({ title: "lol", text: [lol()] }));
    const guide = new VhsGuide(kind.endsWith("jim") ? "Jimothy" : "Nothing", slides);
    guide.art = (ctx, x, y, w) => {
      if (kind.endsWith("jim")) ctx.drawImage(jim, x, y, w, w * 0.9);
      else vhsText(ctx, "?", x + w / 2, y + 90, 80, { align: "center" });
    };
    Pause.close(true); game.paused = false;
    try { Sound.ctx.resume(); } catch (e) {}
    // One player in a lobby that keeps going: they become a spectator and the slides turn by themselves
    const spectate = Mp.active && Mp.playerCount() > 1 && !kind.startsWith("all-");
    if (spectate) Mp.die(); else { Mp.endRound(); game.go("black"); Sound.stopAll(); }
    game.sp.vhs.play("VHS", "Self", { loop: true });
    const layer = game.overlay(null, null, { paint: ctx => guide.draw(ctx) });
    game.scripts.run("trolldeath", (function* () {
      yield () => { if (spectate && guide.pageT > 3) guide.turn(1); return guide.step(game.clicks, game.keys); };
      game.sp.vhs.stopAll();
      if (spectate) game.layers.splice(game.layers.indexOf(layer), 1); else game.showTitle();
    })());
  }

  /* ---------- commands from the dev ---------- */
  function run(c) {
    const n = Pause.game && Pause.game.screen === "night" ? Pause.game.n : null;
    if (c.do === "cams") cams = c.on;
    else if (c.do === "hall") { hall = c.mode; hallTime = 0; }
    else if (c.do === "kill") kill(c.kind);
    else if (c.do === "song") { if (c.on) { song.currentTime = 0; song.play().catch(() => {}); } else song.pause(); }
    else if (c.do === "power" && n) {                       // Tape 1 has power, Tape 2 has battery
      const key = "battery" in n ? "battery" : "power";
      n[key] = c.set !== undefined ? c.set : n[key] - c.take;
    }
  }

  async function ping() {
    if (busy) return;
    busy = true;
    try {
      const res = await rpc("session_ping", { sid: SID, tape: TAPE, lobby: Mp.code || null });
      if (res.ok) (await res.json()).forEach(run);
    } catch (e) {}                                          // offline: try again next time
    busy = false;
  }

  /* ---------- hooks into the game (no game.js edits needed) ---------- */
  setTimeout(() => {
    const drawNight = Game.prototype.drawNight;
    Game.prototype.drawNight = function (ctx, a) {
      drawNight.call(this, ctx, a);
      const n = this.n;
      if (n.jumpscare) return;
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";      // Jimothy is always solid
      if (cams && n.camsUp) ctx.drawImage(jim, 50, 100, 240, 218);                          // every camera (map stays usable)
      else if (hall !== "off" && !n.camsUp) ctx.drawImage(jim, 175 + this.smooth.at("pan", a), 120, 130, 118);
    };
    const show = Pause.show;
    Pause.show = function () {
      show.call(this);
      if (!this.open) return;
      let tag = this.el.querySelector(".sid");
      if (!tag) {
        tag = document.createElement("div"); tag.className = "sid";
        tag.style.cssText = "font-size:10px;opacity:.6;margin-top:8px;user-select:all";
        this.el.querySelector(".box").append(tag);
      }
      tag.textContent = "Session ID: " + SID;
    };
    ping(); setInterval(ping, 2000);
    // a lethal Jimothy gets you after 10 seconds of night
    setInterval(() => {
      const g = Pause.game;
      if (hall === "lethal" && g && g.screen === "night" && !g.paused && !g.n.frozen && ++hallTime >= 10) kill("jim");
    }, 1000);
    addEventListener("pagehide", () => { rpc("session_end", { sid: SID }, true).catch(() => {}); });
  }, 0);
})();
