import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activationCopy, allPages, canCharge, catalogProducts, checkedCharge, importState, initialStep, merchantErrorText, normalizeShopifyDomain, readOwned, submitOwnedCharge, writeOwned } from '../pwa/merchant-state.mjs';

test('pasted Shopify addresses keep only the canonical store domain for OAuth', () => {
  const domain = '9bdmvx-0p.myshopify.com';
  for (const input of [domain, domain + '/', 'https://' + domain + '/', ' \nHTTPS://9BDMVX-0P.MYSHOPIFY.COM/\u00a0',
    'http://' + domain, 'https://' + domain + '/products/taza?ref=mobile#color', domain + '?ref=mobile']) {
    assert.equal(normalizeShopifyDomain(input), domain, input);
  }
});

test('Shopify addresses reject lookalikes, credentials, invalid labels and non-web schemes', () => {
  for (const input of ['', '  ', 'myshopify.com', 'https://example.com/shop.myshopify.com', 'shop.myshopify.com.evil.test',
    'https://shop.myshopify.com@evil.test', 'https://user@shop.myshopify.com', 'a.b.myshopify.com',
    'https://shop.myshopify.com:8080', 'ftp://shop.myshopify.com', 'shop-.myshopify.com', '-shop.myshopify.com',
    'a'.repeat(64) + '.myshopify.com', 'a b.myshopify.com', 'shop.myshopify.com\\@example.com']) {
    assert.equal(normalizeShopifyDomain(input), null, input);
  }
});

test('merchant errors use Spanish safe copy and retain only bounded diagnostic codes', () => {
  const rejected = merchantErrorText({ code: 'PROVIDER_REJECTED', message: 'Fixture rejection with private data' });
  assert.match(rejected, /Pey no pudo registrar/); assert.match(rejected, /Código: PROVIDER_REJECTED/);
  assert.doesNotMatch(rejected, /Fixture|private/);
  assert.match(merchantErrorText({ ambiguous: true, message: 'Fixture disconnected' }), /No pudimos confirmar/);
  assert.match(merchantErrorText({ code: 'TRANSPORT_ERROR', message: 'private' }), /No se pudo conectar/);
  assert.match(merchantErrorText({ code: 'UNEXPECTED_PROVIDER_FAILURE', message: 'private' }), /Código: UNEXPECTED_PROVIDER_FAILURE/);
  assert.doesNotMatch(merchantErrorText({ code: 'secret=raw value', message: 'private' }), /secret|private|raw/);
  assert.equal(merchantErrorText(Error('private')), 'No pudimos completar la solicitud. Consulta el estado e intenta de nuevo.');
});

const ready = { merchant: { id: 'mine' }, activation: { state: 'active', paymentsEnabled: true }, capabilities: { paymentMode: 'live', providerEnvironment: 'production' } };
function storage(t) {
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: k => values.get(k) || null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) } });
  t.after(() => delete globalThis.sessionStorage);
  return values;
}
test('server profile is mandatory; returning merchants enter Caja while interrupted setup resumes', () => {
  assert.equal(initialStep(null, 'caja'), 'profile');
  assert.equal(initialStep({ merchant: null }, 'import'), 'profile');
  assert.equal(initialStep(ready), 'caja');
  for (const step of ['pey', 'store', 'import']) assert.equal(initialStep(ready, step), step);
  assert.equal(initialStep(ready, 'demo'), 'caja');
});
test('charge eligibility fails closed on missing, demo, stale or disabled capabilities', () => {
  assert.equal(canCharge(ready), true);
  assert.equal(canCharge({ ...ready, capabilities: { ...ready.capabilities, providerEnvironment: 'sandbox' } }), false);
  for (const capabilities of [{}, { paymentMode: 'live' }, { paymentMode: 'demo', providerEnvironment: 'demo' }, { paymentMode: 'live', providerEnvironment: 'unconfigured' }]) assert.equal(canCharge({ ...ready, capabilities }), false);
  for (const state of ['needs_profile', 'needs_bank_account', 'pending', 'submission_unknown', 'error']) assert.equal(canCharge({ ...ready, activation: { state, paymentsEnabled: true } }), false);
  assert.equal(canCharge({ ...ready, activation: { state: 'active', paymentsEnabled: false } }), false);
});
test('activation copy never describes an unsubmitted registration as pending or promises a deadline', () => {
  assert.match(activationCopy({ activation: { state: 'needs_bank_account' } }), /preparar/);
  assert.match(activationCopy({ activation: { state: 'submission_unknown' } }), /por confirmar/);
  assert.match(activationCopy({ activation: { state: 'pending' } }), /en revisión/);
});
test('import completion requires a verified store and confirmed sync, never elapsed time', () => {
  assert.equal(importState(null), 'waiting');
  assert.equal(importState({ shopify: { state: 'connected', productCount: 25 } }), 'waiting');
  assert.equal(importState({ shopify: { state: 'connected', verifiedBinding: true, lastSyncedAt: '2026-12-15T10:00:00Z', productCount: 0 } }), 'ready');
  assert.equal(importState({ shopify: { state: 'needs_attention' } }), 'error');
});
test('integer cents and quantities are validated without the Erick trial cap', () => {
  assert.equal(checkedCharge({ kind: 'quick', amountCents: 4001 }, 4001).amountCents, 4001);
  for (const cents of [0, -1, 1.1, NaN, Infinity, 10000000]) assert.throws(() => checkedCharge({ kind: 'quick', amountCents: cents }, cents));
  assert.throws(() => checkedCharge({ kind: 'quick', amountCents: 100 }, 200));
  assert.throws(() => checkedCharge({ kind: 'itemized', items: [{ productId: 'one', quantity: 1.5 }] }, 100));
});
test('merchant setup and pending requests cannot cross identities or trial storage', t => {
  storage(t);
  writeOwned('alice', 'step', 'import'); writeOwned('alice', 'pending', { idempotencyKey: 'a' });
  assert.equal(readOwned('bob', 'step'), null); assert.equal(readOwned('bob', 'pending'), null);
  assert.equal(readOwned('alice', 'step'), 'import');
  writeOwned('bob', 'step', 'pey'); assert.equal(readOwned('alice', 'step'), 'import');
});
test('uncertain charge retries only its original payload and key after reload', async t => {
  storage(t); const request = checkedCharge({ kind: 'quick', amountCents: 1234 }, 1234); const writes = [];
  const api = { getSession: async () => ({ authenticated: true, user: { id: "alice" } }), createSale: async r => { writes.push(r); throw new TypeError('offline'); } };
  await assert.rejects(submitOwnedCharge(api, 'alice', request));
  assert.deepEqual(readOwned('alice', 'pending'), request);
  await assert.rejects(submitOwnedCharge(api, 'alice', { ...request, idempotencyKey: 'replacement' }));
  assert.equal(writes.length, 1);
  api.createSale = async r => { writes.push(r); return { sale: { id: 'confirmed' } }; };
  await submitOwnedCharge(api, 'alice', readOwned('alice', 'pending'));
  assert.deepEqual(writes[0], writes[1]); assert.equal(readOwned('alice', 'pending'), null);
});
test('preflight rejection clears only a new request, never an earlier uncertain one', async t => {
  storage(t); const request = checkedCharge({ kind: 'quick', amountCents: 10 }, 10);
  const api = { getSession: async () => ({ authenticated: true, user: { id: "alice" } }), createSale: async () => { throw Object.assign(Error('disabled'), { code: 'PAYMENTS_UNAVAILABLE' }); } };
  await assert.rejects(submitOwnedCharge(api, 'alice', request)); assert.equal(readOwned('alice', 'pending'), null);
  writeOwned('alice', 'pending', request);
  await assert.rejects(submitOwnedCharge(api, 'alice', request)); assert.deepEqual(readOwned('alice', 'pending'), request);
});
test('request cancellation preserves the original request for reconciliation', async t => {
  storage(t); const controller = new AbortController(); controller.abort();
  const request = checkedCharge({ kind: 'quick', amountCents: 10 }, 10);
  const api = { getSession: async () => ({ authenticated: true, user: { id: "alice" } }), createSale: async (_, { signal }) => { signal.throwIfAborted(); } };
  await assert.rejects(submitOwnedCharge(api, 'alice', request, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(readOwned('alice', 'pending'), request);
});
test('a changed cookie identity cannot submit an old merchant request', async t => {
  storage(t); let writes = 0;
  const api = { getSession: async () => ({ authenticated: true, user: { id: 'bob' } }), createSale: async () => { writes++; } };
  const request = checkedCharge({ kind: 'quick', amountCents: 10 }, 10);
  await assert.rejects(submitOwnedCharge(api, 'alice', request), /sesión cambió/);
  assert.equal(writes, 0); assert.equal(readOwned('bob', 'pending'), null);
});
test('catalog reads every native page and rejects a nonadvancing offset', async () => {
  const calls = []; const signal = new AbortController().signal;
  const read = async ({ offset }, options) => { calls.push(offset); assert.equal(options.signal, signal); return { products: [{ id: offset }], hasMore: offset < 100, nextOffset: 100 }; };
  assert.deepEqual(await allPages(read, 'products', { signal }), [{ id: 0 }, { id: 100 }]); assert.deepEqual(calls, [0, 100]);
  await assert.rejects(allPages(async () => ({ products: [], hasMore: true, nextOffset: 0 }), 'products', {}));
});
test('catalog maps only authenticated records and excludes hidden products', () => {
  assert.deepEqual(catalogProducts([]), []);
  const result = catalogProducts([{ id: 'own', name: 'My shirt', priceCents: 100, external: { source: 'shopify', productId: 'p', shopDomain: 'own.myshopify.com', productTitle: 'Shirt', variantTitle: 'Blue', photoUrl: 'https://cdn.shopify.com/own.jpg' } }, { id: 'hidden', hidden: true }]);
  assert.equal(result.length, 1); assert.equal(result[0].id, 'own'); assert.equal(result[0].title, 'Shirt'); assert.equal(result[0].variant, 'Blue');
});
