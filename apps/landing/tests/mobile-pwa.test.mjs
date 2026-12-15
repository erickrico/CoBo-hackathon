import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  amountCents, amountKey, createConnected, createDemo, demoProducts, demoReport, demoSales,
  businessName, getSale, liveReport, loadCatalog, money, pendingFor, simulateDemo, visitor,
} from '../pwa/checkout.mjs';

function storage(t) {
  const values = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, val) => values.set(key, val),
    removeItem: key => values.delete(key),
  } });
  t.after(() => { delete globalThis.localStorage; });
}
const request = { kind: 'quick', amountCents: 1234, expectedTotalCents: 1234, idempotencyKey: 'original' };

test('mobile keypad preserves cents and the native amount cap', () => {
  const type = chars => [...chars].reduce(amountKey, '');
  assert.equal(amountCents(type('.05')), 5);
  assert.equal(amountCents(type('123.45⌫6')), 12346);
  assert.equal(type('1..234'), '1.23');
  assert.equal(type('99999999.99'), '9999999.99');
  assert.equal(money(1550), '$15.50');
  assert.equal(money(1500), '$15');
});
test('demo QR stays nonpayable and only an explicit simulation moves a sale into paid totals', t => {
  storage(t);
  const sale = createDemo({ kind: 'itemized', idempotencyKey: 'demo-1', items: [{ productId: 'shirt', quantity: 2 }] });
  assert.equal(sale.totalCents, 24000);
  assert.match(sale.charge.qrString, /^DEMO-NOT-PAYABLE:/);
  assert.equal(demoReport('day').summary.pending.totalCents, 24000);
  simulateDemo(sale.id);
  assert.equal(demoReport('day').summary.paid.totalCents, 24000);
  assert.equal(demoProducts(demoSales())[0].stockQuantity, 10);
  assert.throws(() => simulateDemo(sale.id));
});
test('checkout trusts only the configured MXN merchant and never sends login credentials', async t => {
  storage(t);
  const catalog = { businessName, maxCents: 3000, currency: 'MXN', mode: 'production', products: [] };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.deepEqual(JSON.parse(init.body), { action: 'catalog' });
    return Response.json(catalog);
  });
  assert.equal((await loadCatalog()).me.merchant.businessName, businessName);
  catalog.businessName = 'Otra';
  await assert.rejects(loadCatalog());
  catalog.businessName = businessName;
  catalog.maxCents = 3001;
  await assert.rejects(loadCatalog());
});
test('ambiguous create survives reload and retries only the identical visitor request', async t => {
  storage(t);
  let lost = true;
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/checkout');
    writes.push(JSON.parse(init.body));
    if (lost) throw new TypeError('network');
    return Response.json({ sale: { id: 'sale-one', demo: false, totalCents: 1234 } });
  });
  await assert.rejects(createConnected(request));
  assert.equal(pendingFor().payload.idempotencyKey, 'original');
  await assert.rejects(createConnected({ ...request, idempotencyKey: 'new' }));
  lost = false;
  assert.equal((await createConnected(null, true)).id, 'sale-one');
  assert.match(visitor(), /^[a-f0-9]{64}$/);
  assert.deepEqual(writes, [1, 2].map(() => ({ action: 'create', visitor: visitor(), request: { ...request, expectedPaymentMode: 'live' } })));
  assert.equal(pendingFor(), null);
});
test('rejects over-limit charges locally and never treats simulated or mismatched results as live', async t => {
  storage(t);
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json({ sale: { id: 'x', demo: true, totalCents: 1234 } }));
  await assert.rejects(createConnected({ ...request, expectedTotalCents: 3001 }));
  assert.equal(api.mock.callCount(), 0);
  await assert.rejects(createConnected(request));
  api.mock.mockImplementation(async () => Response.json({ sale: { id: 'x', demo: false, totalCents: 1235 } }));
  await assert.rejects(createConnected(null, true));
  assert.ok(pendingFor());
});
test('definitive price rejection clears pending and history uses the same private visitor', async t => {
  storage(t);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.visitor, visitor());
    if (body.action === 'create') return Response.json({ error: { code: 'PRICE_CHANGED' } }, { status: 409 });
    if (body.action === 'status') return Response.json({ sale: { id: body.saleId } });
    return Response.json({ sales: [] });
  });
  await assert.rejects(createConnected(request));
  assert.equal(pendingFor(), null);
  assert.equal((await getSale('id')).id, 'id');
  assert.equal((await liveReport('week')).summary.paid.totalCents, 0);
});
test('home screen icons are the declared PNG sizes and the worker scope starts inside the mobile app', async () => {
  const base = new URL('../pwa/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', base)));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.start_url, './index.html');
  for (const icon of [...manifest.icons, { src: 'icon-180.png', sizes: '180x180' }]) {
    const png = await readFile(new URL(icon.src, base));
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), icon.sizes);
  }
});
