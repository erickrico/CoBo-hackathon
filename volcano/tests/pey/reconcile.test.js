'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pey, client, fixtureText, MERCHANT_BA, VALID_CLABE } = require('./helpers');

const QR = '35a13c183a';
const TX = '01M3QR8H0RH0XBCKYYD242YXNV';
const tx = (id, status, amount, base) => ({ id, status, amount, amountBreakdown: base === undefined ? undefined : { base }, currency: 'MXN', paymentMethod: 'CODI' });
const page = (items, nextToken = null) => ({ items, nextToken });

function qrRoutes(...pages) {
  return pages.map((body, i) => ({ method: 'GET', path: `/transaction/codi/qr/${QR}${i === 0 ? '' : `?nextToken=P${i + 1}`}`, status: 200, body }));
}

test('paid with exact base amount (fee on top) across two pages', async () => {
  const { c } = client([
    { method: 'GET', path: `/transaction/codi/qr/${QR}`, status: 200, text: fixtureText('qr-transactions-page1.json') },
    { method: 'GET', path: `/transaction/codi/qr/${QR}?nextToken=PAGE2`, status: 200, text: fixtureText('qr-transactions-page2.json') },
  ]);
  const r = await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, transactionId: TX });
  assert.equal(r.state, 'paid');
  assert.equal(r.complete, true);
  assert.equal(r.transaction.transactionId, TX);
  assert.equal(r.repeatedPayment, false);
  assert.deepEqual(r.recipient, { evidence: 'not_checked', scanComplete: null });
});

test('amount off by one centavo => amount_mismatch', async () => {
  const { c } = client(qrRoutes(page([tx(TX, 'PAID', 150.49, 150.49)])));
  const r = await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, transactionId: TX });
  assert.equal(r.state, 'amount_mismatch');
});

test('pending transaction => pending; empty complete list => not_found', async () => {
  const { c } = client(qrRoutes(page([tx(TX, 'PENDING', 150.5)])));
  assert.equal((await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, transactionId: TX })).state, 'pending');
  const { c: c2 } = client(qrRoutes(page([])));
  assert.equal((await pey.confirmQrPayment(c2, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050 })).state, 'not_found');
});

test('webhook transaction id not in listing => not_found (complete) / incomplete (truncated)', async () => {
  const { c } = client(qrRoutes(page([tx('01OTHER0000000000000000000', 'PAID', 150.5)])));
  assert.equal((await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, transactionId: TX })).state, 'not_found');
  const { c: c2 } = client(qrRoutes(page([], 'P2')));
  const r = await pey.confirmQrPayment(c2, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, transactionId: TX, maxPages: 1 });
  assert.equal(r.state, 'incomplete');
  assert.equal(r.complete, false);
});

test('pagination token loop stops and reports incomplete', async () => {
  const { c } = client([
    { method: 'GET', path: `/transaction/codi/qr/${QR}`, status: 200, body: page([], 'LOOP') },
    { method: 'GET', path: `/transaction/codi/qr/${QR}?nextToken=LOOP`, status: 200, body: page([], 'LOOP') },
  ]);
  const r = await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 100 });
  assert.equal(r.state, 'incomplete');
});

test('repeated payment on same QR is surfaced, not hidden', async () => {
  const { c } = client(qrRoutes(page([tx('01TX2000000000000000000000', 'PAID', 150.5), tx(TX, 'PAID', 150.5)])));
  const r = await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050 });
  assert.equal(r.state, 'paid');
  assert.equal(r.repeatedPayment, true);
  assert.equal(r.paidTransactions.length, 2);
  assert.equal(r.transaction.transactionId, TX, 'oldest matching payment is the primary one');
});

test('recipient: confirmed only when seen in merchant bank-account listing; otherwise none (never asserted)', async () => {
  const { c } = client([
    ...qrRoutes(page([tx(TX, 'PAID', 150.5)])),
    { method: 'GET', path: `/transaction/bank-account/${MERCHANT_BA}`, status: 200, body: page([tx(TX, 'PAID', 150.5)]) },
  ]);
  const r = await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, checkRecipient: true });
  assert.deepEqual(r.recipient, { evidence: 'confirmed', scanComplete: true });

  const { c: c2 } = client([
    ...qrRoutes(page([tx(TX, 'PAID', 150.5)])),
    { method: 'GET', path: `/transaction/bank-account/${MERCHANT_BA}`, status: 200, body: page([]) },
  ]);
  const r2 = await pey.confirmQrPayment(c2, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050, checkRecipient: true });
  assert.equal(r2.state, 'paid');
  assert.deepEqual(r2.recipient, { evidence: 'none', scanComplete: true });
});

test('QR id is never used as a transaction id', async () => {
  const { c, f } = client(qrRoutes(page([tx(TX, 'PAID', 150.5)])));
  await pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 15050 });
  assert.equal(f.calls.some((x) => x.path === `/transaction/${QR}`), false);
});

test('confirmQrPayment input validation', async () => {
  const { c } = client([]);
  await assert.rejects(pey.confirmQrPayment(c, { qrId: QR, expectedAmountCents: 1 }), { category: 'invalid_input' });
  await assert.rejects(pey.confirmQrPayment(c, { qrId: QR, bankAccountId: MERCHANT_BA, expectedAmountCents: 1.5 }), { category: 'invalid_input' });
});

test('money helpers are exact', () => {
  assert.equal(pey.centsToMxn(1), 0.01);
  assert.equal(pey.mxnToCents(0.1 + 0.2), 30);
  assert.equal(pey.mxnToCents(1.005), null);
  assert.equal(pey.mxnToCents(-0.01), null);
  assert.equal(pey.mxnToCents(Number.NaN), null);
  assert.throws(() => pey.centsToMxn(1.5));
});

test('demo client is clearly marked and never pretends to be real', async () => {
  const d = pey.createDemoPeyClient({ nowSeconds: () => 1000 });
  assert.equal(d.demo, true);
  const ba = await d.registerBankAccount({ alias: 'Demo', name: 'Demo Holder', clabe: VALID_CLABE, entity: 'PERSON' });
  assert.equal(ba.demo, true);
  assert.match(ba.bankAccountId, /^DEMO/);
  await assert.rejects(d.createQr({ bankAccountId: ba.bankAccountId, amountCents: 100, concept: 'x', expirationSeconds: 600 }), { category: 'state' });
  d.demoControls.activateAccount(ba.bankAccountId);
  await assert.rejects(d.createQr({ bankAccountId: undefined, amountCents: 100, concept: 'x', expirationSeconds: 600 }), /mandatory/);
  const qr = await d.createQr({ bankAccountId: ba.bankAccountId, amountCents: 100, concept: 'x', expirationSeconds: 600 });
  assert.equal(qr.demo, true);
  assert.match(qr.qrString, /^DEMO-NOT-PAYABLE/);
  assert.equal((await pey.confirmQrPayment(d, { qrId: qr.qrId, bankAccountId: ba.bankAccountId, expectedAmountCents: 100 })).state, 'not_found');
  const t = d.demoControls.simulatePayment(qr.qrId);
  assert.equal(t.demo, true);
  const r = await pey.confirmQrPayment(d, { qrId: qr.qrId, bankAccountId: ba.bankAccountId, expectedAmountCents: 100 });
  assert.equal(r.state, 'paid');
  assert.equal(r.transaction.demo, true);
});

test('demo ids: separate instances never share bank/QR/transaction identifiers', async () => {
  const run = async (d) => {
    const ba = await d.registerBankAccount({ alias: 'Demo', name: 'Demo Holder', clabe: VALID_CLABE, entity: 'PERSON' });
    d.demoControls.activateAccount(ba.bankAccountId);
    const qr = await d.createQr({ bankAccountId: ba.bankAccountId, amountCents: 100, concept: 'x', expirationSeconds: 600 });
    const tx = d.demoControls.simulatePayment(qr.qrId);
    assert.match(qr.qrString, /^DEMO-NOT-PAYABLE:/);
    for (const v of [ba.bankAccountId, qr.qrId, tx.transactionId]) assert.match(v, /^DEMO(BA|QR|TX)[0-9A-Z]{20}$/);
    return [ba.bankAccountId, qr.qrId, tx.transactionId];
  };
  // Two fresh instances (simulated cold starts) each start their sequence at 1.
  const a = await run(pey.createDemoPeyClient());
  const b = await run(pey.createDemoPeyClient());
  for (const x of a) assert.equal(b.includes(x), false, `${x} reused across instances`);

  // Many instances: no collisions among first ids.
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const { bankAccountId } = await pey.createDemoPeyClient().registerBankAccount({ alias: 'D', name: 'D', clabe: VALID_CLABE, entity: 'PERSON' });
    assert.equal(seen.has(bankAccountId), false);
    seen.add(bankAccountId);
  }

  // An instance does not know another instance's ids.
  await assert.rejects(pey.createDemoPeyClient().getBankAccount(a[0]), { category: 'not_found' });
});

test('demo ids: deterministic namespace option for tests', async () => {
  const mk = () => pey.createDemoPeyClient({ namespace: 'T1', nowSeconds: () => 1000 });
  const x = await mk().registerBankAccount({ alias: 'D', name: 'D', clabe: VALID_CLABE, entity: 'PERSON' });
  const y = await mk().registerBankAccount({ alias: 'D', name: 'D', clabe: VALID_CLABE, entity: 'PERSON' });
  assert.equal(x.bankAccountId, 'DEMOBA0000000000T100000001');
  assert.equal(x.bankAccountId, y.bankAccountId, 'same namespace => reproducible ids');
  const other = await pey.createDemoPeyClient({ namespace: 'T2' }).registerBankAccount({ alias: 'D', name: 'D', clabe: VALID_CLABE, entity: 'PERSON' });
  assert.notEqual(other.bankAccountId, x.bankAccountId);
  assert.throws(() => pey.createDemoPeyClient({ namespace: 'bad-ns!' }), /namespace/);
});
