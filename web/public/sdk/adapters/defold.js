// HearthCade engine adapter: Defold (dmloader.js). Needs generic-webgl.js first. Progress comes from the loader's
// ProgressUpdater (or ProgressView) and a failed start is the game's GCP.fatal().
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'defold';
  A.when(function () { return window.ProgressUpdater || window.Progress; }, function () {
    var P = window.ProgressUpdater || window.Progress;
    try {
      if (typeof P.addListener === 'function') P.addListener(function (pct) { A.progress((+pct || 0) / 100, true); });
      else if (typeof P.updateProgress === 'function') { var up = P.updateProgress; P.updateProgress = function (pct) { A.progress((+pct || 0) / 100, true); return up.apply(this, arguments); }; }
    } catch (e) { /* generic progress */ }
  });
  A.when(function () { return window.Module && typeof window.Module === 'object'; }, function () {
    var M = window.Module, abort = M.onAbort;
    try { M.onAbort = function (what) { A.fatal('Defold aborted: ' + what); if (typeof abort === 'function') return abort.apply(this, arguments); }; } catch (e) { /* as it is */ }
  });
})();
