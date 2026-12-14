'use strict';
const { createHash } = require('node:crypto');

// Product eligibility belongs to each signed-in merchant. Operator pilot grants
// are an additional release safeguard, never evidence of provider authorization.
function merchantEligibility(merchant, bank, userId) {
  if (!merchant || merchant.user_id !== userId) return { paymentsEligible: false, reason: 'needs_profile' };
  if (!bank) return { paymentsEligible: false, reason: 'needs_bank_account' };
  if (bank.user_id !== userId || bank.merchant_id !== merchant.id || !bank.pey_bank_account_id) {
    return { paymentsEligible: false, reason: 'recipient_unverified' };
  }
  if (bank.status !== 'ACTIVE') return { paymentsEligible: false, reason: bank.status.toLowerCase() };
  return { paymentsEligible: true, reason: 'eligible' };
}

function activationAccess({ merchant, bank, userId, providerReady, demo, pilot, pilotUsed = false }) {
  const product = merchantEligibility(merchant, bank, userId);
  const operatorAllowed = demo || Boolean(pilot?.enabled);
  const registrationEnabled = Boolean(merchant && merchant.user_id === userId && providerReady && operatorAllowed &&
    (!bank || ['ERROR', 'REJECTED'].includes(bank.status)));
  const multiMerchantAllowed = Boolean(pilot?.multi_merchant_enabled && pilot?.terms_accepted !== false);
  const recipientAllowed = demo || multiMerchantAllowed || Boolean(bank?.clabe && bank.clabe !== '012180015826225713' &&
    pilot?.clabe_sha256 === createHash('sha256').update(bank.clabe).digest('hex'));
  const paymentsEnabled = Boolean(recipientAllowed && product.paymentsEligible && providerReady && operatorAllowed &&
    (demo || (pilot.charge_enabled && !pilotUsed)));
  return {
    ...product, registrationEnabled, paymentsEnabled,
    // Public production remains closed: no config flag silently replaces requirePilot.
    publicProductionEnabled: false,
    operationReason: !providerReady ? 'provider_unavailable' : !operatorAllowed ? 'activation_unavailable' :
      product.paymentsEligible && !paymentsEnabled ? 'payments_unavailable' : product.reason,
  };
}

module.exports = { merchantEligibility, activationAccess };
