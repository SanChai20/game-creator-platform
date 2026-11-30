// HearthCade engine adapter: PlayCanvas (published build). Needs generic-webgl.js first. Progress comes from the
// application's preload, and ready waits for its start event.
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'playcanvas';
  var release = null;
  A.wait(new Promise(function (ok) { release = ok; setTimeout(ok, 60000); }));
  // a build that keeps the engine out of the page's globals: the frames alone decide, a moment after the page loaded
  window.addEventListener('load', function () { setTimeout(function () { if (!window.pc) release(); }, 3000); });
  A.when(function () { var pc = window.pc; return pc && (pc.app || (pc.Application && pc.Application.getApplication && pc.Application.getApplication())); }, function () {
    var pc = window.pc, app = pc.app || pc.Application.getApplication();
    try {
      if (app._time > 0 || app.frame > 0) { release(); return; }
      app.on('preload:progress', function (v) { A.progress(v, true); });
      app.once('start', function () { release(); });
    } catch (e) { release(); }
  });
})();
