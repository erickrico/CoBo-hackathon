// The build lists only public, static files under this app's scope.
const version = 'cobo-mobile-__REVISION__';
const files = __PUBLIC_FILES__;
const urls = new Set(files.map(file => new URL(file, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(files)));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('cobo-mobile-') && key !== version) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  // Navigation uses a hash route and SVG <use> references a symbol by its fragment.
  const url = new URL(event.request.url);
  url.hash = '';
  if (!urls.has(url.href)) return;
  event.respondWith(caches.open(version).then(async cache =>
    (await cache.match(url.href)) || fetch(event.request)));
});
