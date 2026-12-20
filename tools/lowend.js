/* ============================================================================
   lowend.js  (shared by Tape 1 and Tape 2)
   Injected FIRST into each game page by tools/install_mp.py, so it can watch the whole load.

   Why the games crash on weak PCs: decoded pictures take about 330 MB (Tape 1) and
   130 MB (Tape 2), Tape 2 also renders 3D models and hundreds of animation frames
   while loading, and every picture is drawn once at load so the graphics card gets
   them all at the same time. A PC with 4 GB of RAM runs out of memory and the tab dies.

   LIGHT MODE has two levels:
     level 1 = LIGHT   smaller 3D pictures, fewer animation frames, no warm-up,
                       pictures decoded when first used, half size black copies,
                       30 frames per second, 4 loading workers instead of 8
     level 2 = MINIMAL everything in light mode + no 3D models and no three.js at all
                       (the 2D drawings are used), the lightest the game can be

   How it turns on (auto):
     - the player sets it:   add  ?lite=1  (light)  ?lite=2  (minimal)  ?lite=0  (off)  to the address
                             (it is remembered; ?lite=auto goes back to automatic)
     - weak hardware:        4 GB of RAM or less (Chrome / Edge), or 2 CPU cores or fewer  -> light
     - CRASH RECOVERY:       if the last load died (the tab crashed), the next load is light,
                             and if it dies again, minimal
     - memory watchdog:      if memory use gets above 80 percent, caches are freed and the
                             next load is one level lighter
   ========================================================================== */

const LowEnd = (() => {
  const KEY = "frae-lowend";        // "auto" | "1" | "2" | "0"   (the player's choice)
  const AUTO = "frae-lowend-auto";  // "1" | "2"  (what the game decided by itself)
  const BOOT = "frae-booting";      // set while the page is alive
  const L = localStorage;

  // ?lite=...  in the address is the easy way to change it (no settings screen needed)
  try {
    const q = new URLSearchParams(location.search).get("lite");
    if (q !== null && ["0", "1", "2", "auto"].includes(q)) { L.setItem(KEY, q); if (q === "auto" || q === "0") L.removeItem(AUTO); }
  } catch (e) {}
  const choice = () => L.getItem(KEY) || "auto";

  // ---- crash recovery ------------------------------------------------------
  // "beforeunload" does not fire when a tab crashes, so if the flag is still there
  // on the next start, the last run died. One level lighter every time.
  const crashed = L.getItem(BOOT) === "1";
  if (crashed && choice() === "auto") L.setItem(AUTO, L.getItem(AUTO) === "1" || L.getItem(AUTO) === "2" ? "2" : "1");
  L.setItem(BOOT, "1");
  addEventListener("beforeunload", () => L.removeItem(BOOT));
  addEventListener("pagehide", () => L.removeItem(BOOT));

  const weakHardware = () =>
    (navigator.deviceMemory && navigator.deviceMemory <= 4) ||
    (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);

  // 0 = full, 1 = light, 2 = minimal (worked out once, so it cannot change in the middle of a load)
  const level = (() => {
    const c = choice();
    if (c === "0") return 0;
    if (c === "1" || c === "2") return Number(c);
    const a = Number(L.getItem(AUTO) || 0);
    return Math.max(a, weakHardware() ? 1 : 0);
  })();

  const pressure = [];              // callbacks that free memory
  let lastDraw = 0;

  const api = {
    crashed, level,
    get on() { return level > 0; },                       // the one flag the game code checks
    get skip3D() { return level >= 2; },                  // no three.js, no models: the 2D drawings
    get lazyDecode() { return level > 0; },               // decode pictures when first drawn
    get skipWarmup() { return level > 0; },               // do not draw every picture at load
    get maxFps() { return level > 0 ? 30 : 60; },
    get canvasWidth() { return level > 0 ? 640 : 960; },  // for the page shell: cap for the canvas (device pixels)

    // Scale a pixel size: LowEnd.px(520) -> 520 normally, about 300 in light mode.
    px(n, low = 0.58) { return level > 0 ? Math.max(8, Math.round(n * low)) : n; },
    // Fewer animation frames: LowEnd.frames(30) -> 30 normally, about 8 in light mode.
    frames(n, low = 0.27) { return level > 0 ? Math.max(2, Math.round(n * low)) : n; },

    // The game registers what to free: LowEnd.onPressure(() => { cache.clear(); })
    onPressure(fn) { pressure.push(fn); },
    free() { pressure.forEach((f) => { try { f(); } catch (e) {} }); },
  };

  // ---- memory watchdog ---------------------------------------------------
  // performance.memory exists in Chromium browsers (Chrome, Edge, Opera).
  setInterval(() => {
    const m = performance.memory; if (!m) return;
    if (m.usedJSHeapSize > m.jsHeapSizeLimit * 0.8) {
      api.free();
      if (choice() === "auto") L.setItem(AUTO, String(Math.min(2, Math.max(level, Number(L.getItem(AUTO) || 0)) + 1)));
      toast("Low memory: freed some space. The next start will use a lighter mode.");
    }
  }, 4000);

  // ---- automatic frame cap -------------------------------------------------
  // Wraps requestAnimationFrame so the whole game draws at most 30 times a second
  // in light mode. No game code has to change. Game logic (30 Hz) is not affected.
  const realRaf = window.requestAnimationFrame.bind(window);
  const capped = (cb) => realRaf((t) => {
    if (level > 0 && t - lastDraw < 1000 / 30 - 2) return capped(cb);   // too soon: wait for the next screen refresh
    lastDraw = t; cb(t);
  });
  window.requestAnimationFrame = capped;

  // ---- a small note ------------------------------------------------------------
  function toast(text) {
    if (toast.busy) return; toast.busy = true;
    const d = document.createElement("div");
    d.textContent = text;
    d.style.cssText = "position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:99;background:#ffd23f;color:#0a0618;" +
      "font:800 13px system-ui;border:4px solid #0a0618;border-radius:14px;box-shadow:0 5px 0 #0a0618;padding:8px 14px;max-width:86vw;text-align:center";
    (document.body || document.documentElement).appendChild(d);
    setTimeout(() => { d.remove(); toast.busy = false; }, 6000);
  }
  if (crashed) addEventListener("DOMContentLoaded", () =>
    toast("The game closed last time, so LIGHT MODE is on now. Add ?lite=0 to the address to turn it off."));

  return api;
})();
