// HearthCade engine adapter: Godot 3 and 4 (the Engine class of index.js). Needs generic-webgl.js first. Progress comes
// from startGame's onProgress, ready waits for the game to start, and a failed start is the game's GCP.fatal().
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'godot';
  // Engine is a top-level const of index.js: a name every later script sees, not a property of window
  var get = function () { try { return typeof Engine === 'function' ? Engine : window.Engine; } catch (e) { return window.Engine; } };   // eslint-disable-line no-undef
  A.when(function () { var E = get(); return E && E.prototype && typeof E.prototype.startGame === 'function' && !E.prototype.startGame.__gcp; }, function () {
    var P = get().prototype, start = P.startGame;
    var wrapped = function (override) {
      // Godot 3.2 and older: startGame(executable, pack); only an options object carries onProgress
      if (arguments.length && (!override || typeof override !== 'object')) return A.wait(start.apply(this, arguments));
      var o = override || {};
      try {
        var own = o.onProgress;
        o.onProgress = function (current, total) { if (total > 0) A.progress(current / total, true); if (typeof own === 'function') return own.apply(this, arguments); };
      } catch (e) { /* progress as it is */ }
      return A.wait(start.call(this, o));
    };
    wrapped.__gcp = true;
    P.startGame = wrapped;
  });
})();
