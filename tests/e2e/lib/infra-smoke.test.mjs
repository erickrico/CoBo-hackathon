import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertSafePgUrl } from './db.mjs';
import { createE2EContext } from './env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const requireFromHere = createRequire(import.meta.url);

const peySchemas = requireFromHere(path.resolve(REPO_ROOT, 'volcano/functions/_shared/pey/schemas.js'));
const peyWebhooks = requireFromHere(path.resolve(REPO_ROOT, 'volcano/functions/_shared/pey/webhooks.js'));
const backendStorage = requireFromHere(path.resolve(REPO_ROOT, 'volcano/functions/_shared/backend/storage.js'));

function base64UrlEncode(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signApnsEs256Jwt({ keyId, teamId, privateKeyPem, iat = Math.floor(Date.now() / 1000) }) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const payload = base64UrlEncode(JSON.stringify({ iss: teamId, iat }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

describe('E2E-0 Infrastructure Smoke', () => {
  let ctx;

  before(async () => {
    ctx = await createE2EContext();
  });

  after(async () => {
    if (ctx) await ctx.cleanup();
  });

  test('1. Throwaway Postgres DB isolation, dynamic migrations, and app_user RLS enforcement', async () => {
    const parsedUrl = new URL(ctx.urls.pg);
    assert.notEqual(parsedUrl.port, '5432', 'E2E Postgres must not run on shared port 5432');
    assert.throws(
      () => assertSafePgUrl('postgres://postgres:test@127.0.0.1:5432/app'),
      /reserved for the shared volcano-postgres stack/i
    );

    if (ctx.shared.db.containerName) {
      assert.match(ctx.shared.db.containerName, /^cobo-e2e-pg-/);
      assert.notEqual(ctx.shared.db.containerName, 'volcano-postgres');
    }

    const migrationFiles = fs
      .readdirSync(path.resolve(REPO_ROOT, 'volcano/migrations'))
      .filter((f) => f.endsWith('.sql'));
    assert.ok(migrationFiles.length >= 146, `Expected >= 146 migrations, found ${migrationFiles.length}`);

    const tblCheck = await ctx.dbQuery(`
      SELECT
        to_regclass('public.merchants') AS merchants,
        to_regclass('public.categories') AS categories,
        to_regclass('public.product_imports') AS product_imports,
        to_regclass('public.product_stock_counts') AS product_stock_counts,
        to_regclass('public.sale_category_totals') AS sale_category_totals
    `);
    assert.ok(tblCheck.rows[0].merchants, 'merchants table must exist');
    assert.ok(tblCheck.rows[0].categories, 'categories table must exist');
    assert.ok(tblCheck.rows[0].product_imports, 'product_imports table must exist');
    assert.ok(tblCheck.rows[0].product_stock_counts, 'product_stock_counts view must exist');
    assert.ok(tblCheck.rows[0].sale_category_totals, 'sale_category_totals view must exist');

    // Verify authentic RLS enforcement as app_user
    const userA = await ctx.createAuthUser({ email: ctx.fixtures.makeEmail('rls-a') });
    const userB = await ctx.createAuthUser({ email: ctx.fixtures.makeEmail('rls-b') });

    await ctx.dbQuery(
      `INSERT INTO merchants (user_id, full_name, business_name, email)
       VALUES ($1, 'Alice Merchant', 'Tienda Alice', $2)`,
      [userA.userId, userA.email]
    );

    const seenByA = await ctx.withUserRole(userA.userId, (client) =>
      client.query('SELECT user_id, business_name FROM merchants')
    );
    assert.equal(seenByA.rows.length, 1);
    assert.equal(seenByA.rows[0].business_name, 'Tienda Alice');

    const seenByB = await ctx.withUserRole(userB.userId, (client) =>
      client.query('SELECT user_id, business_name FROM merchants')
    );
    assert.equal(seenByB.rows.length, 0, 'app_user RLS must isolate User B from User A rows');

    const seenByAnon = await ctx.withUserRole(null, (client) =>
      client.query('SELECT user_id, business_name FROM merchants')
    );
    assert.equal(seenByAnon.rows.length, 0, 'anon app_user must see zero merchant rows');
  });

  test('2. Volcano emulator invokes real M1 functions and returns natural 404 for unimplemented functions', async () => {
    const user = await ctx.createAuthUser({ email: ctx.fixtures.makeEmail('volc-fn') });
    const victim = await ctx.createAuthUser({ email: ctx.fixtures.makeEmail('volc-victim') });

    // Unauthenticated & anon calls fail with 401
    const unauth = await ctx.invokeFunction('merchant-me', {}, { accessToken: null });
    assert.equal(unauth.status, 401);
    const anonCall = await ctx.invokeFunction('merchant-me', {}, { accessToken: ctx.keys.anonKey });
    assert.equal(anonCall.status, 401);

    // Forged __volcano_auth in payload is stripped and caller remains authenticated user
    const upsertRes = await ctx.invokeFunction(
      'merchant-profile-upsert',
      {
        fullName: 'Carlos Smoke',
        businessName: 'Cafe Smoke',
        __volcano_auth: { user_id: victim.userId, email: victim.email },
      },
      { accessToken: user.accessToken }
    );
    assert.equal(upsertRes.status, 200);
    assert.equal(upsertRes.body.merchant.email, user.email);
    assert.equal(upsertRes.body.activation.state, 'needs_bank_account');

    const meRes = await ctx.invokeFunction('merchant-me', {}, { accessToken: user.accessToken });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.merchant.businessName, 'Cafe Smoke');

    // M1 products-import dry_run + apply
    const importKey = crypto.randomUUID();
    const importRes = await ctx.invokeFunction(
      'products-import',
      {
        mode: 'apply',
        idempotencyKey: importKey,
        items: [
          { name: 'Cafe Americano', priceCents: 3500, trackStock: true, stockQuantity: 2, icon: 'coffee' },
          { name: 'Pan Dulce', priceCents: 1800, trackStock: true, stockQuantity: 0, icon: 'bread' },
        ],
      },
      { accessToken: user.accessToken }
    );
    assert.equal(importRes.status, 200);
    assert.equal(importRes.body.toCreate, 2);
    assert.equal(importRes.body.errors.length, 0);

    // M1 sales-report with server-side stock counts
    const reportRes = await ctx.invokeFunction(
      'sales-report',
      {
        period: { kind: 'day', date: '2026-11-24', timeZone: 'America/Mexico_City' },
        includeSummary: true,
      },
      { accessToken: user.accessToken }
    );
    assert.equal(reportRes.status, 200);
    assert.equal(reportRes.body.summary.complete, true);
    assert.equal(reportRes.body.summary.lowStockCount, 1);
    assert.equal(reportRes.body.summary.outOfStockCount, 1);

    // Natural 404 for unimplemented functions (never mocked/stubbed)
    const missingFn = await ctx.invokeFunction('nonexistent-e2e-fn', {}, { accessToken: user.accessToken });
    assert.equal(missingFn.status, 404);

    if (!fs.existsSync(path.resolve(REPO_ROOT, 'volcano/functions/account-delete.js'))) {
      const pendingFn = await ctx.invokeFunction('account-delete', {}, { accessToken: user.accessToken });
      assert.equal(pendingFn.status, 404);
    }

    // invokeWebhook GET must reach pey-webhook (405 method_not_allowed), never crash with fetch GET/HEAD body TypeError
    const webhookGet = await ctx.invokeWebhook('', {}, { method: 'GET' });
    assert.equal(webhookGet.status, 405);
    assert.equal(webhookGet.body.error, 'method_not_allowed');

    // 0-arg optional-opts control bridge call (standalone + managed parity)
    const minted = await ctx.authAdmin.mintSessionForUser(user.userId);
    assert.ok(minted.access_token);
    assert.equal(minted.user.id, user.userId);

    // storageAdmin.seedObject with backdated createdAt + Uint8Array, plus Buffer return parity on getObject
    const backdatedIso = '2025-01-15T10:30:00.000Z';
    const sampleBytes = new Uint8Array(ctx.fixtures.makeJpegBytes());
    const seededPath = `${user.userId}/products/${crypto.randomUUID()}/aged.jpg`;
    const seededObj = await ctx.storageAdmin.seedObject({
      name: seededPath,
      ownerId: user.userId,
      mimeType: 'image/jpeg',
      bytes: sampleBytes,
      createdAt: backdatedIso,
    });
    assert.equal(seededObj.created_at, backdatedIso);
    assert.equal(seededObj.updated_at, backdatedIso);
    assert.equal(seededObj.size, sampleBytes.length);

    const listed = await ctx.storage.list(`${user.userId}/products/`, { token: user.accessToken });
    assert.equal(listed.status, 200);
    const listedMatch = listed.body.objects.find((o) => o.name === seededPath);
    assert.ok(listedMatch);
    assert.equal(listedMatch.created_at, backdatedIso);

    const fetchedObj = await ctx.storageAdmin.getObject(seededPath);
    assert.ok(fetchedObj);
    assert.equal(Buffer.isBuffer(fetchedObj.bytes), true, 'storageAdmin.getObject().bytes must be a Buffer');
    assert.equal(Buffer.compare(fetchedObj.bytes, Buffer.from(sampleBytes)), 0);

    // Malformed storage URI and malformed PATCH visibility JSON must return 400 (never 500)
    const badPathRes = await fetch(`${ctx.urls.volcano}/storage/product-photos/${user.userId}/%E0%A4%A`, {
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    assert.equal(badPathRes.status, 400);

    const badPatchRes = await fetch(
      `${ctx.urls.volcano}/storage/product-photos/${seededPath}/visibility`,
      {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          'content-type': 'application/json',
        },
        body: '{invalid-json',
      }
    );
    assert.equal(badPatchRes.status, 400);

    const rmRes = await ctx.storage.remove(seededPath, { token: user.accessToken });
    assert.equal(rmRes.status, 200);
  });

  test('3. External emulators (Pey, APNs HTTP/2, Google OAuth/Sheets) and fixtures contracts', async () => {
    // Fixtures CLABE + magic bytes against real volcano validators
    const validClabe = ctx.fixtures.generateClabe(42);
    const badClabe = ctx.fixtures.invalidClabe(42);
    assert.equal(peySchemas.isValidClabe(validClabe), true);
    assert.equal(peySchemas.isValidClabe(badClabe), false);

    assert.equal(backendStorage.sniffImageType(ctx.fixtures.makeJpegBytes()), 'image/jpeg');
    assert.equal(backendStorage.sniffImageType(ctx.fixtures.makePngBytes()), 'image/png');
    assert.equal(backendStorage.sniffImageType(ctx.fixtures.makeHeicBytes()), 'image/heic');
    assert.equal(backendStorage.sniffImageType(ctx.fixtures.makeAvifBytes()), null);
    assert.equal(backendStorage.sniffImageType(ctx.fixtures.makeSpoofedTextBytes()), null);

    // Pey emulator wire checks
    const regRes = await fetch(`${ctx.urls.pey}/bank-account`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ctx.keys.peyApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        alias: 'Tienda Smoke',
        name: 'Ana Smoke',
        clabe: validClabe,
        entity: 'PERSON',
      }),
    });
    assert.equal(regRes.status, 200);
    const regJson = await regRes.json();
    assert.match(regJson.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);

    await ctx.pey.setBankAccountStatus(regJson.id, 'ACTIVE');
    const qrRes = await fetch(`${ctx.urls.pey}/codi/qr`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ctx.keys.peyApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        amount: 125.5,
        concept: 'Smoke QR',
        expiration: 600,
        bankAccountId: regJson.id,
        generateImage: false,
        metadata: { saleId: crypto.randomUUID() },
      }),
    });
    assert.equal(qrRes.status, 200);
    const qrJson = await qrRes.json();
    const txObj = await ctx.pey.recordQrPayment(qrJson.id, { amount: 125.5 });

    const txRes = await fetch(`${ctx.urls.pey}/transaction/codi/qr/${encodeURIComponent(qrJson.id)}`, {
      headers: { authorization: `Bearer ${ctx.keys.peyApiKey}` },
    });
    assert.equal(txRes.status, 200);
    const txJson = await txRes.json();
    assert.equal(txJson.items.length, 1);
    assert.equal(txJson.items[0].status, 'PAID');

    // Standard Webhooks signature check via real pey/webhooks.js
    const signed = await ctx.fixtures.signPeyWebhook({
      secret: ctx.keys.peyWebhookSecret,
      rawBody: {
        type: 'codi.qr.payment_received',
        transactionId: txObj.id,
        codiQrId: qrJson.id,
        bankAccountId: regJson.id,
        amount: 125.5,
        datePaid: txObj.datePaid,
      },
    });
    const verified = await peyWebhooks.verifyWebhook({
      secret: ctx.keys.peyWebhookSecret,
      rawBody: signed.rawBody,
      headers: signed.headers,
    });
    assert.equal(verified.event.kind, 'qr.payment_received');
    assert.equal(verified.event.qrId, qrJson.id);
    assert.equal(verified.event.amountCents, 12550);

    // APNs HTTP/2 ES256 emulator check
    const apnsKey = ctx.fixtures.generateApnsKeyPair();
    await ctx.apns.registerKey({
      keyId: apnsKey.keyId,
      teamId: apnsKey.teamId,
      bundleId: apnsKey.bundleId,
      publicKeyPem: apnsKey.publicKeyPem,
    });
    const deviceToken = 'a'.repeat(64);
    const goneToken = 'b'.repeat(64);
    await ctx.apns.setTokenBehavior(goneToken, { status: 410, reason: 'Unregistered' });

    const apnsJwt = signApnsEs256Jwt(apnsKey);
    const h2Client = http2.connect(ctx.urls.apnsSandbox, { rejectUnauthorized: false });
    try {
      const sendPush = (tok) =>
        new Promise((resolve, reject) => {
          const req = h2Client.request({
            ':method': 'POST',
            ':path': `/3/device/${tok}`,
            authorization: `bearer ${apnsJwt}`,
            'apns-topic': apnsKey.bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'content-type': 'application/json',
          });
          let status = 0;
          const chunks = [];
          req.on('response', (hdrs) => {
            status = hdrs[':status'];
          });
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
          req.on('error', reject);
          req.end(JSON.stringify({ aps: { alert: { title: 'CoBo', body: 'Pago recibido' } } }));
        });

      const okPush = await sendPush(deviceToken);
      assert.equal(okPush.status, 200);
      const gonePush = await sendPush(goneToken);
      assert.equal(gonePush.status, 410);
      assert.match(gonePush.body, /Unregistered/);
    } finally {
      h2Client.close();
    }
    const deliveries = await ctx.apns.getDeliveries();
    assert.ok(deliveries.some((d) => d.token === deviceToken && d.env === 'sandbox'));

    // Google OAuth + Sheets v4 emulator check
    const authzRes = await fetch(
      `${ctx.urls.google}/o/oauth2/v2/auth?client_id=cobo-test&redirect_uri=${encodeURIComponent(
        'http://127.0.0.1/cb'
      )}&response_type=code&scope=${encodeURIComponent('https://www.googleapis.com/auth/spreadsheets')}&state=st1`,
      { redirect: 'manual' }
    );
    assert.equal(authzRes.status, 302);
    const loc = new URL(authzRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code);

    const tokRes = await fetch(`${ctx.urls.google}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: 'cobo-test',
        client_secret: 'secret',
        redirect_uri: 'http://127.0.0.1/cb',
      }).toString(),
    });
    assert.equal(tokRes.status, 200);
    const tokJson = await tokRes.json();
    assert.ok(tokJson.access_token);

    const createSheetRes = await fetch(`${ctx.urls.google}/v4/spreadsheets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokJson.access_token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        properties: { title: 'CoBo Smoke' },
        sheets: [{ properties: { title: 'Productos' } }, { properties: { title: 'Ventas' } }],
      }),
    });
    assert.equal(createSheetRes.status, 200);
    const sheetJson = await createSheetRes.json();

    const putValRes = await fetch(
      `${ctx.urls.google}/v4/spreadsheets/${encodeURIComponent(sheetJson.spreadsheetId)}/values/Productos!A1:B2`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${tokJson.access_token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ values: [['Nombre', 'Precio'], ['Taco', '25.00']] }),
      }
    );
    assert.equal(putValRes.status, 200);
    const sheetRows = await ctx.google.getSheetValues(sheetJson.spreadsheetId, 'Productos');
    assert.deepEqual(sheetRows, [['Nombre', 'Precio'], ['Taco', '25.00']]);

    // 0-arg managed control bridge regression checks (Pey + Google)
    const seededBa = await ctx.pey.seedBankAccount();
    assert.match(seededBa.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(seededBa.codiStatus, 'ACTIVE');

    const directTok = await ctx.google.issueDirectAccessToken();
    assert.ok(directTok.accessToken);
    assert.ok(directTok.refreshToken);

    const directCode = await ctx.google.issueAuthCode();
    assert.match(directCode, /^4\/e2e-/);
  });

  test('4. Next.js BFF auth, HttpOnly cookies, RPC proxy, and CSRF enforcement', async () => {
    const email = ctx.fixtures.makeEmail('bff-smoke');
    const password = ctx.fixtures.makePassword('bff-smoke-1');

    const signupRes = await ctx.bff.signUp(email, password);
    assert.equal(signupRes.status, 201);

    const signinRes = await ctx.bff.signIn(email, password);
    assert.equal(signinRes.status, 200);
    assert.equal(signinRes.json.authenticated, true);
    assert.equal(signinRes.json.user.email, email);

    const setCookies = signinRes.headers.getSetCookie();
    assert.ok(setCookies.some((c) => c.startsWith('access_token=') && /HttpOnly/i.test(c)));
    assert.ok(setCookies.some((c) => c.startsWith('refresh_token=') && /HttpOnly/i.test(c)));
    assert.ok(ctx.bff.jar.get('access_token'), 'Cookie jar should hold access_token');

    const sessionRes = await ctx.bff.session();
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.json.authenticated, true);
    assert.equal(sessionRes.json.user.email, email);
    assert.equal(sessionRes.json.access_token, undefined, 'Session response must never leak raw access_token');

    // Cross-origin POST must be rejected (CSRF check)
    const csrfRes = await ctx.bff.fetch('/api/rpc/merchant-me', {
      method: 'POST',
      json: { payload: {} },
      sameOrigin: false,
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(csrfRes.status, 403);

    // Same-origin RPC merchant-me succeeds through BFF -> Volcano emulator
    const rpcRes = await ctx.bff.rpc('merchant-me', {});
    assert.equal(rpcRes.status, 200);
    assert.equal(rpcRes.json.activation.state, 'needs_profile');
    assert.equal(rpcRes.json.merchant, null);

    // Logout clears session cookies and revokes upstream session
    const logoutRes = await ctx.bff.logout();
    assert.equal(logoutRes.status, 200);
    assert.equal(ctx.bff.jar.get('access_token'), undefined);

    const afterLogout = await ctx.bff.session();
    assert.equal(afterLogout.status, 200);
    assert.equal(afterLogout.json.authenticated, false);
  });

  test('5. Playwright headless Chromium loads apps/web and BFF proxy with zero runtime errors', async () => {
    const opened = await ctx.openDashboardPage();
    const title = await opened.page.title();
    assert.match(title, /CoBo/i);
    const navCount = await opened.page.locator('#navigation').count();
    const mainCount = await opened.page.locator('#main').count();
    assert.equal(navCount, 1);
    assert.equal(mainCount, 1);

    const proxiedSession = await opened.page.evaluate(async () => {
      const r = await fetch('/api/auth/session');
      return { status: r.status, body: await r.json() };
    });
    assert.equal(proxiedSession.status, 200);
    assert.equal(proxiedSession.body.authenticated, false);

    opened.assertNoRuntimeErrors();
  });
});
