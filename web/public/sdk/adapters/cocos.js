// HearthCade engine adapter: Cocos Creator 2.4 and 3.x. Needs generic-webgl.js first. Ready waits until the first scene
// is running (cc.director's scene launch), on top of the frames generic-webgl.js counts.
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'cocos';
  var release = null;
  A.wait(new Promise(function (ok) { release = ok; setTimeout(ok, 60000); }));
  // a build that keeps the engine out of the page's globals: the frames alone decide, a moment after the page loaded
  window.addEventListener('load', function () { setTimeout(function () { if (!window.cc) release(); }, 3000); });
  A.when(function () { var cc = window.cc; return cc && cc.director && typeof cc.director.once === 'function'; }, function () {
    var cc = window.cc, d = cc.director;
    var evt = (cc.Director && (cc.Director.EVENT_AFTER_SCENE_LAUNCH || cc.Director.EVENT_AFTER_DRAW)) || 'director_after_scene_launch';
    try { if (d.getScene && d.getScene()) { release(); return; } d.once(evt, function () { release(); }); } catch (e) { release(); }
  });
})();
