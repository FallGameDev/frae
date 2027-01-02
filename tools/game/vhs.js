/* =====================================================================
   vhs.js: after a death, a blue VHS screen says STOP, then it plays a
   guide (slides) on how to survive whoever got you. Used by both tapes.

     const g = new VhsGuide("Withered Endo", slides);
     each update:  if (g.step(this.clicks, this.keys)) ...finished
     each frame:   g.draw(ctx)

   A slide: { title, text: ["paragraph", ...], tip: "optional line" }
   Controls: click / SPACE / ENTER / RIGHT = next, LEFT = back,
             DOWN or the SKIP button = skip the rest.
   Font: "VCR OSD Mono" (assets/fonts/VCR_OSD_MONO.ttf, from Aidan).
   ===================================================================== */
"use strict";

const VHS_FONT = '"VCR OSD Mono", "Share Tech Mono", monospace';
const VHS_BLUE = ["#1846e0", "#0d2fb8"];        // top and bottom of the blue screen
const VHS_CYAN = "#7ff6ff";
const VHS_STOP_TIME = 2.2;                      // seconds the STOP card stays (a click skips it)
// footer buttons: [left, top, width, height]
const VHS_BUTTONS = { back: [14, 324, 92, 24], next: [194, 324, 92, 24], skip: [374, 324, 92, 24] };

class VhsGuide {
  constructor(name, slides) {
    this.name = name;                 // who got you (shown on the STOP card)
    this.slides = slides;
    this.phase = "stop";              // "stop" card, then "play" (the slides)
    this.t = 0;                       // seconds since it started (the tape counter)
    this.pageT = 0;                   // seconds on this page
    this.page = 0;
    this.done = false;
  }

  // One update. Returns true when the guide is finished.
  step(clicks, keys) {
    const dt = typeof TICK === "number" ? TICK : 1 / 30;
    this.t += dt;
    this.pageT += dt;
    if (this.phase === "stop") {
      if (this.t > VHS_STOP_TIME || (this.t > 0.4 && (clicks.length || keys.length))) { this.phase = "play"; this.pageT = 0; }
      return false;
    }
    if (this.pageT < 0.2) return false;          // (so one click doesn't flip two pages)
    for (const c of clicks) {
      const b = this.buttonAt(c.x, c.y);
      if (b === "back") this.turn(-1);
      else if (b === "skip") this.done = true;
      else this.turn(1);
      break;
    }
    for (const k of keys) {
      if (k === "left") this.turn(-1);
      else if (k === "down") this.done = true;
      else if (k === "enter" || k === "space" || k === "right") this.turn(1);
      break;
    }
    return this.done;
  }
  turn(d) {
    const p = this.page + d;
    if (p < 0) return;
    if (p >= this.slides.length) { this.done = true; return; }
    this.page = p;
    this.pageT = 0;
  }
  buttonAt(x, y) {
    for (const [k, [bx, by, bw, bh]] of Object.entries(VHS_BUTTONS))
      if (x >= bx && x <= bx + bw && y >= by && y <= by + bh) return k;
    return null;
  }

  /* ---------------- drawing ---------------- */
  draw(ctx) {
    ctx.save();
    // the blue screen
    const g = ctx.createLinearGradient(0, 0, 0, 360);
    g.addColorStop(0, VHS_BLUE[0]); g.addColorStop(1, VHS_BLUE[1]);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 480, 360);
    // the picture wobbles a pixel now and then (old tape)
    const wob = Math.sin(this.t * 37) > 0.97 ? 1 : 0;
    ctx.translate(wob, 0);
    if (this.phase === "stop") this.drawStop(ctx);
    else this.drawSlide(ctx);
    ctx.restore();
    vhsLines(ctx, this.t);
  }

  drawStop(ctx) {
    const blink = Math.floor(this.t * 2) % 2 === 0;
    vhsText(ctx, "STOP", 30, 52, 30);
    if (blink) { ctx.fillStyle = "#fff"; ctx.fillRect(122, 30, 20, 20); }     // the square stop sign
    vhsText(ctx, vhsCounter(this.t), 450, 52, 18, { align: "right" });
    if (this.t > 0.5) {
      vhsText(ctx, "CAUGHT BY", 240, 170, 16, { align: "center", color: VHS_CYAN });
      vhsText(ctx, String(this.name).toUpperCase(), 240, 200, 24, { align: "center" });
    }
    if (this.t > 1.2) vhsText(ctx, "PRESS PLAY FOR THE GUIDE", 240, 300, 12, { align: "center", color: VHS_CYAN });
  }

  drawSlide(ctx) {
    const s = this.slides[this.page];
    // top: PLAY (a blinking triangle) and the page
    if (Math.floor(this.t * 2) % 2 === 0) vhsTriangle(ctx, 30, 33, 18, 1);
    vhsText(ctx, "PLAY", 56, 50, 22);
    vhsText(ctx, "GUIDE " + (this.page + 1) + "/" + this.slides.length, 450, 50, 16, { align: "right" });
    vhsText(ctx, String(this.name).toUpperCase(), 450, 68, 11, { align: "right", color: VHS_CYAN });
    // the slide
    vhsText(ctx, String(s.title).toUpperCase(), 30, 104, 20, { color: VHS_CYAN });
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.fillRect(30, 112, 420, 2);
    // the picture on the right: who got you on page 1, then a diagram for each page
    if (this.art) this.art(ctx, 325, 126, 125);
    else if (this.page === 0) vhsPortrait(ctx, 325, 126, 125);
    else vhsDiagram(ctx, s, 325, 126, 125);
    // shrink the words until they fit beside the picture
    let size = 13;
    const tall = () => { ctx.font = size + "px " + VHS_FONT;
      return [...(s.text || []), s.tip ? "TIP: " + s.tip : ""].reduce((h, p) => h + (p ? vhsWrap(ctx, p, 282).length * (size + 4) + 7 : 0), 0); };
    while (size > 8 && tall() > 172) size--;
    let y = 132;
    // the words appear quickly, like a typed caption
    let budget = Math.floor(this.pageT * 260);
    ctx.font = size + "px " + VHS_FONT;
    for (const para of s.text || []) {
      for (const line of vhsWrap(ctx, para, 282)) {
        if (budget <= 0) break;
        y += size + 4;
        vhsText(ctx, line.slice(0, budget), 30, y - 4, size);
        budget -= line.length;
      }
      y += 7;
    }
    if (s.tip && budget > 0) {
      ctx.font = size + "px " + VHS_FONT;
      for (const line of vhsWrap(ctx, "TIP: " + s.tip, 282)) { y += size + 4; vhsText(ctx, line, 30, y - 4, size, { color: VHS_CYAN }); }
    }
    // bottom: the tape counter and the buttons
    vhsText(ctx, "SP " + vhsCounter(this.t), 450, 312, 11, { align: "right", color: "rgba(255,255,255,0.7)" });
    const last = this.page === this.slides.length - 1;
    this.button(ctx, "back", "BACK", this.page > 0);
    this.button(ctx, "next", last ? "EJECT" : "NEXT", true);
    this.button(ctx, "skip", "SKIP", !last);
  }
  button(ctx, id, label, on) {
    const [x, y, w, h] = VHS_BUTTONS[id];
    ctx.globalAlpha = on ? 1 : 0.3;
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    // a little VCR symbol on each
    if (id === "back") vhsTriangle(ctx, x + 8, y + 6, 12, -1);
    if (id === "next") vhsTriangle(ctx, x + 8, y + 6, 12, 1);
    if (id === "skip") { vhsTriangle(ctx, x + 6, y + 6, 12, 1); vhsTriangle(ctx, x + 13, y + 6, 12, 1); }
    vhsText(ctx, label, x + w / 2 + 9, y + 17, 13, { align: "center" });
    ctx.globalAlpha = 1;
  }
}

// Page 1: a picture of whoever caught you (Tape 2 draws its character, Tape 1 the custom night face)
function vhsPortrait(ctx, x, y, w) {
  const game = Pause.game, who = game && game.killer;
  if (!who) return;
  ctx.save();
  ctx.fillStyle = "#000"; ctx.fillRect(x, y, w, w);
  ctx.beginPath(); ctx.rect(x, y, w, w); ctx.clip();
  if (typeof CAST !== "undefined") drawActor(ctx, who, [x + 5, y + 5, x + w - 5, y + w - 5], { mode: "body", still: true });
  else if (who === "Golden") draw(ctx, pic("Golden", "YellowBear"), x + w / 2, y + w / 2 + 8, { size: 35 });
  else game.drawFace(ctx, who.toLowerCase(), x + w / 2, y + w / 2, w - 8);
  ctx.restore();
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 3; ctx.strokeRect(x, y, w, w);
}

// Every other page: your office from above with the danger spot flashing, plus the thing to use
function vhsDiagram(ctx, s, x, y, w) {
  const head = s.title.toLowerCase(), all = (head + " " + (s.text || []).join(" ")).toLowerCase();
  const has = re => re.test(head);
  const label = (t, ly) => vhsText(ctx, t, x + w / 2, ly, 11, { align: "center", color: VHS_CYAN });
  ctx.save();
  ctx.strokeStyle = "#fff"; ctx.fillStyle = "#fff"; ctx.lineWidth = 3;
  // the office map
  ctx.strokeRect(x + 22, y + 14, w - 44, 66);
  ctx.beginPath(); ctx.arc(x + w / 2, y + 60, 6, 0, 7); ctx.fill();
  label("YOU", y + 77);
  const side = /left/.test(all) ? "left" : /right/.test(all) ? "right" : /hall/.test(all) ? "hall" : null;
  if (side) {
    ctx.fillStyle = Date.now() % 700 < 450 ? "#ffcf3f" : "#ff3b5c";
    if (side === "hall") ctx.fillRect(x + w / 2 - 18, y + 9, 36, 10);
    else ctx.fillRect(side === "left" ? x + 17 : x + w - 27, y + 30, 10, 32);
    label((side === "hall" ? "HALL" : side.toUpperCase() + " SIDE"), y + 8);
  }
  // the tool for this page
  const cx = x + w / 2, cy = y + 112;
  ctx.fillStyle = "#fff"; ctx.beginPath();
  let word;
  if (has(/rewind/)) { word = "6 AM = WIN"; ctx.arc(cx, cy, 22, 0, 7); ctx.moveTo(cx, cy); ctx.lineTo(cx, cy + 16); ctx.moveTo(cx, cy); ctx.lineTo(cx, cy - 12); ctx.stroke(); }
  else if (/mask/.test(head) || /put the mask/.test(all)) { word = "MASK ON"; ctx.ellipse(cx, cy, 24, 22, 0, 0, 7); ctx.stroke(); ctx.beginPath(); ctx.arc(cx - 9, cy - 4, 5, 0, 7); ctx.arc(cx + 9, cy - 4, 5, 0, 7); ctx.fill(); }
  else if (has(/wind|late|music/)) { word = "WIND IT UP"; ctx.strokeRect(cx - 20, cy - 12, 40, 30); ctx.moveTo(cx + 20, cy); ctx.lineTo(cx + 34, cy); ctx.arc(cx + 34, cy - 7, 7, 1.6, 6); ctx.stroke(); }
  else if (has(/battery|power/)) { word = "SAVE POWER"; ctx.strokeRect(cx - 24, cy - 12, 46, 24); ctx.fillRect(cx + 22, cy - 5, 5, 10); ctx.fillRect(cx - 20, cy - 8, 12, 16); }
  else if (has(/stare/)) { word = "TAP IN RHYTHM"; ctx.arc(cx, cy, 22, 0, 7); ctx.stroke(); ctx.beginPath(); ctx.arc(cx, cy, 13, 0, 7); ctx.fill(); }
  else if (has(/listen/)) { word = "LISTEN"; for (const r of [7, 15, 23]) { ctx.beginPath(); ctx.arc(cx - 12, cy, r, -0.9, 0.9); ctx.stroke(); } }
  else if (has(/door/) || /door button/.test(all)) { word = "LIGHT, THEN DOOR"; ctx.strokeRect(cx - 14, cy - 22, 28, 44); ctx.arc(cx + 6, cy, 3, 0, 7); ctx.fill(); }
  else if (/flash|light/.test(all)) { word = "USE THE LIGHT"; ctx.fillRect(cx - 28, cy - 7, 24, 14); ctx.moveTo(cx - 4, cy - 12); ctx.lineTo(cx + 30, cy - 22); ctx.lineTo(cx + 30, cy + 22); ctx.lineTo(cx - 4, cy + 12); ctx.globalAlpha = 0.6; ctx.fill(); }
  else { word = "CHECK CAMERAS"; ctx.strokeRect(cx - 28, cy - 18, 56, 36); ctx.arc(cx, cy, 7, 0, 7); ctx.fill(); }
  ctx.globalAlpha = 1;
  label(word, y + 150);
  ctx.restore();
}

// White VCR text with the slight red / cyan edges of an old TV
function vhsText(ctx, s, x, y, size, o = {}) {
  ctx.font = size + "px " + VHS_FONT;
  ctx.textAlign = o.align || "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "rgba(255,40,80,0.45)"; ctx.fillText(s, x - 1, y);
  ctx.fillStyle = "rgba(60,255,255,0.45)"; ctx.fillText(s, x + 1, y);
  ctx.fillStyle = o.color || "#fff"; ctx.fillText(s, x, y);
}
// A play triangle (dir 1) or a back one (-1), size tall, top-left at (x, y)
function vhsTriangle(ctx, x, y, size, dir) {
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  if (dir > 0) { ctx.moveTo(x, y); ctx.lineTo(x + size * 0.8, y + size / 2); ctx.lineTo(x, y + size); }
  else { ctx.moveTo(x + size * 0.8, y); ctx.lineTo(x, y + size / 2); ctx.lineTo(x + size * 0.8, y + size); }
  ctx.fill();
}
// 0:00:00 like a VCR counter
function vhsCounter(t) {
  const s = Math.floor(t);
  return Math.floor(s / 3600) + ":" + String(Math.floor(s / 60) % 60).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}
// Breaks a paragraph into lines that fit `w`
function vhsWrap(ctx, text, w) {
  const out = [];
  let line = "";
  for (const word of String(text).split(" ")) {
    const test = line ? line + " " + word : word;
    if (ctx.measureText(test).width > w && line) { out.push(line); line = word; }
    else line = test;
  }
  if (line) out.push(line);
  return out;
}
// Scan lines (a picture made once) and a soft tracking band rolling down
let vhsScan = null;
function vhsLines(ctx, t) {
  if (!vhsScan) {
    vhsScan = document.createElement("canvas");
    vhsScan.width = 480; vhsScan.height = 360;
    const g = vhsScan.getContext("2d");
    g.fillStyle = "rgba(0,0,30,0.16)";
    for (let y = 0; y < 360; y += 3) g.fillRect(0, y, 480, 1);
  }
  ctx.drawImage(vhsScan, 0, 0);
  const band = (t * 45) % 460 - 50;
  ctx.fillStyle = "rgba(255,255,255,0.05)";
  ctx.fillRect(0, band, 480, 22);
  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.fillRect(0, band + 9, 480, 2);
}

