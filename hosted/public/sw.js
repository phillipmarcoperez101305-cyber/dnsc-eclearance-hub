const CACHE = 'dnsc-static-v4-' + self.registration.scope;
const root = new URL(self.registration.scope);
const publicAssets = ['offline.html','styles.css','assets/dm-sans.woff2','assets/libre-baskerville.woff2','assets/dnsc-seal.png'];
const assets = publicAssets.map((path) => new URL(path, root).href);
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) =>
    key.startsWith('dnsc-static-') && key !== CACHE &&
    (key.endsWith(root.href) || (!key.includes('http') && root.pathname === '/'))).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== root.origin) return;
  if (request.mode === 'navigate' && new URL(request.url).pathname === root.pathname) {
    event.respondWith(fetch(request).catch(() => caches.match(new URL('offline.html', root).href)));
  } else if (assets.includes(request.url)) {
    event.respondWith(caches.match(request).then((cached) => cached || fetch(request)));
  }
});
