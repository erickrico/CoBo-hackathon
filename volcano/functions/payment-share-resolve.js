'use strict';
const cutover = require('./_shared/backend/cutover');
const { createServiceDb } = require('./_shared/backend/db');
const { AppError, err } = require('./_shared/backend/errors');
const { configuration, resolveShare } = require('./_shared/backend/services/payment-sharing');
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow, noarchive', 'referrer-policy': 'no-referrer' };
async function handle(event, getDeps) {
  let statusCode = 200;
  let body;
  try {
    if (!event || event.__volcano_http !== true || event.method !== 'POST') {
      throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Método no permitido.');
    }
    if (typeof event.body !== 'string' || event.body.length > 1400) throw err.notFound();
    const raw = Buffer.from(event.body, event.is_base64_encoded ? 'base64' : 'utf8');
    if (raw.length > 1024) throw err.notFound();
    let input;
    try { input = JSON.parse(raw.toString('utf8')); } catch { throw err.notFound(); }
    body = await resolveShare(getDeps(), input?.token);
  } catch (error) {
    // Do not log input, token, hashes or driver errors (may include SQL values).
    const e = error instanceof AppError ? error : err.internal(true);
    statusCode = e.status;
    body = { error: { code: e.code, message: e.message, retryable: e.retryable, details: e.details } };
  }
  return { statusCode, headers: { ...HEADERS, ...(statusCode === 429 ? { 'retry-after': '60' } : {}) }, body: JSON.stringify(body) };
}
exports.handler = event => cutover.ingress('payment-share-resolve', event, () => handle(event, () => ({ db: createServiceDb(process.env), now: () => new Date(), sharing: configuration(process.env) })));
exports._test = { handle };
