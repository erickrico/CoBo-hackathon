'use strict';

// Asynchronous pending payments + payment-status push (docs/contracts/pending-payments.md).
// Real services + migrated Postgres 16 + real Pey adapter (demo client or the
// live client over scripted fetch). Push uses a scripted per-device sender.
// No network, no cloud, no real payments, no Apple.

const test = require('node:test');
const assert = require('node:assert/strict');

const { grantPilot, startDb, makeDeps, sharedDemoPey, clock, rpcEvent, newUser, key, parse } = require('../support/harness');
const peyFx = require('../../pey/helpers');
const { userHandler } = require('../../../functions/_shared/backend/http');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
const devices = require('../../../functions/_shared/backend/services/devices');
const jobs = require('../../../functions/_shared/backend/services/jobs');
const webhookFn = require('../../../functions/pey-webhook')._test;

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

function api(deps) {
  const wrap = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => parse(await h(rpcEvent(userId, payload)));
  };
  return {
    me: wrap('merchant-me', merchant.getMe),
    profile: wrap('merchant-profile-upsert', merchant.upsertProfile),
    bank: wrap('bank-account-submit', merchant.submitBankAccount),
    pupsert: wrap('products-upsert', catalog.upsertProduct),
    create: wrap('sales-create', sales.createSale),
    get: wrap('sales-get', sales.getSale),
    pending: wrap('sales-pending', sales.pendingSales),
    device: wrap('devices-register', devices.registerDevice),
  };
}

const PROFILE = { fullName: 'Ana López', businessName: 'Tacos Ana', phoneE164: '+525512345678', email: 'Ana@Example.com' };
let clabeSeq = 0;
function freshClabe() {
  const body = `0121801${String(process.pid % 1000).padStart(3, '0')}${String((clabeSeq += 1)).padStart(7, '0')}`;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(body[i]) * w[i % 3]) % 10;
  return body + ((10 - (sum % 10)) % 10);
}
const BANK = (clabe = freshClabe()) => ({ holderName: 'Ana López', clabe, entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: key() });

async function activeMerchant(opts = {}) {
  const now = opts.now || clock();
  const pey = sharedDemoPey();
  const deps = makeDeps(env.pool, { pey, now, ...opts });
  const a = api(deps);
  const user = newUser();
  assert.equal((await a.profile(user, PROFILE)).status, 200);
  assert.equal((await a.bank(user, BANK())).status, 200);
  const peyId = (await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1', [user])).rows[0].pey_bank_account_id;
  pey.demoControls.activateAccount(peyId);
  now.advance(31000);
  assert.equal((await a.me(user, {})).body.activation.state, 'active');
  // Activation outbox rows are not what these tests look at.
  await env.pool.query("UPDATE notification_outbox SET status = 'skipped' WHERE user_id = $1", [user]);
  return { user, a, deps, pey, now };
}

const qrIdOf = async (saleId) => (await env.pool.query('SELECT pey_qr_id FROM charges WHERE sale_id = $1', [saleId])).rows[0].pey_qr_id;
const stockOf = async (id) => (await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [id])).rows[0].stock_quantity;
const outboxOf = async (user) => (await env.pool.query("SELECT kind, dedupe_key, status, payload FROM notification_outbox WHERE user_id = $1 AND status <> 'skipped' ORDER BY created_at", [user])).rows;

/** Scripted per-device push sender: `script(token, n)` returns the APNs outcome. */
function pushRecorder(script = () => ({ outcome: 'sent', status: 200 })) {
  const calls = [];
  const counts = new Map();
  return {
    calls,
    closed: 0,
    async send(m) {
      const n = (counts.get(m.token) || 0) + 1;
      counts.set(m.token, n);
      calls.push(m);
      return { reason: null, apnsId: null, ...script(m.token, n, m) };
    },
    close() { this.closed += 1; },
  };
}

// ------------------------------------------------------------ A pending, then B

test('A stays pending while B is created; settling A affects only A (status, stock, outbox)', async () => {
  const { user, a, deps, pey, now } = await activeMerchant();
  const pa = (await a.pupsert(user, { name: 'Taco', priceCents: 2500, trackStock: true, stockQuantity: 10 })).body.product;
  const pb = (await a.pupsert(user, { name: 'Agua', priceCents: 1500, trackStock: true, stockQuantity: 10 })).body.product;
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: pa.id, quantity: 2 }] })).body.sale;
  assert.equal(A.status, 'awaiting_payment');
  // The merchant leaves A on the server and starts B with a NEW key.
  const B = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: pb.id, quantity: 3 }] })).body.sale;
  assert.equal(B.status, 'awaiting_payment');
  assert.notEqual(A.id, B.id);
  assert.notEqual(await qrIdOf(A.id), await qrIdOf(B.id));

  let p = (await a.pending(user, {})).body;
  assert.deepEqual(p.open.map((s) => s.id).sort(), [A.id, B.id].sort());
  assert.ok(p.open.every((s) => s.charge.qrString), 'open sales keep their payable QR');
  assert.deepEqual(p.recent, []);

  pey.demoControls.simulatePayment(await qrIdOf(A.id));
  now.advance(4000);
  p = (await a.pending(user, { refresh: true, recentHours: 12 })).body;
  assert.ok(p.refreshed >= 1);
  assert.deepEqual(p.open.map((s) => s.id), [B.id], 'only B is still open');
  assert.equal(p.recent.find((s) => s.id === A.id).status, 'paid');
  assert.equal(p.recent.find((s) => s.id === A.id).charge.qrString, null, 'paid sale no longer exposes its QR');

  assert.equal((await a.get(user, { saleId: B.id })).body.sale.status, 'awaiting_payment');
  assert.equal(await stockOf(pa.id), 8, 'A decremented its own product once');
  assert.equal(await stockOf(pb.id), 10, 'B untouched');

  // Repeated confirmations of A from every source change nothing further.
  for (let i = 0; i < 3; i += 1) {
    now.advance(4000);
    await a.get(user, { saleId: A.id });
    await jobs.runReconciliation(deps);
  }
  assert.equal(await stockOf(pa.id), 8);
  assert.equal((await env.pool.query("SELECT count(*)::int n FROM payments WHERE sale_id=$1 AND disposition='applied'", [A.id])).rows[0].n, 1);
  const out = await outboxOf(user);
  assert.deepEqual(out.map((r) => r.dedupe_key), [`payment_received:${A.id}`], 'exactly one event, for A only');

  // B settles later, independently.
  pey.demoControls.simulatePayment(await qrIdOf(B.id));
  now.advance(4000);
  await jobs.runReconciliation(deps);
  assert.equal((await a.get(user, { saleId: B.id })).body.sale.status, 'paid');
  assert.equal(await stockOf(pb.id), 7);
  assert.equal(await stockOf(pa.id), 8);
});

test('sales-pending: validation, recent window, and late payment of an expired sale', async () => {
  const { user, a, deps, pey, now } = await activeMerchant();
  assert.equal((await a.pending(user, { recentHours: 25 })).status, 400);
  assert.equal((await a.pending(user, { refresh: 'yes' })).status, 400);
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 1000 })).body.sale;
  now.advance((600 + 61) * 1000);
  await jobs.runReconciliation(deps);
  let p = (await a.pending(user, { recentHours: 12 })).body;
  assert.equal(p.open.length, 0);
  assert.equal(p.recent[0].status, 'expired');
  assert.equal((await a.pending(user, {})).body.recent.length, 0, 'pending list shows only pending by default');
  // A delayed payment for the expired QR is still attributed to A.
  pey.demoControls.simulatePayment(await qrIdOf(A.id));
  now.advance(4000);
  p = (await a.pending(user, { refresh: true, recentHours: 12 })).body;
  assert.equal(p.recent[0].id, A.id);
  assert.equal(p.recent[0].status, 'paid');
  // Another merchant sees none of it.
  const other = await activeMerchant();
  assert.deepEqual((await other.a.pending(other.user, {})).body.recent, []);
});

// ------------------------------------------------------------ live pilot policy

async function liveMerchant(routes, { amountCents = 15050, grant = {}, multi = false } = {}) {
  const clabe = freshClabe();
  const account = { id: peyFx.MERCHANT_BA, alias: 'Tacos Ana', name: 'Ana López', clabe, entity: 'PERSON', codiStatus: 'ACTIVE' };
  const getAccount = { method: 'GET', path: `/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: account };
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 200, body: { id: peyFx.MERCHANT_BA, codiStatus: 'PENDING' } },
    getAccount, getAccount,
    ...routes,
  ], { timeoutMs: 30 });
  const now = clock();
  const deps = makeDeps(env.pool, { pey: c, now, webhookSecrets: [peyFx.TEST_SECRET], config: { liveMultiChargeEnabled: multi } });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, PROFILE);
  await grantPilot(env.pool, user, clabe, amountCents);
  await a.bank(user, { ...BANK(clabe), expectedPaymentMode: 'live' });
  now.advance(31000);
  assert.equal((await a.me(user, {})).body.activation.state, 'active');
  if (Object.keys(grant).length) {
    const cols = Object.keys(grant);
    await env.pool.query(`UPDATE live_payment_pilots SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE user_id = $1`, [user, ...cols.map((k) => grant[k])]);
  }
  // Every preflight sees the same approved ACTIVE account.
  c.getBankAccount = async (id, cl) => ({ bankAccountId: id, name: 'Ana López', entity: 'PERSON', codiStatus: 'ACTIVE', clabeMatches: cl === clabe });
  return { user, a, deps, f, now };
}
const live = (extra) => ({ kind: 'quick', amountCents: 15050, expectedPaymentMode: 'live', idempotencyKey: key(), ...extra });
const qrPosts = (f) => f.calls.filter((r) => r.path === '/codi/qr').length;
const reason = (r) => r.body.error && r.body.error.details && r.body.error.details.activationState;

test('default grant is still single-use; raised grant without the deployment opt-in fails closed', async () => {
  let m = await liveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: 'pp-single', qrString: 'fixture' } }]);
  assert.equal((await m.a.create(m.user, live())).body.sale.status, 'awaiting_payment');
  assert.equal(reason(await m.a.create(m.user, live())), 'live_pilot_consumed');
  assert.equal(qrPosts(m.f), 1);

  m = await liveMerchant([], { grant: { max_sales: 3, max_open_sales: 2 }, multi: false });
  assert.equal(reason(await m.a.create(m.user, live())), 'live_pilot_policy_unconfirmed');
  assert.equal(qrPosts(m.f), 0);
});

test('controlled multi-charge: unknown create retried by key, open/total caps hold under concurrency', async () => {
  const { user, a, f, deps, now } = await liveMerchant([
    { method: 'POST', path: '/codi/qr', status: 503, body: {} }, // A: unknown outcome
    { method: 'POST', path: '/codi/qr', status: 201, body: { id: 'pp-multi-b', qrString: 'fixture-b' } },
  ], { grant: { max_sales: 3, max_open_sales: 2 }, multi: true });
  const reqA = live();
  const A = (await a.create(user, reqA)).body.sale;
  assert.equal(A.status, 'creation_unknown');
  // The unresolved create is retried ONLY with its own key: same sale, no second POST.
  for (let i = 0; i < 2; i += 1) assert.equal((await a.create(user, reqA)).body.sale.id, A.id);
  assert.equal(qrPosts(f), 1);
  assert.equal((await a.create(user, { ...reqA, amountCents: 100 })).status, 409, 'same key, different body');

  // Two concurrent fresh keys: only one fits in max_open_sales (A counts as open).
  const both = await Promise.all([a.create(user, live()), a.create(user, live())]);
  const okB = both.filter((r) => r.status === 200);
  assert.equal(okB.length, 1);
  assert.equal(reason(both.find((r) => r.status !== 200)), 'live_pilot_consumed');
  assert.equal(okB[0].body.sale.status, 'awaiting_payment');
  assert.equal(qrPosts(f), 2);
  const seqs = (await env.pool.query('SELECT live_pilot_seq FROM sales WHERE user_id=$1 ORDER BY live_pilot_seq', [user])).rows.map((r) => r.live_pilot_seq);
  assert.deepEqual(seqs, [1, 2]);

  // B pays → one open slot frees, total cap (3) still bounds the grant.
  const B = okB[0].body.sale;
  const tx = { transactionId: 'pp-multi-b-tx', payableId: 'pp-multi-b', payableType: 'API_CODI_QR', status: 'PAID', currency: 'MXN', paymentMethod: 'CODI', amountCents: 15050, baseAmountCents: 15050 };
  deps.pey.listQrTransactions = async () => ({ items: [tx], nextToken: null });
  deps.pey.listBankAccountTransactions = async () => ({ items: [tx], nextToken: null });
  now.advance(4000);
  assert.equal((await a.get(user, { saleId: B.id })).body.sale.status, 'paid');
  assert.equal((await a.get(user, { saleId: A.id })).body.sale.status, 'creation_unknown', 'A untouched by B');
  deps.pey.createQr = async () => ({ qrId: 'pp-multi-c', qrString: 'fixture-c' });
  assert.equal((await a.create(user, live())).body.sale.status, 'awaiting_payment');
  assert.equal(reason(await a.create(user, live())), 'live_pilot_consumed', 'max_sales reached');
  // amount policy: exact by default
  assert.equal((await env.pool.query('SELECT amount_policy FROM live_payment_pilots WHERE user_id=$1', [user])).rows[0].amount_policy, 'exact');
});

test('amount_policy max allows totals up to the cap only', async () => {
  const { user, a, deps } = await liveMerchant([], { grant: { max_sales: 5, max_open_sales: 5, amount_policy: 'max' }, multi: true });
  deps.pey.createQr = async () => ({ qrId: `pp-max-${key()}`, qrString: 'fixture' });
  assert.equal((await a.create(user, live({ amountCents: 15051 }))).body.error.details.activationState, 'live_pilot_restricted');
  assert.equal((await a.create(user, live({ amountCents: 100 }))).body.sale.status, 'awaiting_payment');
  assert.equal((await a.create(user, live({ amountCents: 15050 }))).body.sale.status, 'awaiting_payment');
});

test('the slot trigger is authoritative even if the preflight is bypassed', async () => {
  const { user } = await liveMerchant([]);
  const g = (await env.pool.query('SELECT id FROM live_payment_pilots WHERE user_id=$1', [user])).rows[0];
  const b = (await env.pool.query('SELECT b.id, b.merchant_id, b.pey_bank_account_id FROM bank_accounts b WHERE b.user_id=$1', [user])).rows[0];
  assert.ok(b);
  const ins = () => env.pool.query(`INSERT INTO sales (user_id, merchant_id, live_pilot_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id)
    VALUES ($1, $2, $3, 'quick', 15050, 'x', gen_random_uuid(), 'h', $4, $5)`, [user, b.merchant_id, g.id, b.id, b.pey_bank_account_id]);
  await ins();
  await assert.rejects(ins(), (e) => e.code === '23505');
});

// ------------------------------------------------------------ push dispatch

test('push: one notification per verified event per device; retries skip accepted devices; dead tokens disabled', async () => {
  const { user, a, deps, pey, now } = await activeMerchant();
  const good = 'a1'.repeat(32);
  const flaky = 'b2'.repeat(32);
  const dead = 'c3'.repeat(32);
  const sandbox = 'd4'.repeat(32);
  for (const t of [good, flaky, dead]) assert.equal((await a.device(user, { apnsToken: t, environment: 'production' })).status, 200);
  await a.device(user, { apnsToken: sandbox, environment: 'sandbox' });
  const push = pushRecorder((token, n, m) => {
    if (m.environment === 'sandbox') return { outcome: 'skipped_environment' };
    if (token === flaky && n === 1) return { outcome: 'retry', status: 429, reason: 'TooManyRequests' };
    if (token === dead) return { outcome: 'invalid_token', status: 410, reason: 'Unregistered' };
    return { outcome: 'sent', status: 200 };
  });
  deps.pushSender = push;

  const A = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 4550 })).body.sale;
  const B = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 999 })).body.sale;
  // Nothing to announce while pending; expiry is silent.
  let s = await jobs.dispatchNotifications(deps);
  assert.equal(push.calls.length, 0);

  pey.demoControls.simulatePayment(await qrIdOf(A.id));
  now.advance(4000);
  await jobs.runReconciliation(deps);
  await jobs.runReconciliation(deps);
  s = await jobs.dispatchNotifications(deps);
  assert.equal(push.closed >= 2, true, 'HTTP/2 sessions closed after each run');
  assert.equal(s.invalidated, 1);
  assert.equal(s.deferred, 1, 'flaky device keeps the row pending');
  const first = push.calls.filter((m) => m.notification.payload.cobo.saleId === A.id);
  assert.deepEqual(first.map((m) => m.token).sort(), [good, flaky, dead, sandbox].sort());
  const p = first[0].notification.payload;
  assert.deepEqual(p.cobo, { v: 1, kind: 'payment_received', route: 'sale', saleId: A.id });
  assert.equal(p.aps.alert.title, 'Pago de prueba recibido');
  assert.match(p.aps.alert.body, /^Venta #\d+ · \$45\.50$/);
  assert.ok(first.every((m) => m.notification.id === first[0].notification.id && m.notification.collapseKey === `payment_received:${A.id}`));

  // Backoff, then only the flaky device is retried.
  now.advance(10 * 60000);
  s = await jobs.dispatchNotifications(deps);
  assert.equal(s.sent, 1);
  const forA = push.calls.filter((m) => m.notification.payload.cobo.saleId === A.id && m.environment === 'production');
  assert.deepEqual(forA.map((m) => m.token).sort(), [good, flaky, flaky, dead].sort());
  const deliveries = (await env.pool.query('SELECT d.status, v.apns_token FROM notification_deliveries d JOIN devices v ON v.id = d.device_id JOIN notification_outbox o ON o.id = d.outbox_id WHERE o.dedupe_key = $1', [`payment_received:${A.id}`])).rows;
  assert.deepEqual(deliveries.map((r) => `${r.apns_token.slice(0, 2)}:${r.status}`).sort(), ['a1:sent', 'b2:sent', 'c3:invalid_token']);
  assert.deepEqual((await env.pool.query('SELECT enabled, invalid_reason FROM devices WHERE apns_token=$1', [dead])).rows[0], { enabled: false, invalid_reason: 'Unregistered' });

  // Re-running delivers nothing new; B was never announced.
  now.advance(60 * 60000);
  const before = push.calls.length;
  await jobs.dispatchNotifications(deps);
  assert.equal(push.calls.length, before);
  assert.ok(!push.calls.some((m) => m.notification.payload.cobo.saleId === B.id));

  // Re-registration re-enables the token.
  const r = await a.device(user, { apnsToken: dead, environment: 'production' });
  assert.equal(r.body.device.enabled, true);
  assert.deepEqual(r.body.push, { configured: false, environmentAccepted: false });
  assert.equal((await env.pool.query('SELECT invalidated_at FROM devices WHERE apns_token=$1', [dead])).rows[0].invalidated_at, null);
});

test('push: needs-attention events notify; stale events, unpaid sales and config errors never send', async () => {
  const { user, a, deps, now } = await activeMerchant();
  await a.device(user, { apnsToken: 'e5'.repeat(32), environment: 'production' });
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 2000 })).body.sale;
  // A forged/bugged payment_received for an unpaid sale is refused at dispatch.
  await env.pool.query(`INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload) VALUES ($1, 'payment_received', $2, $3)`,
    [user, `payment_received:${A.id}`, { saleId: A.id }]);
  // A stale needs-review event (e.g. queued long before push was enabled).
  await env.pool.query(`INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload, created_at) VALUES ($1, 'payment_needs_review', $2, $3, now() - interval '7 hours')`,
    [user, `payment_needs_review:old:${A.id}`, { saleId: A.id }]);
  // A fresh amount mismatch.
  await env.pool.query(`INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload) VALUES ($1, 'payment_needs_review', $2, $3)`,
    [user, 'payment_needs_review:tx-mismatch', { saleId: A.id, reason: 'amount_mismatch' }]);

  let configFails = true;
  deps.pushSender = pushRecorder(() => (configFails ? { outcome: 'retry', status: 403, reason: 'InvalidProviderToken', config: true } : { outcome: 'sent', status: 200 }));
  let s = await jobs.dispatchNotifications(deps);
  assert.equal(s.skipped, 2);
  assert.equal(s.deferred, 1);
  const rows = Object.fromEntries((await env.pool.query('SELECT dedupe_key, status, last_error FROM notification_outbox WHERE user_id=$1', [user])).rows.map((r) => [r.dedupe_key, r]));
  assert.equal(rows[`payment_received:${A.id}`].last_error, 'sale_not_paid');
  assert.equal(rows[`payment_needs_review:old:${A.id}`].last_error, 'stale');
  assert.equal(rows['payment_needs_review:tx-mismatch'].status, 'pending', 'config error never consumes the event or blames the device');
  assert.equal((await env.pool.query("SELECT enabled FROM devices WHERE apns_token=$1", ['e5'.repeat(32)])).rows[0].enabled, true);

  configFails = false;
  now.advance(5 * 60000);
  s = await jobs.dispatchNotifications(deps);
  assert.equal(s.sent, 1);
  const sent = deps.pushSender.calls.at(-1).notification.payload;
  assert.equal(sent.cobo.kind, 'payment_needs_review');
  assert.equal(sent.aps.alert.title, 'Revisa un cobro');
});

test('push: a signed recipient-mismatch webhook enqueues one needs-review event', async () => {
  const qrId = 'pp-recipient';
  const { a, user, deps } = await liveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: qrId, qrString: 'fixture' } }]);
  const sale = (await a.create(user, live())).body.sale;
  const raw = JSON.parse(peyFx.fixtureText('qr-payment-received.json'));
  raw.codiQrId = qrId;
  raw.transactionId = 'pp-recipient-txn';
  raw.bankAccountId = '01JBAVWE4NS5TGXHWGMX3KH999';
  for (const id of ['pp-r1', 'pp-r2']) {
    const req = await peyFx.signedRequest(JSON.stringify(raw), { webhookId: id, timestamp: Math.floor(deps.now().getTime() / 1000) });
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.replace(/(^|-)\w/g, (x) => x.toUpperCase())] = [v];
    const res = await webhookFn.handle({ version: '1.0', __volcano_http: true, method: 'POST', path: '/', headers: { ...headers, 'Content-Type': ['application/json'] },
      body: req.rawBody, is_base64_encoded: false, request_context: { host: 'x.functions.volcano.run', scheme: 'https', source_ip: '203.0.113.10', protocol: 'HTTP/1.1' } }, deps);
    assert.equal(res.statusCode, 200);
  }
  const rows = (await env.pool.query("SELECT dedupe_key FROM notification_outbox WHERE user_id=$1 AND kind='payment_needs_review'", [user])).rows;
  assert.deepEqual(rows, [{ dedupe_key: `payment_needs_review:recipient:${sale.id}` }]);
});

// ------------------------------------------------------------ local cancellation (§3a)

const { shareFixture } = require('../support/share-fixture');
const sharing = require('../../../functions/_shared/backend/services/payment-sharing');

function cancelApi(deps) {
  const h = userHandler('sales-cancel', sales.cancelSale, { getDeps: () => deps });
  const l = userHandler('sales-list', sales.listSales, { getDeps: () => deps });
  return {
    cancel: async (userId, payload) => parse(await h(rpcEvent(userId, payload))),
    list: async (userId, payload) => parse(await l(rpcEvent(userId, payload))),
  };
}

test('cancel: owner only, removes from pending, repeat is idempotent, history kept', async () => {
  const { user, a, deps } = await activeMerchant();
  const c = cancelApi(deps);
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 1200 })).body.sale;
  const B = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 800 })).body.sale;
  assert.equal((await c.cancel(user, { saleId: 'nope' })).status, 400);
  const other = await activeMerchant();
  const foreign = await cancelApi(other.deps).cancel(other.user, { saleId: A.id });
  assert.equal(foreign.status, 404);
  assert.equal((await a.get(user, { saleId: A.id })).body.sale.status, 'awaiting_payment', 'foreign cancel changed nothing');

  const r = await c.cancel(user, { saleId: A.id });
  assert.equal(r.status, 200);
  assert.equal(r.body.sale.status, 'cancelled');
  assert.equal(r.body.sale.charge.qrString, null);
  assert.ok(r.body.sale.cancelledAt);
  assert.deepEqual(r.body.sale.paymentIssues, []);
  assert.deepEqual({ ...r.body.cancellation, cancelledAt: null }, { cancelledAt: null, alreadyCancelled: false, linkRevoked: true, providerQrRevoked: false, payableUntil: A.charge.expiresAt });

  const again = await c.cancel(user, { saleId: A.id });
  assert.equal(again.status, 200);
  assert.equal(again.body.cancellation.alreadyCancelled, true);
  assert.equal(again.body.sale.cancelledAt, r.body.sale.cancelledAt, 'cancelledAt written once');
  const both = await Promise.all([c.cancel(user, { saleId: B.id }), c.cancel(user, { saleId: B.id })]);
  assert.deepEqual(both.map((x) => x.status), [200, 200]);
  assert.equal(both.filter((x) => x.body.cancellation.alreadyCancelled).length, 1, 'concurrent cancels: one wins, one replays');

  const p = (await a.pending(user, { recentHours: 12 })).body;
  assert.deepEqual(p.open, [], 'cancelled sales never appear as pending');
  assert.deepEqual(p.recent, [], 'cancelled is not paid/expired');
  const listed = (await c.list(user, { status: 'cancelled' })).body.sales.map((s) => s.id).sort();
  assert.deepEqual(listed, [A.id, B.id].sort(), 'history retained in Ventas');
  assert.ok(sales.STATUS_GROUPS.not_paid.includes('cancelled'));
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM charges WHERE sale_id = ANY($1)', [[A.id, B.id]])).rows[0].n, 2);
  assert.deepEqual(await outboxOf(user), [], 'cancelling sends nothing');
  await assert.rejects(env.pool.query('UPDATE sales SET cancelled_at = NULL WHERE id=$1', [A.id]), /write-once/);
  await assert.rejects(env.pool.query("UPDATE sales SET status = 'awaiting_payment' WHERE id=$1", [A.id]), /invalid sale transition/);
});

test('cancel then verified late payment: paid once with cancellation history, one push, no re-cancel', async () => {
  const { user, a, deps, pey, now } = await activeMerchant();
  const c = cancelApi(deps);
  await a.device(user, { apnsToken: 'f6'.repeat(32), environment: 'production' });
  const prod = (await a.pupsert(user, { name: 'Pan', priceCents: 600, trackStock: true, stockQuantity: 5 })).body.product;
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: prod.id, quantity: 2 }] })).body.sale;
  assert.equal((await c.cancel(user, { saleId: A.id })).body.sale.status, 'cancelled');
  assert.equal(await stockOf(prod.id), 5);

  // The saved QR is still payable at the provider.
  pey.demoControls.simulatePayment(await qrIdOf(A.id));
  now.advance(4000);
  await jobs.runReconciliation(deps);
  for (let i = 0; i < 2; i += 1) { now.advance(4000); await a.get(user, { saleId: A.id }); await jobs.runReconciliation(deps); }
  const s = (await a.get(user, { saleId: A.id })).body.sale;
  assert.equal(s.status, 'paid');
  assert.ok(s.cancelledAt, 'cancellation history kept');
  assert.deepEqual(s.paymentIssues, ['paid_after_cancel']);
  assert.equal(await stockOf(prod.id), 3, 'stock once');
  assert.equal((await env.pool.query("SELECT count(*)::int n FROM payments WHERE sale_id=$1 AND disposition='applied'", [A.id])).rows[0].n, 1);
  assert.deepEqual((await outboxOf(user)).map((r) => r.dedupe_key), [`payment_received:${A.id}`]);

  deps.pushSender = pushRecorder();
  await jobs.dispatchNotifications(deps);
  await jobs.dispatchNotifications(deps);
  assert.equal(deps.pushSender.calls.length, 1, 'no duplicate push on replay');
  assert.match(deps.pushSender.calls[0].notification.payload.aps.alert.body, / · cobro cancelado$/);

  const re = await c.cancel(user, { saleId: A.id });
  assert.equal(re.status, 409);
  assert.deepEqual(re.body.error.details, { reason: 'paid', status: 'paid' });
  assert.equal((await c.list(user, { status: 'paid' })).body.sales[0].id, A.id, 'counts as collected');
});

test('cancel: paid race returns 409 paid; unresolved and expired are refused', async () => {
  const { user, a, deps, pey, now } = await activeMerchant();
  const c = cancelApi(deps);
  const A = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 700 })).body.sale;
  pey.demoControls.simulatePayment(await qrIdOf(A.id)); // paid, not yet observed by CoBo
  now.advance(4000);
  const r = await c.cancel(user, { saleId: A.id });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'SALE_NOT_CANCELLABLE');
  assert.deepEqual(r.body.error.details, { reason: 'paid', status: 'paid' });
  const after = (await a.get(user, { saleId: A.id })).body.sale;
  assert.equal(after.status, 'paid');
  assert.equal(after.cancelledAt, null);
  assert.deepEqual(after.paymentIssues, []);

  const E = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 701 })).body.sale;
  now.advance(601 * 1000);
  const ex = await c.cancel(user, { saleId: E.id });
  assert.deepEqual(ex.body.error.details, { reason: 'expired', status: 'awaiting_payment' });
  assert.equal((await a.pending(user, {})).body.open.length, 0, 'past-expiry sale hidden from pending');

  // Unknown create outcome: never cancellable, recovery by original key unchanged.
  const m = await liveMerchant([{ method: 'POST', path: '/codi/qr', status: 503, body: {} }]);
  const req = live();
  const U = (await m.a.create(m.user, req)).body.sale;
  const u = await cancelApi(m.deps).cancel(m.user, { saleId: U.id });
  assert.deepEqual(u.body.error.details, { reason: 'unresolved', status: 'creation_unknown' });
  assert.equal((await m.a.create(m.user, req)).body.sale.id, U.id);
  assert.equal(qrPosts(m.f), 1);
});

test('cancel revokes the shared link: public page 404, no new share', async () => {
  const f = await shareFixture(env.pool);
  const token = (await sharing.shareSale({ input: { saleId: f.sale }, auth: { userId: f.user }, deps: f.deps })).share.url.split('/').pop();
  assert.equal((await sharing.resolveShare(f.deps, token)).payment.status, 'pending');
  f.deps.pey = null; // cancellation needs no provider
  f.deps.config.ledgerMode = 'live';
  const r = await sales.cancelSale({ deps: f.deps, auth: { userId: f.user }, input: { saleId: f.sale } });
  assert.equal(r.sale.status, 'cancelled');
  await assert.rejects(sharing.resolveShare(f.deps, token), (e) => e.status === 404);
  await assert.rejects(sharing.shareSale({ input: { saleId: f.sale }, auth: { userId: f.user }, deps: f.deps }), (e) => e.code === 'SHARE_NOT_PAYABLE');
  assert.ok((await env.pool.query('SELECT revoked_at FROM payment_shares WHERE sale_id=$1', [f.sale])).rows[0].revoked_at);
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM payment_shares WHERE sale_id=$1', [f.sale])).rows[0].n, 1, 'evidence kept');
});

test('pilot: a cancelled sale holds its open slot until the QR expires', async () => {
  const { user, a, deps } = await liveMerchant([], { grant: { max_sales: 5, max_open_sales: 1 }, multi: true });
  deps.pey.createQr = async () => ({ qrId: `pp-cancel-${key()}`, qrString: 'fixture' });
  deps.pey.listQrTransactions = async () => ({ items: [], nextToken: null });
  const A = (await a.create(user, live())).body.sale;
  assert.equal((await cancelApi(deps).cancel(user, { saleId: A.id })).body.sale.status, 'cancelled');
  assert.equal(reason(await a.create(user, live())), 'live_pilot_consumed', 'still payable at Pey');
  await env.pool.query("UPDATE charges SET expires_at = now() - interval '1 second' WHERE sale_id=$1", [A.id]);
  assert.equal((await a.create(user, live())).body.sale.status, 'awaiting_payment');
});

// Main adds account cleanup that removes devices; delivery receipts must not block it.
test('removing a device cleans its delivery receipts and preserves the payment outbox', async () => {
  const { user, a } = await activeMerchant();
  const token = 'f9'.repeat(32);
  assert.equal((await a.device(user, { apnsToken: token, environment: 'production', enabled: true })).status, 200);
  const device = (await env.pool.query('SELECT id FROM devices WHERE user_id=$1', [user])).rows[0];
  const event = (await env.pool.query('SELECT id FROM notification_outbox WHERE user_id=$1 LIMIT 1', [user])).rows[0];
  await env.pool.query("INSERT INTO notification_deliveries(outbox_id,device_id,status,environment) VALUES($1,$2,'sent','production')", [event.id, device.id]);
  await env.pool.query('DELETE FROM devices WHERE id=$1', [device.id]);
  assert.equal((await env.pool.query('SELECT * FROM notification_deliveries WHERE device_id=$1', [device.id])).rowCount, 0);
  assert.equal((await env.pool.query('SELECT * FROM notification_outbox WHERE id=$1', [event.id])).rowCount, 1);
});
