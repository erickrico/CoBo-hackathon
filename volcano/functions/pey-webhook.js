'use strict';
const cutover = require('./_shared/backend/cutover');

// Pey webhook receiver. Deployed as an HTTP-mode function:
//   visibility: public, invocation_mode: http, http_auth_mode: none
// Volcano forwards the exact request text in `event.body` (base64 when
// `is_base64_encoded`) and headers as arrays (docs:
// platform/functions/invoking-functions.md#http-mode-request-event).
// Authenticity comes only from the Standard Webhooks signature.
const { getDeps } = require('./_shared/backend/deps');
const { handleWebhook } = require('./_shared/backend/services/jobs');
const { log } = require('./_shared/backend/http');

function reply(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

/** Lower-cases header names; keeps every value (adapter accepts arrays). */
function normalizeHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    const key = k.toLowerCase();
    const vals = Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)];
    out[key] = (out[key] || []).concat(vals);
  }
  for (const k of Object.keys(out)) if (out[k].length === 1) out[k] = out[k][0];
  return out;
}

/** Extracts the raw request from a Volcano HTTP-mode event, or null. */
function extractHttpRequest(event) {
  if (!event || typeof event !== 'object' || event.__volcano_http !== true) return null;
  if (typeof event.body !== 'string') return null;
  const rawBody = event.is_base64_encoded ? new Uint8Array(Buffer.from(event.body, 'base64')) : event.body;
  return { method: String(event.method || '').toUpperCase(), rawBody, headers: normalizeHeaders(event.headers) };
}

async function handle(event, deps) {
  const req = extractHttpRequest(event);
  if (!req) return reply(400, { error: 'http_mode_event_required' });
  if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  try {
    const { status, body } = await handleWebhook(deps, { rawBody: req.rawBody, headers: req.headers });
    return reply(status, body);
  } catch (e) {
    log('error', 'pey-webhook crashed', { error: e && e.message });
    return reply(500, { error: 'internal' });
  }
}

exports.handler = event => cutover.ingress('pey-webhook', event, () => handle(event, getDeps()));
exports._test = { handle, extractHttpRequest, normalizeHeaders };
