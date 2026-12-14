'use strict';

const { createHash } = require('node:crypto');
const db = require('./db');
const { err } = require('./errors');

function getPilot(deps, userId) {
  return db.selectOne(deps.db, 'live_payment_pilots', 'id, enabled, charge_enabled, clabe_sha256, amount_cents, max_sales, max_open_sales, amount_policy', (q) => q.eq('user_id', userId));
}

function checkMode(deps, intent) {
  if (!deps.pey) throw err.providerUnavailable();
  const mode = deps.pey.demo ? 'demo' : 'live';
  if ((intent !== undefined || mode === 'live') && intent !== mode) {
    throw err.paymentsDisabled('payment_mode_mismatch');
  }
}

// Both live POSTs require the owner-selected recipient. The sale also needs
// the agreed centavos; its UNIQUE live_pilot_id consumes the grant atomically.
async function requirePilot(deps, userId, clabe, amountCents) {
  // Pey publishes this nonrefundable testing recipient. It can never be a CoBo pilot merchant.
  if (clabe === '012180015826225713') throw err.paymentsDisabled('live_pilot_restricted');
  const pilot = await getPilot(deps, userId);
  const digest = createHash('sha256').update(clabe).digest('hex');
  const amountOk = pilot && (pilot.amount_policy === 'max' ? amountCents <= pilot.amount_cents : pilot.amount_cents === amountCents);
  const chargeAllowed = amountCents === undefined || (pilot?.charge_enabled && amountOk);
  if (!pilot?.enabled || pilot.clabe_sha256 !== digest || !chargeAllowed) {
    throw err.paymentsDisabled('live_pilot_restricted');
  }
  if (amountCents !== undefined && isMultiCharge(pilot) && !deps.config.liveMultiChargeEnabled) {
    // An operator raised the grant's limits but this deployment never opted in.
    throw err.paymentsDisabled('live_pilot_policy_unconfirmed');
  }
  return pilot;
}

/** A grant that allows more than the original single sale (or a non-exact amount). */
function isMultiCharge(pilot) {
  return (pilot.max_sales || 1) > 1 || (pilot.max_open_sales || 1) > 1 || (pilot.amount_policy || 'exact') !== 'exact';
}

const OPEN_STATUSES = ['creating', 'awaiting_payment', 'creation_unknown'];

/**
 * Cheap preflight before any provider call. Authoritative enforcement is the
 * cobo_sales_pilot_slot trigger under the grant row lock.
 */
async function pilotCapacity(deps, pilot) {
  const rows = await db.select(deps.db, 'sales', 'id, status', (q) => q.eq('live_pilot_id', pilot.id).limit(60));
  const open = rows.filter((r) => OPEN_STATUSES.includes(r.status)).length;
  return { used: rows.length, open, available: rows.length < (pilot.max_sales || 1) && open < (pilot.max_open_sales || 1) };
}

module.exports = { getPilot, checkMode, requirePilot, isMultiCharge, pilotCapacity };
