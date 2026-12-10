// Service worker WMK Planner: aplikasi bisa di-install dan tetap terbuka saat sinyal jelek.
// Halaman utama: ambil versi terbaru dulu, pakai cadangan kalau offline. Foto/video R2: simpan cadangan.
const SHELL = 'wmk-shell-v1', IMG = 'wmk-img-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/manifest.json', '/icons/icon-192.png']))); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => ![SHELL, IMG].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (u.pathname.startsWith('/img/')) {
    if (/\.(mp4|mov|webm|m4v)$/i.test(u.pathname)) return; // video: biarkan browser (butuh range request)
    e.respondWith(caches.open(IMG).then(async (c) => { const hit = await c.match(e.request); if (hit) return hit; const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r; }));
    return;
  }
  if (e.request.mode === 'navigate' || u.pathname === '/' || u.pathname.endsWith('.html')) {
    e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(SHELL).then((c) => c.put('/', cp)); return r; }).catch(() => caches.match('/')));
  }
});
