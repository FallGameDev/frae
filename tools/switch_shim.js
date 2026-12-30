/* Extra fill-ins for the Switch browser (old WebKit). Loaded before the game. */
window.SWITCH = true;
try { localStorage.setItem('frae-lowend', '2'); } catch (e) {}   // lightest mode: no 3D, lazy pictures
(function () {
  [Element.prototype, DocumentFragment.prototype].forEach(function (p) {
    if (!p.append) p.append = function () { for (var i = 0; i < arguments.length; i++) { var a = arguments[i]; this.appendChild(a.nodeType ? a : document.createTextNode(a)); } };
    if (!p.prepend) p.prepend = function (a) { this.insertBefore(a.nodeType ? a : document.createTextNode(a), this.firstChild); };
  });
  var AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    window.AudioContext = AC;
    var decode = AC.prototype.decodeAudioData;                  // old version only takes callbacks
    AC.prototype.decodeAudioData = function (data) { var c = this; return new Promise(function (ok, no) { decode.call(c, data, ok, no); }); };
    if (!AC.prototype.resume) AC.prototype.resume = AC.prototype.suspend = function () { return Promise.resolve(); };
  }
  if (window.PointerEvent) return;                              // make pointer events from touch + mouse
  var lastTouch = 0;
  function send(type, at, target) {
    var e = document.createEvent('MouseEvents');
    e.initMouseEvent(type, true, true, window, 0, at.screenX, at.screenY, at.clientX, at.clientY, false, false, false, false, 0, null);
    e.pointerId = 1; target.dispatchEvent(e);
  }
  [['touchstart', 'pointerdown'], ['touchmove', 'pointermove'], ['touchend', 'pointerup'], ['mousedown', 'pointerdown'], ['mousemove', 'pointermove'], ['mouseup', 'pointerup']].forEach(function (pair) {
    document.addEventListener(pair[0], function (e) {
      if (e.changedTouches) { lastTouch = Date.now(); send(pair[1], e.changedTouches[0], e.target); }
      else if (Date.now() - lastTouch > 800) send(pair[1], e, e.target);   // skip the fake mouse event after a touch
    }, true);
  });
})();
