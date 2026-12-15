// The build lists only public, static files under this app's scope.
const version = 'cobo-mobile-__REVISION__';
const files = __PUBLIC_FILES__;
const urls = new Set(files.map(file => new URL(file, self.registration.scope).href));
const scope = new URL(self.registration.scope);
const shell = new URL('index.html', scope).href;
const shellPaths = new Set([scope.pathname, scope.pathname.replace(/\/$/, ''), new URL(shell).pathname]);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(version);
    await cache.addAll(files.map(file => new Request(new URL(file, scope), { cache: 'reload' })));
    // Only activate a complete offline build. Existing pages keep their DOM and state.
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  // Do not delete prior builds: already-open tabs may still request their hashed assets.
  // Claiming a tab changes its fetch handler, not its document; never reload a charge page.
  event.waitUntil(self.clients.claim());
});

async function navigation(request) {
  const cache = await caches.open(version);
  try {
    const response = await fetch(request, { cache: 'no-store' });
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) return response;
    return (await cache.match(shell)) || response;
  } catch {
    return (await cache.match(shell)) || Response.error();
  }
  // Never write network HTML into a build's cache: it may reference another build's assets.
  // The precached shell remains paired with its complete precached asset set for offline use.
}

async function staticFile(request, url) {
  const cache = await caches.open(version);
  const current = await cache.match(url);
  if (current) return current;
  for (const key of await caches.keys()) {
    if (!key.startsWith('cobo-mobile-') || key === version) continue;
    const previous = await (await caches.open(key)).match(url);
    if (previous) return previous;
  }
  return fetch(request);
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  // Navigation uses a hash route and SVG <use> references a symbol by its fragment.
  const url = new URL(event.request.url);
  url.hash = '';
  if (url.origin !== scope.origin) return;
  if (event.request.mode === 'navigate' && shellPaths.has(url.pathname)) {
    event.respondWith(navigation(event.request));
    return;
  }
  // Only the build allowlist and exact hashed asset paths are eligible, never API/auth/data.
  const previousAsset = url.pathname.startsWith(scope.pathname) && !url.search &&
    /^(?:assets\/)?[^/]+-[A-Z0-9]{8}\.(?:js|css|svg|ttf)$/.test(url.pathname.slice(scope.pathname.length));
  if (urls.has(url.href) || previousAsset) event.respondWith(staticFile(event.request, url.href));
});
