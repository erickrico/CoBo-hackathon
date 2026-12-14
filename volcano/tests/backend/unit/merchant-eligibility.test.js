'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { merchantEligibility, activationAccess } = require('../../../functions/_shared/backend/merchant-eligibility');
const merchant = { id: 'merchant-a', user_id: 'user-a' };
const bank = { merchant_id: merchant.id, user_id: merchant.user_id, pey_bank_account_id: 'provider-a', status: 'ACTIVE' };
const args = { merchant, bank, userId: merchant.user_id, providerReady: true, demo: false };

test('each merchant requires its own provider recipient, independent of operator pilot', () => {
  assert.equal(merchantEligibility(merchant, bank, 'user-a').paymentsEligible, true);
  for (const wrong of [{ ...bank, user_id: 'user-b' }, { ...bank, merchant_id: 'merchant-b' }, { ...bank, pey_bank_account_id: null }]) {
    assert.deepEqual(merchantEligibility(merchant, wrong, 'user-a'), { paymentsEligible: false, reason: 'recipient_unverified' });
  }
  assert.equal(merchantEligibility(merchant, bank, 'user-b').paymentsEligible, false);
  const second = { id: 'merchant-b', user_id: 'user-b' };
  assert.equal(merchantEligibility(second, { ...bank, merchant_id: second.id, user_id: second.user_id }, second.user_id).paymentsEligible, true);
});

test('every unverified state blocks charging; operator grant never overrides it', () => {
  for (const status of ['PENDING', 'PROCESSING', 'SUBMITTING', 'SUBMISSION_UNKNOWN', 'ERROR', 'REJECTED']) {
    const access = activationAccess({ ...args, bank: { ...bank, status }, pilot: { enabled: true, charge_enabled: true } });
    assert.equal(access.paymentsEligible, false, status);
    assert.equal(access.paymentsEnabled, false, status);
  }
});

test('eligible merchant is not public production authorization', () => {
  const access = activationAccess(args);
  assert.equal(access.paymentsEligible, true);
  assert.equal(access.paymentsEnabled, false);
  assert.equal(access.registrationEnabled, false);
  assert.equal(access.publicProductionEnabled, false);
  assert.equal(access.operationReason, 'activation_unavailable');
  assert.equal(activationAccess({ ...args, providerReady: false }).operationReason, 'provider_unavailable');
});

test('demo compatibility, pending catalog path and consumed/disabled live grants', () => {
  assert.equal(activationAccess({ ...args, demo: true }).paymentsEnabled, true);
  assert.equal(activationAccess({ ...args, demo: true, bank: null }).registrationEnabled, true);
  for (const pilot of [null, { enabled: false }, { enabled: true, charge_enabled: false }]) {
    assert.equal(activationAccess({ ...args, pilot }).paymentsEnabled, false);
  }
  assert.equal(activationAccess({ ...args, pilot: { enabled: true, charge_enabled: true }, pilotUsed: true }).paymentsEnabled, false);
});


test('live status requires the exact recipient grant, not merely a merchant pilot row', () => {
  const { createHash } = require('node:crypto');
  const clabe = '002010077777777771';
  const pilot = { enabled: true, charge_enabled: true, clabe_sha256: createHash('sha256').update(clabe).digest('hex') };
  assert.equal(activationAccess({ ...args, bank: { ...bank, clabe }, pilot }).paymentsEnabled, true);
  assert.equal(activationAccess({ ...args, bank: { ...bank, clabe: '012180015826225713' }, pilot }).paymentsEnabled, false);
  assert.equal(activationAccess({ ...args, bank: { ...bank, clabe }, pilot: { ...pilot, clabe_sha256: 'wrong' } }).paymentsEnabled, false);
});
