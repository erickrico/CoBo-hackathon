'use strict';
const { parseRpcEvent, ok, errorResponse } = require('./_shared/backend/http');
const { AppError, err } = require('./_shared/backend/errors');
const { createServiceDb } = require('./_shared/backend/db');
const { configuration, shareSale } = require('./_shared/backend/services/payment-sharing');
// Deliberately no provider deps or credentials in either sharing function.
async function handle(event, getDeps) {
  const { input, auth, http } = parseRpcEvent(event);
  if (http || !auth) return errorResponse(err.unauthenticated());
  const cutover = require('./_shared/backend/cutover');
  if (cutover.mode() !== 'local') return cutover.merchant('sales-share', input, auth);
  try { return ok(await shareSale({ input, auth, deps: getDeps() })); }
  // A driver error can contain a stored hash or QR binding. Never log it.
  catch (e) { return errorResponse(e instanceof AppError ? e : err.internal(true)); }
}
exports.handler = event => handle(event, () => ({
  db: createServiceDb(process.env), now: () => new Date(), sharing: configuration(process.env),
}));
exports._test = { handle };
