import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RPC_ALLOWLIST, proxyRpc } from '../lib/bff-rpc.mjs';
import { POST as routeRpc } from '../app/api/rpc/[functionName]/route.js';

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

function rpcRequest(fn, body, headers = {}) {
  return new Request(`https://cobo.test/api/rpc/${fn}`, {
    method: 'POST',
    headers: {
      origin: 'https://cobo.test',
      'content-type': 'application/json',
      cookie: 'access_token=tok-1; refresh_token=ref-1',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('RPC allowlist covers merchant functions and rejects non-allowlisted functions before upstream', async () => {
  assert.equal(RPC_ALLOWLIST.size, 32);
  const expected = [
    'merchant-me', 'merchant-profile-upsert', 'bank-account-submit',
    'products-list', 'products-upsert', 'products-archive', 'products-import',
    'product-photo-prepare', 'product-photo-attach', 'product-photo-remove',
    'sales-create', 'sales-get', 'sales-list', 'sales-report', 'demo-controls',
    'sheets-connect', 'sheets-sync', 'sheets-disconnect', 'account-delete',
    'categories-list', 'categories-upsert', 'categories-archive', 'merchant-settings-update',
    'pey-account-connect', 'shopify-status', 'shopify-connect', 'shopify-refresh', 'shopify-disconnect',
    'sales-pending', 'sales-cancel', 'sales-share', 'categories-reorder',
  ];
  for (const name of expected) {
    assert.ok(RPC_ALLOWLIST.has(name), `missing ${name}`);
  }

  const never = { anonKey: 'anon', fetcher: () => assert.fail('unexpected upstream call') };
  for (const blocked of ['pey-webhook', 'reconcile-payments', 'notifications-dispatch', 'admin-reset', '../secret']) {
    const res = await proxyRpc(rpcRequest(blocked, {}), { functionName: blocked, ...never });
    assert.equal(res.status, 404);
  }
});

test('RPC proxy validates CSRF, body bounds, shape, strips __volcano_* keys, and requires session', async () => {
  const never = { anonKey: 'anon', fetcher: () => assert.fail('unexpected upstream call') };

  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', {}, { origin: 'https://evil.test' }), { functionName: 'merchant-me', ...never })).status,
    403
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', {}, { 'sec-fetch-site': 'cross-site' }), { functionName: 'merchant-me', ...never })).status,
    403
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', {}, { 'content-type': 'text/plain' }), { functionName: 'merchant-me', ...never })).status,
    415
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', { extra: 1 }), { functionName: 'merchant-me', ...never })).status,
    400
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', { payload: ['not-object'] }), { functionName: 'merchant-me', ...never })).status,
    400
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', { payload: { big: 'x'.repeat(513 * 1024) } }), { functionName: 'merchant-me', ...never })).status,
    413
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', {}, { cookie: '' }), { functionName: 'merchant-me', ...never })).status,
    401
  );
  assert.equal(
    (await proxyRpc(rpcRequest('merchant-me', {}), { functionName: 'merchant-me', anonKey: 'sk-bad', fetcher: never.fetcher })).status,
    503
  );

  const res = await proxyRpc(
    rpcRequest('sales-create', {
      payload: {
        amountCents: 1500,
        idempotencyKey: 'idem-123',
        __volcano_auth: { user_id: 'attacker' },
        __volcano_http: { ip: '1.2.3.4' },
      },
    }),
    {
      functionName: 'sales-create',
      anonKey: 'anon',
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.volcano.dev/functions/sales-create/invoke');
        assert.equal(init.headers.Authorization, 'Bearer tok-1');
        assert.deepEqual(JSON.parse(init.body), {
          payload: { amountCents: 1500, idempotencyKey: 'idem-123' },
        });
        return Response.json({ sale: { id: 'sale-1' } }, { status: 200 });
      },
    }
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  assert.deepEqual(await res.json(), { sale: { id: 'sale-1' } });
});

test('RPC proxy refreshes once on 401 preserving idempotencyKey, and normalizes CoBo vs non-CoBo errors', async () => {
  const seenAuth = [];
  const seenBodies = [];
  const res = await proxyRpc(
    rpcRequest('sales-create', { payload: { idempotencyKey: 'idem-xyz', items: [] } }),
    {
      functionName: 'sales-create',
      anonKey: 'anon',
      fetcher: async (url, init) => {
        if (url.endsWith('/functions/sales-create/invoke')) {
          seenAuth.push(init.headers.Authorization);
          seenBodies.push(JSON.parse(init.body));
          if (seenAuth.length === 1) return new Response(null, { status: 401 });
          return Response.json({ sale: { id: 'sale-ok' } });
        }
        if (url.endsWith('/auth/refresh')) {
          return Response.json({ access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 3600 });
        }
        assert.fail(`unexpected URL ${url}`);
      },
    }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-2']);
  assert.deepEqual(seenBodies, [
    { payload: { idempotencyKey: 'idem-xyz', items: [] } },
    { payload: { idempotencyKey: 'idem-xyz', items: [] } },
  ]);
  assert.equal(res.headers.getSetCookie().length, 2);

  // Preserves CoBo error envelope
  const coboErrRes = await proxyRpc(rpcRequest('products-upsert', { payload: { name: '' } }), {
    functionName: 'products-upsert',
    anonKey: 'anon',
    fetcher: async () =>
      Response.json(
        { error: { code: 'VALIDATION_FAILED', message: 'Invalid name', retryable: false, details: { field: 'name' } } },
        { status: 400 }
      ),
  });
  assert.equal(coboErrRes.status, 400);
  assert.deepEqual(await coboErrRes.json(), {
    error: { code: 'VALIDATION_FAILED', message: 'Invalid name', retryable: false, details: { field: 'name' } },
  });

  // Normalizes non-CoBo upstream error body to TRANSPORT_ERROR
  const badGatewayRes = await proxyRpc(rpcRequest('products-list', {}), {
    functionName: 'products-list',
    anonKey: 'anon',
    fetcher: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
  });
  assert.equal(badGatewayRes.status, 502);
  const badJson = await badGatewayRes.json();
  assert.equal(badJson.error.code, 'TRANSPORT_ERROR');
  assert.equal(badJson.error.retryable, true);
});


test('RPC route handler fails closed (503) via process.env.COBO_AUTH_ANON_KEY when unset, whitespace, or sk-*', async () => {
  let upstreamHits = 0;
  await withMockServer((_req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, async (serverUrl) => {
    for (const badKey of [undefined, '   \t  ', 'sk-service-key']) {
      await withEnv({ COBO_AUTH_ANON_KEY: badKey, VOLCANO_API_URL: serverUrl }, async () => {
        const res = await routeRpc(rpcRequest('merchant-me', {}), {
          params: Promise.resolve({ functionName: 'merchant-me' }),
        });
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
        assert.equal((await res.json()).error.code, 'UNAVAILABLE');
      });
    }
    assert.equal(upstreamHits, 0);
  });
});

test('RPC route handler executes happy path and once-only 401 refresh retry via process.env', async () => {
  const seenAuth = [];
  await withMockServer((req, res) => {
    if (req.url === '/functions/merchant-me/invoke') {
      seenAuth.push(req.headers.authorization);
      if (seenAuth.length === 1) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'expired' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ merchant: { id: 'm-1' } }));
      return;
    }
    if (req.url === '/auth/refresh') {
      assert.equal(req.headers.authorization, 'Bearer public-anon-key');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'tok-refreshed', refresh_token: 'ref-2', expires_in: 3600 }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, async (serverUrl) => {
    await withEnv({ COBO_AUTH_ANON_KEY: 'public-anon-key', VOLCANO_API_URL: serverUrl }, async () => {
      const res = await routeRpc(rpcRequest('merchant-me', { payload: {} }), {
        params: Promise.resolve({ functionName: 'merchant-me' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { merchant: { id: 'm-1' } });
      assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-refreshed']);
      assert.equal(res.headers.getSetCookie().length, 2);
    });
  });
});
test('AWS RPC refreshes the session only at Volcano and retries the same sale', async () => {
  const seen = [];
  const payload = { idempotencyKey: 'same-sale' };
  await withEnv({ COBO_APPLICATION_BASE_URL: 'https://demo.example.org/api' }, async () => {
    const res = await proxyRpc(rpcRequest('sales-create', { payload }), {
      functionName: 'sales-create', anonKey: 'public-anon',
      fetcher: async (url, init) => {
        seen.push(url);
        if (url.endsWith('/auth/refresh')) {
          return Response.json({ access_token: 'fresh-token', refresh_token: 'next-refresh', expires_in: 3600 });
        }
        assert.deepEqual(JSON.parse(init.body), { payload });
        return seen.length === 1 ? new Response(null, { status: 401 }) : Response.json({ ok: true });
      },
    });
    assert.equal(res.status, 200);
  });
  assert.deepEqual(seen, ['https://demo.example.org/api/functions/sales-create/invoke',
    'https://api.volcano.dev/auth/refresh', 'https://demo.example.org/api/functions/sales-create/invoke']);
});
