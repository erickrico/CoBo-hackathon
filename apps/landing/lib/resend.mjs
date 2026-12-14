import { privateHeaders } from './auth-pages.mjs';
const reply = (body, status) => Response.json(body, { status, headers: privateHeaders });

// Same-origin, explicit-action transport. Never logs email or upstream responses.
export async function resendEmail(request, { anonKey = process.env.COBO_AUTH_ANON_KEY, fetcher = fetch } = {}) {
  if (request.headers.get('origin') !== new URL(request.url).origin || !['same-origin', null].includes(request.headers.get('sec-fetch-site'))) return reply({ error: 'forbidden' }, 403);
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({ error: 'invalid_request' }, 415);
  let body;
  try {
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: 'invalid_request' }, 400);
    const chunks = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 1024) { await reader.cancel(); return reply({ error: 'invalid_request' }, 413); }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return reply({ error: 'invalid_request' }, 400); }
  if (!body || Object.keys(body).length !== 1 || typeof body.email !== 'string') return reply({ error: 'invalid_request' }, 400);
  const email = body.email.trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: 'invalid_request' }, 400);
  if (!anonKey || anonKey.startsWith('sk-')) return reply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher('https://api.volcano.dev/auth/resend-confirmation', {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
    });
    // Volcano deliberately gives the same successful response for absent,
    // confirmed and unconfirmed addresses. Never expose upstream content.
    if (response.status === 200) return reply({ accepted: true }, 200);
    if (response.status === 429) return reply({ error: 'rate_limited' }, 429);
    return reply({ error: 'unavailable' }, 502);
  } catch { return reply({ error: 'unavailable' }, 502); }
}
