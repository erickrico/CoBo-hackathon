'use strict';

// Contract v0.5 regressions: social-first onboarding without a merchant phone,
// optional bank activation, distinct non-ACTIVE states, unknown POST outcomes
// that are never blindly re-registered, and tenant isolation. Real services +
// real migrated Postgres + the real Pey adapter over a scripted fetch
// (fixtures only; any unexpected request fails). No network, no money.

const test = require('node:test');
const assert = require('node:assert/strict');

const { grantPilot, startDb, makeDeps, sharedDemoPey, clock, rpcEvent, newUser, key, parse } = require('../support/harness');
const peyFx = require('../../pey/helpers');
const { userHandler } = require('../../../functions/_shared/backend/http');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
const jobs = require('../../../functions/_shared/backend/services/jobs');
const webhookFn = require('../../../functions/pey-webhook')._test;

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

/** Fresh valid-check-digit CLABE per use: one live Pey registration per CLABE (migration 090). */
let clabeSeq = 0;
function freshClabe() {
  const body = `01218000${String((clabeSeq += 1)).padStart(9, '0')}`;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(body[i]) * w[i % 3]) % 10;
  return body + ((10 - (sum % 10)) % 10);
}
/** Expected `activation.recovery` with defaults. */
const REC = (over) => ({ canResubmit: false, sameClabeAllowed: false, canCorrect: false, autoResolution: 'none', manualReconciliation: false, ...over });
const PEY_ID_ADOPT = '01JBAVWE4NS5TGXHWGMXADOPT1';

function api(deps) {
  const wrap = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => {
      // These registration/recovery cases exercise approved fixture recipients.
      if (deps.pey?.demo === false && name === 'bank-account-submit') await grantPilot(env.pool, userId, payload.clabe);
      return parse(await h(rpcEvent(userId, { expectedPaymentMode: deps.pey?.demo ? 'demo' : 'live', ...payload })));
    };
  };
  return {
    me: wrap('merchant-me', merchant.getMe),
    profile: wrap('merchant-profile-upsert', merchant.upsertProfile),
    bank: wrap('bank-account-submit', merchant.submitBankAccount),
    plist: wrap('products-list', catalog.listProducts),
    pupsert: wrap('products-upsert', catalog.upsertProduct),
    create: wrap('sales-create', sales.createSale),
  };
}

const NEW_PROFILE = { fullName: 'Rico Prueba', businessName: 'Bazar Luna' }; // v0.5 client: no phone
const bank = (clabe, k = key(), extra = {}) => ({ holderName: 'Rico Prueba', clabe, entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: k, ...extra });
const phoneOf = async (user) => (await env.pool.query('SELECT phone_e164 FROM merchants WHERE user_id = $1', [user])).rows[0].phone_e164;
const postCount = (f) => f.calls.filter((c) => c.method === 'POST' && c.path === '/bank-account').length;

function httpEvent(req) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = [v];
  return {
    version: '1.0', __volcano_http: true, method: 'POST', path: '/',
    headers: { ...headers, 'Content-Type': ['application/json'] },
    body: req.rawBody, is_base64_encoded: false,
    request_context: { host: 'x.functions.volcano.run', scheme: 'https', source_ip: '203.0.113.10', protocol: 'HTTP/1.1' },
  };
}

// ---------------------------------------------------------------- phone

test('profile: no phone on new signup; omitted keeps legacy phone; null/"" clears; never a placeholder', async () => {
  const a = api(makeDeps(env.pool, { pey: sharedDemoPey() }));
  const user = newUser();
  let r = await a.profile(user, NEW_PROFILE);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.merchant.phoneE164, null);
  assert.equal(r.body.merchant.phoneVerified, false);
  assert.equal(await phoneOf(user), null, 'stored as NULL, not a fake value');

  // Legacy (TestFlight 0.1.0(2)) payload still accepted unchanged.
  const legacy = newUser();
  r = await a.profile(legacy, { ...NEW_PROFILE, phoneE164: '+525512345678' });
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.phoneE164, '+525512345678');
  // A new client updates without the key: the legacy contact is preserved.
  r = await a.profile(legacy, { fullName: 'Rico Prueba', businessName: 'Bazar Luna 2' });
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.businessName, 'Bazar Luna 2');
  assert.equal(await phoneOf(legacy), '+525512345678');
  // Explicit null clears it; "" too.
  r = await a.profile(legacy, { ...NEW_PROFILE, phoneE164: null });
  assert.equal(r.body.merchant.phoneE164, null);
  await a.profile(legacy, { ...NEW_PROFILE, phoneE164: '+525512345678' });
  r = await a.profile(legacy, { ...NEW_PROFILE, phoneE164: '' });
  assert.equal(await phoneOf(legacy), null);

  // A present phone is still validated.
  r = await a.profile(user, { ...NEW_PROFILE, phoneE164: '5512345678' });
  assert.equal(r.status, 400);
  assert.ok(r.body.error.details.fields.phoneE164);
  r = await a.profile(user, { ...NEW_PROFILE, phoneE164: 5512345678 });
  assert.equal(r.status, 400);
});

test('profile: missing provider name is a validation error, never derived', async () => {
  const a = api(makeDeps(env.pool, { pey: sharedDemoPey() }));
  const user = newUser();
  for (const fullName of [undefined, null, '', '   ', 'A']) {
    const r = await a.profile(user, { businessName: 'Bazar Luna', fullName });
    assert.equal(r.status, 400);
    assert.ok(r.body.error.details.fields.fullName);
  }
  assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM merchants WHERE user_id = $1', [user])).rows[0].n, 0);
  // Business name (Pey alias) is independent from the legal holder name.
  const r = await a.profile(user, { fullName: 'Rico Prueba', businessName: 'Bazar Luna' });
  assert.equal(r.body.merchant.fullName, 'Rico Prueba');
  assert.equal(r.body.merchant.businessName, 'Bazar Luna');
});

// ---------------------------------------------------------------- routing

test('social-first routing: catalog without bank; charging only when ACTIVE; v0.5 hints', async () => {
  const now = clock();
  const CLABE = freshClabe();
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXPEND01', codiStatus: 'PENDING' } },
    { method: 'GET', path: '/bank-account/01JBAVWE4NS5TGXHWGMXPEND01', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXPEND01', name: 'Rico Prueba', clabe: CLABE, entity: 'PERSON', codiStatus: 'PROCESSING' } },
    { method: 'GET', path: '/bank-account/01JBAVWE4NS5TGXHWGMXPEND01', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXPEND01', name: 'Rico Prueba', clabe: CLABE, entity: 'PERSON', codiStatus: 'ERROR', errorMessage: 'Titular no coincide' } },
    { method: 'POST', path: '/bank-account', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXPEND02', codiStatus: 'PENDING' } },
  ], { timeoutMs: 30 });
  const deps = makeDeps(env.pool, { pey: c, now });
  const a = api(deps);
  const user = newUser();

  let r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'needs_profile');
  assert.equal(r.body.activation.bankSubmission, 'not_applicable');
  assert.equal(r.body.activation.catalogEnabled, true);
  assert.equal(r.body.activation.recovery.reason, 'no_profile');
  assert.equal(r.body.activation.recovery.canResubmit, false);

  await a.profile(user, NEW_PROFILE);
  r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'needs_bank_account');
  assert.equal(r.body.activation.bankAccountOptional, true);
  assert.equal(r.body.activation.bankSubmission, 'allowed');
  assert.equal(r.body.activation.paymentsEnabled, false);
  assert.equal(r.body.activation.refreshAfterSeconds, null);
  assert.deepEqual(r.body.activation.recovery, REC({ canResubmit: true, sameClabeAllowed: true, reason: 'no_account' }));

  // Products work with no bank account at all.
  r = await a.pupsert(user, { name: 'Pulsera', priceCents: 12000 });
  assert.equal(r.status, 200);
  assert.equal((await a.plist(user, {})).body.products.length, 1);
  r = await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 });
  assert.equal(r.body.error.code, 'PAYMENTS_DISABLED');

  // PENDING → (poll) PROCESSING → (poll) ERROR: distinct, all block charging.
  r = await a.bank(user, bank(CLABE));
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(r.body.activation.bankSubmission, 'locked');
  assert.equal(r.body.activation.refreshAfterSeconds, 30);
  assert.deepEqual(r.body.activation.recovery, REC({ autoResolution: 'polling', reason: 'in_review' }));
  assert.equal((await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 })).body.error.code, 'PAYMENTS_DISABLED');

  now.advance(31000);
  const sum = await jobs.runReconciliation(deps); // scheduled poll (Pey webhooks only ACTIVE)
  assert.equal(sum.banks, 1);
  r = await a.me(user, {});
  assert.equal(r.body.activation.state, 'processing');
  assert.equal(r.body.activation.paymentsEnabled, false);
  assert.equal((await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 })).body.error.code, 'PAYMENTS_DISABLED');

  now.advance(31000);
  r = await a.me(user, {}); // merchant-me also polls when stale
  assert.equal(r.body.activation.state, 'error');
  assert.equal(r.body.activation.errorMessage, 'Titular no coincide');
  assert.equal(r.body.activation.bankSubmission, 'allowed');
  assert.equal(r.body.activation.refreshAfterSeconds, null);
  assert.deepEqual(r.body.activation.recovery, REC({ canResubmit: true, sameClabeAllowed: false, canCorrect: true, manualReconciliation: true, reason: 'provider_error' }));
  assert.equal(postCount(f), 1, 'polling never re-posts');

  // ERROR: the same CLABE (Pey still holds that record) is refused without a POST,
  // even with another holder/entity; a different CLABE is a fresh registration.
  for (const extra of [{}, { holderName: 'Rico Prueba Corregido' }, { entity: 'BUSINESS' }]) {
    r = await a.bank(user, bank(CLABE, key(), extra));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.details.reason, 'clabe_already_registered');
  }
  assert.equal((await a.me(user, {})).body.activation.state, 'error', 'refusal leaves the ERROR account current');
  assert.equal(postCount(f), 1);
  r = await a.bank(user, bank(freshClabe()));
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(postCount(f), 2);
});

test('documented 400 rejection: known refusal, but the CLABE stays reserved; a different CLABE is allowed', async () => {
  const CLABE = freshClabe();
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 400, body: { error: { type: 'INVALID_CLABE', message: 'clabe is not valid' } } },
    { method: 'POST', path: '/bank-account', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXREJCT1', codiStatus: 'PENDING' } },
  ], { timeoutMs: 30 });
  const a = api(makeDeps(env.pool, { pey: c }));
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  let r = await a.bank(user, bank(CLABE));
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, 'PROVIDER_REJECTED');
  assert.equal(r.body.error.details.providerCode, 'INVALID_CLABE');
  r = await a.me(user, {});
  assert.equal(r.body.bankAccount.status, 'REJECTED');
  assert.deepEqual(r.body.activation.recovery, REC({ canResubmit: true, sameClabeAllowed: false, canCorrect: true, reason: 'provider_rejected' }));
  // Pey does not document that a 400 created nothing: same CLABE never re-posted.
  r = await a.bank(user, bank(CLABE));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.details.reason, 'clabe_already_registered');
  assert.equal((await a.me(user, {})).body.bankAccount.status, 'REJECTED');
  assert.equal(postCount(f), 1);
  r = await a.bank(user, bank(freshClabe()));
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(postCount(f), 2);
});

test('undocumented or ambiguous provider 4xx/5xx/429 responses are unknown outcomes, never rejections', async () => {
  const cases = [
    { status: 400, body: { error: { type: 'INVALID_PARAMETERS', message: 'undocumented plural' } } },
    { status: 400, body: { error: { message: 'untyped' } } }, // 400 without a documented type
    { status: 400, body: { error: { type: 'INVALID_STATE', message: 'codi not enabled' } } }, // type not documented for this endpoint
    { status: 401, body: { error: { type: 'UNAUTHORIZED', message: 'no' } } },
    { status: 403, body: { error: { type: 'FORBIDDEN', message: 'no' } } },
    { status: 404, body: { error: { type: 'NOT_FOUND', message: 'no' } } },
    { status: 409, body: { error: { type: 'CONFLICT', message: 'already exists?' } } },
    { status: 422, body: { error: { type: 'UNPROCESSABLE', message: 'no' } } },
    { status: 429, body: { error: { message: 'slow down' } } },
    { status: 500, body: {} },
    { status: 503, body: { error: { type: 'SERVICE_UNAVAILABLE', message: 'maintenance' } } },
    { status: 200, text: 'not json' }, // malformed 2xx
    { hang: true }, // timeout
  ];
  for (const [i, route] of cases.entries()) {
    const { c, f } = peyFx.client([{ method: 'POST', path: '/bank-account', ...route }], { timeoutMs: 30 });
    const a = api(makeDeps(env.pool, { pey: c }));
    const user = newUser();
    await a.profile(user, NEW_PROFILE);
    const CLABE = freshClabe();
    let r = await a.bank(user, bank(CLABE));
    assert.equal(r.status, 200, `case ${i}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.activation.state, 'submission_unknown', `case ${i}`);
    assert.equal(r.body.bankAccount.status, 'SUBMISSION_UNKNOWN', `case ${i}`);
    assert.equal(r.body.activation.recovery.manualReconciliation, true, `case ${i}`);
    for (const req of [bank(CLABE), bank(freshClabe(), key(), { acknowledgeUnknownPrevious: true })]) {
      r = await a.bank(user, req);
      assert.equal(r.body.error.details.reason, 'submission_unknown', `case ${i}`);
    }
    assert.equal(postCount(f), 1, `case ${i}: never re-posted`);
  }
});

test('local refusal before any network call: nothing stored, nothing sent, same CLABE may be retried', async () => {
  const { PeyError } = require('../../../functions/_shared/pey');
  const CLABE = freshClabe();
  let calls = 0;
  const real = peyFx.client([{ method: 'POST', path: '/bank-account', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXLOCAL1', codiStatus: 'PENDING' } }], { timeoutMs: 30 });
  const pey = Object.create(real.c);
  pey.registerBankAccount = async (input) => {
    calls += 1;
    if (calls === 1) throw new PeyError({ operation: 'registerBankAccount', message: 'Invalid input for Pey registerBankAccount: alias', category: 'invalid_input', retry: 'no' });
    return real.c.registerBankAccount(input);
  };
  const a = api(makeDeps(env.pool, { pey }));
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  let r = await a.bank(user, bank(CLABE));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM bank_accounts WHERE user_id = $1', [user])).rows[0].n, 0);
  assert.equal((await a.me(user, {})).body.activation.state, 'needs_bank_account');
  assert.equal(postCount(real.f), 0, 'nothing reached Pey');
  r = await a.bank(user, bank(CLABE));
  assert.equal(r.body.activation.state, 'pending');
  assert.equal(postCount(real.f), 1);
});

test('cross-merchant: a live CLABE with a possible Pey registration is never registered by another merchant', async () => {
  const CLABE = freshClabe();
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 500, body: {} }, // A: unknown
  ], { timeoutMs: 30 });
  const a = api(makeDeps(env.pool, { pey: c }));
  const A = newUser();
  const B = newUser();
  await a.profile(A, NEW_PROFILE);
  await a.profile(B, { fullName: 'Beto Prueba', businessName: 'Café Beto' });
  assert.equal((await a.bank(A, bank(CLABE))).body.activation.state, 'submission_unknown');
  const r = await a.bank(B, bank(CLABE));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.details.reason, 'clabe_unavailable', 'no detail about the other merchant');
  assert.equal((await a.me(B, {})).body.activation.state, 'needs_bank_account');
  assert.equal(postCount(f), 1);
  // DB backstop (migration 090) even if the service check were bypassed.
  const m = (await env.pool.query('SELECT id FROM merchants WHERE user_id = $1', [B])).rows[0];
  await assert.rejects(
    env.pool.query(
      `INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, idempotency_key, request_hash, ownership_confirmed_at)
       VALUES ($1, $2, 'Beto Prueba', 'PERSON', $3, 'Café Beto', 'PENDING', gen_random_uuid(), 'h', NOW())`,
      [B, m.id, CLABE],
    ),
    /bank_accounts_live_clabe_unique_idx/,
  );
});

// ---------------------------------------------------------------- unknown outcome

test('unknown POST outcome: never re-posted; acknowledgment and elapsed time never unlock a new registration', async () => {
  const now = clock();
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', hang: true },
    { method: 'POST', path: '/bank-account', status: 200, body: { id: '01JBAVWE4NS5TGXHWGMXSECND1', codiStatus: 'PENDING' } },
  ], { timeoutMs: 30 });
  const deps = makeDeps(env.pool, { pey: c, now });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  const CLABE = freshClabe();
  const k = key();
  let r = await a.bank(user, bank(CLABE, k));
  assert.equal(r.status, 200);
  assert.equal(r.body.activation.state, 'submission_unknown');
  assert.equal(r.body.bankAccount.status, 'SUBMISSION_UNKNOWN');
  assert.equal(r.body.activation.bankSubmission, 'blocked_unknown_outcome');
  assert.equal(r.body.activation.paymentsEnabled, false);
  assert.equal(r.body.activation.unknownOutcomeAcknowledgeAllowedAt, undefined, 'no acknowledgment path exists');
  // No webhook secret here: nothing can resolve it automatically.
  assert.deepEqual(r.body.activation.recovery, REC({ manualReconciliation: true, reason: 'unknown_outcome' }));

  // Same-key replays and the scheduler never re-post.
  assert.equal((await a.bank(user, bank(CLABE, k))).body.activation.state, 'submission_unknown');
  now.advance(31000);
  await jobs.runReconciliation(deps);
  assert.equal((await a.me(user, {})).body.activation.state, 'submission_unknown');
  // New key, same or different CLABE, with or without the flag, now or 30 days later.
  for (const wait of [0, 30 * 24 * 3600 * 1000]) {
    now.advance(wait);
    for (const req of [bank(CLABE), bank(CLABE, key(), { acknowledgeUnknownPrevious: true }), bank(freshClabe(), key(), { acknowledgeUnknownPrevious: true })]) {
      r = await a.bank(user, req);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'BANK_ACCOUNT_LOCKED');
      assert.equal(r.body.error.details.reason, 'submission_unknown');
    }
  }
  assert.equal((await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 })).body.error.code, 'PAYMENTS_DISABLED');
  assert.equal(postCount(f), 1);
  const rows = (await env.pool.query('SELECT status, is_current FROM bank_accounts WHERE user_id = $1', [user])).rows;
  assert.deepEqual(rows, [{ status: 'SUBMISSION_UNKNOWN', is_current: true }]);
});

test('crash during the bank POST: stuck SUBMITTING becomes submission_unknown, not locked forever, no POST', async () => {
  const now = clock();
  const { c, f } = peyFx.client([], { timeoutMs: 30 });
  const deps = makeDeps(env.pool, { pey: c, now });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  const m = (await env.pool.query('SELECT id FROM merchants WHERE user_id = $1', [user])).rows[0];
  const k = key();
  const CLABE = freshClabe();
  await env.pool.query(
    `INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, idempotency_key, request_hash, ownership_confirmed_at, created_at)
     VALUES ($1, $2, 'Rico Prueba', 'PERSON', $3, 'Bazar Luna', 'SUBMITTING', $4, 'h', NOW(), $5)`,
    [user, m.id, CLABE, k, now().toISOString()],
  );
  let r = await a.bank(user, bank(CLABE, k));
  assert.equal(r.body.error.code, 'IDEMPOTENCY_CONFLICT'); // different hash: never re-posted
  now.advance(121000);
  const sum = await jobs.runReconciliation(deps);
  assert.ok(sum.stuck >= 1);
  r = await a.me(user, {});
  assert.equal(r.body.bankAccount.status, 'SUBMISSION_UNKNOWN');
  assert.equal(r.body.activation.bankSubmission, 'blocked_unknown_outcome');
  assert.equal(r.body.activation.recovery.canResubmit, false);
  assert.equal(postCount(f), 0);
});

// ---------------------------------------------------------------- webhook adoption

function activatedBody({ id = PEY_ID_ADOPT, clabe, name = 'Rico Prueba', entity = 'PERSON', ownerType = 'API_KEY' }) {
  return JSON.stringify({ type: 'bank.account.updated', bankAccountId: id, name, ownerType, ownerId: '01M3QMMR6X9CBVDY1SF3G8QWNW', codiStatus: 'ACTIVE', clabe, entity });
}

test('ACTIVE webhook adopts an unknown attempt only when signed evidence + authoritative GET bind it exactly', async () => {
  const now = clock();
  const CLABE = freshClabe();
  const nowSec = Math.floor(Date.now() / 1000); // the row's submitted_at is the DB clock
  const remote = (over = {}) => ({ id: PEY_ID_ADOPT, alias: 'Bazar Luna', name: 'Rico Prueba', clabe: CLABE, entity: 'PERSON', codiStatus: 'ACTIVE', dateCreated: nowSec, ...over });
  const getRoute = (over) => ({ method: 'GET', path: `/bank-account/${PEY_ID_ADOPT}`, status: 200, body: remote(over) });
  const { c, f } = peyFx.client([
    { method: 'POST', path: '/bank-account', status: 500, body: {} }, // A: unknown
    { method: 'POST', path: '/bank-account', status: 503, text: 'oops' }, // B: unknown (other CLABE)
    getRoute({ name: 'Otra Persona' }), // GET holder mismatch
    getRoute({ alias: 'Otro Negocio' }), // GET alias (business) mismatch
    getRoute({ clabe: '012180000000009999' }), // GET CLABE suffix mismatch
    getRoute({ dateCreated: nowSec - 86400 }), // created long before the attempt
    getRoute({ codiStatus: 'PROCESSING' }), // GET does not confirm ACTIVE
    { method: 'GET', path: `/bank-account/${PEY_ID_ADOPT}`, status: 404, body: { error: { type: 'NOT_FOUND', message: 'not found' } } }, // other API key
    getRoute(), // match
  ], { timeoutMs: 30 });
  const deps = makeDeps(env.pool, { pey: c, now, webhookSecrets: [peyFx.TEST_SECRET] });
  const a = api(deps);
  const A = newUser();
  const B = newUser();
  await a.profile(A, NEW_PROFILE);
  await a.profile(B, { fullName: 'Beto Prueba', businessName: 'Café Beto' });
  assert.equal((await a.bank(A, bank(CLABE))).body.activation.state, 'submission_unknown');
  assert.equal((await a.bank(B, { ...bank(freshClabe()), holderName: 'Beto Prueba' })).body.activation.state, 'submission_unknown');

  const send = async (raw, id, opts = {}) => {
    const req = await peyFx.signedRequest(raw, { webhookId: id, ...opts });
    now.set(new Date(req.nowSeconds * 1000).toISOString());
    return webhookFn.handle(httpEvent(req), deps);
  };
  const eventRow = async (id) => (await env.pool.query('SELECT status, last_error, payload FROM webhook_events WHERE event_id = $1', [id])).rows[0];
  const stateA = async () => (await a.me(A, {})).body.activation.state;

  // Unsigned/forged evidence never reaches matching.
  let res = await send(activatedBody({ clabe: CLABE }), 'msg_adopt_forged', { secret: peyFx.OTHER_SECRET });
  assert.equal(res.statusCode, 401);
  assert.equal(await eventRow('msg_adopt_forged'), undefined);

  // Signed, but the webhook's own holder / entity / ownerType disagree: refused before any GET.
  const before = f.calls.length;
  for (const [i, over] of [{ name: 'Beto Prueba' }, { entity: 'BUSINESS' }, { ownerType: 'USER' }].entries()) {
    res = await send(activatedBody({ clabe: CLABE, ...over }), `msg_adopt_evt_${i}`);
    assert.equal(res.statusCode, 200);
    assert.match((await eventRow(`msg_adopt_evt_${i}`)).last_error, /not_confirmed/);
  }
  assert.equal(f.calls.length, before, 'no provider read for mismatched signed evidence');

  // Each GET mismatch (holder, alias, CLABE, creation time, status, foreign key 404): not adopted.
  for (let i = 0; i < 6; i += 1) {
    res = await send(activatedBody({ clabe: CLABE }), `msg_adopt_get_${i}`);
    assert.equal(res.statusCode, i === 4 ? 500 : 200);
    const ev = await eventRow(`msg_adopt_get_${i}`);
    assert.equal(ev.status, i === 4 ? 'failed' : 'ignored');
    assert.match(ev.last_error, i === 4 ? /not yet visible/ : /not_confirmed/);
    assert.equal(ev.payload.clabe, null, 'full CLABE is not persisted in webhook_events');
    assert.equal(ev.payload.clabeLast4, CLABE.slice(-4));
    assert.equal(await stateA(), 'submission_unknown');
  }
  assert.equal((await a.me(A, {})).body.activation.recovery.autoResolution, 'activation_webhook_only', 'webhook secret configured');

  // Exact match: adopted → ACTIVE, payments enabled; B untouched.
  res = await send(activatedBody({ clabe: CLABE }), 'msg_adopt_ok');
  assert.equal(res.statusCode, 200);
  assert.equal((await eventRow('msg_adopt_ok')).status, 'processed');
  const r = await a.me(A, {});
  assert.equal(r.body.activation.state, 'active');
  assert.equal(r.body.activation.paymentsEnabled, true);
  const row = (await env.pool.query('SELECT pey_bank_account_id, activated_at FROM bank_accounts WHERE user_id = $1 AND is_current', [A])).rows[0];
  assert.equal(row.pey_bank_account_id, PEY_ID_ADOPT);
  assert.ok(row.activated_at);
  assert.equal((await a.me(B, {})).body.activation.state, 'submission_unknown', 'isolation: other merchant unaffected');

  // Replays: same webhook-id → duplicate, no work; same id under a new webhook-id → already attached.
  const calls = f.calls.length;
  res = await send(activatedBody({ clabe: CLABE }), 'msg_adopt_ok');
  assert.deepEqual(JSON.parse(res.body), { received: true, duplicate: true });
  res = await send(activatedBody({ clabe: CLABE }), 'msg_adopt_replay');
  assert.equal(res.statusCode, 200);
  assert.equal((await eventRow('msg_adopt_replay')).status, 'processed');
  assert.equal(f.calls.length, calls, 'already ACTIVE: no provider read, no re-adoption');

  // A different id claiming the same CLABE cannot re-bind or touch another merchant.
  res = await send(activatedBody({ id: '01JBAVWE4NS5TGXHWGMXOTHER1', clabe: CLABE }), 'msg_adopt_other_id');
  assert.equal((await eventRow('msg_adopt_other_id')).last_error, 'bank account not matched: no_candidate');
  assert.equal((await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1 AND is_current', [A])).rows[0].pey_bank_account_id, PEY_ID_ADOPT);

  // Unknown CLABE: ignored, no provider read; nothing ever re-posted.
  const gets = f.calls.length;
  res = await send(activatedBody({ id: '01JBAVWE4NS5TGXHWGMXNOBODY', clabe: freshClabe() }), 'msg_adopt_none');
  assert.deepEqual({ ...(await eventRow('msg_adopt_none')), payload: undefined }, { status: 'ignored', last_error: 'bank account not matched: no_candidate', payload: undefined });
  assert.equal(f.calls.length, gets);
  assert.equal(postCount(f), 2, 'adoption never re-posts');
});

test('adoption is refused when two candidates share a CLABE (ambiguous, demo rows)', async () => {
  // Live rows cannot share a CLABE (migration 090); demo rows can, so the
  // ambiguity guard is exercised with a demo-mode provider stub.
  let gets = 0;
  const demoPey = { demo: true, getBankAccount: async () => { gets += 1; throw new Error('must not be called'); } };
  const deps = makeDeps(env.pool, { pey: demoPey, webhookSecrets: [peyFx.TEST_SECRET] });
  const a = api(deps);
  const SHARED = freshClabe();
  const users = [newUser(), newUser()];
  for (const u of users) {
    await a.profile(u, NEW_PROFILE);
    const m = (await env.pool.query('SELECT id FROM merchants WHERE user_id = $1', [u])).rows[0];
    await env.pool.query(
      `INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, is_demo, idempotency_key, request_hash, ownership_confirmed_at)
       VALUES ($1, $2, 'Rico Prueba', 'PERSON', $3, 'Bazar Luna', 'SUBMISSION_UNKNOWN', TRUE, gen_random_uuid(), 'h', NOW())`,
      [u, m.id, SHARED],
    );
  }
  const event = { kind: 'bank_account.activated', bankAccountId: 'DEMOBAAMBIGUOUS000000001', clabe: SHARED, entity: 'PERSON', name: 'Rico Prueba', ownerType: 'API_KEY' };
  assert.equal(await jobs.adoptUnknownRegistration(deps, event), 'ambiguous');
  assert.equal(gets, 0);
  for (const u of users) assert.equal((await a.me(u, {})).body.activation.state, 'submission_unknown');
});

// ---------------------------------------------------------------- isolation

test('isolation: merchant-me and bank state are per user', async () => {
  const a = api(makeDeps(env.pool, { pey: sharedDemoPey() }));
  const A = newUser();
  const B = newUser();
  await a.profile(A, { ...NEW_PROFILE, phoneE164: '+525500000011' });
  const r = await a.me(B, {});
  assert.equal(r.body.merchant, null);
  assert.equal(r.body.bankAccount, null);
  assert.equal(r.body.activation.state, 'needs_profile');
  await a.profile(B, NEW_PROFILE);
  assert.equal(await phoneOf(A), '+525500000011', "B's profile save never touches A");
});

// Deferred provider calls make the ordering deterministic, without sleeps.
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const outcome of ['pending', 'different-id', 'timeout', 'rejected', 'local']) {
  test(`SUBMITTING webhook wins before late POST ${outcome}; activation and identity survive replay/scheduler`, async () => {
    const { PeyError } = require('../../../functions/_shared/pey');
    const now = clock();
    const clabe = freshClabe();
    const id = `RACE-${key()}`;
    const entered = deferred();
    const settled = deferred();
    let posts = 0;
    let gets = 0;
    const pey = {
      demo: false,
      registerBankAccount: async () => { posts++; entered.resolve(); return settled.promise; },
      getBankAccount: async (requested) => {
        if (requested !== id) throw new Error('unrelated account');
        gets++;
        return { bankAccountId: id, codiStatus: 'ACTIVE', clabeLast4: clabe.slice(-4), entity: 'PERSON', name: 'Rico Prueba', alias: 'Bazar Luna', dateCreated: Math.floor(Date.now() / 1000) };
      },
    };
    const deps = makeDeps(env.pool, { pey, now, webhookSecrets: [peyFx.TEST_SECRET] });
    const a = api(deps);
    const A = newUser();
    const B = newUser();
    await a.profile(A, NEW_PROFILE);
    await a.profile(B, { fullName: 'Beto Prueba', businessName: 'Café Beto' });
    const input = bank(clabe);
    const submission = a.bank(A, input);
    await entered.promise;
    const req = await peyFx.signedRequest(activatedBody({ id, clabe }), { webhookId: `msg-${id}`, timestamp: Math.floor(now().getTime() / 1000) });
    const forged = await peyFx.signedRequest(activatedBody({ id, clabe }), { webhookId: `forged-${id}`, secret: peyFx.OTHER_SECRET, timestamp: Math.floor(now().getTime() / 1000) });
    assert.equal((await jobs.handleWebhook(deps, forged)).status, 401);
    assert.equal((await env.pool.query('SELECT status FROM bank_accounts WHERE user_id=$1', [A])).rows[0].status, 'SUBMITTING');
    assert.equal(gets, 0);
    assert.equal((await a.bank(B, bank(clabe))).body.error.details.reason, 'clabe_unavailable');
    const wrongHolder = await peyFx.signedRequest(activatedBody({ id, clabe, name: 'Beto Prueba' }), { webhookId: `wrong-${id}`, timestamp: Math.floor(now().getTime() / 1000) });
    await jobs.handleWebhook(deps, wrongHolder);
    assert.equal(gets, 0);
    assert.equal((await jobs.handleWebhook(deps, req)).status, 200);
    assert.equal((await a.me(A, {})).body.activation.state, 'active');
    if (outcome === 'timeout') settled.reject(new Error('response lost'));
    else if (outcome === 'rejected') settled.reject(new PeyError({ operation: 'registerBankAccount', message: 'late refusal', category: 'validation', retry: 'no', httpStatus: 400, peyType: 'INVALID_PARAMETER' }));
    else if (outcome === 'local') settled.reject(new PeyError({ operation: 'registerBankAccount', message: 'local refusal', category: 'invalid_input', retry: 'no' }));
    else settled.resolve({ bankAccountId: outcome === 'different-id' ? `OTHER-${id}` : id, codiStatus: 'PENDING' });
    const result = await submission;
    assert.equal(result.status, 200);
    assert.equal(result.body.activation.state, 'active');
    assert.equal((await jobs.handleWebhook(deps, req)).body.duplicate, true);
    now.advance(121000);
    await jobs.runReconciliation(deps);
    assert.equal((await a.bank(A, input)).body.activation.state, 'active');
    const row = (await env.pool.query('SELECT status, pey_bank_account_id FROM bank_accounts WHERE user_id=$1', [A])).rows[0];
    assert.deepEqual(row, { status: 'ACTIVE', pey_bank_account_id: id });
    assert.equal((await a.me(B, {})).body.bankAccount, null);
    assert.equal(posts, 1);
    assert.equal(gets, 1);
  });
}

for (const initialRead of ['transient_failure', 'processing']) {
  test(`early webhook ${initialRead} stays retryable after POST unknown and scheduler recovery`, async () => {
    const now = clock();
    const clabe = freshClabe();
    const id = `RECOVER-${key()}`;
    const entered = deferred();
    const settled = deferred();
    let gets = 0;
    let posts = 0;
    const pey = {
      demo: false,
      registerBankAccount: async () => { posts++; entered.resolve(); return settled.promise; },
      getBankAccount: async (requested) => {
        if (requested !== id) throw new Error('unrelated account');
        if (++gets === 1 && initialRead === 'transient_failure') throw Object.assign(new Error('temporary GET failure'), { retry: 'safe' });
        return { bankAccountId: id, codiStatus: gets === 1 ? 'PROCESSING' : 'ACTIVE', clabeLast4: clabe.slice(-4), entity: 'PERSON', name: 'Rico Prueba', alias: 'Bazar Luna', dateCreated: Math.floor(Date.now() / 1000) };
      },
    };
    const deps = makeDeps(env.pool, { pey, now, webhookSecrets: [peyFx.TEST_SECRET] });
    const a = api(deps);
    const user = newUser();
    await a.profile(user, NEW_PROFILE);
    const submitting = a.bank(user, bank(clabe));
    await entered.promise;
    const body = activatedBody({ id, clabe });
    const eventId = `msg-${id}`;
    let req = await peyFx.signedRequest(body, { webhookId: eventId, timestamp: Math.floor(now().getTime() / 1000) });
    assert.equal((await jobs.handleWebhook(deps, req)).status, 500);
    const event = (await env.pool.query('SELECT status, payload FROM webhook_events WHERE event_id=$1', [eventId])).rows[0];
    assert.equal(event.status, 'failed');
    assert.equal(event.payload.clabe, null);
    now.advance(121000);
    await jobs.runReconciliation(deps);
    assert.equal((await a.me(user, {})).body.bankAccount.status, 'SUBMISSION_UNKNOWN');
    settled.reject(new Error('POST response lost'));
    assert.equal((await submitting).body.activation.state, 'submission_unknown');
    req = await peyFx.signedRequest(body, { webhookId: eventId, timestamp: Math.floor(now().getTime() / 1000) });
    assert.equal((await jobs.handleWebhook(deps, req)).status, 200);
    assert.equal((await a.me(user, {})).body.activation.state, 'active');
    assert.equal((await jobs.handleWebhook(deps, req)).body.duplicate, true);
    assert.equal(posts, 1);
    assert.equal(gets, 2);
  });
}

test('late successful POST after scheduler timeout supplies polling identity without another POST', async () => {
  const now = clock();
  const entered = deferred();
  const settled = deferred();
  let posts = 0;
  const deps = makeDeps(env.pool, { now, pey: { demo: false, registerBankAccount: async () => { posts++; entered.resolve(); return settled.promise; } } });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  const submitting = a.bank(user, bank(freshClabe()));
  await entered.promise;
  now.advance(121000);
  await jobs.runReconciliation(deps);
  settled.resolve({ bankAccountId: 'LATE-POST', codiStatus: 'PENDING' });
  assert.equal((await submitting).body.bankAccount.status, 'PENDING');
  assert.equal(posts, 1);
});

test('POST settles during webhook GET: CAS miss is retried, then authoritative read activates bound account', async () => {
  const now = clock();
  const clabe = freshClabe();
  const id = `INTERLEAVE-${key()}`;
  const postEntered = deferred();
  const postResult = deferred();
  const getEntered = deferred();
  const getResult = deferred();
  let gets = 0;
  const remote = { bankAccountId: id, codiStatus: 'ACTIVE', clabeLast4: clabe.slice(-4), entity: 'PERSON', name: 'Rico Prueba', alias: 'Bazar Luna', dateCreated: Math.floor(Date.now() / 1000) };
  const deps = makeDeps(env.pool, { now, webhookSecrets: [peyFx.TEST_SECRET], pey: {
    demo: false,
    registerBankAccount: async () => { postEntered.resolve(); return postResult.promise; },
    getBankAccount: async () => { if (++gets === 1) { getEntered.resolve(); return getResult.promise; } return remote; },
  } });
  const a = api(deps);
  const user = newUser();
  await a.profile(user, NEW_PROFILE);
  const submission = a.bank(user, bank(clabe));
  await postEntered.promise;
  const req = await peyFx.signedRequest(activatedBody({ id, clabe }), { webhookId: `msg-${id}`, timestamp: Math.floor(now().getTime() / 1000) });
  const webhook = jobs.handleWebhook(deps, req);
  await getEntered.promise;
  postResult.resolve({ bankAccountId: id, codiStatus: 'PENDING' });
  assert.equal((await submission).body.activation.state, 'pending');
  getResult.resolve(remote);
  assert.equal((await webhook).status, 500);
  assert.equal((await jobs.handleWebhook(deps, req)).status, 200);
  assert.equal((await a.me(user, {})).body.activation.state, 'active');
  assert.equal(gets, 2);
});
