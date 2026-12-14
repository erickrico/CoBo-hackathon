'use strict';

// Integration tests: real services + real migrated Postgres schema (triggers,
// constraints) + the real Pey adapter. Pey is either the adapter's DEMO client
// (simulated, never money) or the live client over a scripted fetch built from
// the Pey agent's fixtures (tests/pey/helpers.js), which fails on any
// unexpected request. No network, no cloud, no real payments.

const test = require('node:test');
const assert = require('node:assert/strict');

const { grantPilot, startDb, makeDeps, sharedDemoPey, clock, rpcEvent, newUser, key, parse, peyLib } = require('../support/harness');
const peyFx = require('../../pey/helpers');
const { userHandler } = require('../../../functions/_shared/backend/http');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
const devices = require('../../../functions/_shared/backend/services/devices');
const jobs = require('../../../functions/_shared/backend/services/jobs');
const webhookFn = require('../../../functions/pey-webhook')._test;
const cronFn = require('../../../functions/reconcile-payments')._test;

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

const VALID_CLABE = peyFx.VALID_CLABE;

/** Builds callable functions bound to one deps object, through the real handler wrapper. */
function api(deps) {
  const wrap = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => parse(await h(userId ? rpcEvent(userId, payload) : payload));
  };
  return {
    me: wrap('merchant-me', merchant.getMe),
    profile: wrap('merchant-profile-upsert', merchant.upsertProfile),
    bank: wrap('bank-account-submit', merchant.submitBankAccount),
    plist: wrap('products-list', catalog.listProducts),
    pupsert: wrap('products-upsert', catalog.upsertProduct),
    parchive: wrap('products-archive', catalog.archiveProduct),
    create: wrap('sales-create', sales.createSale),
    get: wrap('sales-get', sales.getSale),
    list: wrap('sales-list', sales.listSales),
    device: wrap('devices-register', devices.registerDevice),
  };
}

const PROFILE = { fullName: 'Ana López', businessName: 'Tacos Ana', phoneE164: '+525512345678', email: 'Ana@Example.com' };
/** A fresh valid-check-digit CLABE: one live Pey registration per CLABE (migration 090). */
let clabeSeq = 0;
function freshClabe() {
  const body = `0121800${String(process.pid % 1000).padStart(3, '0')}${String((clabeSeq += 1)).padStart(7, '0')}`;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(body[i]) * w[i % 3]) % 10;
  return body + ((10 - (sum % 10)) % 10);
}
const BANK = (k = key(), clabe = freshClabe()) => ({ holderName: 'Ana López', clabe, entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: k });

/** Per-test counting view over the shared demo client (same behavior and state). */
function spy(client) {
  const calls = { registerBankAccount: 0, createQr: 0, listQrTransactions: 0, getBankAccount: 0 };
  const view = Object.create(client);
  for (const m of Object.keys(calls)) {
    view[m] = (...a) => { calls[m] += 1; return client[m](...a); };
  }
  Object.defineProperty(view, 'demo', { value: client.demo });
  view.demoControls = client.demoControls;
  view.calls = calls;
  return view;
}

/** Onboards a user to ACTIVE with the demo client. Returns { user, a, deps }. */
async function activeMerchant(opts = {}) {
  const now = opts.now || clock();
  const pey = spy(sharedDemoPey());
  const deps = makeDeps(env.pool, { pey, now, ...opts });
  const a = api(deps);
  const user = newUser();
  assert.equal((await a.profile(user, PROFILE)).status, 200);
  const sub = await a.bank(user, BANK());
  assert.equal(sub.status, 200);
  const peyId = (await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1', [user])).rows[0].pey_bank_account_id;
  pey.demoControls.activateAccount(peyId);
  now.advance(31000);
  const me = await a.me(user, {});
  assert.equal(me.body.activation.state, 'active');
  return { user, a, deps, pey, now };
}


// ---------------------------------------------------------------- account email

test('profile email is the signed-in account email; emailVerified comes from Volcano Auth', async () => {
  const lookups = [];
  const accounts = new Map();
  const lookupAccount = async (token) => {
    lookups.push(token);
    return accounts.has(token) ? accounts.get(token) : null;
  };
  const deps = makeDeps(env.pool, { lookupAccount });
  const call = (fn, userId, payload, opts) => userHandler('t', fn, { getDeps: () => deps })(rpcEvent(userId, payload, opts)).then(parse);
  const user = newUser();
  const opts = { email: 'ana@example.com', accessToken: 'tok-ana' };
  const base = { fullName: 'Ana López', businessName: 'Tacos Ana', phoneE164: '+525512345678' };

  // A different address than the account's is refused.
  let r = await call(merchant.upsertProfile, user, { ...base, email: 'other@example.com' }, opts);
  assert.equal(r.status, 400);
  assert.equal(r.body.error.details.fields.email, 'must match the signed-in account email');

  // email may be omitted: the account email is used. Case is normalized.
  r = await call(merchant.upsertProfile, user, base, opts);
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.email, 'ana@example.com');
  assert.equal(r.body.merchant.phoneVerified, false, 'phone is an unverified contact field');
  r = await call(merchant.upsertProfile, user, { ...base, email: 'ANA@example.com' }, opts);
  assert.equal(r.status, 200);

  // No confirmation known / lookup failure → false (fail closed).
  assert.equal(r.body.merchant.emailVerified, false);
  accounts.set('tok-ana', { email: 'ana@example.com', emailConfirmed: false });
  assert.equal((await call(merchant.getMe, user, {}, opts)).body.merchant.emailVerified, false);
  accounts.set('tok-ana', { email: 'ana@example.com', emailConfirmed: true });
  assert.equal((await call(merchant.getMe, user, {}, opts)).body.merchant.emailVerified, true);
  assert.equal(lookups.at(-1), 'tok-ana', 'the caller\'s own forwarded token is used');
  // Confirmed account but the profile holds an older address → not verified.
  accounts.set('tok-ana', { email: 'new@example.com', emailConfirmed: true });
  assert.equal((await call(merchant.getMe, user, {}, opts)).body.merchant.emailVerified, false);

  // Anonymous sessions have no contact email: input is required.
  const anon = newUser();
  r = await call(merchant.upsertProfile, anon, base, { email: 'x@anonymous.volcano.internal', role: 'anonymous' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.details.fields.email, 'required');
  r = await call(merchant.upsertProfile, anon, { ...base, email: 'Guest@Example.com' }, { email: 'x@anonymous.volcano.internal', role: 'anonymous' });
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.email, 'guest@example.com');
});

test('capabilities: delivery does not enable unverified reset/change flows', async () => {
  const deps = makeDeps(env.pool, { config: { emailDelivery: true } });
  const r = parse(await userHandler('t', merchant.getMe, { getDeps: () => deps })(rpcEvent(newUser(), {})));
  assert.equal(r.body.capabilities.emailDelivery, true);
  assert.equal(r.body.capabilities.passwordReset, false);
  assert.equal(r.body.capabilities.emailVerification, true);
  assert.equal(r.body.capabilities.emailChange, false);
  assert.equal(r.body.capabilities.accountDeletion, true);

  for (const emailDelivery of [false, true]) {
    const enabled = makeDeps(env.pool, { config: { emailDelivery, passwordReset: true, emailChange: true } });
    const ready = parse(await userHandler('t', merchant.getMe, { getDeps: () => enabled })(rpcEvent(newUser(), {})));
    assert.equal(ready.body.capabilities.passwordReset, emailDelivery);
    assert.equal(ready.body.capabilities.emailChange, emailDelivery);
  }

  const none = makeDeps(env.pool, { pey: null });
  const n = parse(await userHandler('t', merchant.getMe, { getDeps: () => none })(rpcEvent(newUser(), {})));
  assert.equal(n.body.capabilities.paymentMode, 'unconfigured');
  assert.equal(n.body.capabilities.demoControls, false);
  const live = makeDeps(env.pool, { pey: { demo: false } });
  const l = parse(await userHandler('t', merchant.getMe, { getDeps: () => live })(rpcEvent(newUser(), {})));
  assert.equal(l.body.capabilities.paymentMode, 'unconfigured', 'live pilot enrollment required');
  assert.equal(l.body.capabilities.demoControls, false);
});

async function qrIdOf(saleId) {
  return (await env.pool.query('SELECT pey_qr_id FROM charges WHERE sale_id = $1', [saleId])).rows[0].pey_qr_id;
}
async function stockOf(productId) {
  return (await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [productId])).rows[0].stock_quantity;
}

// ---------------------------------------------------------------- onboarding

test('onboarding: profile → bank (idempotent, alias = business name) → pending blocks charging, allows catalog → active', async () => {
  const now = clock();
  const pey = spy(sharedDemoPey());
  const deps = makeDeps(env.pool, { pey, now });
  const a = api(deps);
  const user = newUser();

  let r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'needs_profile');
  assert.deepEqual(r.body.capabilities, {
    paymentMode: 'demo', // adapter's in-memory demo client: not the persistent one
    providerEnvironment: 'demo',
    demoControls: false,
    phoneOtp: false,
    emailPasswordAuth: true,
    emailDelivery: true,
    emailVerification: true,
    passwordReset: false,
    emailChange: false,
    accountDeletion: true,
    webhooks: false,
    pushDelivery: false,
    cancelCharge: false,
  });

  r = await a.profile(user, { ...PROFILE, phoneE164: '5512345678', email: 'nope' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.ok(r.body.error.details.fields.phoneE164 && r.body.error.details.fields.email);

  r = await a.bank(user, BANK());
  assert.equal(r.body.error.code, 'PROFILE_REQUIRED');

  r = await a.profile(user, PROFILE);
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.email, 'ana@example.com');
  assert.equal(r.body.merchant.phoneVerified, false);
  assert.equal(r.body.activation.state, 'needs_bank_account');

  r = await a.bank(user, { ...BANK(), clabe: '012180015826225714' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.details.fields.clabe, 'invalid control digit');
  r = await a.bank(user, { ...BANK(), ownershipConfirmed: false });
  assert.equal(r.body.error.details.fields.ownershipConfirmed, 'must be true');

  const k = key();
  r = await a.bank(user, BANK(k, VALID_CLABE));
  assert.equal(r.status, 200);
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(r.body.activation.paymentsEnabled, false);
  assert.equal(r.body.bankAccount.alias, 'Tacos Ana');
  assert.equal(r.body.bankAccount.clabeMasked, '•••• •••• •••• 5713');
  assert.equal(r.body.bankAccount.demo, true);
  assert.equal(JSON.stringify(r.body).includes(VALID_CLABE), false, 'full CLABE never returned');

  r = await a.bank(user, BANK(k, VALID_CLABE)); // replay
  assert.equal(r.status, 200);
  assert.equal(pey.calls.registerBankAccount, 1, 'replay must not re-post to Pey');
  r = await a.bank(user, { ...BANK(k, VALID_CLABE), holderName: 'Otra Persona' });
  assert.equal(r.body.error.code, 'IDEMPOTENCY_CONFLICT');
  r = await a.bank(user, BANK());
  assert.equal(r.body.error.code, 'BANK_ACCOUNT_LOCKED');

  // Pending: catalog yes, charging no (server enforced).
  r = await a.pupsert(user, { name: 'Taco', priceCents: 2500 });
  assert.equal(r.status, 200);
  r = await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'PAYMENTS_DISABLED');
  assert.equal(r.body.error.details.activationState, 'pending');

  // Business name change does not alter the registered alias.
  await a.profile(user, { ...PROFILE, businessName: 'Tacos Ana 2' });

  const peyId = (await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1', [user])).rows[0].pey_bank_account_id;
  pey.demoControls.activateAccount(peyId);
  r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'pending', 'refresh is rate limited to 30 s');
  now.advance(31000);
  r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'active');
  assert.equal(r.body.activation.paymentsEnabled, true);
  assert.equal(r.body.bankAccount.alias, 'Tacos Ana');
  const out = await env.pool.query("SELECT kind FROM notification_outbox WHERE user_id = $1 AND kind = 'activation_active'", [user]);
  assert.equal(out.rowCount, 1);
});

test('bank registration: Pey ERROR allows resubmission; rejection and unknown outcome are explicit', async () => {
  // ERROR from Pey, then resubmit with a new key.
  const now = clock();
  const pey = sharedDemoPey();
  const deps = makeDeps(env.pool, { pey, now });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, PROFILE);
  const firstClabe = freshClabe();
  await a.bank(user, BANK(key(), firstClabe));
  const peyId = (await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1', [user])).rows[0].pey_bank_account_id;
  pey.demoControls.failAccount(peyId, 'Cuenta no habilitada para CoDi');
  now.advance(31000);
  let r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'error');
  assert.equal(r.body.activation.errorMessage, 'Cuenta no habilitada para CoDi');
  // v0.5: Pey still holds the ERROR record for that CLABE (no delete, ERROR not
  // documented as terminal): the same CLABE is never registered again.
  r = await a.bank(user, BANK(key(), firstClabe));
  assert.equal(r.body.error.code, 'BANK_ACCOUNT_LOCKED');
  assert.equal(r.body.error.details.reason, 'clabe_already_registered');
  assert.equal((await a.me(user, {})).body.activation.state, 'error', 'refusal keeps the ERROR account current');
  r = await a.bank(user, BANK());
  assert.equal(r.status, 200);
  assert.equal(r.body.activation.state, 'pending');
  assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM bank_accounts WHERE user_id = $1', [user])).rows[0].n, 2);

  // Deterministic rejection from Pey (fixture 400 INVALID_CLABE).
  const { c: rejecting } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 400, body: { error: { type: 'INVALID_CLABE', message: 'clabe is not valid' } } },
  ]);
  const a2 = api(makeDeps(env.pool, { pey: rejecting }));
  const u2 = newUser();
  await a2.profile(u2, PROFILE);
  const denied = { ...BANK(), expectedPaymentMode: 'live' };
  await grantPilot(env.pool, u2, denied.clabe);
  r = await a2.bank(u2, denied);
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, 'PROVIDER_REJECTED');
  r = await a2.me(u2, {});
  assert.equal(r.body.activation.state, 'error');

  // Unknown outcome (POST 500): persisted, never replayed, never superseded.
  const { c: flaky, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 500, body: {} },
    { method: 'POST', path: '/bank-account', status: 200, body: { id: peyFx.MERCHANT_BA, codiStatus: 'PENDING' } },
  ]);
  const now3 = clock();
  const a3 = api(makeDeps(env.pool, { pey: flaky, now: now3 }));
  const u3 = newUser();
  await a3.profile(u3, PROFILE);
  const k = key();
  const lost = { ...BANK(k), expectedPaymentMode: 'live' };
  await grantPilot(env.pool, u3, lost.clabe);
  r = await a3.bank(u3, lost);
  assert.equal(r.status, 200);
  assert.equal(r.body.activation.state, 'submission_unknown');
  r = await a3.bank(u3, lost);
  assert.equal(f.calls.length, 1, 'same key never re-posts after unknown outcome');
  r = await a3.bank(u3, { ...lost, idempotencyKey: key() });
  assert.equal(r.body.error.code, 'BANK_ACCOUNT_LOCKED');
  assert.equal(r.body.error.details.reason, 'submission_unknown');
  for (const wait of [0, 30 * 24 * 3600 * 1000]) {
    now3.advance(wait);
    r = await a3.bank(u3, { ...lost, idempotencyKey: key(), acknowledgeUnknownPrevious: true });
    assert.equal(r.body.error.code, 'BANK_ACCOUNT_LOCKED', 'v0.5: neither acknowledgment nor time proves the unknown POST failed');
    assert.equal(r.body.error.details.reason, 'submission_unknown');
  }
  assert.equal(f.calls.length, 1);
});

// ---------------------------------------------------------------- tenancy

test('tenant isolation: another merchant cannot read or mutate my sales/products', async () => {
  const A = await activeMerchant();
  const B = api(makeDeps(env.pool, { pey: A.pey, now: A.now }));
  const userB = newUser();
  await B.profile(userB, { ...PROFILE, businessName: 'Café Beto' });

  const prod = (await A.a.pupsert(A.user, { name: 'Taco', priceCents: 2500, trackStock: true, stockQuantity: 5 })).body.product;
  const sale = (await A.a.create(A.user, { idempotencyKey: key(), kind: 'quick', amountCents: 500 })).body.sale;

  let r = await B.get(userB, { saleId: sale.id });
  assert.equal(r.status, 404);
  r = await B.pupsert(userB, { id: prod.id, name: 'Hack', priceCents: 1 });
  assert.equal(r.status, 404);
  r = await B.parchive(userB, { id: prod.id });
  assert.equal(r.status, 404);
  r = await B.list(userB, {});
  assert.equal(r.body.sales.length, 0);
  r = await B.plist(userB, {});
  assert.equal(r.body.products.length, 0);
  // B cannot sell A's product, even by id.
  r = await B.create(userB, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: prod.id, quantity: 1 }] });
  assert.equal(r.status, 409); // B is not active; and the product is not B's
  // Client-supplied __volcano_auth spoofing is not possible through the wrapper:
  // auth comes only from the platform field; a forged user id in the payload is ignored.
  r = await A.a.get(A.user, { saleId: sale.id, user_id: userB });
  assert.equal(r.status, 200);
  // Unauthenticated calls are rejected.
  const h = userHandler('sales-get', sales.getSale, { getDeps: () => A.deps });
  assert.equal(parse(await h({ saleId: sale.id })).status, 401);
});

// ---------------------------------------------------------------- quick charge

test('quick charge: idempotent create, single QR, poll → verified paid (demo), Nuevo cobro needs a new key', async () => {
  const { user, a, pey, now } = await activeMerchant();
  const k = key();
  let r = await a.create(user, { idempotencyKey: k, kind: 'quick', amountCents: 15000, concept: 'Pedido 12' });
  assert.equal(r.status, 200);
  const sale = r.body.sale;
  assert.equal(sale.status, 'awaiting_payment');
  assert.equal(sale.kind, 'quick');
  assert.equal(sale.totalCents, 15000);
  assert.equal(sale.demo, true);
  assert.match(sale.charge.qrString, /^DEMO-NOT-PAYABLE:/);
  assert.equal(sale.number, 1);
  assert.equal(new Date(sale.charge.expiresAt).getTime() - now().getTime(), 600000);

  r = await a.create(user, { idempotencyKey: k, kind: 'quick', amountCents: 15000, concept: 'Pedido 12' });
  assert.equal(r.body.sale.id, sale.id);
  assert.equal(pey.calls.createQr, 1, 'replay never creates a second QR');
  r = await a.create(user, { idempotencyKey: k, kind: 'quick', amountCents: 15001, concept: 'Pedido 12' });
  assert.equal(r.body.error.code, 'IDEMPOTENCY_CONFLICT');

  now.advance(3000);
  r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'awaiting_payment');
  const polls = pey.calls.listQrTransactions;
  r = await a.get(user, { saleId: sale.id });
  assert.equal(pey.calls.listQrTransactions, polls, 'poll reconciliation is rate limited (3 s)');

  pey.demoControls.simulatePayment(await qrIdOf(sale.id));
  now.advance(3000);
  r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid');
  assert.ok(r.body.sale.paidAt);
  assert.equal(r.body.sale.charge.qrString, null, 'paid QR no longer shown');

  r = await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 });
  assert.equal(r.body.sale.number, 2);

  r = await a.list(user, { status: 'paid' });
  assert.equal(r.body.sales.length, 1);
  assert.equal(r.body.sales[0].id, sale.id);
  r = await a.list(user, { status: 'awaiting_payment' });
  assert.equal(r.body.sales.length, 1);
});

// ---------------------------------------------------------------- itemized + stock

test('itemized sale: server prices snapshotted, stock decremented exactly once on confirmed payment', async () => {
  const { user, a, pey, now, deps } = await activeMerchant();
  const taco = (await a.pupsert(user, { name: 'Taco', priceCents: 2500, icon: 'taco', trackStock: true, stockQuantity: 10, quickAccess: true })).body.product;
  const agua = (await a.pupsert(user, { name: 'Agua', priceCents: 1500, icon: 'drink' })).body.product;
  const old = (await a.pupsert(user, { name: 'Viejo', priceCents: 100 })).body.product;
  await a.parchive(user, { id: old.id });

  let r = await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: old.id, quantity: 1 }] });
  assert.equal(r.body.error.code, 'PRODUCT_UNAVAILABLE');

  r = await a.create(user, {
    idempotencyKey: key(),
    kind: 'itemized',
    items: [{ productId: taco.id, quantity: 2, priceCents: 1 }, { productId: agua.id, quantity: 1 }, { productId: taco.id, quantity: 1 }],
  });
  assert.equal(r.status, 200);
  const sale = r.body.sale;
  assert.equal(sale.totalCents, 3 * 2500 + 1500, 'client price ignored, duplicate lines merged');
  assert.deepEqual(sale.items.map((i) => [i.name, i.quantity, i.unitPriceCents]), [['Taco', 3, 2500], ['Agua', 1, 1500]]);
  assert.equal(sale.concept, 'Tacos Ana');
  assert.equal(await stockOf(taco.id), 10, 'no reservation at creation');

  await a.pupsert(user, { id: taco.id, name: 'Taco', priceCents: 9999, icon: 'taco', trackStock: true, stockQuantity: 10 });

  pey.demoControls.simulatePayment(await qrIdOf(sale.id));
  now.advance(3000);
  r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid');
  assert.equal(r.body.sale.items[0].unitPriceCents, 2500, 'snapshot survives price edit');
  assert.equal(await stockOf(taco.id), 7);

  // Every other path re-sees the same transaction: nothing applies twice.
  now.advance(3000);
  await a.get(user, { saleId: sale.id });
  await jobs.runReconciliation(deps);
  await jobs.runReconciliation(deps);
  assert.equal(await stockOf(taco.id), 7);
  const pay = await env.pool.query('SELECT disposition FROM payments WHERE sale_id = $1', [sale.id]);
  assert.deepEqual(pay.rows.map((x) => x.disposition), ['applied']);
  const notif = await env.pool.query("SELECT count(*)::int AS n FROM notification_outbox WHERE dedupe_key = $1", [`payment_received:${sale.id}`]);
  assert.equal(notif.rows[0].n, 1);
});

test('QR paid twice: second payment flagged duplicate_payment, stock still once', async () => {
  const { user, a, pey, now, deps } = await activeMerchant();
  const p = (await a.pupsert(user, { name: 'Pan', priceCents: 1000, trackStock: true, stockQuantity: 4 })).body.product;
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: p.id, quantity: 1 }] })).body.sale;
  const qr = await qrIdOf(sale.id);
  pey.demoControls.simulatePayment(qr);
  now.advance(3000);
  await a.get(user, { saleId: sale.id });
  pey.demoControls.simulatePayment(qr);
  now.advance(60000);
  await jobs.runReconciliation(deps); // paid QRs stay watched until expiry + 1 h
  const r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid');
  assert.deepEqual(r.body.sale.paymentIssues, ['duplicate_payment']);
  assert.equal(await stockOf(p.id), 3);
  const d = await env.pool.query('SELECT disposition FROM payments WHERE sale_id = $1 ORDER BY created_at', [sale.id]);
  assert.deepEqual(d.rows.map((x) => x.disposition).sort(), ['applied', 'duplicate_payment']);
});

test('amount mismatch never marks the sale paid', async () => {
  const { user, a, pey, now } = await activeMerchant();
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 5000 })).body.sale;
  pey.demoControls.simulatePayment(await qrIdOf(sale.id), 4000);
  now.advance(3000);
  const r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'awaiting_payment');
  assert.deepEqual(r.body.sale.paymentIssues, ['amount_mismatch']);
});

test('expiry and late payment: expired after window, still reconciled to paid with stock once', async () => {
  const { user, a, pey, now, deps } = await activeMerchant();
  const p = (await a.pupsert(user, { name: 'Gorra', priceCents: 20000, trackStock: true, stockQuantity: 2 })).body.product;
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: p.id, quantity: 1 }] })).body.sale;
  now.advance(600000 + 61000);
  let s = await jobs.runReconciliation(deps);
  assert.ok(s.expired >= 1);
  let r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'expired');
  assert.equal(r.body.sale.charge.status, 'expired');

  pey.demoControls.simulatePayment(await qrIdOf(sale.id));
  now.advance(60000);
  s = await jobs.runReconciliation(deps);
  r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid');
  assert.equal(await stockOf(p.id), 1);
});

// ---------------------------------------------------------------- unknown outcomes (live client + fixtures)

function recipientPage(qrId, transactionId) {
  const tx = JSON.parse(peyFx.fixtureText('qr-transactions-page1.json')).items[0];
  return { items: [{ ...tx, id: transactionId, payableType: 'API_CODI_QR', payableId: qrId }], nextToken: null };
}

async function liveActiveMerchant(routes, amountCents = 15050) {
  const clabe = freshClabe();
  const account = { id: peyFx.MERCHANT_BA, alias: 'Tacos Ana', name: 'Ana López', clabe, entity: 'PERSON', codiStatus: 'ACTIVE' };
  const getAccount = { method: 'GET', path: `/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: account };
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 200, body: { id: peyFx.MERCHANT_BA, codiStatus: 'PENDING' } },
    getAccount, getAccount,
    ...routes,
  ], { timeoutMs: 30 });
  const now = clock();
  const deps = makeDeps(env.pool, { pey: c, now, webhookSecrets: [peyFx.TEST_SECRET] });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, PROFILE);
  await grantPilot(env.pool, user, clabe, amountCents);
  await a.bank(user, { ...BANK(key(), clabe), expectedPaymentMode: 'live' });
  now.advance(31000);
  const me = await a.me(user, {});
  assert.equal(me.body.activation.state, 'active');
  assert.equal(me.body.bankAccount.demo, false);
  return { user, a, deps, f, now, clabe };
}

test('createQr unknown outcome (timeout / 5xx / 429) → creation_unknown, never replayed; 400 → creation_failed', async () => {
  for (const route of [{ hang: true }, { status: 500, body: {} }, { status: 429, body: {} }]) {
    const { user, a, f } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', ...route }]);
    const k = key();
    let r = await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: k, kind: 'quick', amountCents: 15050 });
    assert.equal(r.status, 200);
    assert.equal(r.body.sale.status, 'creation_unknown', JSON.stringify(route));
    assert.equal(r.body.sale.charge.failureReason, 'unknown_outcome');
    assert.equal(r.body.sale.charge.qrString, null);
    r = await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: k, kind: 'quick', amountCents: 15050 });
    assert.equal(r.body.sale.status, 'creation_unknown');
    assert.equal(f.calls.filter((c) => c.path === '/codi/qr').length, 1, 'no blind replay');
  }
  const { user, a } = await liveActiveMerchant([
    { method: 'POST', path: '/codi/qr', status: 400, body: { error: { type: 'INVALID_AMOUNT', message: 'bad' } } },
  ]);
  const r = await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 });
  assert.equal(r.body.sale.status, 'creation_failed');
  assert.equal(r.body.sale.charge.failureReason, 'provider_rejected');
});

test('live fixtures: QR request carries merchant bankAccountId, metadata and exact amount; QR id ≠ transaction id', async () => {
  const { user, a, f, now } = await liveActiveMerchant([
    { method: 'POST', path: '/codi/qr', status: 201, body: { id: 'fx0000live', qrString: '{"TYP":20,"FIXTURE":true}', qrImage: null } },
    { method: 'GET', path: '/transaction/codi/qr/fx0000live', status: 200, text: peyFx.fixtureText('qr-transactions-page1.json').replace('01M3QR8H0RH0XBCKYYD242YXNV', '01M3QR8H0RH0XBCKYYD2LIVE01') },
    { method: 'GET', path: `/transaction/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: recipientPage('fx0000live', '01M3QR8H0RH0XBCKYYD2LIVE01') },
    { method: 'GET', path: '/transaction/codi/qr/fx0000live?nextToken=PAGE2', status: 200, text: peyFx.fixtureText('qr-transactions-page2.json') },
  ]);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050, concept: 'FIXTURE Venta 345' })).body.sale;
  const post = f.calls.find((c) => c.path === '/codi/qr');
  assert.equal(post.body.bankAccountId, peyFx.MERCHANT_BA);
  assert.equal(post.body.amount, 150.5);
  assert.equal(post.body.expiration, 600);
  assert.equal(post.body.metadata.saleId, sale.id);
  now.advance(3000);
  const r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid', 'base 150.50 matches even though payer total incl. fee is 152.50');
  assert.equal(r.body.sale.demo, false);
  const pay = (await env.pool.query('SELECT pey_transaction_id, pey_qr_id, amount_cents, base_amount_cents FROM payments WHERE sale_id = $1', [sale.id])).rows;
  assert.deepEqual(pay, [{ pey_transaction_id: '01M3QR8H0RH0XBCKYYD2LIVE01', pey_qr_id: 'fx0000live', amount_cents: 15250, base_amount_cents: 15050 }]);
});

// ---------------------------------------------------------------- webhook

function httpEvent(req, { base64 = false } = {}) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.replace(/(^|-)\w/g, (m) => m.toUpperCase())] = [v];
  return {
    version: '1.0',
    __volcano_http: true,
    method: 'POST',
    path: '/',
    headers: { ...headers, 'Content-Type': ['application/json'] },
    body: base64 ? Buffer.from(req.rawBody).toString('base64') : req.rawBody,
    is_base64_encoded: base64,
    request_context: { host: 'x.functions.volcano.run', scheme: 'https', source_ip: '203.0.113.10', protocol: 'HTTP/1.1' },
  };
}

test('webhook: signed HTTP-mode event → dedup by event id → state re-read from Pey → paid once', async () => {
  const { user, a, f, deps, now } = await liveActiveMerchant([
    { method: 'POST', path: '/codi/qr', status: 201, body: { id: '35a13c183a', qrString: 'q', qrImage: null } },
    { method: 'GET', path: '/transaction/codi/qr/35a13c183a', status: 200, text: peyFx.fixtureText('qr-transactions-page1.json') },
    { method: 'GET', path: `/transaction/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: recipientPage('35a13c183a', '01M3QR8H0RH0XBCKYYD242YXNV') },
    { method: 'GET', path: '/transaction/codi/qr/35a13c183a?nextToken=PAGE2', status: 200, text: peyFx.fixtureText('qr-transactions-page2.json') },
  ]);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 })).body.sale;
  const raw = peyFx.fixtureText('qr-payment-received.json');
  const req = await peyFx.signedRequest(raw, { webhookId: `msg_${sale.id}` });
  now.set(new Date((req.nowSeconds) * 1000).toISOString());

  let res = await webhookFn.handle(httpEvent(req, { base64: true }), deps);
  assert.equal(res.statusCode, 200, res.body);
  let r = await a.get(user, { saleId: sale.id });
  assert.equal(r.body.sale.status, 'paid');

  const gets = f.calls.filter((c) => c.method === 'GET').length;
  res = await webhookFn.handle(httpEvent(req), deps);
  assert.deepEqual(JSON.parse(res.body), { received: true, duplicate: true });
  assert.equal(f.calls.filter((c) => c.method === 'GET').length, gets, 'duplicate event causes no provider reads');

  // Tampered body / wrong secret / stale timestamp / wrong mode / wrong method.
  res = await webhookFn.handle(httpEvent({ ...req, rawBody: raw.replace('150.5', '1500.5') }), deps);
  assert.equal(res.statusCode, 401);
  const forged = await peyFx.signedRequest(raw, { secret: peyFx.OTHER_SECRET, webhookId: 'msg_forged' });
  assert.equal((await webhookFn.handle(httpEvent(forged), deps)).statusCode, 401);
  now.advance(3600 * 1000);
  const stale = await peyFx.signedRequest(raw, { webhookId: 'msg_stale' });
  assert.equal((await webhookFn.handle(httpEvent(stale), deps)).statusCode, 401);
  assert.equal((await webhookFn.handle(JSON.parse(raw), deps)).statusCode, 400, 'RPC-shaped body is not an HTTP request');
  assert.equal((await webhookFn.handle({ ...httpEvent(req), method: 'GET' }, deps)).statusCode, 405);

  const events = await env.pool.query("SELECT status FROM webhook_events WHERE event_id = $1", [`msg_${sale.id}`]);
  assert.deepEqual(events.rows, [{ status: 'processed' }]);
  const pays = await env.pool.query('SELECT count(*)::int AS n FROM payments WHERE sale_id = $1', [sale.id]);
  assert.equal(pays.rows[0].n, 1);
});

test('webhook for an unknown QR is stored and ignored (2xx), not fulfilled', async () => {
  const deps = makeDeps(env.pool, { webhookSecrets: [peyFx.TEST_SECRET], pey: sharedDemoPey() });
  const raw = peyFx.fixtureText('qr-payment-received.json').replace('35a13c183a', 'nosuchqr01').replace('01M3QR8H0RH0XBCKYYD242YXNV', '01M3QR8H0RH0XBCKYYD2UNKN01');
  const req = await peyFx.signedRequest(raw, { webhookId: 'msg_unknown_qr' });
  deps.now = () => new Date(req.nowSeconds * 1000);
  const res = await webhookFn.handle(httpEvent(req), deps);
  assert.equal(res.statusCode, 200);
  const e = await env.pool.query("SELECT status FROM webhook_events WHERE event_id = 'msg_unknown_qr'");
  assert.equal(e.rows[0].status, 'ignored');
});

// ---------------------------------------------------------------- jobs

test('scheduler: cron secret required; stuck creating → creation_unknown', async () => {
  const { user, deps, now } = await activeMerchant();
  assert.equal((await cronFn.handle({}, deps)).statusCode, 401);
  assert.equal((await cronFn.handle({ cronSecret: 'wrong' }, deps)).statusCode, 401);

  // Simulate a crash after the sale row was written but before Pey answered.
  const m = (await env.pool.query('SELECT id FROM merchants WHERE user_id = $1', [user])).rows[0];
  const b = (await env.pool.query('SELECT id, pey_bank_account_id FROM bank_accounts WHERE user_id = $1 AND is_current', [user])).rows[0];
  const s = (await env.pool.query(
    `INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id, is_demo, created_at)
     VALUES ($1, $2, 'quick', 100, 'x', gen_random_uuid(), 'h', $3, $4, TRUE, $5) RETURNING id`,
    [user, m.id, b.id, b.pey_bank_account_id, now().toISOString()],
  )).rows[0];
  await env.pool.query(
    `INSERT INTO charges (sale_id, user_id, amount_cents, pey_bank_account_id, num_ref, expiration_seconds) VALUES ($1, $2, 100, $3, '1', 600)`,
    [s.id, user, b.pey_bank_account_id],
  );
  now.advance(121000);
  const res = parse(await cronFn.handle({ cronSecret: 'cron-test-secret' }, deps));
  assert.equal(res.status, 200);
  assert.ok(res.body.summary.stuck >= 1);
  const row = (await env.pool.query('SELECT s.status, c.status AS charge FROM sales s JOIN charges c ON c.sale_id = s.id WHERE s.id = $1', [s.id])).rows[0];
  assert.deepEqual(row, { status: 'creation_unknown', charge: 'unknown' });
});

test('outbox: deferred without a push provider (attempts kept); delivered once with a sender', async () => {
  const { user, a, deps, now } = await activeMerchant();
  await a.device(user, { apnsToken: 'ab'.repeat(32), environment: 'sandbox' });
  let s = await jobs.dispatchNotifications(deps);
  assert.ok(s.deferred >= 1);
  assert.equal(s.pushProvider, 'unavailable');
  assert.equal(s.sent, 0);
  const row = (await env.pool.query("SELECT status, attempts, last_error FROM notification_outbox WHERE user_id = $1 AND kind = 'activation_active'", [user])).rows[0];
  assert.deepEqual(row, { status: 'pending', attempts: 0, last_error: 'no_push_provider' });

  const sent = [];
  deps.pushSender = { send: async (m) => { sent.push(m); return { outcome: 'sent', status: 200, reason: null, apnsId: null }; } };
  now.advance(16 * 60000);
  s = await jobs.dispatchNotifications(deps);
  const mine = sent.filter((m) => m.token === 'ab'.repeat(32));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].notification.payload.cobo.kind, 'activation_active');
  s = await jobs.dispatchNotifications(deps);
  assert.equal(sent.filter((m) => m.token === 'ab'.repeat(32)).length, 1, 'sent once');
});

test('devices: token moves to the latest user; validation', async () => {
  const deps = makeDeps(env.pool);
  const a = api(deps);
  const u1 = newUser();
  const u2 = newUser();
  const tok = 'cd'.repeat(32);
  assert.equal((await a.device(u1, { apnsToken: tok, environment: 'production' })).status, 200);
  assert.equal((await a.device(u2, { apnsToken: tok.toUpperCase(), environment: 'production' })).status, 200);
  const rows = (await env.pool.query('SELECT user_id FROM devices WHERE apns_token = $1', [tok])).rows;
  assert.deepEqual(rows, [{ user_id: u2 }]);
  assert.equal((await a.device(u1, { apnsToken: 'nothex', environment: 'production' })).status, 400);
});

test('orphan scan: a PAID transaction no charge explains (after an unknown QR outcome) is recorded for review', async () => {
  const orphanTx = {
    items: [
      { id: '01M3QR8H0RH0XBCKYYD2ORPH01', status: 'PAID', amount: 99, amountBreakdown: { base: 99 }, currency: 'MXN', paymentMethod: 'CODI', payableType: 'CODI_QR', payableId: 'qr-never-seen', dateCreated: 1790724800, datePaid: 1790724818, metadata: {} },
      { id: '01M3QR8H0RH0XBCKYYD2ORPH02', status: 'PENDING', amount: 5, currency: 'MXN', paymentMethod: 'CODI', dateCreated: 1790724800, metadata: {} },
    ],
    nextToken: null,
  };
  const { user, a, deps, f } = await liveActiveMerchant([
    { method: 'POST', path: '/codi/qr', status: 503, body: {} },
    { method: 'GET', path: `/transaction/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: orphanTx },
    { method: 'GET', path: `/transaction/bank-account/${peyFx.MERCHANT_BA}`, status: 200, body: orphanTx },
  ], 9900);
  const r = await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 9900 });
  assert.equal(r.body.sale.status, 'creation_unknown');
  let s = await jobs.runReconciliation(deps);
  assert.equal(s.orphans, 1);
  s = await jobs.runReconciliation(deps); // re-scan is idempotent
  assert.equal(s.orphans, 0);
  // (Every live-fixture merchant shares the fixture Pey bank id, so assert by transaction id.)
  const rows = (await env.pool.query("SELECT disposition, sale_id, amount_cents FROM payments WHERE pey_transaction_id LIKE '01M3QR8H0RH0XBCKYYD2ORPH%'")).rows;
  assert.deepEqual(rows, [{ disposition: 'orphan', sale_id: null, amount_cents: 9900 }]);
  const n = (await env.pool.query("SELECT count(*)::int AS n FROM notification_outbox WHERE dedupe_key = 'payment_needs_review:01M3QR8H0RH0XBCKYYD2ORPH01'")).rows[0].n;
  assert.equal(n, 1);
  const sale = (await a.get(user, { saleId: r.body.sale.id })).body.sale;
  assert.equal(sale.status, 'creation_unknown', 'an unattributed payment never auto-fulfills a sale');
  assert.equal(f.calls.filter((c) => c.path === '/codi/qr').length, 1);
});

test('concurrent confirmations of the same transaction: one applies, stock once', async () => {
  const { user, a, pey, deps } = await activeMerchant();
  const p = (await a.pupsert(user, { name: 'Race', priceCents: 700, trackStock: true, stockQuantity: 9 })).body.product;
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: p.id, quantity: 2 }] })).body.sale;
  pey.demoControls.simulatePayment(await qrIdOf(sale.id));
  const { loadSaleBundle } = sales;
  const b = await loadSaleBundle(deps.db, user, sale.id);
  const { reconcileCharge } = require('../../../functions/_shared/backend/services/payments');
  const results = await Promise.all(
    Array.from({ length: 6 }, () => reconcileCharge(deps, { sale: b.sale, charge: b.charge, source: 'reconciliation' })),
  );
  assert.equal(results.flatMap((x) => x.applied).filter((x) => x === 'applied').length >= 1, true);
  assert.equal(await stockOf(p.id), 7);
  const pays = (await env.pool.query('SELECT disposition FROM payments WHERE sale_id = $1', [sale.id])).rows;
  assert.deepEqual(pays, [{ disposition: 'applied' }]);
});

test('live pilot: build 3, explicit mismatches, wrong recipient, other users and stale grants cannot post', async () => {
  const demo = await activeMerchant();
  const { c, f } = peyFx.client([]);
  const live = api(makeDeps(env.pool, { pey: c }));
  const bank = BANK();
  const input = { kind: 'quick', amountCents: 100, idempotencyKey: key() };
  const historical = (await demo.a.create(demo.user, input)).body.sale;
  for (const expectedPaymentMode of [undefined, 'demo', 'invalid']) {
    for (const [op, data] of [[live.bank, bank], [live.create, input]]) {
      const r = await op(demo.user, { ...data, expectedPaymentMode });
      assert.equal(r.body.error.details.activationState, 'payment_mode_mismatch');
    }
  }
  assert.equal((await demo.a.create(demo.user, { ...input, expectedPaymentMode: 'live' })).body.error.details.activationState, 'payment_mode_mismatch');
  assert.equal((await demo.a.bank(demo.user, { ...bank, expectedPaymentMode: 'live' })).body.error.details.activationState, 'payment_mode_mismatch');
  assert.equal((await live.me(demo.user, {})).body.capabilities.paymentMode, 'unconfigured');
  assert.equal((await live.bank(demo.user, { ...bank, expectedPaymentMode: 'live' })).body.error.details.activationState, 'live_pilot_restricted');
  await grantPilot(env.pool, demo.user, bank.clabe);
  const me = (await live.me(demo.user, {})).body;
  assert.equal(me.capabilities.paymentMode, 'live');
  assert.equal(me.activation.state, 'needs_bank_account');
  assert.equal(me.activation.paymentsEnabled, false);
  assert.equal((await live.get(demo.user, { saleId: historical.id })).status, 404);
  assert.equal((await live.list(demo.user, {})).body.sales.length, 0);
  assert.equal((await live.create(demo.user, { ...input, expectedPaymentMode: 'live' })).body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await live.bank(demo.user, { ...BANK(), expectedPaymentMode: 'live' })).body.error.details.activationState, 'live_pilot_restricted');
  const other = newUser();
  await live.profile(other, PROFILE);
  assert.equal((await live.bank(other, { ...bank, expectedPaymentMode: 'live' })).body.error.details.activationState, 'live_pilot_restricted');
  await grantPilot(env.pool, other, VALID_CLABE);
  assert.equal((await live.bank(other, { ...BANK(key(), VALID_CLABE), expectedPaymentMode: 'live' })).body.error.details.activationState, 'live_pilot_restricted');
  await env.pool.query('UPDATE live_payment_pilots SET enabled=false WHERE user_id=$1', [demo.user]);
  assert.equal((await live.bank(demo.user, { ...bank, expectedPaymentMode: 'live' })).body.error.details.activationState, 'live_pilot_restricted');
  assert.equal((await live.me(demo.user, {})).body.capabilities.paymentMode, 'live', 'enrolled user can recover the live ledger while frozen');
  assert.equal(f.calls.length, 0);
});

test('one live grant survives concurrent taps, lost QR creation and fresh idempotency keys', async () => {
  const { a, user, f, deps } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', status: 503, body: {} }]);
  const input = { kind: 'quick', amountCents: 15050, idempotencyKey: key(), expectedPaymentMode: 'live' };
  // Every competing preflight sees the same approved ACTIVE fixture account.
  const bank = await env.pool.query('SELECT clabe FROM bank_accounts WHERE user_id=$1 AND NOT is_demo', [user]);
  deps.pey.getBankAccount = async (id, clabe) => ({ bankAccountId: id, name: 'Ana López', entity: 'PERSON', codiStatus: 'ACTIVE', clabeMatches: clabe === bank.rows[0].clabe });
  assert.equal((await a.create(user, { ...input, amountCents: 1 })).body.error.details.activationState, 'live_pilot_restricted');
  const attempts = await Promise.all([a.create(user, input), a.create(user, { ...input, idempotencyKey: key() })]);
  const saved = attempts.find((r) => r.status === 200).body.sale;
  assert.equal(saved.status, 'creation_unknown');
  assert.equal(attempts.find((r) => r.status === 409).body.error.details.activationState, 'live_pilot_consumed');
  assert.equal((await a.get(user, { saleId: saved.id })).body.sale.status, 'creation_unknown');
  assert.equal((await a.create(user, { ...input, idempotencyKey: key() })).body.error.details.activationState, 'live_pilot_consumed');
  assert.equal(f.calls.filter((r) => r.path === '/codi/qr').length, 1);
});

test('live read-back joins each paid QR transaction to matching bank evidence; omissions and wrong currency stay pending', async () => {
  const qrId = 'pilot-join';
  const txId = 'pilot-txn-join';
  const { a, user, deps, now } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: qrId, qrString: 'fixture' } }]);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 })).body.sale;
  const qrTx = { transactionId: txId, status: 'PAID', amountCents: 15250, baseAmountCents: 15050, currency: 'MXN', paymentMethod: 'CODI' };
  const bankTx = { ...qrTx, payableType: 'API_CODI_QR', payableId: qrId };
  let qr = qrTx;
  let account;
  deps.pey.listQrTransactions = async () => ({ items: [qr, { ...qr, transactionId: 'unconfirmed-extra' }], nextToken: null });
  deps.pey.listBankAccountTransactions = async () => ({ items: account ? [account] : [], nextToken: 'loop' });
  for (const [q, b] of [
    [qrTx, null], [qrTx, { ...bankTx, transactionId: 'different' }], [qrTx, { ...bankTx, payableId: 'other-qr' }],
    [qrTx, { ...bankTx, payableType: 'API_CODI_PN' }], [qrTx, { ...bankTx, baseAmountCents: 1 }],
    [{ ...qrTx, currency: 'USD' }, { ...bankTx, currency: 'USD' }],
    [{ ...qrTx, baseAmountCents: null }, { ...bankTx, baseAmountCents: null }],
  ]) {
    qr = q;
    account = b;
    now.advance(4000);
    assert.equal((await a.get(user, { saleId: sale.id })).body.sale.status, 'awaiting_payment');
  }
  qr = qrTx;
  account = bankTx;
  now.advance(4000);
  assert.equal((await a.get(user, { saleId: sale.id })).body.sale.status, 'paid');
  const stored = (await env.pool.query('SELECT pey_transaction_id, disposition FROM payments WHERE sale_id=$1', [sale.id])).rows;
  assert.deepEqual(stored, [{ pey_transaction_id: txId, disposition: 'applied' }]);
});

test('signed recipient conflict persists across poll, reconciliation and matching bank scan', async () => {
  const qrId = 'pilot-disputed';
  const { a, user, deps } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: qrId, qrString: 'fixture' } }]);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 })).body.sale;
  const raw = JSON.parse(peyFx.fixtureText('qr-payment-received.json'));
  raw.codiQrId = qrId;
  raw.transactionId = 'pilot-dispute-txn';
  raw.bankAccountId = '01JBAVWE4NS5TGXHWGMX3KH999';
  const req = await peyFx.signedRequest(JSON.stringify(raw), { webhookId: 'pilot-dispute', timestamp: Math.floor(deps.now().getTime() / 1000) });
  assert.equal((await webhookFn.handle(httpEvent(req), deps)).statusCode, 200);
  const tx = { transactionId: raw.transactionId, payableId: qrId, payableType: 'API_CODI_QR', status: 'PAID', currency: 'MXN', paymentMethod: 'CODI', amountCents: 15050, baseAmountCents: 15050 };
  deps.pey.listBankAccountTransactions = deps.pey.listQrTransactions = async () => ({ items: [tx], nextToken: null });
  const bundle = await sales.loadSaleBundle(deps.db, user, sale.id);
  const payments = require('../../../functions/_shared/backend/services/payments');
  assert.equal((await payments.reconcileCharge(deps, { ...bundle, source: 'reconciliation' })).state, 'recipient_unverified');
  await payments.scanOrphans(deps, await merchant.getCurrentBank(deps, user));
  const after = (await a.get(user, { saleId: sale.id })).body.sale;
  assert.equal(after.status, 'awaiting_payment');
  assert.deepEqual(after.paymentIssues, ['recipient_mismatch']);
  assert.equal((await env.pool.query('SELECT id FROM payments WHERE sale_id=$1', [sale.id])).rowCount, 0);
});

test('two separate payments interleaved after the winning sale update retain one applied disposition', async () => {
  const { a, user, deps, pey } = await activeMerchant();
  const product = (await a.pupsert(user, { name: 'Dos', priceCents: 500, trackStock: true, stockQuantity: 5 })).body.product;
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: product.id, quantity: 2 }] })).body.sale;
  const bundle = await sales.loadSaleBundle(deps.db, user, sale.id);
  const tx1 = pey.demoControls.simulatePayment(bundle.charge.pey_qr_id);
  const tx2 = pey.demoControls.simulatePayment(bundle.charge.pey_qr_id);
  const { reconcileCharge } = require('../../../functions/_shared/backend/services/payments');
  const run = (ctx, tx) => reconcileCharge({ ...ctx, pey: { demo: true, listQrTransactions: async () => ({ items: [tx], nextToken: null }) } }, { ...bundle, source: 'reconciliation' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pausedDb = Object.create(deps.db);
  pausedDb.update = (table, values) => {
    const builder = deps.db.update(table, values);
    if (table === 'payments' && values.disposition === 'applied') {
      const then = builder.then.bind(builder);
      builder.then = (yes, no) => { entered.resolve(); return release.promise.then(() => then(yes, no)); };
    }
    return builder;
  };
  const first = run({ ...deps, db: pausedDb }, tx1);
  await entered.promise;
  try {
    assert.deepEqual((await run(deps, tx2)).applied, ['duplicate_payment']);
  } finally { release.resolve(); }
  await first;
  assert.equal(await stockOf(product.id), 3);
  const rows = (await env.pool.query('SELECT disposition FROM payments WHERE sale_id=$1 ORDER BY disposition', [sale.id])).rows;
  assert.deepEqual(rows, [{ disposition: 'applied' }, { disposition: 'duplicate_payment' }]);
});

test('recipient conflict received before a QR is attached vetoes the eventual stock transition', async () => {
  const qrId = 'early-hint';
  const { a, user, deps } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: qrId, qrString: 'fixture' } }]);
  const event = JSON.parse(peyFx.fixtureText('qr-payment-received.json'));
  event.codiQrId = qrId;
  event.transactionId = 'pilot-early-dispute-txn';
  event.bankAccountId = '01JBAVWE4NS5TGXHWGMX3KH999';
  const req = await peyFx.signedRequest(JSON.stringify(event), { webhookId: 'before-qr-response', timestamp: Math.floor(deps.now().getTime() / 1000) });
  assert.equal((await webhookFn.handle(httpEvent(req), deps)).statusCode, 200);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 })).body.sale;
  const tx = { transactionId: event.transactionId, payableId: qrId, payableType: 'API_CODI_QR', status: 'PAID', currency: 'MXN', paymentMethod: 'CODI', amountCents: 15050, baseAmountCents: 15050 };
  deps.pey.listBankAccountTransactions = deps.pey.listQrTransactions = async () => ({ items: [tx], nextToken: null });
  const after = (await a.get(user, { saleId: sale.id })).body.sale;
  assert.equal(after.status, 'awaiting_payment');
  assert.deepEqual(after.paymentIssues, ['recipient_mismatch']);
  assert.equal((await env.pool.query("SELECT id FROM payments WHERE sale_id=$1 AND disposition='applied'", [sale.id])).rowCount, 0);
});

test('live QR creation rechecks the actual holder, full CLABE, entity, ID and current ACTIVE status', async () => {
  const { a, user, deps, f, clabe } = await liveActiveMerchant([]);
  const req = { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 };
  const account = { bankAccountId: peyFx.MERCHANT_BA, name: 'Ana López', entity: 'PERSON', clabeMatches: true, codiStatus: 'ACTIVE' };
  for (const patch of [{ name: 'Other' }, { entity: 'BUSINESS' }, { clabeMatches: false }, { bankAccountId: 'other' }, { codiStatus: 'ERROR' }]) {
    deps.pey.getBankAccount = async (id, expected) => {
      assert.equal(id, peyFx.MERCHANT_BA);
      assert.equal(expected, clabe);
      return { ...account, ...patch };
    };
    assert.equal((await a.create(user, req)).body.error.details.activationState, 'recipient_unverified');
  }
  await env.pool.query('UPDATE live_payment_pilots SET charge_enabled=false WHERE user_id=$1', [user]);
  assert.equal((await a.me(user, {})).body.activation.paymentsEnabled, false);
  assert.equal((await a.create(user, req)).body.error.details.activationState, 'live_pilot_restricted');
  assert.equal(f.calls.filter((r) => r.path === '/codi/qr').length, 0);
});

test('signed deliveries before bank evidence retry and distinct delivery IDs converge on one late payment', async () => {
  const qrId = 'pilot-eventual-recipient';
  const { a, user, deps, now } = await liveActiveMerchant([{ method: 'POST', path: '/codi/qr', status: 201, body: { id: qrId, qrString: 'fixture' } }]);
  const sale = (await a.create(user, { expectedPaymentMode: 'live', idempotencyKey: key(), kind: 'quick', amountCents: 15050 })).body.sale;
  const raw = JSON.parse(peyFx.fixtureText('qr-payment-received.json'));
  raw.codiQrId = qrId;
  raw.transactionId = 'pilot-late-txn';
  const tx = { transactionId: raw.transactionId, status: 'PAID', amountCents: 15050, baseAmountCents: 15050, currency: 'MXN', paymentMethod: 'CODI' };
  let qrItems = [];
  let bankItems = [];
  deps.pey.listQrTransactions = async () => ({ items: qrItems, nextToken: null });
  deps.pey.listBankAccountTransactions = async () => ({ items: bankItems, nextToken: null });
  now.advance(700000);
  assert.equal((await a.get(user, { saleId: sale.id })).body.sale.status, 'expired');
  const deliver = async (id) => {
    const req = await peyFx.signedRequest(JSON.stringify(raw), { webhookId: id, timestamp: Math.floor(now().getTime() / 1000) });
    return webhookFn.handle(httpEvent(req), deps);
  };
  qrItems = [tx];
  const activeProvider = deps.pey;
  deps.pey = null;
  assert.equal((await deliver('late-hint-a')).statusCode, 503);
  assert.equal((await env.pool.query("SELECT id FROM webhook_events WHERE event_id='late-hint-a'")).rowCount, 0);
  deps.pey = activeProvider;
  assert.equal((await deliver('late-hint-a')).statusCode, 503);
  bankItems = [{ ...tx, payableType: 'API_CODI_QR', payableId: qrId }];
  assert.equal((await deliver('late-hint-a')).statusCode, 200);
  assert.equal((await deliver('late-hint-b')).statusCode, 200);
  assert.equal((await a.get(user, { saleId: sale.id })).body.sale.status, 'paid');
  assert.deepEqual((await env.pool.query('SELECT disposition FROM payments WHERE sale_id=$1', [sale.id])).rows, [{ disposition: 'applied' }]);
});
