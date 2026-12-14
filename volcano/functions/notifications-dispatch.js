'use strict';
const cutover = require('./_shared/backend/cutover');

// Scheduler-only function (visibility: private). The scheduler payload must
// carry { "cronSecret": "${CRON_SECRET}" } as declared in volcano-config.yaml.
const crypto = require('crypto');
const { getDeps } = require('./_shared/backend/deps');
const { dispatchNotifications } = require('./_shared/backend/services/jobs');
const { log } = require('./_shared/backend/http');

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function handle(event, deps) {
  const supplied = event && typeof event === 'object' ? event.cronSecret : undefined;
  if (!sameSecret(supplied, deps.secrets.cron)) {
    return { statusCode: 401, body: JSON.stringify({ error: 'unauthorized' }) };
  }
  try {
    const summary = await dispatchNotifications(deps);
    log('info', 'notifications-dispatch done', summary);
    return { statusCode: 200, body: JSON.stringify({ ok: true, summary }) };
  } catch (e) {
    log('error', 'notifications-dispatch failed', { error: e && e.message });
    return { statusCode: 500, body: JSON.stringify({ error: 'internal' }) };
  }
}

exports.handler = event => cutover.schedule(() => handle(event, getDeps()));
exports._test = { handle };
