'use strict';

/**
 * Pey webhook verification (Standard Webhooks, https://www.standardwebhooks.com/).
 *
 * Signed content: `${webhook-id}.${webhook-timestamp}.${rawBody}`, HMAC-SHA256 keyed with the
 * base64-decoded part of the `whsec_` secret. `webhook-signature` holds one or more
 * space-separated `v1,<base64>` entries (several during secret rotation).
 *
 * The raw body MUST be the exact bytes Pey sent. Re-serializing parsed JSON changes
 * whitespace/key order/number formatting and breaks verification.
 *
 * A valid signature proves the event came from Pey. It does NOT prove the payment is for the
 * expected sale, recipient or amount — confirm with confirmQrPayment() before fulfilling.
 */

const { PeyWebhookError } = require('./errors');
const { mxnToCents } = require('./money');

const DEFAULT_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 256 * 1024;

const encoder = new TextEncoder();

function getSubtle() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new PeyWebhookError('crypto_unavailable', 'WebCrypto subtle API is unavailable');
  return c.subtle;
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function timingSafeEqualStr(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Case-insensitive header lookup for plain objects, Headers, or Map. */
function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const v = headers[k];
      return Array.isArray(v) ? String(v[0]) : v == null ? null : String(v);
    }
  }
  return null;
}

function secretKeyBytes(secret) {
  if (typeof secret !== 'string' || secret.length === 0) throw new PeyWebhookError('bad_secret', 'webhook secret missing');
  const raw = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const bytes = base64ToBytes(raw);
  if (!bytes || bytes.length === 0) throw new PeyWebhookError('bad_secret', 'webhook secret is not valid base64');
  return bytes;
}

async function hmacBase64(keyBytes, content) {
  const subtle = getSubtle();
  const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await subtle.sign('HMAC', key, encoder.encode(content));
  return bytesToBase64(new Uint8Array(sig));
}

/**
 * Compute a Standard Webhooks signature header value. Exposed for fixture tests only.
 * @param {{secret: string, webhookId: string, timestamp: number, rawBody: string}} p
 */
async function signWebhook(p) {
  return `v1,${await hmacBase64(secretKeyBytes(p.secret), `${p.webhookId}.${p.timestamp}.${p.rawBody}`)}`;
}

function rawBodyToString(rawBody) {
  if (typeof rawBody === 'string') return rawBody;
  if (rawBody instanceof Uint8Array) return new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  if (rawBody instanceof ArrayBuffer) return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(rawBody));
  throw new PeyWebhookError('raw_body_required', 'rawBody must be the raw request string/bytes, not a parsed object');
}

function str(v) {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Turn a verified payload into a normalized event. Throws malformed_payload for
 * structurally invalid known event types.
 */
function normalizeEvent(payload, webhookId) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new PeyWebhookError('malformed_payload', 'payload is not a JSON object');
  }
  const type = payload.type;
  const dedupKeys = { event: `pey:webhook:${webhookId}` };

  if (type === 'codi.qr.payment_received') {
    const transactionId = str(payload.transactionId);
    const qrId = str(payload.codiQrId);
    const amountCents = mxnToCents(payload.amount);
    if (!transactionId) throw new PeyWebhookError('malformed_payload', 'transactionId missing');
    if (!qrId) throw new PeyWebhookError('malformed_payload', 'codiQrId missing');
    if (amountCents === null) throw new PeyWebhookError('malformed_payload', 'amount is not a whole-centavo MXN amount');
    return {
      kind: 'qr.payment_received',
      providerType: type,
      transactionId,
      qrId,
      // Only present when bankAccountId was sent at QR creation. Absent => no recipient evidence.
      bankAccountId: str(payload.bankAccountId),
      amountCents,
      datePaid: Number.isSafeInteger(payload.datePaid) ? payload.datePaid : null,
      numRef: str(payload.numRef),
      concept: typeof payload.concept === 'string' ? payload.concept : null,
      dedupKeys: { ...dedupKeys, transaction: `pey:txn:${transactionId}` },
      requiresReconciliation: true,
    };
  }

  if (type === 'bank.account.updated') {
    const bankAccountId = str(payload.bankAccountId);
    if (!bankAccountId) throw new PeyWebhookError('malformed_payload', 'bankAccountId missing');
    if (payload.codiStatus !== 'ACTIVE') {
      // Docs: only sent for the ACTIVE transition. Anything else is unexpected; confirm via GET.
      throw new PeyWebhookError('malformed_payload', 'bank.account.updated with non-ACTIVE codiStatus');
    }
    return {
      kind: 'bank_account.activated',
      providerType: type,
      bankAccountId,
      codiStatus: 'ACTIVE',
      entity: payload.entity === 'PERSON' || payload.entity === 'BUSINESS' ? payload.entity : null,
      name: str(payload.name),
      // Full CLABE as Pey sent it (18 digits) or null. Lets the backend adopt a
      // registration whose POST outcome was unknown; it must confirm with
      // getBankAccount before trusting it, and should not persist it raw.
      clabe: typeof payload.clabe === 'string' && /^[0-9]{18}$/.test(payload.clabe) ? payload.clabe : null,
      // 'API_KEY' for accounts registered through the API (docs: Bank Account Updated).
      ownerType: str(payload.ownerType),
      dedupKeys,
      requiresReconciliation: true, // confirm with getBankAccount before enabling payments
    };
  }

  if (type === 'codi.pn.payment_received' || type === 'payment_link.status_updated') {
    return { kind: 'ignored', providerType: type, dedupKeys, requiresReconciliation: false };
  }
  return { kind: 'unknown', providerType: typeof type === 'string' ? type : null, dedupKeys, requiresReconciliation: false };
}

/**
 * Verify and parse a Pey webhook.
 * @param {object} p
 * @param {string|Uint8Array|ArrayBuffer} p.rawBody
 * @param {object} p.headers  plain object (any case), Headers, or Map
 * @param {string|string[]} p.secret  current secret, or [current, previous] during rotation
 * @param {number} [p.nowSeconds]
 * @param {number} [p.toleranceSeconds]
 */
async function verifyWebhook(p) {
  const rawBody = rawBodyToString(p.rawBody);
  if (encoder.encode(rawBody).length > MAX_BODY_BYTES) throw new PeyWebhookError('malformed_payload', 'body too large');

  const webhookId = header(p.headers, 'webhook-id');
  const tsRaw = header(p.headers, 'webhook-timestamp');
  const sigHeader = header(p.headers, 'webhook-signature');
  if (!webhookId || !tsRaw || !sigHeader) {
    throw new PeyWebhookError('missing_headers', 'webhook-id, webhook-timestamp and webhook-signature are required');
  }
  if (!/^[0-9]{1,12}$/.test(tsRaw)) throw new PeyWebhookError('timestamp_out_of_range', 'webhook-timestamp is not unix seconds');
  const timestamp = Number(tsRaw);
  const now = p.nowSeconds !== undefined ? p.nowSeconds : Math.floor(Date.now() / 1000);
  const tolerance = p.toleranceSeconds !== undefined ? p.toleranceSeconds : DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(now - timestamp) > tolerance) {
    throw new PeyWebhookError('timestamp_out_of_range', 'webhook-timestamp outside tolerance (possible replay)');
  }

  const secrets = Array.isArray(p.secret) ? p.secret : [p.secret];
  if (secrets.length === 0) throw new PeyWebhookError('bad_secret', 'webhook secret missing');
  const provided = sigHeader
    .split(' ')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(',');
      return i < 0 ? null : { version: s.slice(0, i), sig: s.slice(i + 1) };
    })
    .filter((x) => x && x.version === 'v1');

  const content = `${webhookId}.${tsRaw}.${rawBody}`;
  let ok = false;
  for (const secret of secrets) {
    const expected = await hmacBase64(secretKeyBytes(secret), content);
    for (const s of provided) if (timingSafeEqualStr(expected, s.sig)) ok = true;
  }
  if (!ok) throw new PeyWebhookError('bad_signature', 'no matching v1 signature');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new PeyWebhookError('malformed_payload', 'body is not JSON');
  }
  return { webhookId, timestamp, event: normalizeEvent(payload, webhookId) };
}

module.exports = { verifyWebhook, signWebhook, normalizeEvent, DEFAULT_TOLERANCE_SECONDS };
