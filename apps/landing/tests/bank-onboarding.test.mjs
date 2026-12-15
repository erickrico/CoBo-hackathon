import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { bankAttemptResolved, bankOutcome, bankRegistrationAllowed, bankRequest, validClabe } from '../pwa/bank-state.mjs';
import { createMerchantApi } from '../pwa/merchant-api.mjs';

const id = '10000000-0000-4000-8000-000000000001';
const allowed = { merchant: { id }, activation: { state: 'needs_bank_account', bankSubmission: 'allowed', access: { registrationEnabled: true }, recovery: { canResubmit: true } }, capabilities: { paymentMode: 'live', providerEnvironment: 'production' } };
// Existing repository fixture CLABE; never sent to a real service.
const form = { holderName: 'Fixture Holder', clabe: '012180015826225713', entity: 'PERSON', ownershipConfirmed: true };

test('bank eligibility requires explicit server registration and recovery permissions', () => {
  assert.equal(bankRegistrationAllowed(allowed), true);
  for (const state of ['pending', 'processing', 'active', 'submission_unknown']) assert.equal(bankRegistrationAllowed({ ...allowed, activation: { ...allowed.activation, state } }), false);
  for (const mutation of [{ access: {} }, { recovery: {} }, { bankSubmission: 'locked' }]) assert.equal(bankRegistrationAllowed({ ...allowed, activation: { ...allowed.activation, ...mutation } }), false);
  for (const environment of ['sandbox', 'demo', 'unconfigured', undefined]) assert.equal(bankRegistrationAllowed({ ...allowed, capabilities: { ...allowed.capabilities, providerEnvironment: environment } }), false);
});

test('bank requests validate CLABE checksum, legal entity and explicit ownership', () => {
  assert.equal(validClabe(form.clabe), true); assert.equal(validClabe(form.clabe.slice(0, -1) + '4'), false);
  assert.deepEqual(bankRequest(form, id), { ...form, idempotencyKey: id });
  for (const invalid of [{}, { ...form, ownershipConfirmed: false }, { ...form, holderName: 'A' }, { ...form, clabe: '123' }, { ...form, entity: 'UNKNOWN' }]) assert.throws(() => bankRequest(invalid, id));
});

test('an unanswered bank POST stays unknown until a new bank record proves the outcome', () => {
  const attempt = { beforeBankId: 'old-account', idempotencyKey: id };
  assert.equal(bankOutcome(allowed, attempt), 'submission_unknown');
  const old = { ...allowed, bankAccount: { id: 'old-account' }, activation: { state: 'error' } };
  assert.equal(bankAttemptResolved(attempt, old), false); assert.equal(bankOutcome(old, attempt), 'submission_unknown');
  const pending = { bankAccount: { id: 'new-account' }, activation: { state: 'pending' } };
  assert.equal(bankAttemptResolved(attempt, pending), true); assert.equal(bankOutcome(pending, attempt), 'pending');
});

test('bank API rechecks eligibility and never sends a disabled or unconsented request', async () => {
  let writes = 0;
  const api = createMerchantApi({ fetcher: async url => { if (url.endsWith('merchant-me')) return Response.json({ ...allowed, activation: { ...allowed.activation, access: { registrationEnabled: false } } }); writes++; assert.fail('no bank mutation'); } });
  await assert.rejects(api.submitBankAccount({ ...form, idempotencyKey: id }), { code: 'ACTIVATION_UNAVAILABLE', beforeMutation: true });
  await assert.rejects(api.submitBankAccount({ ...form, ownershipConfirmed: false, idempotencyKey: id }), { beforeMutation: true });
  assert.equal(writes, 0);
});

test('bank API carries native consent and original idempotency key exactly once on uncertain transport', async () => {
  let writes = 0; const signal = new AbortController().signal;
  const api = createMerchantApi({ fetcher: async (url, init) => {
    if (url.endsWith('merchant-me')) return Response.json(allowed);
    writes++; assert.equal(url, '/api/merchant/rpc/bank-account-submit'); assert.equal(init.signal, signal);
    assert.deepEqual(JSON.parse(init.body).payload, { ...form, idempotencyKey: id, expectedPaymentMode: 'live' });
    throw new TypeError('fixture disconnected');
  } });
  await assert.rejects(api.submitBankAccount({ ...form, idempotencyKey: id }, { signal }), { ambiguous: true });
  assert.equal(writes, 1);
});

test('bank API returns server pending truth without marking payments enabled', async () => {
  const pending = { ...allowed, bankAccount: { id: 'bank', status: 'PENDING' }, activation: { state: 'pending', paymentsEnabled: false } };
  const api = createMerchantApi({ fetcher: async url => Response.json(url.endsWith('merchant-me') ? allowed : pending) });
  assert.deepEqual(await api.submitBankAccount({ ...form, idempotencyKey: id }), pending);
});

test('publication selects all three scoped variables without granting all secrets', async () => {
  const script = await readFile(new URL('../../../scripts/publicar-caja.sh', import.meta.url), 'utf8');
  const deploy = script.slice(script.indexOf('volcano_cli cloud frontends deploy'), script.indexOf("echo 'Comprobando"));
  assert.match(deploy, /--variable-scope scoped/);
  assert.deepEqual([...deploy.matchAll(/--variable ([A-Z_]+)/g)].map(match => match[1]).sort(), ['COBO_AUTH_ANON_KEY', 'COBO_MERCHANT_APPLICATION_BASE_URL', 'COBO_MERCHANT_AUTH_ANON_KEY'].sort());
  assert.doesNotMatch(deploy, /--variable-scope all/);
});
