'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pey, fixtureText, signedRequest, TEST_SECRET, OTHER_SECRET, MERCHANT_BA } = require('./helpers');

const QR_BODY = fixtureText('qr-payment-received.json');

test('valid signed QR webhook normalizes with dedup keys and exact cents', async () => {
  const req = await signedRequest(QR_BODY);
  const { webhookId, event } = await pey.verifyWebhook({ ...req, secret: TEST_SECRET });
  assert.equal(webhookId, 'msg_fixture_1');
  assert.equal(event.kind, 'qr.payment_received');
  assert.equal(event.amountCents, 15050);
  assert.equal(event.qrId, '35a13c183a');
  assert.equal(event.transactionId, '01M3QR8H0RH0XBCKYYD242YXNV');
  assert.notEqual(event.qrId, event.transactionId, 'QR id (IDC) and transaction id are distinct');
  assert.deepEqual(event.dedupKeys, { event: 'pey:webhook:msg_fixture_1', transaction: 'pey:txn:01M3QR8H0RH0XBCKYYD242YXNV' });
  assert.equal(event.requiresReconciliation, true);
  assert.equal(pey.webhookRecipientEvidence(event, MERCHANT_BA), 'match');
});

test('headers are case-insensitive and Headers objects work', async () => {
  const req = await signedRequest(QR_BODY);
  const upper = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toUpperCase(), v]));
  await pey.verifyWebhook({ ...req, headers: upper, secret: TEST_SECRET });
  await pey.verifyWebhook({ ...req, headers: new Headers(req.headers), secret: TEST_SECRET });
});

test('raw bytes accepted; parsed object rejected', async () => {
  const req = await signedRequest(QR_BODY);
  await pey.verifyWebhook({ ...req, rawBody: new TextEncoder().encode(QR_BODY), secret: TEST_SECRET });
  await assert.rejects(pey.verifyWebhook({ ...req, rawBody: JSON.parse(QR_BODY), secret: TEST_SECRET }), { code: 'raw_body_required' });
});

test('re-serialized body fails verification (raw body requirement)', async () => {
  const spaced = JSON.stringify(JSON.parse(QR_BODY), null, 2);
  const req = await signedRequest(spaced);
  // Same JSON content, different bytes than what was signed:
  await assert.rejects(pey.verifyWebhook({ ...req, rawBody: JSON.stringify(JSON.parse(spaced)), secret: TEST_SECRET }), { code: 'bad_signature' });
});

test('tampered amount is rejected', async () => {
  const req = await signedRequest(QR_BODY);
  await assert.rejects(pey.verifyWebhook({ ...req, rawBody: QR_BODY.replace('150.5', '1500.5'), secret: TEST_SECRET }), { code: 'bad_signature' });
});

test('wrong secret rejected; rotation list accepted', async () => {
  const req = await signedRequest(QR_BODY);
  await assert.rejects(pey.verifyWebhook({ ...req, secret: OTHER_SECRET }), { code: 'bad_signature' });
  await pey.verifyWebhook({ ...req, secret: [OTHER_SECRET, TEST_SECRET] });
});

test('multiple signatures in header (rotation) accepted when one matches', async () => {
  const req = await signedRequest(QR_BODY);
  req.headers['webhook-signature'] = `v1,AAAAbogus= ${req.headers['webhook-signature']} v2,ignored`;
  await pey.verifyWebhook({ ...req, secret: TEST_SECRET });
});

test('missing headers rejected', async () => {
  const req = await signedRequest(QR_BODY);
  for (const h of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
    const headers = { ...req.headers };
    delete headers[h];
    await assert.rejects(pey.verifyWebhook({ ...req, headers, secret: TEST_SECRET }), { code: 'missing_headers' });
  }
});

test('stale or future timestamp rejected (replay)', async () => {
  const req = await signedRequest(QR_BODY);
  await assert.rejects(pey.verifyWebhook({ ...req, nowSeconds: req.nowSeconds + 3600, secret: TEST_SECRET }), { code: 'timestamp_out_of_range' });
  await assert.rejects(pey.verifyWebhook({ ...req, nowSeconds: req.nowSeconds - 3600, secret: TEST_SECRET }), { code: 'timestamp_out_of_range' });
  const bad = { ...req.headers, 'webhook-timestamp': 'abc' };
  await assert.rejects(pey.verifyWebhook({ ...req, headers: bad, secret: TEST_SECRET }), { code: 'timestamp_out_of_range' });
});

test('bad secret format rejected', async () => {
  const req = await signedRequest(QR_BODY);
  await assert.rejects(pey.verifyWebhook({ ...req, secret: 'whsec_***' }), { code: 'bad_secret' });
  await assert.rejects(pey.verifyWebhook({ ...req, secret: '' }), { code: 'bad_secret' });
});

test('malformed payloads with valid signatures are rejected', async () => {
  const cases = [
    ['not json', 'not json {'],
    ['array', '[]'],
    ['missing transactionId', JSON.stringify({ ...JSON.parse(QR_BODY), transactionId: undefined })],
    ['missing codiQrId', JSON.stringify({ ...JSON.parse(QR_BODY), codiQrId: '' })],
    ['fractional centavo', JSON.stringify({ ...JSON.parse(QR_BODY), amount: 1.005 })],
    ['string amount', JSON.stringify({ ...JSON.parse(QR_BODY), amount: '150.50' })],
    ['negative amount', JSON.stringify({ ...JSON.parse(QR_BODY), amount: -1 })],
    ['bank update not ACTIVE', JSON.stringify({ ...JSON.parse(fixtureText('bank-account-updated.json')), codiStatus: 'ERROR' })],
  ];
  for (const [label, body] of cases) {
    const req = await signedRequest(body);
    await assert.rejects(pey.verifyWebhook({ ...req, secret: TEST_SECRET }), { code: 'malformed_payload' }, label);
  }
});

test('duplicate delivery: same webhook-id yields identical dedup keys', async () => {
  const a = await pey.verifyWebhook({ ...(await signedRequest(QR_BODY)), secret: TEST_SECRET });
  const b = await pey.verifyWebhook({ ...(await signedRequest(QR_BODY, { timestamp: 1_790_724_900 })), secret: TEST_SECRET });
  assert.deepEqual(a.event.dedupKeys, b.event.dedupKeys);
});

test('duplicate transaction under different webhook-id shares transaction dedup key', async () => {
  const a = await pey.verifyWebhook({ ...(await signedRequest(QR_BODY)), secret: TEST_SECRET });
  const b = await pey.verifyWebhook({ ...(await signedRequest(QR_BODY, { webhookId: 'msg_fixture_2' })), secret: TEST_SECRET });
  assert.notEqual(a.event.dedupKeys.event, b.event.dedupKeys.event);
  assert.equal(a.event.dedupKeys.transaction, b.event.dedupKeys.transaction);
});

test('recipient evidence: absent bankAccountId is never a match; different id is mismatch', async () => {
  const noBa = JSON.stringify({ ...JSON.parse(QR_BODY), bankAccountId: undefined });
  const { event } = await pey.verifyWebhook({ ...(await signedRequest(noBa)), secret: TEST_SECRET });
  assert.equal(event.bankAccountId, null);
  assert.equal(pey.webhookRecipientEvidence(event, MERCHANT_BA), 'absent');
  assert.equal(pey.webhookRecipientEvidence({ bankAccountId: '01JBAVWE4NS5TGXHWGMX3KH99Z' }, MERCHANT_BA), 'mismatch');
});

test('bank.account.updated normalizes to activation hint', async () => {
  const { event } = await pey.verifyWebhook({ ...(await signedRequest(fixtureText('bank-account-updated.json'))), secret: TEST_SECRET });
  assert.equal(event.kind, 'bank_account.activated');
  assert.equal(event.bankAccountId, MERCHANT_BA);
  assert.equal(event.requiresReconciliation, true);
  assert.equal(event.dedupKeys.transaction, undefined);
});

test('out-of-scope and unknown event types are verified but not actionable', async () => {
  for (const [type, kind] of [['codi.pn.payment_received', 'ignored'], ['payment_link.status_updated', 'ignored'], ['something.new', 'unknown']]) {
    const { event } = await pey.verifyWebhook({ ...(await signedRequest(JSON.stringify({ type }))), secret: TEST_SECRET });
    assert.equal(event.kind, kind);
    assert.equal(event.requiresReconciliation, false);
  }
});

test('interop: matches the public Standard Webhooks reference vector', async () => {
  // Vector from the Standard Webhooks / Svix reference docs (not a Pey secret).
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const rawBody = '{"test": 2432232314}';
  const headers = { 'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' };
  const { event } = await pey.verifyWebhook({ rawBody, headers, secret, nowSeconds: 1614265330 });
  assert.equal(event.kind, 'unknown');
});
