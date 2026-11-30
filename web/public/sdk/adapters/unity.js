// HearthCade engine adapter: Unity (2020 and later, the loader's createUnityInstance). Needs generic-webgl.js first.
// Progress comes from Unity's own onProgress, ready waits for the instance, a failed start is the game's GCP.fatal(),
// and Unity's banner (config.showBanner) shows its errors as the game's failure and keeps its warnings (among them the
// old "not supported on mobile" notice) off the screen, in the console.
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'unity';
  A.when(function () { return typeof window.createUnityInstance === 'function' && !window.createUnityInstance.__gcp; }, function () {
    var orig = window.createUnityInstance;
    var wrapped = function (canvas, config, onProgress) {
      var cfg = config && typeof config === 'object' ? config : {};
      try {
        var banner = cfg.showBanner;
        cfg.showBanner = function (msg, type) {
          if (type === 'error') { A.fatal(String(msg)); if (typeof banner === 'function') return banner.apply(this, arguments); return; }
          try { console.warn('[Unity] ' + msg); } catch (e) { /* no console */ }
        };
      } catch (e) { /* the banner as it is */ }
      var mine = function (p) { A.progress(p, true); if (typeof onProgress === 'function') return onProgress.apply(this, arguments); };
      var p = orig.call(this, canvas, cfg, mine);
      return A.wait(p);
    };
    wrapped.__gcp = true;
    try { window.createUnityInstance = wrapped; } catch (e) { /* left as it is */ }
  });
})();
