// Service Worker を登録し、COOP/COEP ヘッダー付きで読み直す
// （GitHub Pages ではヘッダーを設定できないため。エンジンの SharedArrayBuffer に必要）
(function () {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    if (window.crossOriginIsolated) return;
    const reloadOnce = () => {
      if (sessionStorage.getItem('coiReloaded')) return;
      sessionStorage.setItem('coiReloaded', '1');
      location.reload();
    };
    if (navigator.serviceWorker.controller) {
      reloadOnce();
    } else {
      navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
    }
  }).catch((e) => console.error('SW登録失敗', e));
  if (window.crossOriginIsolated) sessionStorage.removeItem('coiReloaded');
})();

// 起動の途中のエラーを覚えておき、見張りの表示に出す
(function () {
  self.__bootErrors = [];
  function add(t) { if (t && self.__bootErrors.length < 5) self.__bootErrors.push(String(t).slice(0, 200)); }
  addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) add('読み込み失敗: ' + (t.src || t.href).replace(location.origin, ''));
    else add((e.message || 'エラー') + (e.filename ? ' (' + e.filename.replace(location.origin, '') + ':' + e.lineno + ')' : ''));
  }, true);
  addEventListener('unhandledrejection', function (e) { add('未処理: ' + (e.reason && e.reason.message || e.reason)); });
})();

// 起動の見張り：15秒たってもアプリ本体が動き出さなければ、記録を残したまま
// キャッシュとService Workerだけを入れ替えて読み直すボタンを出す
(function () {
  setTimeout(function () {
    if (self.__shogiStarted || !document.body) return;
    var box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:12px;right:12px;bottom:24px;z-index:99;background:#3a2d20;color:#f3e7d3;border:1px solid #e07b39;border-radius:12px;padding:14px;font-size:15px;line-height:1.6';
    box.innerHTML = '読み込みが止まっているようです。<br>戦績・問題・設定はそのままで、アプリの部品だけを読み直せます。<br>';
    var b = document.createElement('button');
    b.textContent = '部品を読み直す';
    b.style.cssText = 'margin-top:10px;padding:10px 16px;font-size:15px;border-radius:8px;border:0;background:#e07b39;color:#fff';
    b.onclick = async function () {
      b.disabled = true; b.textContent = '読み直しています…';
      try {
        if ('serviceWorker' in navigator) {
          var regs = await navigator.serviceWorker.getRegistrations();
          for (var r of regs) await r.unregister();
        }
        if (self.caches) {
          for (var k of await caches.keys()) if (k.indexOf('app-') === 0) await caches.delete(k);
        }
      } catch (e) { /* 無視 */ }
      sessionStorage.removeItem('coiReloaded');
      location.reload();
    };
    var info = [];
    try {
      info.push('本体: ' + (self.__shogiLoaded ? '読込済' : '未読込') + ' / SW: ' + (navigator.serviceWorker && navigator.serviceWorker.controller ? 'あり' : 'なし') + ' / 分離: ' + (self.crossOriginIsolated ? 'あり' : 'なし'));
    } catch (e) { /* 無視 */ }
    info = info.concat(self.__bootErrors || []);
    var pre = document.createElement('div');
    pre.style.cssText = 'margin-top:8px;font-size:12px;opacity:.8;word-break:break-all';
    pre.textContent = info.join(' ｜ ');
    box.appendChild(pre);
    box.appendChild(b);
    document.body.appendChild(box);
  }, 15000);
})();
