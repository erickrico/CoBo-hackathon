import QRCode from 'qrcode';
import { privateHeaders } from './auth-pages.mjs';

const reply = (body, status = 200) => Response.json(body, { status, headers: privateHeaders });
export function resolverURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}
export async function publicPayment(payment, now = Date.now()) {
  if (!payment || !['pending', 'paid', 'expired', 'unavailable'].includes(payment.status)) throw new Error('Invalid payment');
  if (['expired', 'unavailable'].includes(payment.status)) return { status: payment.status };
  if (payment.currency !== 'MXN' || !Number.isSafeInteger(payment.totalCents) || payment.totalCents <= 0 ||
      typeof payment.merchantDisplayName !== 'string' || !payment.merchantDisplayName.trim() || payment.merchantDisplayName.length > 200 ||
      typeof payment.expiresAt !== 'string' || !Number.isFinite(Date.parse(payment.expiresAt))) throw new Error('Invalid payment');
  const data = { status: payment.status === 'pending' ? 'payable' : 'paid', merchantName: payment.merchantDisplayName,
    amountMinor: payment.totalCents, expiresAt: payment.expiresAt };
  if (data.status === 'paid') return data;
  if (Date.parse(data.expiresAt) <= now) return { status: 'expired' };
  if (typeof payment.qrString !== 'string' || !payment.qrString || Buffer.byteLength(payment.qrString) > 2953) throw new Error('Invalid QR');
  data.qrImage = await QRCode.toDataURL(payment.qrString, { type: 'image/png', errorCorrectionLevel: 'M', margin: 4, width: 560 });
  data.remainingMs = Date.parse(data.expiresAt) - now;
  return data;
}
async function boundedJSON(body, limit) {
  const reader = body?.getReader();
  if (!reader) throw new Error('Empty body');
  let size = 0;
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('Body too large'); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function resolvePayment(request, { endpoint = process.env.COBO_PAYMENT_SHARE_RESOLVER_URL, fetcher = fetch, now = Date.now } = {}) {
  // Next's standalone URL can use its bind host behind a proxy; Host is the public request authority.
  let sameOrigin = false;
  try {
    const origin = new URL(request.headers.get('origin'));
    const host = request.headers.get('host') || new URL(request.url).host;
    sameOrigin = origin.host === host && (origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)));
  } catch { /* Missing or opaque Origin is refused. */ }
  if (!sameOrigin || ![null, 'same-origin'].includes(request.headers.get('sec-fetch-site'))) return reply({ error: 'forbidden' }, 403);
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({ error: 'invalid_request' }, 415);
  let input;
  try { input = await boundedJSON(request.body, 1024); } catch { return reply({ status: 'unavailable' }, 400); }
  if (!input || Object.keys(input).length !== 1 || typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.token)) return reply({ status: 'unavailable' });
  const target = resolverURL(endpoint);
  if (!target) return reply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher(target, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: input.token }), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (response.status === 404) return reply({ status: 'unavailable' });
    if (!response.ok) return reply({ error: 'unavailable' }, response.status === 429 ? 429 : 502);
    const result = await boundedJSON(response.body, 32768);
    return reply(await publicPayment(result.payment, now()));
  } catch { return reply({ error: 'unavailable' }, 502); }
}
