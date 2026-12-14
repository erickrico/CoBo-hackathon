'use strict';

// The published mobile clients may keep calling their original Volcano URL during the handoff.
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow, noarchive' };
const SIGNATURES = new Set(['webhook-id', 'webhook-timestamp', 'webhook-signature',
  'x-cobo-timestamp', 'x-cobo-request-id', 'x-cobo-signature']);
function mode() { return process.env.COBO_LEGACY_APPLICATION_MODE || 'local'; }
function maintenance() {
  return { statusCode: 503, headers: { ...HEADERS, 'retry-after': '30' }, body: JSON.stringify({
    error: { code: 'SERVICE_UNAVAILABLE', message: 'El servicio se está actualizando.', retryable: true, details: null },
  }) };
}
async function forward(name, headers, body) {
  const origin = process.env.COBO_AWS_APPLICATION_ORIGIN;
  if (mode() !== 'aws' || !/^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com\/api\/?$/.test(origin || '')) return maintenance();
  try {
    const reply = await fetch(origin.replace(/\/$/, '') + '/functions/' + name + '/invoke', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
      redirect: 'error', signal: AbortSignal.timeout(27000),
    });
    const text = await reply.text();
    if (Buffer.byteLength(text) > 6 * 1024 * 1024 || !reply.headers.get('content-type')?.includes('application/json')) return maintenance();
    const resultHeaders = { ...HEADERS };
    if (reply.headers.get('retry-after')) resultHeaders['retry-after'] = reply.headers.get('retry-after');
    return { statusCode: reply.status, headers: resultHeaders, body: text };
  } catch {
    // A timed-out downstream write might already be committed. Never fall back to SQL.
    return maintenance();
  }
}
function merchant(name, input, auth) {
  if (!auth?.accessToken || mode() !== 'aws') return maintenance();
  return forward(name, { authorization: 'Bearer ' + auth.accessToken }, JSON.stringify({ payload: input }));
}
function ingress(name, event, original) {
  if (mode() === 'local') return original();
  if (mode() !== 'aws' || event?.__volcano_http !== true || event.method !== 'POST' || typeof event.body !== 'string') return maintenance();
  const headers = {};
  for (const [k, value] of Object.entries(event.headers || {})) {
    const header = k.toLowerCase();
    if (!SIGNATURES.has(header)) continue;
    if (header in headers || (Array.isArray(value) && value.length !== 1)) return maintenance();
    headers[header] = Array.isArray(value) ? value[0] : value;
  }
  return forward(name, headers, Buffer.from(event.body, event.is_base64_encoded ? 'base64' : 'utf8'));
}
function schedule(original) {
  return mode() === 'local' ? original() : { skipped: true };
}
module.exports = { mode, merchant, ingress, schedule };
