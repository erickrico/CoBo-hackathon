import test from 'node:test';
import assert from 'node:assert/strict';
import { signIn, getSession, logout, startGoogleOAuth, handleWebOAuthCallback } from '../lib/bff-auth.mjs';
import { withSessionRefresh } from '../lib/session.mjs';
import { MERCHANT_COOKIE_NAMES as cookieNames, merchantDependencies } from '../lib/merchant-bff.mjs';
import { GET as merchantSessionRoute } from '../app/api/merchant/auth/session/route.js';
import { GET as merchantCallbackRoute } from '../app/auth/merchant-callback/route.js';
import { POST as merchantRpcRoute } from '../app/api/merchant/rpc/[functionName]/route.js';

const request = (path = '/api/merchant/auth/session', body, cookie = '') => new Request(`https://cobo.test${path}`, {
  method: body ? 'POST' : 'GET', headers: { origin: 'https://cobo.test', 'content-type': 'application/json', cookie },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const deps = { anonKey: 'pilot-anon', cookieNames };

test('merchant auth never consumes legacy cookies and absent merchant configuration never falls back', async () => {
  const res = await getSession(request(undefined, undefined, 'access_token=legacy; refresh_token=legacy'), {
    ...deps, fetcher: () => assert.fail('legacy session must not be verified in pilot'),
  });
  assert.deepEqual(await res.json(), { authenticated: false, user: null });
  const previous = process.env.COBO_MERCHANT_AUTH_ANON_KEY;
  const application = process.env.COBO_MERCHANT_APPLICATION_BASE_URL;
  try {
    delete process.env.COBO_MERCHANT_AUTH_ANON_KEY;
    delete process.env.COBO_MERCHANT_APPLICATION_BASE_URL;
    assert.equal(merchantDependencies(request()).anonKey, '');
    assert.equal((await merchantSessionRoute(request())).status, 503);
    assert.equal((await merchantRpcRoute(request('/api/merchant/rpc/merchant-me', {}), { params: Promise.resolve({ functionName: 'merchant-me' }) })).status, 503);
    assert.equal((await merchantCallbackRoute(request('/auth/merchant-callback'))).headers.get('location'), '/app/?auth_error=unavailable#merchant');
  } finally {
    if (previous === undefined) delete process.env.COBO_MERCHANT_AUTH_ANON_KEY; else process.env.COBO_MERCHANT_AUTH_ANON_KEY = previous;
    if (application === undefined) delete process.env.COBO_MERCHANT_APPLICATION_BASE_URL; else process.env.COBO_MERCHANT_APPLICATION_BASE_URL = application;
  }
});

test('merchant login and logout set or clear only isolated HttpOnly cookies', async () => {
  const signed = await signIn(request('/api/merchant/auth/signin', { email: 'a@example.com', password: 'password' }), {
    ...deps, fetcher: async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer pilot-anon');
      return Response.json({ access_token: 'pilot-access', refresh_token: 'pilot-refresh', user: { id: 'pilot-user' } });
    },
  });
  assert.deepEqual(signed.headers.getSetCookie().map(x => x.split('=')[0]), [cookieNames.access, cookieNames.refresh]);
  assert.ok(signed.headers.getSetCookie().every(x => x.includes('HttpOnly') && x.includes('Secure')));
  const out = await logout(request('/api/merchant/auth/logout', {}, 'refresh_token=legacy'), { ...deps, fetcher: () => assert.fail('do not revoke legacy') });
  assert.deepEqual(out.headers.getSetCookie().map(x => x.split('=')[0]), [cookieNames.access, cookieNames.refresh]);
});

test('merchant expiry refresh rotates only pilot cookies and preserves legacy browser session', async () => {
  const res = await withSessionRefresh(request(undefined, undefined, 'refresh_token=legacy; cobo_merchant_refresh=pilot'),
    async ({ accessToken }) => { assert.equal(accessToken, 'renewed'); return Response.json({ ok: true }); }, {
      ...deps, fetcher: async (_url, init) => {
        assert.deepEqual(JSON.parse(init.body), { refresh_token: 'pilot' });
        return Response.json({ access_token: 'renewed', refresh_token: 'next-pilot' });
      },
    });
  assert.deepEqual(res.headers.getSetCookie().map(x => x.split('=')[0]), [cookieNames.access, cookieNames.refresh]);
  const expired = await withSessionRefresh(request(undefined, undefined, 'cobo_merchant_refresh=expired'), () => assert.fail('no action'), {
    ...deps, fetcher: async () => new Response(null, { status: 403 }),
  });
  assert.equal(expired.status, 401);
  assert.ok(expired.headers.getSetCookie().every(x => x.startsWith('cobo_merchant_') && x.includes('Max-Age=0')));
});

test('merchant OAuth uses separate callback/state/session without changing legacy destinations', async () => {
  const options = { ...deps, callbackUrl: 'https://cobo.test/auth/merchant-callback', dashboardPath: '/app/#merchant' };
  const start = await startGoogleOAuth(request('/api/merchant/auth/oauth/google?returnTo=merchant'), options);
  const target = new URL(start.headers.get('location'));
  assert.equal(target.searchParams.get('redirect_url'), options.callbackUrl);
  const cookie = start.headers.getSetCookie()[0].split(';')[0];
  assert.ok(cookie.startsWith('cobo_merchant_oauth='));
  const callback = request(`/auth/merchant-callback?state=${target.searchParams.get('client_state')}&code=code`, undefined, cookie);
  const result = await handleWebOAuthCallback(callback, { ...options, fetcher: async () => Response.json({ access_token: 'access', refresh_token: 'refresh', user: { id: 'pilot-user' } }) });
  assert.equal(result.headers.get('location'), '/app/#merchant');
  assert.ok(result.headers.getSetCookie().every(x => x.startsWith('cobo_merchant_')));
});
