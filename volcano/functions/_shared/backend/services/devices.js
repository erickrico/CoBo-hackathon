'use strict';

const db = require('../db');
const { isUniqueViolation } = require('../errors');
const { Checker } = require('../validate');
const { iso } = require('../views');

async function registerDevice({ deps, auth, input }) {
  const c = new Checker(input);
  const token = c.match('apnsToken', /^[0-9a-fA-F]{32,200}$/, 'must be a hex APNs token');
  c.oneOf('environment', ['sandbox', 'production']);
  c.bool('enabled', { optional: true, dflt: true });
  const p = c.done();
  // Re-registering clears an APNs invalidation: iOS just handed us this token again.
  const values = { user_id: auth.userId, environment: p.environment, enabled: p.enabled, invalidated_at: null, invalid_reason: null };
  const apns = token.toLowerCase();
  // A token belongs to one device; if another user registers it, it moves.
  let rows = await db.update(deps.db, 'devices', values, (q) => q.eq('apns_token', apns));
  if (!rows.length) {
    try {
      rows = [await db.insertOne(deps.db, 'devices', { ...values, apns_token: apns })];
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      rows = await db.update(deps.db, 'devices', values, (q) => q.eq('apns_token', apns));
    }
  }
  const dev = rows[0];
  const push = (deps.config && deps.config.push) || { enabled: false, environments: [] };
  return {
    device: { id: dev.id, environment: dev.environment, enabled: dev.enabled, updatedAt: iso(dev.updated_at) },
    // Declared deployment intent only; never proof that a notification will arrive.
    push: { configured: Boolean(push.enabled), environmentAccepted: Boolean(push.enabled) && push.environments.includes(dev.environment) },
  };
}

module.exports = { registerDevice };
