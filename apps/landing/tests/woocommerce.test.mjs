import test from 'node:test';
import assert from 'node:assert/strict';
import { GET as callback } from '../app/woocommerce/callback/route.js';
import { normalizeWooStore, webWooReturn, wooWebAuthorization } from '../lib/woo-store.mjs';
import { proxyRpc } from '../lib/bff-rpc.mjs';
import { MERCHANT_COOKIE_NAMES } from '../lib/merchant-bff.mjs';
import { createMerchantApi } from '../pwa/merchant-api.mjs';
import { catalogProducts, importState, storeBreakdown } from '../pwa/merchant-state.mjs';

const shop = 'https://ejemplo.mx/tienda';
const keys = 'https://connector.example/auth/keys';
const auth = (overrides = {}) => ({ authorizeUrl: shop + '/wc-auth/v1/authorize?' + new URLSearchParams({
  user_id: 'opaque-attempt', app_name: 'CoBo POS', scope: 'read_write', callback_url: keys,
  return_url: 'https://connector.example/auth/return', ...overrides,
}) });
test('accepts a pasted public Woo installation or bare domain and keeps WordPress subdirectories', () => {
  for (const input of ['  HTTPS://EJEMPLO.mx/tienda/ ', 'ejemplo.mx/tienda', 'ejemplo.mx:443/tienda/']) {
    assert.equal(normalizeWooStore(input), shop);
  }
  assert.equal(normalizeWooStore('comercio.mx/'), 'https://comercio.mx');
  for (const input of [null, '', 1, 'http://tienda.mx', 'ftp://a.mx', '//a.mx', 'a.mx:9000', 'https://localhost', 'host.local',
    '127.0.0.1', '127.1', '0x7f000001', '[::1]', 'a.mx/wp/../foo', 'a.mx/%20', 'a.mx/x?key=test', 'a.mx/#foo',
    'user:pass@a.mx', 'bad.mx\\@a.mx', 'https://a.mx//x', 'a.mx/un espacio', 'a.mx/./x']) assert.equal(normalizeWooStore(input), null);
});

test('web return keeps key delivery and opaque attempt separate and cannot point to a different store', async () => {
  const url = new URL(wooWebAuthorization(auth(), shop).authorizeUrl);
  assert.equal(url.searchParams.get('callback_url'), keys);
  assert.equal(url.searchParams.get('return_url'), webWooReturn);
  assert.equal(url.searchParams.get('user_id'), 'opaque-attempt');
  assert.equal(wooWebAuthorization(auth(), 'https://ejemplo.mx'), null);
  assert.equal(wooWebAuthorization({ authorizeUrl: auth().authorizeUrl + '&scope=read' }, shop), null);
  for (const bad of [{ scope: 'write' }, { callback_url: 'https://other.example/auth/keys' }, { user_id: '' },
    { callback_url: 'http://connector.example/auth/keys' }, { return_url: 'https://evil.mx' }]) assert.equal(wooWebAuthorization(auth(bad), shop), null);
  for (const success of [0, 1]) {
    const response = callback(new Request(webWooReturn + '?user_id=opaque-attempt&success=' + success));
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('Location'), '/woocommerce/callback');
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('only the authenticated merchant channel can start, read or refresh a Woo connection', async () => {
  const calls = [];
  async function rpc(name, payload, options = {}, headers = {}) {
    const request = new Request('https://cobo.test/api/merchant/rpc/' + name, { method: 'POST',
      headers: { origin: 'https://cobo.test', cookie: 'cobo_merchant_access=own-session', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ payload }) });
    return proxyRpc(request, { merchantWeb: true, functionName: name, anonKey: 'pilot', apiUrl: 'https://api.volcano.dev',
      applicationBaseUrl: 'https://pilot.example/api', cookieNames: MERCHANT_COOKIE_NAMES,
      fetcher: async (url, init) => {
        calls.push([url, JSON.parse(init.body).payload, init.headers.Authorization]);
        return Response.json(name === 'woocommerce-connect' ? auth() : { woocommerce: { state: 'connected' } });
      }, ...options });
  }
  for (const name of ['woocommerce-status', 'woocommerce-connect', 'woocommerce-refresh']) {
    const payload = name.endsWith('connect') ? { storeUrl: shop } : {};
    assert.equal((await rpc(name, payload, { merchantWeb: false })).status, 404);
    assert.equal((await rpc(name, payload, {}, { cookie: 'access_token=legacy' })).status, 401);
    assert.equal((await rpc(name, payload, {}, { origin: 'https://other.example' })).status, 403);
    assert.equal((await rpc(name, payload, { applicationBaseUrl: '' })).status, 503);
    for (const bad of [{ merchantId: 'other' }, { user_id: 'other' }, { apiKey: 'no' }, { return_url: 'https://other.example' }]) {
      assert.equal((await rpc(name, { ...payload, ...bad })).status, 400);
    }
  }
  assert.equal((await rpc('woocommerce-disconnect', {})).status, 404);
  assert.equal((await rpc('woocommerce-bridge', {})).status, 404);
  assert.equal((await rpc('woocommerce-connect', { storeUrl: 'http://127.0.0.1' })).status, 400);
  assert.equal(calls.length, 0);
  const result = await rpc('woocommerce-connect', { storeUrl: 'EJEMPLO.mx/tienda/' });
  assert.equal((await result.json()).callbackUrl, webWooReturn);
  assert.deepEqual(calls[0], ['https://pilot.example/api/functions/woocommerce-connect/invoke', { storeUrl: shop }, 'Bearer own-session']);
});

test('requires a newer, verified MXN snapshot before declaring a refresh complete', () => {
  const previous = '2026-12-15T10:00:00Z';
  const base = { verifiedBinding: true, configured: true, storeUrl: shop, currency: 'MXN', state: 'connected', lastSyncedAt: '2026-12-15T10:00:01Z' };
  const state = changes => importState({ woocommerce: { ...base, ...changes } }, 'woocommerce', previous);
  assert.equal(state({}), 'ready');
  for (const lastSyncedAt of ['2026-12-14T11:00:00Z', previous, null, 'invalid']) assert.equal(state({ lastSyncedAt }), 'waiting');
  for (const invalid of [{ verifiedBinding: false }, { configured: false }, { commerce: { activeProvider: 'shopify' } }]) assert.equal(state(invalid), 'waiting');
  assert.equal(state({ currency: 'USD' }), 'error');
  assert.equal(state({ errorCode: 'rest_blocked' }), 'error');
});

test('ineligible placeholder prices stay hidden and unavailable stock cannot enter the cart', () => {
  const product = { id: 'p1', stockQuantity: 4, priceCents: 4550, name: 'Café' };
  const row = (props, id) => ({ ...product, id, external: { source: 'woocommerce', storeUrl: shop,
    productId: '48', eligible: true, available: true, photoUrl: 'https://ejemplo.mx/img.jpg', ...props } });
  const products = catalogProducts([row({}, '1'), row({ eligible: false }, '2'), row({ available: false, photoUrl: 'https://tracking.example/x' }, '3'),
    row({ storeUrl: 'https://otro.mx' }, '4')]);
  assert.deepEqual(products.map(p => p.stockQuantity), [4, 0, 4]);
  assert.equal(products[0].photoUrl, 'https://ejemplo.mx/img.jpg');
  assert.equal(products[1].photoUrl, null);
  assert.notEqual(products[0].group, products[2].group);
});


test('the browser requests store lists and refreshes only the chosen shop without passing merchant identity', async () => {
  const calls = [];
  const storeId = '11111111-1111-5111-8111-111111111111';
  const api = createMerchantApi({ fetcher: async (path, options) => {
    calls.push([path.split('/').pop(), JSON.parse(options.body).payload]);
    return Response.json({});
  } });
  await api.getShopifyStatus();
  await api.getWooCommerceStatus();
  await api.connectWooCommerce({ storeUrl: shop, merchantId: 'not-allowed', callback_url: 'https://other.example' });
  await api.importWooCommerce({ storeId, merchantId: 'not-allowed' });
  await api.importShopify();
  assert.deepEqual(calls, [
    ['shopify-status', { multiStore: true }], ['woocommerce-status', { multiStore: true }],
    ['woocommerce-connect', { storeUrl: shop, multiStore: true }], ['woocommerce-refresh', { storeId, multiStore: true }],
    ['shopify-refresh', { multiStore: true }],
  ]);
});

test('same provider products from different stores produce distinct itemized subtotals', () => {
  const one = { source: 'woocommerce', storeUrl: shop };
  const products = [
    { id: '1', priceCents: 1999, external: one }, { id: '2', priceCents: 51, external: one },
    { id: '3', priceCents: 1550, external: { ...one, storeUrl: 'https://otro.mx' } },
    { id: '4', priceCents: 105, external: { source: 'shopify', shopDomain: 'hola.myshopify.com' } },
  ];
  assert.deepEqual(storeBreakdown(products, { 1: 2, 2: 1, 3: 3, 4: 2 }).map(t => [t.address, t.totalCents]),
    [['ejemplo.mx/tienda', 4049], ['otro.mx', 4650], ['hola.myshopify.com', 210]]);
});
