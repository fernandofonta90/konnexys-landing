// Lumbre · service worker: la app y la Biblia quedan disponibles sin conexión.
const CACHE = 'lumbre-0ef9427275';
const BASE = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(BASE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('lumbre-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;            // la API y las fuentes van directo a la red
  if (url.pathname.endsWith('/config.json')) return;                                    // siempre fresco
  const guardar = res => { if (res.ok) { const copia = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copia)); } return res; };
  if (url.pathname.includes('/biblia/')) { e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(guardar))); return; }   // la Biblia no cambia: primero caché
  e.respondWith(fetch(e.request).then(guardar).catch(() => caches.match(e.request, {ignoreSearch: true})));                                  // lo demás: primero red, caché si no hay conexión
});
