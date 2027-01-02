(function () {
  var T = {
    zh: ['你已离线', 'HearthCade 需要联网才能加载游戏。恢复网络后此页面会自动刷新。', '重试'],
    'zh-TW': ['你已離線', 'HearthCade 需要連網才能載入遊戲。恢復網路後此頁面會自動重新整理。', '重試'],
    ja: ['オフラインです', 'HearthCade でゲームを読み込むにはインターネット接続が必要です。接続が戻るとこのページは自動で再読み込みされます。', '再試行'],
    ko: ['오프라인 상태입니다', 'HearthCade에서 게임을 불러오려면 인터넷 연결이 필요합니다. 연결되면 이 페이지가 자동으로 새로 고쳐집니다.', '다시 시도'],
    es: ['Sin conexión', 'HearthCade necesita conexión para cargar los juegos. Esta página se recargará sola cuando vuelvas a estar en línea.', 'Reintentar']
  };
  try {
    var l = localStorage.getItem('gcp.lang') || navigator.language || 'en';
    var k = /^zh-(TW|HK|MO)|^zh-Hant/i.test(l) ? 'zh-TW' : l.slice(0, 2).toLowerCase();
    var s = T[k] || T[l];
    if (s) {
      document.documentElement.lang = k;
      document.getElementById('h').textContent = s[0];
      document.getElementById('p').textContent = s[1];
      document.getElementById('b').textContent = s[2];
    }
  } catch (e) {}
  var btn = document.getElementById('b');
  if (btn) btn.addEventListener('click', function () { location.reload(); });
  addEventListener('online', function () { location.reload(); });
})();
