import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkSameOriginPost, getApiUrl, getEffectiveOrigin, isHttpsRequest } from '../lib/bff-http.mjs';
import {
  getSession,
  handleWebOAuthCallback,
  logout,
  signIn,
  signUp,
  startGoogleOAuth,
} from '../lib/bff-auth.mjs';
import { POST as routeSignin } from '../app/api/auth/signin/route.js';
import { POST as routeSignup } from '../app/api/auth/signup/route.js';
import { POST as routeLogout } from '../app/api/auth/logout/route.js';
import { GET as routeSession } from '../app/api/auth/session/route.js';
import { GET as routeOAuthApi } from '../app/api/auth/oauth/google/route.js';
import { GET as routeOAuthAuth } from '../app/auth/oauth/google/authorize/route.js';
import { GET as routeWebCallback } from '../app/auth/web-callback/route.js';

async function withEnv(vars, fn) {
  const previous = new Map();
  for (const key of Object.keys(vars)) {
    previous.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeJwt(expSeconds, sub = 'user-1') {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub, exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function postJson(url, body, headers = {}) {
  return new Request(url, {
    method: 'POST',
    headers: {
      origin: new URL(url).origin,
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('getApiUrl and getEffectiveOrigin validate URLs and prevent X-Forwarded-Host spoofing', () => {
  assert.equal(getApiUrl(), 'https://api.volcano.dev');
  assert.equal(getApiUrl('https://mock.volcano.test///'), 'https://mock.volcano.test');
  assert.throws(() => getApiUrl('ftp://evil.test'));
  assert.throws(() => getApiUrl('https://user:pass@evil.test'));

  const direct = new Request('https://cobo.example/api/auth/signin', {
    headers: { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'http' },
  });
  assert.equal(getEffectiveOrigin(direct), 'https://cobo.example');

  const proxied = new Request('http://0.0.0.0:3000/api/auth/signin', {
    headers: { 'x-forwarded-host': 'app.cobo.mx', 'x-forwarded-proto': 'https' },
  });
  assert.equal(getEffectiveOrigin(proxied), 'https://app.cobo.mx');

  const multiProto = new Request('http://[::]:3000/api/auth/signin', {
    headers: { 'x-forwarded-host': 'app.cobo.mx', 'x-forwarded-proto': 'https, http' },
  });
  assert.equal(getEffectiveOrigin(multiProto), null);
});

test('signIn enforces CSRF, anonKey fail-closed, sets HttpOnly cookies, and hides raw tokens', async () => {
  const neverFetcher = () => assert.fail('unexpected upstream call');
  assert.equal(
    (await signIn(postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'pw' }, { origin: 'https://evil.test' }), { anonKey: 'anon', fetcher: neverFetcher })).status,
    403
  );
  assert.equal(
    (await signIn(postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'pw' }, { 'sec-fetch-site': 'cross-site' }), { anonKey: 'anon', fetcher: neverFetcher })).status,
    403
  );
  assert.equal(
    (await signIn(postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'pw' }), { anonKey: '', fetcher: neverFetcher })).status,
    503
  );
  assert.equal(
    (await signIn(postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'pw' }), { anonKey: 'sk-secret', fetcher: neverFetcher })).status,
    503
  );

  // Anon-key 401 maps to 503 instead of invalid credentials
  const badKeyRes = await signIn(
    postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'pw' }),
    {
      anonKey: 'bad-anon',
      fetcher: async () => Response.json({ error: 'invalid anon key' }, { status: 401 }),
    }
  );
  assert.equal(badKeyRes.status, 503);

  // Successful signIn on HTTPS sets Secure cookies and returns safe user without tokens
  const resHttps = await signIn(
    postJson('https://cobo.test/api/auth/signin', { email: '  Merchant@Example.com ', password: 'super-secret-password' }),
    {
      anonKey: 'test-anon',
      apiUrl: 'https://mock.volcano.test/',
      fetcher: async (url, init) => {
        assert.equal(url, 'https://mock.volcano.test/auth/signin');
        assert.equal(init.headers.Authorization, 'Bearer test-anon');
        assert.equal(init.redirect, 'error');
        assert.deepEqual(JSON.parse(init.body), {
          email: 'merchant@example.com',
          password: 'super-secret-password',
        });
        return Response.json({
          access_token: 'jwt-access-secret',
          refresh_token: 'refresh-secret',
          expires_in: 3600,
          user: { id: 'u-1', email: 'merchant@example.com', email_confirmed: true },
        });
      },
    }
  );
  assert.equal(resHttps.status, 200);
  assert.equal(resHttps.headers.get('cache-control'), 'no-store, max-age=0');
  const text = await resHttps.text();
  assert.ok(!text.includes('jwt-access-secret'));
  assert.ok(!text.includes('refresh-secret'));
  assert.deepEqual(JSON.parse(text), {
    authenticated: true,
    user: { id: 'u-1', email: 'merchant@example.com', emailConfirmed: true, userMetadata: null },
  });
  const cookies = resHttps.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /^access_token=jwt-access-secret; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure$/);
  assert.match(cookies[1], /^refresh_token=refresh-secret; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);

  // HTTP localhost omits Secure flag for local E2E
  const resHttp = await signIn(
    postJson('http://127.0.0.1:3000/api/auth/signin', { email: 'm@example.com', password: 'pw' }),
    {
      anonKey: 'test-anon',
      fetcher: async () =>
        Response.json({
          access_token: 'a1',
          refresh_token: 'r1',
          expires_in: 1800,
          user: { id: 'u-1', email: 'm@example.com', email_confirmed: false },
        }),
    }
  );
  assert.equal(resHttp.status, 200);
  for (const c of resHttp.headers.getSetCookie()) {
    assert.ok(!c.includes('Secure'));
  }
});

test('signUp validates password length (15..128 NFC) and returns 201 without cookies', async () => {
  const never = { anonKey: 'test-anon', fetcher: () => assert.fail('unexpected fetch') };
  assert.equal(
    (await signUp(postJson('https://cobo.test/api/auth/signup', { email: 'a@b.co', password: 'short' }), never)).status,
    400
  );
  assert.equal(
    (await signUp(postJson('https://cobo.test/api/auth/signup', { email: 'a@b.co', password: 'a'.repeat(129) }), never)).status,
    400
  );

  const okRes = await signUp(
    postJson('https://cobo.test/api/auth/signup', { email: 'new@cobo.mx', password: 'a'.repeat(15) }),
    {
      anonKey: 'test-anon',
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.volcano.dev/auth/signup');
        assert.equal(init.headers.Authorization, 'Bearer test-anon');
        return Response.json({ confirmation_required: true, message: 'Check your email' }, { status: 201 });
      },
    }
  );
  assert.equal(okRes.status, 201);
  assert.equal(okRes.headers.getSetCookie().length, 0);
  assert.deepEqual(await okRes.json(), { confirmation_required: true, message: 'Check your email' });
});

test('logout uses Bearer anonKey (never access_token) and always clears session cookies', async () => {
  let called = 0;
  const res = await logout(
    new Request('https://cobo.test/api/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://cobo.test',
        cookie: 'access_token=user-jwt; refresh_token=ref-tok-1',
      },
    }),
    {
      anonKey: 'public-anon-key',
      fetcher: async (url, init) => {
        called++;
        assert.equal(url, 'https://api.volcano.dev/auth/logout');
        assert.equal(init.headers.Authorization, 'Bearer public-anon-key');
        assert.deepEqual(JSON.parse(init.body), { refresh_token: 'ref-tok-1' });
        return new Response(null, { status: 204 });
      },
    }
  );
  assert.equal(called, 1);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const cleared = res.headers.getSetCookie();
  assert.equal(cleared.length, 2);
  assert.match(cleared[0], /^access_token=;.*Max-Age=0/);
  assert.match(cleared[1], /^refresh_token=;.*Max-Age=0/);
});

test('getSession verifies via /auth/user, performs proactive & reactive once-only refresh, and clears on revocation', async () => {
  // No cookies -> unauthenticated without calling upstream
  const emptyRes = await getSession(new Request('https://cobo.test/api/auth/session'), {
    anonKey: 'anon',
    fetcher: () => assert.fail('unexpected upstream call'),
  });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { authenticated: false, user: null });

  // Proactive refresh when JWT exp is within 60s
  const nowMs = 1_700_000_000_000;
  const expiringJwt = makeJwt(Math.floor(nowMs / 1000) + 30);
  const calls = [];
  const proactiveRes = await getSession(
    new Request('https://cobo.test/api/auth/session', {
      headers: { cookie: `access_token=${expiringJwt}; refresh_token=r-old` },
    }),
    {
      anonKey: 'anon',
      nowMs,
      fetcher: async (url, init) => {
        calls.push(url);
        if (url.endsWith('/auth/refresh')) {
          assert.equal(init.headers.Authorization, 'Bearer anon');
          return Response.json({ access_token: 'a-new', expires_in: 3600 });
        }
        if (url.endsWith('/auth/user')) {
          assert.equal(init.headers.Authorization, 'Bearer a-new');
          return Response.json({ user: { id: 'u-1', email: 'a@b.co', email_confirmed: true } });
        }
        assert.fail(`unexpected URL ${url}`);
      },
    }
  );
  assert.deepEqual(calls, ['https://api.volcano.dev/auth/refresh', 'https://api.volcano.dev/auth/user']);
  assert.equal(proactiveRes.status, 200);
  const rotated = proactiveRes.headers.getSetCookie();
  assert.ok(rotated.some((c) => c.startsWith('access_token=a-new;')));
  // Preserved old refresh_token when upstream omitted new refresh_token
  assert.ok(rotated.some((c) => c.startsWith('refresh_token=r-old;')));

  // Reactive once-only refresh when /auth/user returns 401 -> refresh fails 401 -> clears cookies
  let refreshCount = 0;
  const revokedRes = await getSession(
    new Request('https://cobo.test/api/auth/session', {
      headers: { cookie: 'access_token=opaque-expired; refresh_token=r-revoked' },
    }),
    {
      anonKey: 'anon',
      fetcher: async (url) => {
        if (url.endsWith('/auth/user')) return new Response(null, { status: 401 });
        if (url.endsWith('/auth/refresh')) {
          refreshCount++;
          return Response.json({ error: 'invalid refresh token' }, { status: 401 });
        }
        assert.fail(`unexpected URL ${url}`);
      },
    }
  );
  assert.equal(refreshCount, 1);
  assert.equal(revokedRes.status, 200);
  assert.deepEqual(await revokedRes.json(), { authenticated: false, user: null });
  const cleared = revokedRes.headers.getSetCookie();
  assert.equal(cleared.length, 2);
  assert.match(cleared[0], /^access_token=;.*Max-Age=0/);
});

test('Google OAuth authorize and web-callback enforce state CSRF, exchange code, and block open redirects', async () => {
  const authRes = await startGoogleOAuth(new Request('https://cobo.test/auth/oauth/google/authorize'), {
    anonKey: 'public-anon',
    apiUrl: 'https://api.volcano.dev',
  });
  assert.equal(authRes.status, 307);
  const location = new URL(authRes.headers.get('location'));
  assert.equal(location.origin, 'https://api.volcano.dev');
  assert.equal(location.pathname, '/auth/oauth/google/authorize');
  assert.equal(location.searchParams.get('anon_key'), 'public-anon');
  assert.equal(location.searchParams.get('redirect_url'), 'https://cobo.test/auth/web-callback');
  assert.equal(location.searchParams.get('response_mode'), 'code');
  const state = location.searchParams.get('client_state');
  assert.match(state, /^[a-f0-9]{64}$/);
  const stateCookie = authRes.headers.getSetCookie()[0];
  assert.match(stateCookie, /^oauth_state=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  const cookiePair = stateCookie.split(';')[0];

  // Duplicate query parameter rejected without exchange
  const dupRes = await handleWebOAuthCallback(
    new Request(`https://cobo.test/auth/web-callback?state=${state}&state=${state}&code=c1`, {
      headers: { cookie: cookiePair },
    }),
    { anonKey: 'public-anon', fetcher: () => assert.fail('unexpected exchange') }
  );
  assert.equal(dupRes.status, 302);
  assert.equal(dupRes.headers.get('location'), '/dashboard?auth_error=invalid_callback');
  assert.match(dupRes.headers.getSetCookie()[0], /^oauth_state=;.*Max-Age=0/);

  // Mismatched state rejected without exchange
  const badStateRes = await handleWebOAuthCallback(
    new Request('https://cobo.test/auth/web-callback?state=wrong&code=c1', {
      headers: { cookie: cookiePair },
    }),
    { anonKey: 'public-anon', fetcher: () => assert.fail('unexpected exchange') }
  );
  assert.equal(badStateRes.status, 302);
  assert.equal(badStateRes.headers.get('location'), '/dashboard?auth_error=invalid_state');

  // 409 email collision maps to account_exists
  const conflictRes = await handleWebOAuthCallback(
    new Request(`https://cobo.test/auth/web-callback?state=${state}&code=c1`, {
      headers: { cookie: cookiePair },
    }),
    {
      anonKey: 'public-anon',
      fetcher: async () => Response.json({ error: 'account exists' }, { status: 409 }),
    }
  );
  assert.equal(conflictRes.status, 302);
  assert.equal(conflictRes.headers.get('location'), '/dashboard?auth_error=account_exists');

  // Successful exchange sets session cookies, clears oauth_state, and prevents open redirect
  const okRes = await handleWebOAuthCallback(
    new Request(`https://cobo.test/auth/web-callback?state=${state}&code=good-code`, {
      headers: { cookie: cookiePair },
    }),
    {
      anonKey: 'public-anon',
      dashboardPath: '//evil.test/steal',
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.volcano.dev/auth/oauth/exchange');
        assert.equal(init.headers.Authorization, 'Bearer public-anon');
        assert.deepEqual(JSON.parse(init.body), {
          code: 'good-code',
          redirect_url: 'https://cobo.test/auth/web-callback',
        });
        return Response.json({
          access_token: 'oauth-jwt',
          refresh_token: 'oauth-refresh',
          expires_in: 3600,
          user: { id: 'u-google', email: 'g@example.com' },
        });
      },
    }
  );
  assert.equal(okRes.status, 302);
  assert.equal(okRes.headers.get('location'), '/dashboard');
  const setCookies = okRes.headers.getSetCookie();
  assert.equal(setCookies.length, 3);
  assert.match(setCookies[0], /^oauth_state=;.*Max-Age=0/);
  assert.match(setCookies[1], /^access_token=oauth-jwt;/);
  assert.match(setCookies[2], /^refresh_token=oauth-refresh;/);
});


test('getEffectiveOrigin, isHttpsRequest, and startGoogleOAuth handle internal Next.js hosts, proxy headers, default ports, and spoof rejection', async () => {
  // Localhost / loopback hosts with Host or no headers
  const localhostWith127 = new Request('http://localhost:3100/api/auth/signin', {
    headers: { host: '127.0.0.1:3100' },
  });
  assert.equal(getEffectiveOrigin(localhostWith127), 'http://127.0.0.1:3100');
  assert.equal(isHttpsRequest(localhostWith127), false);

  const loopbackWithHost = new Request('http://127.0.0.1:3100/api/auth/signin', {
    headers: { host: '127.0.0.1:3100' },
  });
  assert.equal(getEffectiveOrigin(loopbackWithHost), 'http://127.0.0.1:3100');
  assert.equal(isHttpsRequest(loopbackWithHost), false);

  const localhostHost = new Request('http://localhost:3100/api/auth/signin', {
    headers: { host: 'localhost:3100' },
  });
  assert.equal(getEffectiveOrigin(localhostHost), 'http://localhost:3100');

  // Synthetic Requests without host or x-forwarded-host on concrete internal hosts fall back to url.host
  assert.equal(getEffectiveOrigin(new Request('http://localhost:3100/api/auth/signin')), 'http://localhost:3100');
  assert.equal(getEffectiveOrigin(new Request('http://127.0.0.1:3100/api/auth/signin')), 'http://127.0.0.1:3100');
  assert.equal(getEffectiveOrigin(new Request('http://[::1]:3100/api/auth/signin')), 'http://[::1]:3100');

  // Proxied localhost (both http and https internal URL)
  for (const base of ['http://localhost:3100/api/auth/signin', 'https://localhost:3100/api/auth/signin']) {
    const proxied = new Request(base, {
      headers: { 'x-forwarded-host': 'cobo.example.com', 'x-forwarded-proto': 'https' },
    });
    assert.equal(getEffectiveOrigin(proxied), 'https://cobo.example.com');
    assert.equal(isHttpsRequest(proxied), true);
  }

  // Next.js .includes('https') bug defense: multi-value x-forwarded-proto on https://localhost fails closed
  const multiProtoOnHttpsLocalhost = new Request('https://localhost:3100/api/auth/signin', {
    headers: { 'x-forwarded-host': 'cobo.example.com', 'x-forwarded-proto': 'https, http' },
  });
  assert.equal(getEffectiveOrigin(multiProtoOnHttpsLocalhost), null);
  assert.equal(isHttpsRequest(multiProtoOnHttpsLocalhost), false);

  // Default ports (:443 on https, :80 on http) normalize cleanly
  assert.equal(
    getEffectiveOrigin(
      new Request('http://0.0.0.0:3000/api/auth/signin', {
        headers: { 'x-forwarded-host': 'app.cobo.mx:443', 'x-forwarded-proto': 'https' },
      })
    ),
    'https://app.cobo.mx'
  );
  assert.equal(
    getEffectiveOrigin(
      new Request('http://0.0.0.0:3000/api/auth/signin', {
        headers: { 'x-forwarded-host': 'app.cobo.mx:80', 'x-forwarded-proto': 'http' },
      })
    ),
    'http://app.cobo.mx'
  );

  // Unspecified bind hosts fail closed on missing, empty, multi-value, or invalid proto/host
  assert.equal(getEffectiveOrigin(new Request('http://0.0.0.0:3000/api/auth/signin')), null);
  assert.equal(getEffectiveOrigin(new Request('http://[::]:3000/api/auth/signin')), null);
  assert.equal(
    getEffectiveOrigin(
      new Request('http://0.0.0.0:3000/api/auth/signin', {
        headers: { 'x-forwarded-host': 'a.test, b.test', 'x-forwarded-proto': 'https' },
      })
    ),
    null
  );
  assert.equal(
    getEffectiveOrigin(
      new Request('http://0.0.0.0:3000/api/auth/signin', {
        headers: { 'x-forwarded-host': '', host: 'app.cobo.mx', 'x-forwarded-proto': 'https' },
      })
    ),
    null
  );
  assert.equal(
    getEffectiveOrigin(
      new Request('http://0.0.0.0:3000/api/auth/signin', {
        headers: { 'x-forwarded-host': 'app.cobo.mx', 'x-forwarded-proto': 'ftp' },
      })
    ),
    null
  );

  // Explicit public URL ignores forwarded headers and rejects spoofed Origin
  const publicSpoofed = new Request('https://cobo.example/api/auth/signin', {
    method: 'POST',
    headers: {
      origin: 'https://evil.test',
      'x-forwarded-host': 'evil.test',
      'x-forwarded-proto': 'http',
    },
  });
  assert.equal(getEffectiveOrigin(publicSpoofed), 'https://cobo.example');
  assert.equal(isHttpsRequest(publicSpoofed), true);
  assert.equal(checkSameOriginPost(publicSpoofed), false);

  // Container process.env.HOSTNAME detection (restored in finally via withEnv)
  await withEnv({ HOSTNAME: 'pod-abc123' }, () => {
    const podProxied = new Request('http://pod-abc123:3000/api/auth/signin', {
      headers: { 'x-forwarded-host': 'cobo.example.com', 'x-forwarded-proto': 'https' },
    });
    assert.equal(getEffectiveOrigin(podProxied), 'https://cobo.example.com');
    assert.equal(isHttpsRequest(podProxied), true);

    const podDirect = new Request('http://pod-abc123:3000/api/auth/signin');
    assert.equal(getEffectiveOrigin(podDirect), 'http://pod-abc123:3000');
    assert.equal(isHttpsRequest(podDirect), false);
  });

  // startGoogleOAuth on localhost behind TLS reverse proxy uses forwarded origin & Secure cookie
  const oauthRes = await startGoogleOAuth(
    new Request('http://localhost:3100/auth/oauth/google/authorize', {
      headers: { 'x-forwarded-host': 'app.cobo.mx', 'x-forwarded-proto': 'https' },
    }),
    { anonKey: 'public-anon', apiUrl: 'https://api.volcano.dev' }
  );
  assert.equal(oauthRes.status, 307);
  const oauthLoc = new URL(oauthRes.headers.get('location'));
  assert.equal(oauthLoc.searchParams.get('redirect_url'), 'https://app.cobo.mx/auth/web-callback');
  assert.match(oauthRes.headers.getSetCookie()[0], /; Secure$/);
});

test('auth routes fail closed via process.env.COBO_AUTH_ANON_KEY (unset, whitespace, sk-*) and logout clears cookies without calling upstream', async () => {
  let upstreamHits = 0;
  const nonExpiringJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600);

  await withMockServer((_req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ user: { id: 'u-1', email: 'a@b.co' } }));
  }, async (serverUrl) => {
    for (const badKey of [undefined, '   \t  ', 'sk-service-key']) {
      await withEnv({ COBO_AUTH_ANON_KEY: badKey, VOLCANO_API_URL: serverUrl }, async () => {
        const sessValid = await routeSession(
          new Request('https://cobo.test/api/auth/session', {
            headers: { cookie: `access_token=${nonExpiringJwt}` },
          })
        );
        assert.equal(sessValid.status, 503);
        assert.equal((await sessValid.json()).error.code, 'UNAVAILABLE');
        assert.equal(sessValid.headers.getSetCookie().length, 0);

        const sessEmpty = await routeSession(new Request('https://cobo.test/api/auth/session'));
        assert.equal(sessEmpty.status, 503);
        assert.equal((await sessEmpty.json()).error.code, 'UNAVAILABLE');

        const signinRes = await routeSignin(
          postJson('https://cobo.test/api/auth/signin', { email: 'a@b.co', password: 'password-1234567' })
        );
        assert.equal(signinRes.status, 503);

        const signupRes = await routeSignup(
          postJson('https://cobo.test/api/auth/signup', { email: 'a@b.co', password: 'password-1234567' })
        );
        assert.equal(signupRes.status, 503);

        const oauthApiRes = await routeOAuthApi(new Request('https://cobo.test/api/auth/oauth/google'));
        assert.equal(oauthApiRes.status, 503);

        const oauthAuthRes = await routeOAuthAuth(new Request('https://cobo.test/auth/oauth/google/authorize'));
        assert.equal(oauthAuthRes.status, 503);

        const webCbRes = await routeWebCallback(new Request('https://cobo.test/auth/web-callback?state=s&code=c'));
        assert.equal(webCbRes.status, 302);
        assert.equal(webCbRes.headers.get('location'), '/dashboard?auth_error=unavailable');
        assert.match(webCbRes.headers.getSetCookie()[0], /^oauth_state=;.*Max-Age=0/);

        const logoutRes = await routeLogout(
          new Request('https://cobo.test/api/auth/logout', {
            method: 'POST',
            headers: {
              origin: 'https://cobo.test',
              cookie: `access_token=${nonExpiringJwt}; refresh_token=r1`,
            },
          })
        );
        assert.equal(logoutRes.status, 200);
        assert.deepEqual(await logoutRes.json(), { ok: true });
        const cleared = logoutRes.headers.getSetCookie();
        assert.equal(cleared.length, 2);
        assert.match(cleared[0], /^access_token=;.*Max-Age=0/);
        assert.match(cleared[1], /^refresh_token=;.*Max-Age=0/);
      });
    }
    assert.equal(upstreamHits, 0);
  });
});

test('auth route handlers complete happy-path signin, signup, session, OAuth round-trip, and logout against mock Volcano', async () => {
  const seen = [];
  const validJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600);

  await withMockServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (req.url === '/auth/signin') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validJwt,
            refresh_token: 'r-happy',
            expires_in: 3600,
            user: { id: 'u-happy', email: 'm@cobo.mx', email_confirmed: true },
          })
        );
        return;
      }
      if (req.url === '/auth/signup') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ confirmation_required: true, message: 'Check email' }));
        return;
      }
      if (req.url === '/auth/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: { id: 'u-happy', email: 'm@cobo.mx', email_confirmed: true } }));
        return;
      }
      if (req.url === '/auth/oauth/exchange') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validJwt,
            refresh_token: 'r-oauth',
            expires_in: 3600,
            user: { id: 'u-oauth', email: 'g@cobo.mx', email_confirmed: true },
          })
        );
        return;
      }
      if (req.url === '/auth/logout') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }, async (serverUrl) => {
    await withEnv({ COBO_AUTH_ANON_KEY: 'public-anon-key', VOLCANO_API_URL: serverUrl }, async () => {
      const signInRes = await routeSignin(
        postJson('http://127.0.0.1:3100/api/auth/signin', { email: 'm@cobo.mx', password: 'password-1234567' })
      );
      assert.equal(signInRes.status, 200);
      assert.equal((await signInRes.json()).user.id, 'u-happy');

      const signUpRes = await routeSignup(
        postJson('http://127.0.0.1:3100/api/auth/signup', { email: 'new@cobo.mx', password: 'password-1234567' })
      );
      assert.equal(signUpRes.status, 201);

      const sessRes = await routeSession(
        new Request('http://127.0.0.1:3100/api/auth/session', {
          headers: { cookie: `access_token=${validJwt}; refresh_token=r-happy` },
        })
      );
      assert.equal(sessRes.status, 200);
      assert.deepEqual(await sessRes.json(), {
        authenticated: true,
        user: { id: 'u-happy', email: 'm@cobo.mx', emailConfirmed: true, userMetadata: null },
      });

      const oauthStartRes = await routeOAuthAuth(
        new Request('http://localhost:3100/auth/oauth/google/authorize', {
          headers: { 'x-forwarded-host': 'app.cobo.mx', 'x-forwarded-proto': 'https' },
        })
      );
      assert.equal(oauthStartRes.status, 307);
      const startLoc = new URL(oauthStartRes.headers.get('location'));
      const state = startLoc.searchParams.get('client_state');
      const stateCookiePair = oauthStartRes.headers.getSetCookie()[0].split(';')[0];

      const cbRes = await routeWebCallback(
        new Request(`https://app.cobo.mx/auth/web-callback?state=${state}&code=code-123`, {
          headers: { cookie: stateCookiePair },
        })
      );
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), '/dashboard');

      const logoutRes = await routeLogout(
        new Request('http://127.0.0.1:3100/api/auth/logout', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1:3100',
            cookie: `access_token=${validJwt}; refresh_token=r-oauth`,
          },
        })
      );
      assert.equal(logoutRes.status, 200);
      assert.deepEqual(await logoutRes.json(), { ok: true });
    });
  });

  assert.deepEqual(
    seen.map((s) => s.url),
    ['/auth/signin', '/auth/signup', '/auth/user', '/auth/oauth/exchange', '/auth/logout']
  );
  assert.equal(seen[4].auth, 'Bearer public-anon-key');
});