'use strict';

// Fast unit tests (no Docker, no network).
const test = require('node:test');
const assert = require('node:assert/strict');

const { Checker, isValidClabe, requestHash, maskClabe } = require('../../../functions/_shared/backend/validate');
const { parseRpcEvent, userHandler } = require('../../../functions/_shared/backend/http');
const { activationState, saleView } = require('../../../functions/_shared/backend/views');
const { isUniqueViolation, DbError, err } = require('../../../functions/_shared/backend/errors');
const pey = require('../../../functions/_shared/pey');
const webhook = require('../../../functions/pey-webhook')._test;
const cron = require('../../../functions/reconcile-payments')._test;

test('CLABE validation agrees with the Pey adapter', () => {
  const samples = ['012180015826225713', '002010077777777771', '012180015826225714', '12345', '01218001582622571a', null];
  for (const s of samples) assert.equal(isValidClabe(s), pey.isValidClabe(s), String(s));
  assert.equal(maskClabe('012180015826225713'), '•••• •••• •••• 5713');
});

test('request hash is key-order independent and value sensitive', () => {
  assert.equal(requestHash({ a: 1, b: [1, 2] }), requestHash({ b: [1, 2], a: 1 }));
  assert.notEqual(requestHash({ a: 1 }), requestHash({ a: 2 }));
});

test('Checker collects every field error into one VALIDATION_FAILED', () => {
  const c = new Checker({ name: '', price: 1.5, flag: 'yes', id: 'x' });
  c.str('name');
  c.int('price');
  c.bool('flag');
  c.uuid('id');
  assert.throws(() => c.done(), (e) => e.code === 'VALIDATION_FAILED' && Object.keys(e.details.fields).length === 4);
});

test('RPC auth comes only from the platform field', () => {
  const r = parseRpcEvent({ saleId: 'x', __volcano_auth: { user_id: 'ABC', email: 'e' } });
  assert.deepEqual(r.auth, { userId: 'abc', email: 'e', role: null });
  assert.deepEqual(r.input, { saleId: 'x' });
  assert.equal(r.auth.accessToken, null);
  const t = parseRpcEvent({ __volcano_auth: { user_id: 'u', access_token: 'tok-123' } });
  assert.equal(t.auth.accessToken, 'tok-123');
  // Forwarded token is kept off every serialization/log path.
  assert.equal(JSON.stringify(t.auth).includes('tok-123'), false);
  assert.equal(Object.keys(t.auth).includes('accessToken'), false);
  assert.equal(parseRpcEvent({ user_id: 'abc' }).auth, null);
  assert.equal(parseRpcEvent([1, 2]).auth, null);
  assert.equal(parseRpcEvent({ __volcano_http: true, headers: {} }).http, true);
});

test('userHandler: 401 without auth, envelope for AppError, opaque 500 for crashes', async () => {
  const h = userHandler('t', async ({ input }) => {
    if (input.mode === 'app') throw err.paymentsDisabled('pending');
    throw new Error('secret db detail');
  }, { getDeps: () => ({}) });
  assert.equal((await h({})).statusCode, 401);
  const auth = { __volcano_auth: { user_id: 'u' } };
  const a = await h({ mode: 'app', ...auth });
  assert.equal(a.statusCode, 409);
  assert.deepEqual(JSON.parse(a.body).error, { code: 'PAYMENTS_DISABLED', message: 'Podrás cobrar cuando tu cuenta esté activa.', retryable: false, details: { activationState: 'pending' } });
  const b = await h({ mode: 'crash', ...auth });
  assert.equal(b.statusCode, 500);
  assert.equal(b.body.includes('secret db detail'), false);
});

test('activation state derivation', () => {
  const m = {};
  assert.equal(activationState(null, null), 'needs_profile');
  assert.equal(activationState(m, null), 'needs_bank_account');
  for (const [s, want] of [['SUBMITTING', 'submission_unknown'], ['SUBMISSION_UNKNOWN', 'submission_unknown'], ['PENDING', 'pending'], ['PROCESSING', 'processing'], ['ACTIVE', 'active'], ['ERROR', 'error'], ['REJECTED', 'error']]) {
    assert.equal(activationState(m, { status: s }), want);
  }
});

test('sale view hides the QR unless payable and never exposes provider ids', () => {
  const sale = { id: 's', number: 1, kind: 'quick', status: 'paid', total_cents: 100, concept: 'c', payment_issues: [], is_demo: false };
  const charge = { status: 'paid', qr_string: 'QR', pey_qr_id: 'PEYQR', expires_at: null };
  const v = saleView(sale, [], charge);
  assert.equal(v.charge.qrString, null);
  assert.equal(JSON.stringify(v).includes('PEYQR'), false);
  assert.equal(saleView({ ...sale, status: 'awaiting_payment' }, [], { ...charge, status: 'active' }).charge.qrString, 'QR');
});

test('unique violation detection', () => {
  assert.equal(isUniqueViolation(new DbError({ code: '23505', message: 'x' }, 'op')), true);
  assert.equal(isUniqueViolation(new DbError({ message: 'duplicate key value violates unique constraint "x"' }, 'op')), true);
  assert.equal(isUniqueViolation(new DbError({ message: 'violates check constraint' }, 'op')), false);
});

test('webhook HTTP-mode extraction keeps exact body bytes and all header values', () => {
  const ev = { __volcano_http: true, method: 'post', headers: { 'Webhook-Id': ['msg_1'], 'X-Multi': ['a', 'b'] }, body: Buffer.from('{"a":1}').toString('base64'), is_base64_encoded: true };
  const r = webhook.extractHttpRequest(ev);
  assert.equal(r.method, 'POST');
  assert.equal(Buffer.from(r.rawBody).toString(), '{"a":1}');
  assert.deepEqual(r.headers, { 'webhook-id': 'msg_1', 'x-multi': ['a', 'b'] });
  assert.equal(webhook.extractHttpRequest({ body: '{}' }), null, 'RPC payloads are not webhooks');
});

test('scheduler functions reject a missing or wrong cron secret before touching deps', async () => {
  const deps = { secrets: { cron: 's3cret' } };
  assert.equal((await cron.handle({}, deps)).statusCode, 401);
  assert.equal((await cron.handle({ cronSecret: 's3cre' }, deps)).statusCode, 401);
  assert.equal((await cron.handle({ cronSecret: 'x' }, { secrets: { cron: null } })).statusCode, 401);
});

test('product photo paths: server-built shape, strict parse, owner/product binding', () => {
  const st = require('../../../functions/_shared/backend/storage');
  const u = '11111111-1111-4111-8111-111111111111';
  const p = '22222222-2222-4222-8222-222222222222';
  const path = st.buildPhotoPath(u.toUpperCase(), p, 'image/heic', '33333333-3333-4333-8333-333333333333');
  assert.equal(path, `${u}/products/${p}/33333333-3333-4333-8333-333333333333.heic`);
  assert.deepEqual(st.parsePhotoPath(path), { userId: u, productId: p, uploadId: '33333333-3333-4333-8333-333333333333', ext: 'heic', contentType: 'image/heic' });
  assert.ok(st.isOwnedPhotoPath(path, u, p));
  assert.ok(!st.isOwnedPhotoPath(path, p, p));
  assert.ok(!st.isOwnedPhotoPath(path, u, u));
  for (const bad of [`${u}/products/${p}/x.jpg`, `${u}/products/${p}/../a.jpg`, `a/${path}`, `${path}/x`, null, 42]) assert.equal(st.parsePhotoPath(bad), null);
  assert.throws(() => st.buildPhotoPath(u, p, 'image/gif'));
  assert.equal(st.MAX_PHOTO_BYTES, 5242880, 'matches volcano-config.yaml file_size_limit');
});

test('image sniffing: JPEG, PNG, HEIC brands; rejects text and short input', () => {
  const { sniffImageType } = require('../../../functions/_shared/backend/storage');
  const { JPEG, PNG, HEIC, TEXT } = require('../support/fake-storage');
  assert.equal(sniffImageType(JPEG(32)), 'image/jpeg');
  assert.equal(sniffImageType(PNG(32)), 'image/png');
  assert.equal(sniffImageType(HEIC(32)), 'image/heic');
  const mif1Major = HEIC(32);
  mif1Major.set([...Buffer.from('mif1')], 8);
  assert.equal(sniffImageType(mif1Major), 'image/heic');
  const mif1Only = HEIC(32);
  mif1Only.set([...Buffer.from('mif1\0\0\0\0mif1miaf')], 8);
  assert.equal(sniffImageType(mif1Only), null, 'generic HEIF without an HEVC brand is not HEIC');
  const avif = HEIC(32);
  avif.set([...Buffer.from('avif\0\0\0\0avifmif1')], 8);
  assert.equal(sniffImageType(avif), null, 'AVIF is not accepted as HEIC');
  const avifMif1 = HEIC(32);
  avifMif1.set([...Buffer.from('mif1\0\0\0\0avifheic')], 8);
  assert.equal(sniffImageType(avifMif1), null);
  const mp4 = HEIC(32);
  mp4.set([...Buffer.from('isomiso2avc1mp41')], 8);
  assert.equal(sniffImageType(mp4), null);
  assert.equal(sniffImageType(TEXT(32)), null);
  assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8])), null);
});

test('photoPath on products-upsert is read-only', async () => {
  const catalog = require('../../../functions/_shared/backend/services/catalog');
  const auth = { userId: '11111111-1111-4111-8111-111111111111' };
  const deps = { db: null };
  await assert.rejects(
    catalog.upsertProduct({ deps, auth, input: { id: null, name: 'x', priceCents: 1, photoPath: `${auth.userId}/anything.jpg` } }),
    (e) => e.code === 'VALIDATION_FAILED' && e.details.fields.photoPath === 'use product-photo-attach',
  );
});

test('account lookup: reads GET /auth/user with the caller token, fails closed', async () => {
  const { createAccountLookup, accountEmail } = require('../../../functions/_shared/backend/account');
  const calls = [];
  const reply = { status: 200, body: { user: { id: 'u', email: 'Ana@Example.com', email_confirmed: true } } };
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    if (reply.throw) throw new Error('net');
    return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
  };
  const lookup = createAccountLookup({ apiUrl: 'https://api.test', fetchImpl });
  assert.deepEqual(await lookup('tok'), { email: 'ana@example.com', emailConfirmed: true });
  assert.deepEqual(calls[0], { url: 'https://api.test/auth/user', auth: 'Bearer tok' });
  reply.body = { user: { email: 'a@b.co', email_confirmed: false } };
  assert.equal((await lookup('tok')).emailConfirmed, false);
  reply.body = { user: { email: 'a@b.co' } }; // missing flag is not confirmed
  assert.equal((await lookup('tok')).emailConfirmed, false);
  reply.status = 401;
  assert.equal(await lookup('tok'), null);
  reply.status = 200; reply.throw = true;
  assert.equal(await lookup('tok'), null);
  const before = calls.length;
  assert.equal(await lookup(null), null);
  assert.equal(calls.length, before, 'no request without a token');

  assert.equal(accountEmail({ email: ' Ana@Example.com ', role: 'authenticated' }), 'ana@example.com');
  assert.equal(accountEmail({ email: 'x@anonymous.volcano.internal', role: 'authenticated' }), null);
  assert.equal(accountEmail({ email: 'a@b.co', role: 'anonymous' }), null);
  assert.equal(accountEmail({ email: 'nope' }), null);
  assert.equal(accountEmail(null), null);
});
