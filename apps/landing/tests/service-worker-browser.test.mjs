import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';

test('service worker update activates with an old charge tab open, without reloading it', { skip: !process.env.COBO_TEST_BROWSER_MODULE, timeout: 30000 }, async t => {
  const { chromium } = await import(process.env.COBO_TEST_BROWSER_MODULE);
  const source = await readFile(new URL('../pwa/sw.js', import.meta.url), 'utf8');
  const next = source.replace('__REVISION__', 'new').replace('__PUBLIC_FILES__', JSON.stringify(['./index.html', './app-NEW12345.js']));
  // Reproduce the released cache-first worker, which has no skipWaiting.
  const previous = `const cacheName='cobo-mobile-old';
    self.addEventListener('install', e => e.waitUntil(caches.open(cacheName).then(c => c.addAll(['./index.html','./app-OLD12345.js']))));
    self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', e => { const u=new URL(e.request.url); if(e.request.method==='GET' && ['/app/index.html','/app/app-OLD12345.js'].includes(u.pathname)) e.respondWith(caches.open(cacheName).then(async c => (await c.match(e.request)) || fetch(e.request))); });`;
  let release = 'old';
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture.test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/app/sw.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(release === 'old' ? previous : next); }
    else if (path === '/app/index.html' || path === '/app/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><html><body data-release="${release}"><input aria-label="Unsaved cart"><script>window.chargeState={id:'nonpayable-fixture',amountCents:1234};navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'});</script></body></html>`);
    } else if (path === '/app/app-OLD12345.js' || path === '/app/app-NEW12345.js') {
      res.setHeader('Content-Type', 'text/javascript'); res.end(path.includes('OLD') ? 'old asset' : 'new asset');
    } else if (path === '/api/merchant/auth/session') {
      res.setHeader('Content-Type', 'application/json'); res.end('{"authenticated":false,"user":null}');
    } else { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ channel: process.env.COBO_TEST_BROWSER_CHANNEL || 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const tab = await context.newPage(); tab.setDefaultTimeout(10000);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await tab.goto(origin + '/app/index.html#merchant/venta/nonpayable-fixture');
  await tab.waitForFunction(() => navigator.serviceWorker.controller);
  await tab.getByLabel('Unsaved cart').fill('keep this cart');
  await tab.evaluate(() => { window.chargeState.amountCents = 4567; });

  release = 'new';
  await tab.evaluate(async () => {
    const changed = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    await (await navigator.serviceWorker.getRegistration()).update();
    await changed;
  });
  assert.equal(await tab.locator('body').getAttribute('data-release'), 'old');
  assert.equal(await tab.getByLabel('Unsaved cart').inputValue(), 'keep this cart');
  assert.equal(await tab.evaluate(() => window.chargeState.amountCents), 4567);
  assert.equal(await tab.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting)), false);

  const fresh = await context.newPage();
  await fresh.goto(origin + '/app/index.html#merchant');
  assert.equal(await fresh.locator('body').getAttribute('data-release'), 'new');
  await fresh.evaluate(() => fetch('/api/merchant/auth/session').then(r => r.json()));
  const cachedUrls = await fresh.evaluate(async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(request => request.url)))).flat());
  assert.ok(cachedUrls.every(url => !url.includes('/api/') && !url.includes('/auth/')));

  await context.setOffline(true);
  assert.equal(await tab.evaluate(() => fetch('/app/app-OLD12345.js').then(r => r.text())), 'old asset');
  await fresh.goto(origin + '/app/index.html?release=offline#merchant');
  assert.equal(await fresh.locator('body').getAttribute('data-release'), 'new');
  assert.equal(await tab.getByLabel('Unsaved cart').inputValue(), 'keep this cart');
});
