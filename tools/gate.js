/* Device gate. Runs first on every page. Plain ES5 on purpose, so old browsers can read it.
   Allowed: tablet, PC (Windows 10+, Mac 11+, Linux), open folding phone, Switch 1 + 2. */
(function () {
  var ua = navigator.userAgent, ROOT = '{{ROOT}}';
  var isSwitch = /Nintendo ?Switch/i.test(ua);
  function deviceOk() {
    if (isSwitch) return true;
    if (/CrOS/.test(ua)) return false;                                 // Chrome OS is not supported
    var ios = ua.match(/(?:iPad|iPhone|iPod).*? OS (\d+)_/);
    if (ios && +ios[1] < 11) return false;
    // an open folding phone has a short side of 600px or more, a normal or closed phone does not
    if (/Mobi|iPhone|iPod/.test(ua) && !/iPad/.test(ua)) return Math.min(screen.width, screen.height) >= 600;
    var win = ua.match(/Windows NT (\d+)/);
    if (win) return +win[1] >= 10;
    // Macs always say 10.15, so test for a browser feature from the macOS 11 era instead
    if (/Macintosh/.test(ua)) return 'replaceChildren' in document.documentElement;
    return /iPad|Android|Linux/.test(ua);
  }
  function scriptOk() {
    if (!document.createElement('canvas').getContext) return false;
    if (isSwitch) return true;                                         // Switch gets the converted build
    try { new Function('var a = {}; return async () => a?.b ?? 1;'); return true; } catch (e) { return false; }
  }
  var box = null;
  function show(name) {
    box = document.createElement('div');
    box.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483647;background:#000 url(' + ROOT + 'img/gate/' + name + '.jpg) center/contain no-repeat';
    document.documentElement.appendChild(box);
  }
  var blocked = !deviceOk() ? 'sorry-device' : !scriptOk() ? 'sorry-js' : null;
  if (blocked) { if (window.stop) window.stop(); show(blocked); }      // stop() keeps the game from loading
  // unfolding reloads into the game, folding during play covers it
  window.addEventListener('resize', function () {
    if (blocked === 'sorry-device' && deviceOk()) location.reload();
    else if (!blocked && !deviceOk() && !box) show('sorry-device');
    else if (!blocked && deviceOk() && box) { box.parentNode.removeChild(box); box = null; }
  });
  // Switch: swap to the converted copy of this page (keeps ?file=2 and friends)
  if (!blocked && isSwitch && {{SWITCH}} && !/switch\.html/.test(location.pathname))
    location.replace(location.pathname.replace(/[^\/]*$/, 'switch.html') + location.search + location.hash);
})();
