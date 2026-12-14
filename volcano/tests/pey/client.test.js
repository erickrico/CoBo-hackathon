'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pey, client, fixtureText, MERCHANT_BA, VALID_CLABE } = require('./helpers');

const QR_INPUT = { bankAccountId: MERCHANT_BA, amountCents: 15050, concept: 'FIXTURE Venta 345', expirationSeconds: 600, numRef: '345', metadata: { coboSaleId: 'sale_1' } };

test('config requires explicit https baseUrl and apiKey', () => {
  assert.throws(() => pey.createPeyClient({ apiKey: 'x' }), { category: 'invalid_input' });
  assert.throws(() => pey.createPeyClient({ apiKey: 'x', baseUrl: 'http://api.pey.mx' }), { category: 'invalid_input' });
  assert.throws(() => pey.createPeyClient({ baseUrl: 'https://api.pey.mx' }), { category: 'invalid_input' });
});

test('createQr sends exact amount, mandatory bankAccountId, bearer auth', async () => {
  const { c, f } = client([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: '35a13c183a', qrString: '{"TYP":20}', qrImage: null } }]);
  const qr = await c.createQr(QR_INPUT);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.equal(call.headers.Authorization, 'Bearer sk_fixture_not_real');
  assert.deepEqual(call.body, { amount: 150.5, concept: 'FIXTURE Venta 345', expiration: 600, bankAccountId: MERCHANT_BA, generateImage: false, numRef: '345', metadata: { coboSaleId: 'sale_1' } });
  assert.deepEqual(qr, { qrId: '35a13c183a', qrString: '{"TYP":20}', bankAccountId: MERCHANT_BA, amountCents: 15050, expiresAt: 1_790_000_600 });
  assert.equal('transactionId' in qr, false, 'createQr never returns a transaction id');
});

test('createQr exact-amount edge cases serialize precisely', async () => {
  for (const [cents, expected] of [[1, 0.01], [10, 0.1], [99999, 999.99], [123456789, 1234567.89]]) {
    const { c, f } = client([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: 'X1', qrString: 'q' } }]);
    await c.createQr({ ...QR_INPUT, amountCents: cents });
    assert.equal(f.calls[0].body.amount, expected);
  }
});

test('createQr local validation rejects before any request', async () => {
  const bad = [
    [{ bankAccountId: undefined }, /bankAccountId is mandatory/],
    [{ bankAccountId: '' }, /bankAccountId is mandatory/],
    [{ bankAccountId: 'not-a-ulid' }, /ULID/],
    [{ amountCents: 0 }, />= 1/],
    [{ amountCents: 150.5 }, /integer/],
    [{ amountCents: -5 }, /integer/],
    [{ amountCents: '15050' }, /integer/],
    [{ expirationSeconds: undefined }, /mandatory/],
    [{ expirationSeconds: 0 }, /between/],
    [{ expirationSeconds: 359 }, /between/],
    [{ expirationSeconds: 86401 }, /between/],
    [{ numRef: '12345678' }, /numRef/],
    [{ numRef: 'abc' }, /numRef/],
    [{ concept: '' }, /concept/],
    [{ metadata: { nested: { a: 1 } } }, /scalar/],
    [{ metadata: { ['k'.repeat(41)]: 1 } }, /key too long/],
  ];
  for (const [patch, re] of bad) {
    const { c, f } = client([]);
    await assert.rejects(c.createQr({ ...QR_INPUT, ...patch }), (e) => e.category === 'invalid_input' && e.retry === 'no' && re.test(e.message), JSON.stringify(patch));
    assert.equal(f.calls.length, 0);
  }
});

test('createQr error classification: 4xx no-retry, 5xx/timeout/network/malformed unknown_outcome', async () => {
  const cases = [
    [{ status: 400, body: { error: { type: 'INVALID_AMOUNT', message: 'x', requestId: 'r1' } } }, 'validation', 'no'],
    [{ status: 400, body: { error: { type: 'INVALID_STATE', message: 'API key does not have CoDi enabled', requestId: 'r2' } } }, 'state', 'no'],
    [{ status: 400, body: { error: { type: 'PEY_CONSISTENCY_ERROR' } } }, 'state', 'no'],
    [{ status: 401, body: {} }, 'auth', 'no'],
    [{ status: 429, body: {} }, 'rate_limited', 'unknown_outcome'],
    [{ status: 500, body: { error: { type: 'INTERNAL_SERVER_ERROR', requestId: null } } }, 'provider_error', 'unknown_outcome'],
    [{ status: 502, text: '<html>bad gateway</html>' }, 'provider_error', 'unknown_outcome'],
    [{ status: 503, body: { error: { type: 'SERVICE_UNAVAILABLE' } } }, 'provider_unavailable', 'unknown_outcome'],
    [{ status: 201, body: { qrString: 'q' } }, 'malformed_response', 'unknown_outcome'],
    [{ status: 201, text: 'not json' }, 'malformed_response', 'unknown_outcome'],
    [{ throw: new TypeError('fetch failed') }, 'network', 'unknown_outcome'],
  ];
  for (const [route, category, retry] of cases) {
    const { c } = client([{ method: 'POST', path: '/codi/qr', ...route }]);
    await assert.rejects(c.createQr(QR_INPUT), (e) => e instanceof pey.PeyError && e.category === category && e.retry === retry, JSON.stringify(route));
  }
});

test('createQr timeout is unknown_outcome and not retried automatically', async () => {
  const { c, f } = client([{ method: 'POST', path: '/codi/qr', hang: true }], { timeoutMs: 20 });
  await assert.rejects(c.createQr(QR_INPUT), { category: 'timeout', retry: 'unknown_outcome' });
  assert.equal(f.calls.length, 1);
});

test('errors never leak the API key', async () => {
  const { c } = client([{ method: 'POST', path: '/codi/qr', status: 500, body: {} }]);
  const err = await c.createQr(QR_INPUT).catch((e) => e);
  assert.equal(JSON.stringify(err.toJSON()).includes('sk_fixture_not_real'), false);
  assert.equal(String(err.message).includes('sk_fixture_not_real'), false);
});

test('registerBankAccount validates CLABE and preserves raw codiStatus', async () => {
  const { c, f } = client([{ method: 'POST', path: '/bank-account', status: 200, body: { id: MERCHANT_BA, codiStatus: 'PENDING' } }]);
  const r = await c.registerBankAccount({ alias: ' Tacos Rico ', name: 'Erick Rico', clabe: VALID_CLABE, entity: 'PERSON' });
  assert.deepEqual(f.calls[0].body, { alias: 'Tacos Rico', name: 'Erick Rico', clabe: VALID_CLABE, entity: 'PERSON' });
  assert.deepEqual(r, { bankAccountId: MERCHANT_BA, codiStatus: 'PENDING', status: 'pending', canReceivePayments: false });

  const { c: c2, f: f2 } = client([]);
  await assert.rejects(c2.registerBankAccount({ alias: 'a', name: 'n', clabe: VALID_CLABE.slice(0, 17) + '0', entity: 'PERSON' }), /check digit/);
  await assert.rejects(c2.registerBankAccount({ alias: 'a', name: 'n', clabe: '1234', entity: 'PERSON' }), /18 digits/);
  await assert.rejects(c2.registerBankAccount({ alias: 'a', name: 'n', clabe: VALID_CLABE, entity: 'COMPANY' }), /entity/);
  await assert.rejects(c2.registerBankAccount({ alias: '', name: 'n', clabe: VALID_CLABE, entity: 'PERSON' }), /alias/);
  assert.equal(f2.calls.length, 0);
});

test('registerBankAccount 5xx/timeout => unknown_outcome; INVALID_CLABE => no', async () => {
  const input = { alias: 'a', name: 'n', clabe: VALID_CLABE, entity: 'BUSINESS' };
  const { c } = client([{ method: 'POST', path: '/bank-account', status: 500, body: {} }]);
  await assert.rejects(c.registerBankAccount(input), { retry: 'unknown_outcome' });
  const { c: c2 } = client([{ method: 'POST', path: '/bank-account', status: 400, body: { error: { type: 'INVALID_CLABE', message: 'clabe is not valid' } } }]);
  await assert.rejects(c2.registerBankAccount(input), { category: 'validation', retry: 'no', peyType: 'INVALID_CLABE' });
  const { c: c3 } = client([{ method: 'POST', path: '/bank-account', status: 200, body: { id: MERCHANT_BA, codiStatus: 'WEIRD' } }]);
  await assert.rejects(c3.registerBankAccount(input), { category: 'malformed_response', retry: 'unknown_outcome' });
});

test('getBankAccount maps all four statuses, masks CLABE, keeps PROCESSING distinct', async () => {
  const expected = { PENDING: 'pending', PROCESSING: 'pending', ACTIVE: 'active', ERROR: 'error' };
  for (const [codiStatus, status] of Object.entries(expected)) {
    const { c } = client([{ method: 'GET', path: `/bank-account/${MERCHANT_BA}`, status: 200, body: { id: MERCHANT_BA, alias: 'A', name: 'N', clabe: VALID_CLABE, entity: 'BUSINESS', codiStatus, errorMessage: codiStatus === 'ERROR' ? 'Banxico rejected' : undefined, dateCreated: 1760000000 } }]);
    const r = await c.getBankAccount(MERCHANT_BA);
    assert.equal(r.codiStatus, codiStatus);
    assert.equal(r.status, status);
    assert.equal(r.canReceivePayments, codiStatus === 'ACTIVE');
    assert.equal(r.clabeLast4, '…5713');
    assert.equal(JSON.stringify(r).includes(VALID_CLABE), false);
    assert.equal(r.errorMessage, codiStatus === 'ERROR' ? 'Banxico rejected' : null);
  }
});

test('getBankAccount 404 and GET 5xx/timeout are classified for reads', async () => {
  const { c } = client([{ method: 'GET', path: `/bank-account/${MERCHANT_BA}`, status: 404, body: { error: { type: 'BANK_ACCOUNT_NOT_FOUND' } } }]);
  await assert.rejects(c.getBankAccount(MERCHANT_BA), { category: 'not_found', retry: 'no' });
  const { c: c2 } = client([{ method: 'GET', path: `/bank-account/${MERCHANT_BA}`, status: 500, body: {} }]);
  await assert.rejects(c2.getBankAccount(MERCHANT_BA), { retry: 'safe' });
  const { c: c3 } = client([{ method: 'GET', path: `/bank-account/${MERCHANT_BA}`, hang: true }], { timeoutMs: 20 });
  await assert.rejects(c3.getBankAccount(MERCHANT_BA), { category: 'timeout', retry: 'safe' });
});

test('QR transactions use the QR endpoint; transaction lookup uses transaction id', async () => {
  const { c, f } = client([
    { method: 'GET', path: '/transaction/codi/qr/35a13c183a', status: 200, text: fixtureText('qr-transactions-page1.json') },
    { method: 'GET', path: '/transaction/codi/qr/35a13c183a?nextToken=PAGE2', status: 200, text: fixtureText('qr-transactions-page2.json') },
    { method: 'GET', path: '/transaction/01M3QR8H0RH0XBCKYYD242YXNV', status: 200, body: { id: '01M3QR8H0RH0XBCKYYD242YXNV', status: 'PAID', amount: 152.5, amountBreakdown: { base: 150.5, fee: 2 }, currency: 'MXN', paymentMethod: 'CODI', payableType: 'API_CODI_QR', payableId: 'P1', datePaid: 1 } },
  ]);
  const p1 = await c.listQrTransactions('35a13c183a');
  assert.equal(p1.nextToken, 'PAGE2');
  assert.equal(p1.items[0].amountCents, 15250);
  assert.equal(p1.items[0].baseAmountCents, 15050);
  assert.equal(p1.items[0].feeCents, 200);
  const p2 = await c.listQrTransactions('35a13c183a', { nextToken: 'PAGE2' });
  assert.equal(p2.nextToken, null);
  const t = await c.getTransaction('01M3QR8H0RH0XBCKYYD242YXNV');
  assert.equal(t.payableType, 'API_CODI_QR');
  assert.deepEqual(f.calls.map((x) => x.path), ['/transaction/codi/qr/35a13c183a', '/transaction/codi/qr/35a13c183a?nextToken=PAGE2', '/transaction/01M3QR8H0RH0XBCKYYD242YXNV']);
});

test('malformed transaction pages are rejected', async () => {
  const bad = [{ items: 'x' }, { items: [{ id: 'a', status: 'REFUNDED', amount: 1 }] }, { items: [{ id: 'a', status: 'PAID', amount: 1.005 }] }, { items: [], nextToken: 5 }];
  for (const body of bad) {
    const { c } = client([{ method: 'GET', path: '/transaction/codi/qr/Q', status: 200, body }]);
    await assert.rejects(c.listQrTransactions('Q'), { category: 'malformed_response', retry: 'safe' });
  }
});

test('path ids are validated (no path injection)', async () => {
  const { c, f } = client([]);
  await assert.rejects(c.getTransaction('../bank-account/x'), { category: 'invalid_input' });
  await assert.rejects(c.listQrTransactions(''), { category: 'invalid_input' });
  assert.equal(f.calls.length, 0);
});

test('regression: 429 is unknown_outcome for every POST and safe for every GET', async () => {
  const input = { alias: 'a', name: 'n', clabe: VALID_CLABE, entity: 'BUSINESS' };
  const posts = [
    ['createQr', '/codi/qr', (c) => c.createQr(QR_INPUT)],
    ['registerBankAccount', '/bank-account', (c) => c.registerBankAccount(input)],
  ];
  for (const [op, path, call] of posts) {
    const { c, f } = client([{ method: 'POST', path, status: 429, body: { error: { message: 'Too Many Requests' } } }]);
    await assert.rejects(call(c), (e) => e.operation === op && e.category === 'rate_limited' && e.retry === 'unknown_outcome' && e.httpStatus === 429, op);
    assert.equal(f.calls.length, 1, `${op} must not be retried automatically`);
  }
  const gets = [
    ['getBankAccount', `/bank-account/${MERCHANT_BA}`, (c) => c.getBankAccount(MERCHANT_BA)],
    ['listQrTransactions', '/transaction/codi/qr/Q', (c) => c.listQrTransactions('Q')],
    ['listBankAccountTransactions', `/transaction/bank-account/${MERCHANT_BA}`, (c) => c.listBankAccountTransactions(MERCHANT_BA)],
    ['getTransaction', '/transaction/01M3QR8H0RH0XBCKYYD242YXNV', (c) => c.getTransaction('01M3QR8H0RH0XBCKYYD242YXNV')],
  ];
  for (const [op, path, call] of gets) {
    const { c, f } = client([{ method: 'GET', path, status: 429, body: {} }]);
    await assert.rejects(call(c), (e) => e.operation === op && e.category === 'rate_limited' && e.retry === 'safe', op);
    assert.equal(f.calls.length, 1, `${op} is not retried by the adapter itself`);
  }
});
