import test from 'node:test';
import assert from 'node:assert/strict';
import { createMerchantApi } from '../pwa/merchant-api.mjs';
import { proxyRpc } from '../lib/bff-rpc.mjs';
import { startGoogleOAuth, handleWebOAuthCallback } from '../lib/bff-auth.mjs';

const id = '10000000-0000-4000-8000-000000000001';
const eligible = { merchant: { id }, activation: { paymentsEnabled: true }, capabilities: {
  paymentMode: 'live', providerEnvironment: 'production', merchantPeyAvailable: true,
} };
const req = (name, payload, headers = {}) => new Request(`https://cobo.test/api/rpc/${name}`, {
  method: 'POST', headers: { origin: 'https://cobo.test', 'content-type': 'application/json', cookie: 'access_token=own-session', ...headers },
  body: JSON.stringify({ payload }),
});

test('merchant reads use only same-origin BFF, propagate signal, and never substitute a public merchant', async () => {
  const signal = new AbortController().signal;
  const api = createMerchantApi({ fetcher: async (url, init) => {
    assert.equal(url, '/api/merchant/rpc/merchant-me');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.signal, signal);
    assert.equal(init.headers.Authorization, undefined);
    return Response.json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } }, { status: 401 });
  } });
  await assert.rejects(api.getMerchant({ signal }), { code: 'UNAUTHENTICATED', status: 401 });
});

test('charge preflight rejects disabled, demo, sandbox and unknown environments without writes', async () => {
  for (const me of [{}, { ...eligible, activation: { paymentsEnabled: false } },
    { ...eligible, capabilities: { paymentMode: 'demo', providerEnvironment: 'demo' } },
    { ...eligible, capabilities: { paymentMode: 'live', providerEnvironment: 'sandbox' } }]) {
    const api = createMerchantApi({ fetcher: async url => {
      assert.equal(url, '/api/merchant/rpc/merchant-me'); return Response.json(me);
    } });
    await assert.rejects(api.createSale({ idempotencyKey: id, kind: 'quick', amountCents: 100 }), { code: 'PAYMENTS_UNAVAILABLE' });
  }
});

test('uncertain charge is not automatically retried and preserves caller idempotency key', async () => {
  let writes = 0;
  const api = createMerchantApi({ fetcher: async (url, init) => {
    if (url.endsWith('merchant-me')) return Response.json(eligible);
    writes++;
    assert.deepEqual(JSON.parse(init.body).payload, { idempotencyKey: id, kind: 'quick', amountCents: 100, expectedPaymentMode: 'live' });
    throw new Error('network failure');
  } });
  await assert.rejects(api.createSale({ idempotencyKey: id, kind: 'quick', amountCents: 100 }), { ambiguous: true });
  assert.equal(writes, 1);
});

test('Pey key is sent only after capability preflight and is never included in transport errors', async () => {
  const api = createMerchantApi({ fetcher: async (url, init) => {
    if (url.endsWith('merchant-me')) return Response.json(eligible);
    assert.equal(url, '/api/merchant/rpc/pey-account-connect');
    assert.deepEqual(JSON.parse(init.body).payload, { apiKey: 'test-secret', ownershipConfirmed: true, expectedPaymentMode: 'live' });
    throw new Error('test-secret');
  } });
  await assert.rejects(api.connectPey({ apiKey: 'test-secret' }), error => !error.message.includes('test-secret') && error.ambiguous);
});

test('BFF denies tenant selectors, unauthenticated Shopify reads and cross-origin writes', async () => {
  const deps = { anonKey: 'anon', fetcher: () => assert.fail('no upstream call') };
  for (const field of ['merchantId', 'merchant_id', 'userId', 'user_id', 'tenantId']) {
    assert.equal((await proxyRpc(req('products-list', { [field]: 'another-user' }), { ...deps, functionName: 'products-list' })).status, 400);
  }
  assert.equal((await proxyRpc(req('shopify-status', {}, { cookie: '' }), { ...deps, functionName: 'shopify-status' })).status, 401);
  assert.equal((await proxyRpc(req('shopify-connect', {}, { origin: 'https://evil.test' }), { ...deps, functionName: 'shopify-connect' })).status, 403);
});

test('Pey BFF refuses auth-proxy fallback and sanitizes credential-bearing errors', async () => {
  const previous = process.env.COBO_APPLICATION_BASE_URL;
  const payload = { apiKey: 'test-secret', ownershipConfirmed: true, expectedPaymentMode: 'live' };
  try {
    delete process.env.COBO_APPLICATION_BASE_URL;
    assert.equal((await proxyRpc(req('pey-account-connect', payload), { functionName: 'pey-account-connect', anonKey: 'anon', fetcher: () => assert.fail('no upstream') })).status, 503);
    process.env.COBO_APPLICATION_BASE_URL = 'https://merchant.example/api';
    const result = await proxyRpc(req('pey-account-connect', payload), { functionName: 'pey-account-connect', anonKey: 'anon', fetcher: async (url, init) => {
      assert.equal(url, 'https://merchant.example/api/functions/pey-account-connect/invoke');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer own-session');
      return Response.json({ error: { code: 'BAD_KEY', message: 'test-secret', details: payload } }, { status: 422 });
    } });
    assert.equal(result.status, 422);
    assert.ok(!(await result.text()).includes('test-secret'));
  } finally {
    if (previous === undefined) delete process.env.COBO_APPLICATION_BASE_URL;
    else process.env.COBO_APPLICATION_BASE_URL = previous;
  }
});

test('Google merchant flow returns to fixed hash route with state validation and HttpOnly cookies', async () => {
  const start = await startGoogleOAuth(new Request('https://cobo.test/api/auth/oauth/google?returnTo=merchant'), { anonKey: 'anon' });
  const state = new URL(start.headers.get('location')).searchParams.get('client_state');
  const cookie = start.headers.getSetCookie()[0].split(';')[0];
  const response = await handleWebOAuthCallback(new Request(`https://cobo.test/auth/web-callback?state=${state}&code=test-code`, { headers: { cookie } }), {
    anonKey: 'anon', fetcher: async () => Response.json({ access_token: 'session', refresh_token: 'refresh', user: { id } }),
  });
  assert.equal(response.headers.get('location'), '/app/#merchant');
  assert.ok(response.headers.getSetCookie().every(value => value.includes('HttpOnly')));
  const failed = await handleWebOAuthCallback(new Request('https://cobo.test/auth/web-callback?state=wrong&code=test-code', { headers: { cookie } }), {
    anonKey: 'anon', fetcher: () => assert.fail('no exchange'),
  });
  assert.equal(failed.headers.get('location'), '/app/?auth_error=invalid_state#merchant');
});
