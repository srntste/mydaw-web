// ライブ会場でネットがなくても開けるように、画面一式を端末に残す。
const CACHE = 'mydaw';
const FILES = ['./', 'index.html', 'style.css', 'main.js', 'timing.js', 'backend.js', 'store.js', 'take.js', 'analyze.js', 'movie.js', 'mp4.js', 'blur.js', 'sync.js', 'worklet.js', 'engine.wasm', 'icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/ipad-test/')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE), hit = await cache.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) cache.put(url.pathname, r.clone()); return r; });
    if (!hit) return net;
    // 電波が弱い会場で待たされないよう、2秒で保存済みに切り替える
    return Promise.race([net.catch(() => hit), new Promise(r => setTimeout(() => r(hit), 2000))]);
  })());
});
