// HearthCade engine adapter, the shared part (generic-webgl): starts an engine export that never calls GCP.ready().
// The game Worker loads it right after gcp.js when the build's manifest says so (engine.autoAdapt, src/projects.ts), and
// then the adapter for the engine, if there is one (/sdk/adapters/<engine>.js), which only adds the engine's own hooks.
//
//   - GCP.progress(): from the engine's own progress where its adapter has it, otherwise from the files the page loads
//     (bytes of finished requests over the sizes announced so far), never going back;
//   - GCP.ready(): once the page has drawn frames (WebGL or 2D draw calls in DRAWN_FRAMES animation frames) and the
//     engine's own start, where its adapter waits for one, is over. A canvas drawn from a worker cannot be seen, so then
//     the page counts as up once it has loaded and no request has been open for IDLE_MS (NO_CANVAS_MS for a page with
//     no canvas at all);
//   - GCP.fatal(): when the engine's start fails, or an error typical of a failed WebAssembly start reaches the page
//     before it is ready;
//   - GCP.test.onCapture(): the page's largest canvas, unless the game registers its own hook.
// A game that calls GCP.ready() itself wins: everything here stops at the first GCP.ready(), whoever calls it. Nothing
// here throws, and it never changes what the engine sees.
(function () {
  'use strict';
  var G = window.GCP, S = window.__GCP;
  if (!G || !S || window.__GCP_ADAPT) return;
  var DRAWN_FRAMES = 3, IDLE_MS = 1500, NO_CANVAS_MS = 8000, PROGRESS_MS = 250;
  var A = window.__GCP_ADAPT = { engine: 'generic', waits: 0, done: false, own: false, draws: 0, offscreen: false };
  var restore = [];
  // A wrapper is taken off again only while it is still the one in place: when the engine or a library wrapped the
  // same function after this (its own fetch hook, a WebGL debugger), putting the original back would throw theirs away.
  // Left in the chain, the wrappers here pass straight through once the adapter is done.
  function patch(obj, key, wrap) {
    try { var orig = obj && obj[key]; if (typeof orig !== 'function') return; var mine = wrap(orig); obj[key] = mine; restore.push(function () { if (obj[key] === mine) obj[key] = orig; }); } catch (e) { /* left as it is */ }
  }
  var ready = G.ready;
  function finish() { if (A.done) return; A.done = true; for (var i = 0; i < restore.length; i++) try { restore[i](); } catch (e) { /* gone */ } restore = []; }
  // the game's own GCP.ready() ends the adapter too
  try { G.ready = function () { finish(); return ready.apply(G, arguments); }; } catch (e) { /* frozen */ }
  A.ready = function (why) { if (A.done || S.ready) { finish(); return; } finish(); try { ready.call(G, { adapter: A.engine, why: why || 'frames' }); } catch (e) { /* the SDK reports it */ } };
  A.fatal = function (err) { if (A.done || S.ready || S.fatal) return; finish(); try { G.fatal(err); } catch (e) { /* the SDK reports it */ } };

  // ---- progress
  var shown = 0, lastSent = 0, timer = 0;
  A.progress = function (f, own) {
    if (A.done || S.ready) return;
    if (own) A.own = true; else if (A.own) return;
    f = Math.max(0, Math.min(0.99, +f || 0));
    if (f <= shown) return;
    shown = f;
    var now = performance.now();
    if (now - lastSent >= PROGRESS_MS) { lastSent = now; try { G.progress(shown); } catch (e) { /* the SDK reports it */ } }
    else if (!timer) timer = setTimeout(function () { timer = 0; lastSent = performance.now(); if (!A.done) try { G.progress(shown); } catch (e) { /* the SDK reports it */ } }, PROGRESS_MS);
  };
  // XMLHttpRequest says when a body has arrived and how big it was: those bytes are the measure, held back while other
  // requests are still open (a small file that ends first is not most of the download). fetch() only says when the
  // headers are in (reading the body would need a second copy), so a fetch counts as a step towards an estimate that
  // grows with each one and never passes 0.8: a first small file does not fill the bar while the big one still loads.
  var expected = 0, received = 0, open = 0, xOpen = 0, xDone = 0, fetched = 0, lastBusy = performance.now();
  function started(xhr) { open++; if (xhr) xOpen++; lastBusy = performance.now(); }
  function ended(size, xhr) {
    open = Math.max(0, open - 1); lastBusy = performance.now();
    if (xhr) { xOpen = Math.max(0, xOpen - 1); xDone++; received += size; } else fetched++;
    var bytes = expected > 0 ? Math.min(1, received / expected) * (xDone / (xDone + xOpen)) : 0;
    var steps = fetched ? 0.8 * (1 - 1 / (1 + fetched / 3)) : 0;
    A.progress(Math.max(bytes, steps));
  }
  patch(window, 'fetch', function (F) {
    return function () {
      var p = F.apply(this, arguments);
      if (A.done || !p || typeof p.then !== 'function') return p;
      started(false);
      p.then(function () { ended(0, false); }, function () { ended(0, false); });
      return p;
    };
  });
  try {
    var XP = XMLHttpRequest.prototype;
    patch(XP, 'send', function (send) {
      return function () {
        var x = this, n = 0;
        if (!A.done) {
          started(true);
          try {
            x.addEventListener('progress', function (e) { if (e.lengthComputable && !n) { n = e.total; expected += n; } });
            x.addEventListener('loadend', function () { ended(n, true); });
          } catch (e) { /* not counted */ }
        }
        return send.apply(this, arguments);
      };
    });
  } catch (e) { /* no XMLHttpRequest */ }

  // ---- frames: draw calls between animation frames
  var drew = false, frames = 0;
  function counted(orig) { return function () { drew = true; return orig.apply(this, arguments); }; }
  ['WebGLRenderingContext', 'WebGL2RenderingContext'].forEach(function (n) {
    var C = window[n]; if (!C) return;
    ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements'].forEach(function (k) { patch(C.prototype, k, counted); });
  });
  if (window.CanvasRenderingContext2D) ['drawImage', 'fillRect', 'fill', 'fillText', 'putImageData'].forEach(function (k) { patch(CanvasRenderingContext2D.prototype, k, counted); });
  try {
    var HC = HTMLCanvasElement.prototype;
    patch(HC, 'transferControlToOffscreen', function (t) { return function () { A.offscreen = true; return t.apply(this, arguments); }; });
  } catch (e) { /* no canvas */ }
  var loaded = document.readyState === 'complete';
  window.addEventListener('load', function () { loaded = true; });
  var raf = window.requestAnimationFrame;
  function tick() {
    if (A.done || S.ready) { finish(); return; }
    if (drew) { frames++; A.draws++; } else frames = 0;
    drew = false;
    if (!A.waits && frames >= DRAWN_FRAMES) { A.ready('frames'); return; }
    // drawn where the page cannot see it (a worker), or by something the counters miss: up once the page is quiet
    if (!A.waits && loaded && open === 0 && (A.offscreen || A.draws === 0 && hasCanvas()) && performance.now() - lastBusy > IDLE_MS && !S.fatal) { A.ready('idle'); return; }
    // no canvas at all (a WebAssembly app that builds its page from elements): up once it has been quiet for a good while
    if (!A.waits && loaded && open === 0 && A.draws === 0 && performance.now() - lastBusy > NO_CANVAS_MS && !S.fatal) { A.ready('idle'); return; }
    if (raf) raf.call(window, tick); else setTimeout(tick, 16);
  }
  function hasCanvas() { try { return !!document.querySelector('canvas'); } catch (e) { return false; } }
  if (raf) raf.call(window, tick); else setTimeout(tick, 16);

  // ---- an engine's start: its adapter calls A.wait(promise); ready waits for it, a failure is the game's fatal
  A.wait = function (p) {
    if (!p || typeof p.then !== 'function') return p;
    A.waits++;
    p.then(function () { A.waits = Math.max(0, A.waits - 1); }, function (e) { A.waits = Math.max(0, A.waits - 1); A.fatal(e && (e.stack || e.message) || e || 'The engine failed to start.'); });
    return p;
  };

  // ---- errors of a failed WebAssembly start
  var FAILED = /\b(abort(ed)?\(|RuntimeError|CompileError|LinkError|out of memory|unreachable executed|failed to (load|compile|instantiate)|WebAssembly\.instantiate)/i;
  function onError(msg) { if (!A.done && !S.ready && FAILED.test(String(msg || ''))) A.fatal(String(msg).slice(0, 1000)); }
  window.addEventListener('error', function (e) { onError(e && (e.error && (e.error.stack || e.error.message) || e.message)); });
  window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; onError(r && (r.stack || r.message) || r); });

  // ---- the frame for Capture feedback: the largest canvas on the page, unless the game hands over its own
  try {
    if (G.test && typeof G.test.onCapture === 'function' && !S.capture) {
      G.test.onCapture(function () {
        var best = null, area = 0, list = document.querySelectorAll('canvas');
        for (var i = 0; i < list.length; i++) { var r = list[i].getBoundingClientRect(), a = r.width * r.height; if (a > area) { area = a; best = list[i]; } }
        return best;
      });
    }
  } catch (e) { /* no capture */ }

  // ---- for the engine adapters: run fn on a global once a script that defines it has run
  A.when = function (test, fn) {
    var hit = false;
    function look() { if (hit) return; try { if (test()) { hit = true; fn(); } } catch (e) { /* not yet */ } }
    look();
    if (hit) return;
    // a script's load event fires right after it ran, before the next script of the page: caught on the way down
    document.addEventListener('load', function (e) { if (e.target && e.target.tagName === 'SCRIPT') look(); }, true);
    document.addEventListener('DOMContentLoaded', look);
    // and a global made later, with no script loading (PlayCanvas's app after its config.json, Cocos 3's director from
    // its SystemJS modules, Construct's runtime interface): looked for a few times a second until the game is up
    var polls = 0, poll = setInterval(function () { look(); if (hit || A.done || ++polls > 600) clearInterval(poll); }, 100);
  };
})();
