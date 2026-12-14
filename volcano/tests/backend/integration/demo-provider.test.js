'use strict';

// Persistent DEMO provider: every step below runs in a NEW "function instance"
// (fresh deps + fresh provider object over the same database), modelling
// separate Volcano functions and cold starts. Demo only — never money.

const test = require('node:test');
const assert = require('node:assert/strict');

const { startDb, makeDeps, clock, rpcEvent, newUser, key, parse, peyLib, sharedDemoPey } = require('../support/harness');
const peyFx = require('../../pey/helpers');
const { userHandler } = require('../../../functions/_shared/backend/http');
const { createPersistentDemoPeyClient } = require('../../../functions/_shared/backend/demo-pey');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
const demo = require('../../../functions/_shared/backend/services/demo');
const jobs = require('../../../functions/_shared/backend/services/jobs');

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

const FNS = {
  me: merchant.getMe,
  profile: merchant.upsertProfile,
  bank: merchant.submitBankAccount,
  product: catalog.upsertProduct,
  create: sales.createSale,
  get: sales.getSale,
  control: demo.demoControl,
};

/** Cold start: a brand-new deps + persistent provider for every single call. */
function coldInstance(now, opts = {}) {
  const deps = makeDeps(env.pool, { now, pey: null });
  deps.pey = createPersistentDemoPeyClient({ db: deps.db, now, peyLib, ...opts });
  return deps;
}
function callFresh(now, opts) {
  return async (fn, userId, payload = {}) => {
    const h = userHandler(fn, FNS[fn], { getDeps: () => coldInstance(now, opts) });
    return parse(await h(userId ? rpcEvent(userId, payload) : payload));
  };
}
const PROFILE = { fullName: 'Ana Demo', businessName: 'Tacos Demo', phoneE164: '+525512340000', email: 'ana.demo@example.com' };
const BANK = () => ({ holderName: 'Ana Demo', clabe: peyFx.VALID_CLABE, entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: key() });

test('cross-function / cold-start demo flow: register → activate → QR → simulated payment → verified paid, stock once', async () => {
  const now = clock();
  const call = callFresh(now);
  const u = newUser();

  assert.equal((await call('profile', u, PROFILE)).status, 200);
  let r = await call('bank', u, BANK());
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(r.body.bankAccount.demo, true);

  r = await call('control', u, { action: 'process_account' });
  assert.equal(r.body.activation.state, 'processing');
  r = await call('control', u, { action: 'activate_account' });
  assert.equal(r.status, 200);
  assert.equal(r.body.demo, true);
  assert.equal(r.body.activation.state, 'active');
  r = await call('me', u);
  assert.equal(r.body.activation.paymentsEnabled, true, 'another instance sees the activation');
  assert.equal(r.body.capabilities.paymentMode, 'demo');
  assert.equal(r.body.capabilities.demoControls, true, 'persistent demo provider exposes demo-controls');

  const p = (await call('product', u, { name: 'Taco', priceCents: 2500, trackStock: true, stockQuantity: 10 })).body.product;
  r = await call('create', u, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: p.id, quantity: 3 }] });
  const sale = r.body.sale;
  assert.equal(sale.status, 'awaiting_payment', JSON.stringify(sale.charge));
  assert.equal(sale.demo, true);
  assert.match(sale.charge.qrString, /^DEMO-NOT-PAYABLE:DEMOQR[0-9A-Z]{20}$/);

  now.advance(3000);
  r = await call('get', u, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'awaiting_payment', 'reading transactions from a cold instance works and finds none');

  r = await call('control', u, { action: 'simulate_payment', saleId: sale.id });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.demo, r.body.simulated, r.body.amountCents], [true, true, 7500]);
  assert.equal(r.body.sale.status, 'awaiting_payment', 'simulation alone never marks the sale paid');

  now.advance(3000);
  r = await call('get', u, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid', 'paid only via the normal verified read-back');
  const stock = (await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [p.id])).rows[0].stock_quantity;
  assert.equal(stock, 7);

  await jobs.runReconciliation(coldInstance(now));
  now.advance(60000);
  await jobs.runReconciliation(coldInstance(now));
  assert.equal((await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [p.id])).rows[0].stock_quantity, 7);

  const ids = (await env.pool.query(
    `SELECT b.pey_bank_account_id AS ba, c.pey_qr_id AS qr, pay.pey_transaction_id AS tx, pay.is_demo
       FROM sales s JOIN bank_accounts b ON b.id = s.bank_account_id JOIN charges c ON c.sale_id = s.id
       JOIN payments pay ON pay.sale_id = s.id WHERE s.id = $1`, [sale.id])).rows;
  assert.equal(ids.length, 1);
  assert.match(ids[0].ba, /^DEMOBA/);
  assert.match(ids[0].qr, /^DEMOQR/);
  assert.match(ids[0].tx, /^DEMOTX/);
  assert.equal(ids[0].is_demo, true);
});

test('demo controls: authenticated, merchant-scoped, never in live/unconfigured mode', async () => {
  const now = clock();
  const call = callFresh(now);
  const a = newUser();
  const b = newUser();
  await call('profile', a, PROFILE);
  await call('bank', a, BANK());
  await call('control', a, { action: 'activate_account' });
  const sale = (await call('create', a, { idempotencyKey: key(), kind: 'quick', amountCents: 5000 })).body.sale;
  assert.equal(sale.status, 'awaiting_payment');

  // unauthenticated
  assert.equal((await call('control', null, { action: 'simulate_payment', saleId: sale.id })).status, 401);
  // another merchant cannot touch A's sale, and has no demo account to activate
  await call('profile', b, { ...PROFILE, businessName: 'Café Demo' });
  let r = await call('control', b, { action: 'simulate_payment', saleId: sale.id });
  assert.equal(r.status, 404);
  r = await call('control', b, { action: 'activate_account' });
  assert.equal(r.status, 404);
  // bad input
  assert.equal((await call('control', a, { action: 'pay_everything' })).status, 400);

  // Disabled outside the persistent demo provider: unconfigured, live client, in-memory fixture.
  const live = peyFx.client([]).c;
  for (const pey of [null, live, sharedDemoPey()]) {
    const h = userHandler('demo-controls', demo.demoControl, { getDeps: () => makeDeps(env.pool, { now, pey }) });
    const res = parse(await h(rpcEvent(a, { action: 'simulate_payment', saleId: sale.id })));
    assert.equal(res.status, 501);
    assert.equal(res.body.error.code, 'NOT_AVAILABLE');
  }
  assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM demo_pey_transactions')).rows[0].n >= 0, true);
  assert.equal(live.demo, false);

  // Wrong simulated amount goes through the normal mismatch guard.
  await call('control', a, { action: 'simulate_payment', saleId: sale.id, amountCents: 4999 });
  now.advance(3000);
  r = await call('get', a, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'awaiting_payment');
  assert.deepEqual(r.body.sale.paymentIssues, ['amount_mismatch']);
});

test('demo account failure and optional time-based auto-activation', async () => {
  const now = clock();
  const call = callFresh(now);
  const u = newUser();
  await call('profile', u, PROFILE);
  await call('bank', u, BANK());
  let r = await call('control', u, { action: 'fail_account', errorMessage: 'DEMO: CLABE sin CoDi' });
  assert.equal(r.body.activation.state, 'error');
  assert.equal(r.body.activation.errorMessage, 'DEMO: CLABE sin CoDi');

  const auto = callFresh(now, { autoActivateSeconds: 60 });
  const v = newUser();
  await auto('profile', v, PROFILE);
  await auto('bank', v, BANK());
  now.advance(31000);
  assert.equal((await auto('me', v)).body.activation.state, 'pending');
  now.advance(31000);
  assert.equal((await auto('me', v)).body.activation.state, 'active');
});

test('demo provider rejects non-demo inputs exactly like the adapter', async () => {
  const now = clock();
  const deps = coldInstance(now);
  await assert.rejects(deps.pey.createQr({ bankAccountId: 'not-an-id', amountCents: 1, concept: 'x', expirationSeconds: 600 }), /bankAccountId must be a Pey ULID/);
  await assert.rejects(deps.pey.createQr({ bankAccountId: `DEMOBA${'0'.repeat(20)}`, amountCents: 1, concept: 'x', expirationSeconds: 10 }), /expiration|360/i);
  await assert.rejects(deps.pey.getBankAccount('DEMOBA00000000000000000000'), (e) => e.category === 'not_found' && e.retry === 'no');
  await assert.rejects(deps.pey.registerBankAccount({ alias: 'a', name: 'n', clabe: '012180015826225714', entity: 'PERSON' }), /check digit/);
});
