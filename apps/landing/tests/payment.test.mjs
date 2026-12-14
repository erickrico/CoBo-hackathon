import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { publicPayment, resolvePayment, resolverURL } from '../lib/payment-resolve.mjs';
import { paymentPage } from '../lib/payment-page.mjs';
import { formatMXN, payableNow } from '../assets/payment-state.mjs';
const token = 'a'.repeat(43);
const now = Date.now();
const payment = { status: 'pending', merchantDisplayName: '<img src=x onerror=alert(1)>', totalCents: 12345, currency: 'MXN', expiresAt: new Date(now + 60000).toISOString(), qrString: 'PAYMENT:existing-charge:test-only' };
const req = (body = { token }, headers = {}) => new Request('https://cobo.test/p/status', { method: 'POST', headers: { origin: 'https://cobo.test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
test('exact centavos formatting, including safe integer boundary', () => {
  assert.equal(formatMXN(1), '$0.01'); assert.equal(formatMXN(12345), '$123.45');
  assert.equal(formatMXN(Number.MAX_SAFE_INTEGER), '$90,071,992,547,409.91');
  for (const value of [0, -1, 1.1, '100', NaN, Infinity]) assert.throws(() => formatMXN(value));
});
test('PNG encodes original QR and strips all private fields', async () => {
  const data = await publicPayment({ ...payment, customer: 'private', bank: 'private', key: 'private' }, now);
  const png = PNG.sync.read(Buffer.from(data.qrImage.split(',')[1], 'base64'));
  assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data, payment.qrString);
  assert.equal(data.customer, undefined); assert.equal(data.bank, undefined); assert.equal(data.key, undefined);
  assert.ok(payableNow(data, now)); assert.equal(payableNow(data, now + 60000), false);
});
test('terminal, malformed and expired payments cannot return QR', async () => {
  for (const status of ['paid', 'expired', 'unavailable']) assert.equal((await publicPayment({ ...payment, status }, now)).qrImage, undefined);
  assert.deepEqual(await publicPayment(payment, now + 60000), { status: 'expired' });
  for (const bad of [{ totalCents: 0 }, { totalCents: 1.2 }, { currency: 'USD' }, { expiresAt: 'bad' }, { status: 'settled' }, { qrString: '' }]) await assert.rejects(publicPayment({ ...payment, ...bad }, now));
});
test('proxy has exact configured destination, bounded input and closed error handling', async () => {
  let calls = 0;
  const options = { endpoint: 'https://approved.example/resolve', now: () => now, fetcher: async (url, init) => {
    calls++; assert.equal(url, 'https://approved.example/resolve'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.Authorization, undefined); assert.deepEqual(JSON.parse(init.body), { token });
    return Response.json({ payment });
  } };
  assert.equal((await resolvePayment(req(), options)).status, 200);
  for (const bad of [{ token: '../evil' }, { token, target: 'https://evil.test' }, { token: 'x'.repeat(1200) }]) await resolvePayment(req(bad), options);
  assert.equal(calls, 1);
  assert.equal((await resolvePayment(req(), { ...options, endpoint: undefined })).status, 503);
  assert.equal((await resolvePayment(req({ token }, { origin: 'https://evil.test' }), options)).status, 403);
  for (const url of ['http://host/', 'https://user:pass@host/', 'https://host/?secret=a', 'javascript:alert(1)']) assert.equal(resolverURL(url), null);
  for (const status of [429, 503]) assert.notEqual((await resolvePayment(req(), { ...options, fetcher: async () => new Response('', { status }) })).status, 200);
});
test('page is neutral and private without token or backend access', async () => {
  const response = paymentPage(); const html = await response.text();
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer'); assert.match(response.headers.get('cache-control'), /no-store/);
  assert.match(response.headers.get('x-robots-tag'), /noindex/); assert.ok(!html.includes(token)); assert.ok(!html.includes('analytics'));
});
test('browser removes image/download on paid, expiry, hidden and failed refresh; merchant is text', async () => {
  const data = await publicPayment(payment, now);
  const source = readFileSync(new URL('../assets/payment.js', import.meta.url), 'utf8').replace(/^import .*;\n/, '');
  for (const next of ['paid', 'expired', 'unavailable', 'error', 'hidden', 'local-expiry']) {
    const nodes = new Map(); const events = {}; const timers = [];
    const node = (id) => { if (!nodes.has(id)) nodes.set(id, { hidden: true, textContent: '', addEventListener() {}, removeAttribute(name) { delete this[name]; } }); return nodes.get(id); };
    let count = 0; let elapsed = 0;
    const document = { hidden: false, getElementById: node, addEventListener(name, fn) { events[name] = fn; } };
    const context = { document, location: { pathname: '/p/' + token }, formatMXN, payableNow, Date, Intl, performance: { now: () => elapsed }, AbortController, setTimeout, clearTimeout,
      setInterval(fn) { timers.push(fn); }, addEventListener() {}, fetch: async () => { count++; if (count > 1 && next === 'error') throw Error(); return Response.json(count === 1 ? data : { ...data, status: next, qrImage: undefined }); } };
    vm.runInNewContext(source, context); await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(node('payable').hidden, false); assert.equal(node('merchant').textContent, payment.merchantDisplayName);
    elapsed = 5000;
    if (next === 'hidden') { document.hidden = true; events.visibilitychange(); }
    else if (next === 'local-expiry') { elapsed = 60001; timers[0](); }
    else { await timers[1](); }
    assert.equal(node('payable').hidden, true, next); assert.equal(node('qr').src, undefined, next);
  }
});
