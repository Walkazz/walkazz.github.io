(function () {
  var key = 'ver:' + location.pathname;
  var prev = sessionStorage.getItem(key);
  var busy = false;

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      var r = await fetch(location.pathname + '?_=' + Date.now(), { method: 'HEAD', cache: 'no-store' });
      var t = r.headers.get('etag') || r.headers.get('last-modified');
      if (t && prev && t !== prev) {
        sessionStorage.setItem(key, t);
        var n = +(sessionStorage.getItem('reloads') || 0);
        if (n < 5) { sessionStorage.setItem('reloads', n + 1); location.reload(); }
        return;
      }
      if (t) { prev = t; sessionStorage.setItem(key, t); }
    } catch (e) {}
    busy = false;
  }

  setTimeout(function () { sessionStorage.setItem('reloads', 0); }, 60000);
  tick();
  setInterval(tick, 4000);
})();
