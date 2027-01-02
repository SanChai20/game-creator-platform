(function () {
  try {
    var h = location.hostname.toLowerCase();
    var s = h.startsWith('creator.') || h.startsWith('creator-sandbox.')
      ? 'creator'
      : h.startsWith('admin.') || h.startsWith('admin-sandbox.')
        ? 'admin'
        : 'play';
    if (s === 'play' && (h === 'localhost' || h === '127.0.0.1')) {
      var q = new URLSearchParams(location.search).get('site');
      if (q === 'creator' || q === 'admin' || q === 'play') {
        s = q;
        sessionStorage.setItem('gcp.dev.site', q);
      } else {
        var d = sessionStorage.getItem('gcp.dev.site');
        if (d === 'creator' || d === 'admin') s = d;
      }
    }
    var r = document.documentElement;
    var p = location.pathname.replace(/\/+$/, '') || '/';
    r.dataset.site = s;
    var wb = s === 'creator' && (p === '/console/workbench' || p === '/workbench' || p === '/console/bench');
    if (wb) r.dataset.workbench = '1';
    var sk = document.querySelector('meta[name="site-kind"]');
    if (sk) sk.content = s === 'play' ? 'gaming' : 'software';
    var isSbx = /(?:^|\.)(?:(?:creator|admin)-)?sandbox\./.test(h);
    var ls = localStorage.getItem('gcp.theme');
    var t = ls === 'day' || ls === 'night' ? ls : null;
    if (!t) {
      var cn = isSbx ? 'gcp_sbx_theme' : 'gcp_theme';
      var re = new RegExp('(?:^|;\\s*)' + cn + '=([^;]+)', 'g');
      var cm;
      var cv = null;
      while ((cm = re.exec(document.cookie)) !== null) cv = cm[1];
      if (cv === 'day' || cv === 'night') t = cv;
    }
    r.dataset.theme = t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day');
    if (!wb) {
      (s === 'play'
        ? ['/fonts/hubot-sans-latin.woff2', '/fonts/mona-sans-latin.woff2']
        : ['/fonts/mona-sans-latin.woff2']
      ).forEach(function (u) {
        var l = document.createElement('link');
        l.rel = 'preload';
        l.as = 'font';
        l.type = 'font/woff2';
        l.crossOrigin = 'anonymous';
        l.href = u;
        document.head.appendChild(l);
      });
    }
  } catch (e) {
    document.documentElement.dataset.theme = 'day';
  }

  try {
    if (
      matchMedia('(display-mode: standalone)').matches ||
      matchMedia('(display-mode: fullscreen)').matches ||
      navigator.standalone === true
    ) {
      document.documentElement.classList.add('app');
      var v = document.querySelector('meta[name="viewport"]');
      if (v) v.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
      document.addEventListener('gesturestart', function (e) { e.preventDefault(); }, { passive: false });
    }
  } catch (e) {}
})();
