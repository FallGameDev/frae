/* =====================================================================
   extras.js (both tapes, pasted in after pause.js)
   CallUI: pause and volume buttons for phone calls, and it turns every
           other sound down while a call is playing.
   Camp:   anti camping. 30 seconds without looking at a camera and you
           start "losing reality" until you look at one again.
   ===================================================================== */
"use strict";

const CallUI = {
  QUIET: 0.3,        // how loud everything else is during a call (1 = normal)
  volume: 100,       // call volume in percent, remembered in this browser

  // the three buttons sit to the right of the call banner
  buttons(pb) {
    const x = pb.x + pb.w + 4, y = pb.y + 12;
    return [{ id: "pause", x, y, w: 22, h: 18 }, { id: "down", x: x + 25, y, w: 18, h: 18 }, { id: "up", x: x + 78, y, w: 18, h: 18 }];
  },
  hit(x, y, pb, n) {
    if (n.phone !== "talking") return null;
    return this.buttons(pb).find(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) || null;
  },
  // true = the click was on one of the call buttons
  click(game, x, y) {
    const b = this.hit(x, y, game.phoneBox(), game.n);
    if (!b) return false;
    if (b.id === "pause") game.n.callPaused = !game.n.callPaused;
    else {
      this.volume = Math.max(20, Math.min(160, this.volume + (b.id === "up" ? 20 : -20)));
      try { localStorage.setItem("frae-callvol", this.volume); } catch (e) {}
    }
    return true;
  },
  // is the call on hold? (the pause button, or the multiplayer pause menu)
  held(n) { return !!n.callPaused || (Mp.active && Pause.open); },

  // runs every update, on every screen, so the other sounds always come back
  tick(game) {
    const n = game.n, sp = game.sp.phone;
    const talking = game.screen === "night" && !!n && n.phone === "talking" && !n.jumpscare && !n.frozen;
    const held = talking && this.held(n);
    sp.boost = talking ? this.volume / 100 : 1;
    sp.apply();
    if (held) sp.pause(); else sp.resume();
    Sound.duck(sp, talking && !held ? this.QUIET : 1);
    Mp.duckVoice(talking && !held ? this.QUIET : 1);
    Pause.hint(game.screen === "night" && game.level === 1 && !!n && !n.readGuide);   // "Read me for help!"
  },
  draw(ctx, game) {
    const n = game.n;
    if (n.phone !== "talking") return;
    const [p, d, u] = this.buttons(game.phoneBox());
    ctx.save();
    ctx.font = 'bold 10px "Sans Serif"'; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const [b, label] of [[p, n.callPaused ? "\u25B6" : "II"], [d, "-"], [u, "+"]]) {
      ctx.fillStyle = "rgba(28,28,32,0.92)"; ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 1; ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = "#fff"; ctx.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 0.5);
    }
    ctx.fillText(this.volume + "%", (d.x + d.w + u.x) / 2, d.y + d.h / 2 + 0.5);
    ctx.restore();
  },
};
try { CallUI.volume = Number(localStorage.getItem("frae-callvol")) || 100; } catch (e) {}

const Camp = {
  AFTER: 30,         // seconds without a camera before reality breaks

  update(n) {
    if (n.camsUp || n.powerOut) {                 // looking at a camera fixes everything
      if (n.camp) n.maskArmed = n.monitorArmed = false;   // the bars move back: don't trigger one by accident
      n.camp = false; n.campT = 0;
      return;
    }
    n.campT = (n.campT || 0) + TICK;
    n.camp = n.campT >= this.AFTER;
  },
  // glitch strips and slow color inverting, drawn over the finished office
  draw(ctx, n) {
    if (!n.camp || n.stare || n.jumpscare) return;
    const c = ctx.canvas, k = c.width / 480;
    const over = n.campT - this.AFTER;
    const strength = Math.min(1, 0.3 + over / 15);      // gets worse the longer you wait
    for (let i = 0; i < 7; i++) {
      if (Math.random() > strength) continue;
      const y = Math.random() * 340, h = 4 + Math.random() * 18, dx = (Math.random() - 0.5) * 60 * strength;
      ctx.drawImage(c, 0, y * k, c.width, h * k, dx, y, 480, h);
    }
    // inverted for 3 seconds out of every 8 (slow on purpose, fast flashing can hurt)
    if (over % 8 > 5) {
      ctx.save(); ctx.globalCompositeOperation = "difference"; ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 480, 360); ctx.restore();
    }
  },
};
