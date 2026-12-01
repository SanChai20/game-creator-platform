// HearthCade engine adapter: Construct 3. Needs generic-webgl.js first. Construct draws from a worker in worker mode,
// where generic-webgl.js counts the page as up once it is quiet; here the runtime's own loading progress is used when
// the page can see it (the DOM-side runtime interface), and its start is waited for.
(function () {
  var A = window.__GCP_ADAPT; if (!A) return;
  A.engine = 'construct';
  // the instance, not the class: Construct defines RuntimeInterface first and makes c3_runtimeInterface from it later
  A.when(function () { return window.c3_runtimeInterface; }, function () {
    var ri = window.c3_runtimeInterface;
    try { if (ri && typeof ri.addEventListener === 'function') ri.addEventListener('loadingprogress', function (e) { A.progress(e && e.progress, true); }); } catch (e) { /* generic progress */ }
  });
})();
