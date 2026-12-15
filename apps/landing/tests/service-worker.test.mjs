import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../pwa/sw.js', import.meta.url), 'utf8');
const origin = 'https://cobo.test';
const scope = origin + '/app/';
const files = ['./index.html', './app-NEW12345.js', './app-NEW12345.css', './assets/font-NEW12345.ttf', './manifest.webmanifest'];
const html = body => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

function worker({ network = async () => html('fresh release'), precache = async () => {} } = {}) {
  const listeners = new Map(); const stores = new Map(); const calls = { skip: 0, claim: 0, deletes: [], network: [], writes: [] };
  const canonical = key => new URL(typeof key === 'string' ? key : key.url, scope).href;
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async addAll(paths) {
          await precache(paths);
          for (const request of paths) { const path = canonical(request); calls.writes.push(path); entries.set(path, path.endsWith('index.html') ? html('precached release') : new Response('precached asset')); }
        },
        async match(key) { return entries.get(canonical(key))?.clone(); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { calls.deletes.push(name); return stores.delete(name); },
  };
  const self = {
    registration: { scope }, addEventListener: (name, fn) => listeners.set(name, fn),
    skipWaiting: async () => { calls.skip++; },
    clients: { claim: async () => { calls.claim++; }, matchAll: () => assert.fail('must not navigate or reload existing clients') },
  };
  vm.runInNewContext(source.replace('__REVISION__', 'new').replace('__PUBLIC_FILES__', JSON.stringify(files)), {
    self, caches, URL, Request, Response,
    fetch: async (request, options) => { calls.network.push({ request, options }); return network(request, options); },
  });
  return {
    calls, stores,
    lifecycle(name) { let pending; listeners.get(name)({ waitUntil: promise => { pending = promise; } }); return pending; },
    fetch(path, { mode = 'navigate', method = 'GET' } = {}) {
      let response;
      listeners.get('fetch')({ request: { url: new URL(path, origin).href, method, mode }, respondWith: promise => { response = promise; } });
      return response;
    },
    seed(name, path, response) { if (!stores.has(name)) stores.set(name, new Map()); stores.get(name).set(canonical(path), response); },
  };
}

test('new worker skips waiting only after every precached file succeeds', async () => {
  let complete;
  const gate = new Promise(resolve => { complete = resolve; });
  const w = worker({ precache: async paths => { assert.deepEqual([...paths].map(request => request.url), files.map(file => new URL(file, scope).href)); assert.ok(paths.every(request => request.cache === 'reload')); await gate; } });
  const installing = w.lifecycle('install');
  await Promise.resolve(); assert.equal(w.calls.skip, 0);
  complete(); await installing; assert.equal(w.calls.skip, 1);
  assert.equal(w.stores.get('cobo-mobile-new').size, files.length);
  const failed = worker({ precache: async () => { throw Error('asset unavailable'); } });
  await assert.rejects(failed.lifecycle('install'), /asset unavailable/); assert.equal(failed.calls.skip, 0);
});

test('activation claims clients without reloading them or deleting an old tab asset cache', async () => {
  const w = worker(); w.seed('cobo-mobile-old', './app-OLD12345.js', new Response('old tab bundle'));
  await w.lifecycle('install'); await w.lifecycle('activate');
  assert.equal(w.calls.claim, 1); assert.deepEqual(w.calls.deletes, []);
  assert.ok(w.stores.has('cobo-mobile-old'));
});

test('shell navigation fetches fresh HTML despite an old cached index, including OAuth/hash and cachebust URLs', async () => {
  const w = worker(); await w.lifecycle('install');
  for (const path of ['/app', '/app/', '/app/#merchant', '/app/index.html', '/app/index.html?release=new#merchant']) {
    const response = await w.fetch(path); assert.equal(await response.text(), 'fresh release');
  }
  assert.equal(w.calls.network.length, 5);
  assert.ok(w.calls.network.every(call => call.options.cache === 'no-store'));
  assert.equal(w.calls.writes.length, files.length, 'network shell must not replace a coherent precached build');
  assert.equal(await w.stores.get('cobo-mobile-new').get(scope + 'index.html').clone().text(), 'precached release');
});

test('offline and unavailable navigation falls back to the canonical precached shell', async () => {
  for (const network of [async () => { throw new TypeError('offline'); }, async () => new Response('unavailable', { status: 503 }), async () => Response.json({ error: 'not HTML' })]) {
    const w = worker({ network }); await w.lifecycle('install');
    for (const path of ['/app/', '/app/index.html?release=new#merchant']) assert.equal(await (await w.fetch(path)).text(), 'precached release');
    assert.equal(w.calls.writes.length, files.length);
  }
});

test('API, auth, data, other origins and mutations never enter the worker cache handler', async () => {
  const w = worker(); await w.lifecycle('install');
  for (const path of ['/api/merchant/auth/session', '/api/merchant/rpc/merchant-me', '/api/checkout', '/auth/merchant-callback?code=private', '/app/api/products', '/app/auth/session', '/app/receipt/private', 'https://other.test/app/index.html']) {
    for (const mode of ['navigate', 'cors']) assert.equal(w.fetch(path, { mode }), undefined, path);
  }
  assert.equal(w.fetch('/app/index.html', { method: 'POST' }), undefined);
  assert.equal(w.fetch('/app/assets/private-TOKEN123.json', { mode: 'cors' }), undefined);
  assert.equal(w.fetch('/app/app-NEW12345.js?token=private', { mode: 'cors' }), undefined);
  assert.equal(w.calls.network.length, 0); assert.equal(w.calls.writes.length, files.length);
});

test('open old tabs can load old hashed assets offline after the new worker claims them', async () => {
  const w = worker({ network: async () => { throw Error('offline'); } });
  w.seed('cobo-mobile-old', './app-OLD12345.js', new Response('old bundle'));
  w.seed('cobo-mobile-old', './assets/font-OLD12345.ttf', new Response('old font'));
  await w.lifecycle('install'); await w.lifecycle('activate');
  assert.equal(await (await w.fetch('/app/app-OLD12345.js', { mode: 'cors' })).text(), 'old bundle');
  assert.equal(await (await w.fetch('/app/assets/font-OLD12345.ttf', { mode: 'cors' })).text(), 'old font');
  assert.equal(await (await w.fetch('/app/app-NEW12345.js', { mode: 'cors' })).text(), 'precached asset');
  assert.equal(w.calls.network.length, 0);
});

test('unknown hashed assets may use network but are never written to any cache', async () => {
  const w = worker({ network: async () => new Response('new uncached asset') });
  w.seed('unrelated-cache', './app-OTHER123.js', new Response('must not use this cache'));
  await w.lifecycle('install');
  assert.equal(await (await w.fetch('/app/app-OTHER123.js', { mode: 'cors' })).text(), 'new uncached asset');
  assert.equal(w.calls.network.length, 1); assert.equal(w.calls.writes.length, files.length);
});
