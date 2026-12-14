import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { proxyPhotoDownload, proxyPhotoUpload, validatePhotoPath } from '../lib/bff-photos.mjs';
import { GET as routePhotoDownload } from '../app/api/photos/[...path]/route.js';
import { POST as routePhotoUpload } from '../app/api/photos/upload/route.js';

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

test('validatePhotoPath rejects traversal, bad extensions, and non-products prefixes', () => {
  for (const bad of [
    ['..', 'products', 'p1', 'u1.jpg'],
    ['user-a', 'products', '.', 'u1.jpg'],
    ['user-a', 'other', 'p1', 'u1.jpg'],
    ['user-a', 'products', 'u1.svg'],
    ['user-a', 'products', 'p1', 'u1.html'],
    ['user-a', 'products'],
  ]) {
    assert.equal(validatePhotoPath(bad).ok, false);
  }
  assert.equal(
    validatePhotoPath(['user-a', 'products', 'p1', 'u1.jpg'], {
      rawPathname: '/api/photos/user-a/products/%2e%2e/u1.jpg',
    }).ok,
    false
  );
  assert.equal(
    validatePhotoPath(['user-a', 'products', 'p1', 'u1.jpg'], {
      rawPathname: '/api/photos/user-a/products//p1/u1.jpg',
    }).ok,
    false
  );
  const ok = validatePhotoPath('User-A/products/prod-1/up-1.JPG');
  assert.equal(ok.ok, true);
  assert.equal(ok.expectedMime, 'image/jpeg');
});

test('proxyPhotoDownload verifies caller via /auth/user, blocks cross-tenant, streams 200 with PHOTO_SECURITY_HEADERS, and no-store on errors', async () => {
  const never = { anonKey: 'anon', fetcher: () => assert.fail('unexpected upstream call') };

  // Rejects cross-site GET
  assert.equal(
    (
      await proxyPhotoDownload(
        new Request('https://cobo.test/api/photos/user-a/products/p1/u1.jpg', {
          headers: { 'sec-fetch-site': 'cross-site', cookie: 'access_token=t1' },
        }),
        { path: ['user-a', 'products', 'p1', 'u1.jpg'], ...never }
      )
    ).status,
    403
  );

  // Rejects cross-tenant path before calling storage
  const crossTenantRes = await proxyPhotoDownload(
    new Request('https://cobo.test/api/photos/user-b/products/p1/u1.jpg', {
      headers: { cookie: 'access_token=t1' },
    }),
    {
      path: ['user-b', 'products', 'p1', 'u1.jpg'],
      anonKey: 'anon',
      fetcher: async (url) => {
        if (url.endsWith('/auth/user')) {
          return Response.json({ user: { id: 'user-a' } });
        }
        assert.fail(`storage should not be fetched for cross-tenant path (${url})`);
      },
    }
  );
  assert.equal(crossTenantRes.status, 403);
  assert.equal(crossTenantRes.headers.get('cache-control'), 'no-store, max-age=0');

  // Rejects unsafe non-image upstream Content-Type (e.g. text/html or image/svg+xml)
  const badMimeRes = await proxyPhotoDownload(
    new Request('https://cobo.test/api/photos/user-a/products/p1/u1.jpg', {
      headers: { cookie: 'access_token=t1' },
    }),
    {
      path: ['user-a', 'products', 'p1', 'u1.jpg'],
      anonKey: 'anon',
      fetcher: async (url) => {
        if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'user-a' } });
        return new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
      },
    }
  );
  assert.equal(badMimeRes.status, 502);
  assert.equal(badMimeRes.headers.get('cache-control'), 'no-store, max-age=0');

  // Successful download with reactive 401 refresh on storage fetch
  let storageCalls = 0;
  const okRes = await proxyPhotoDownload(
    new Request('https://cobo.test/api/photos/user-a/products/p1/u1.png', {
      headers: { cookie: 'access_token=t1; refresh_token=r1' },
    }),
    {
      path: ['user-a', 'products', 'p1', 'u1.png'],
      anonKey: 'anon',
      fetcher: async (url, init) => {
        if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'USER-A' } });
        if (url.endsWith('/auth/refresh')) {
          return Response.json({ access_token: 't2', refresh_token: 'r2', expires_in: 3600 });
        }
        if (url === 'https://api.volcano.dev/storage/product-photos/user-a/products/p1/u1.png') {
          storageCalls++;
          if (storageCalls === 1) {
            assert.equal(init.headers.Authorization, 'Bearer t1');
            return new Response(null, { status: 401 });
          }
          assert.equal(init.headers.Authorization, 'Bearer t2');
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': '4' },
          });
        }
        assert.fail(`unexpected URL ${url}`);
      },
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(okRes.headers.get('vary'), 'Cookie');
  assert.equal(okRes.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'; sandbox");
  assert.equal(okRes.headers.get('content-type'), 'image/png');
  assert.equal(okRes.headers.getSetCookie().length, 2);
  assert.deepEqual(new Uint8Array(await okRes.arrayBuffer()), new Uint8Array([137, 80, 78, 71]));
});

test('proxyPhotoUpload validates CSRF, auth, path ownership, MIME/size, and retries once with identical bytes on 401', async () => {
  const makeUploadReq = (path, fileBytes, mime, headers = {}) => {
    const form = new FormData();
    if (path !== null) form.set('path', path);
    if (fileBytes !== null) form.set('file', new Blob([fileBytes], { type: mime }), 'photo.jpg');
    return new Request('https://cobo.test/api/photos/upload', {
      method: 'POST',
      headers: {
        origin: 'https://cobo.test',
        cookie: 'access_token=t1; refresh_token=r1',
        ...headers,
      },
      body: form,
    });
  };

  // Cross-origin rejected
  assert.equal(
    (
      await proxyPhotoUpload(
        makeUploadReq('user-a/products/p1/u1.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg', {
          origin: 'https://evil.test',
        }),
        { anonKey: 'anon', fetcher: () => assert.fail('unexpected upstream call') }
      )
    ).status,
    403
  );

  // Unauthenticated rejected before form parsing
  assert.equal(
    (
      await proxyPhotoUpload(
        makeUploadReq('user-a/products/p1/u1.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg', { cookie: '' }),
        { anonKey: 'anon', fetcher: () => assert.fail('unexpected upstream call') }
      )
    ).status,
    401
  );

  // Cross-tenant upload path rejected with 403
  assert.equal(
    (
      await proxyPhotoUpload(
        makeUploadReq('user-b/products/p1/u1.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg'),
        {
          anonKey: 'anon',
          fetcher: async (url) => {
            if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'user-a' } });
            assert.fail(`unexpected URL ${url}`);
          },
        }
      )
    ).status,
    403
  );

  // MIME/extension mismatch rejected with 400
  assert.equal(
    (
      await proxyPhotoUpload(
        makeUploadReq('user-a/products/p1/u1.png', new Uint8Array([1, 2, 3]), 'image/jpeg'),
        {
          anonKey: 'anon',
          fetcher: async (url) => {
            if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'user-a' } });
            assert.fail(`unexpected URL ${url}`);
          },
        }
      )
    ).status,
    400
  );

  // Oversized file (> 5 MiB) rejected with 413
  assert.equal(
    (
      await proxyPhotoUpload(
        makeUploadReq('user-a/products/p1/u1.jpg', new Uint8Array(5 * 1024 * 1024 + 1), 'image/jpeg'),
        {
          anonKey: 'anon',
          fetcher: async (url) => {
            if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'user-a' } });
            assert.fail(`unexpected URL ${url}`);
          },
        }
      )
    ).status,
    413
  );

  // Successful upload with once-only 401 refresh retry preserves exact bytes
  const payloadBytes = new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4]);
  let uploadAttempts = 0;
  const okRes = await proxyPhotoUpload(
    makeUploadReq('user-a/products/p1/u1.jpg', payloadBytes, 'image/jpeg'),
    {
      anonKey: 'anon',
      fetcher: async (url, init) => {
        if (url.endsWith('/auth/user')) return Response.json({ user: { id: 'user-a' } });
        if (url.endsWith('/auth/refresh')) {
          return Response.json({ access_token: 't2', refresh_token: 'r2', expires_in: 3600 });
        }
        if (url === 'https://api.volcano.dev/storage/product-photos/user-a/products/p1/u1.jpg') {
          uploadAttempts++;
          const uploadedFile = init.body.get('file');
          assert.ok(uploadedFile);
          assert.deepEqual(new Uint8Array(await uploadedFile.arrayBuffer()), payloadBytes);
          if (uploadAttempts === 1) {
            assert.equal(init.headers.Authorization, 'Bearer t1');
            return new Response(null, { status: 401 });
          }
          assert.equal(init.headers.Authorization, 'Bearer t2');
          return Response.json({ name: 'user-a/products/p1/u1.jpg', size: payloadBytes.byteLength }, { status: 201 });
        }
        assert.fail(`unexpected URL ${url}`);
      },
    }
  );
  assert.equal(uploadAttempts, 2);
  assert.equal(okRes.status, 201);
  assert.equal(okRes.headers.getSetCookie().length, 2);
  assert.deepEqual(await okRes.json(), { name: 'user-a/products/p1/u1.jpg', size: payloadBytes.byteLength });
});


function makeUploadRouteRequest(path, bytes = new Uint8Array([255, 216, 255, 224]), cookie = 'access_token=t1') {
  const form = new FormData();
  form.set('path', path);
  form.set('file', new Blob([bytes], { type: 'image/jpeg' }), 'a.jpg');
  return new Request('https://cobo.test/api/photos/upload', {
    method: 'POST',
    headers: {
      origin: 'https://cobo.test',
      cookie,
    },
    body: form,
  });
}

test('photo routes fail closed (503) via process.env.COBO_AUTH_ANON_KEY when unset, whitespace, or sk-* with valid access_token', async () => {
  let upstreamHits = 0;
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const nonExpiringJwt = `${header}.${payload}.sig`;

  await withMockServer((req, res) => {
    upstreamHits++;
    if (req.url === '/auth/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ user: { id: 'u1' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(Buffer.from([255, 216, 255, 224]));
  }, async (serverUrl) => {
    for (const badKey of [undefined, '   \t  ', 'sk-service-key']) {
      await withEnv({ COBO_AUTH_ANON_KEY: badKey, VOLCANO_API_URL: serverUrl }, async () => {
        const downRes = await routePhotoDownload(
          new Request('https://cobo.test/api/photos/u1/products/p1/a.jpg', {
            headers: { cookie: `access_token=${nonExpiringJwt}` },
          }),
          { params: Promise.resolve({ path: ['u1', 'products', 'p1', 'a.jpg'] }) }
        );
        assert.equal(downRes.status, 503);
        assert.equal(downRes.headers.get('cache-control'), 'no-store, max-age=0');
        assert.equal((await downRes.json()).error.code, 'UNAVAILABLE');

        const upRes = await routePhotoUpload(
          makeUploadRouteRequest('u1/products/p1/a.jpg', new Uint8Array([255, 216, 255, 224]), `access_token=${nonExpiringJwt}`)
        );
        assert.equal(upRes.status, 503);
        assert.equal(upRes.headers.get('cache-control'), 'no-store, max-age=0');
        assert.equal((await upRes.json()).error.code, 'UNAVAILABLE');
      });
    }
    assert.equal(upstreamHits, 0);
  });
});

test('photo routes execute happy path and 401 refresh retry via process.env', async () => {
  let downloadStorageHits = 0;
  let uploadStorageHits = 0;
  await withMockServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/auth/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: { id: 'u1' } }));
        return;
      }
      if (req.url === '/auth/refresh') {
        assert.equal(req.headers.authorization, 'Bearer public-anon-key');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 't2', refresh_token: 'r2', expires_in: 3600 }));
        return;
      }
      if (req.url === '/storage/product-photos/u1/products/p1/a.jpg' && req.method === 'GET') {
        downloadStorageHits++;
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': '4' });
        res.end(Buffer.from([255, 216, 255, 224]));
        return;
      }
      if (req.url === '/storage/product-photos/u1/products/p1/a.jpg' && req.method === 'POST') {
        uploadStorageHits++;
        if (uploadStorageHits === 1) {
          assert.equal(req.headers.authorization, 'Bearer t1');
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'expired' }));
          return;
        }
        assert.equal(req.headers.authorization, 'Bearer t2');
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'u1/products/p1/a.jpg', size: 4 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }, async (serverUrl) => {
    await withEnv({ COBO_AUTH_ANON_KEY: 'public-anon-key', VOLCANO_API_URL: serverUrl }, async () => {
      const downRes = await routePhotoDownload(
        new Request('https://cobo.test/api/photos/u1/products/p1/a.jpg', {
          headers: { cookie: 'access_token=t1; refresh_token=r1' },
        }),
        { params: Promise.resolve({ path: ['u1', 'products', 'p1', 'a.jpg'] }) }
      );
      assert.equal(downRes.status, 200);
      assert.equal(downloadStorageHits, 1);
      assert.deepEqual(new Uint8Array(await downRes.arrayBuffer()), new Uint8Array([255, 216, 255, 224]));

      const upRes = await routePhotoUpload(
        makeUploadRouteRequest('u1/products/p1/a.jpg', new Uint8Array([255, 216, 255, 224]), 'access_token=t1; refresh_token=r1')
      );
      assert.equal(upRes.status, 201);
      assert.equal(uploadStorageHits, 2);
      assert.equal(upRes.headers.getSetCookie().length, 2);
      assert.deepEqual(await upRes.json(), { name: 'u1/products/p1/a.jpg', size: 4 });
    });
  });
});