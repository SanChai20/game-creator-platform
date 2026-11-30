// HearthCade engine adapter: GameMaker (HTML5 and GX.games WASM). Needs generic-webgl.js first. The WASM runner's
// Emscripten Module reports its download progress (setStatus) and its abort; the frames do the rest.
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'gamemaker';
  A.when(function () { return window.Module && typeof window.Module === 'object'; }, function () {
    var M = window.Module, status = M.setStatus, abort = M.onAbort;
    try {
      M.setStatus = function (text) {
        var m = /\((\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\)/.exec(String(text || ''));
        if (m && +m[2] > 0) A.progress(+m[1] / +m[2], true);
        if (typeof status === 'function') return status.apply(this, arguments);
      };
      M.onAbort = function (what) { A.fatal('GameMaker runner aborted: ' + what); if (typeof abort === 'function') return abort.apply(this, arguments); };
    } catch (e) { /* as it is */ }
  });
})();
