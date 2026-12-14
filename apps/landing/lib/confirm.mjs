import { privateHeaders } from './auth-pages.mjs';

const reply = (body, status) => Response.json(body, { status, headers: privateHeaders });

// Public anon key only. This is a narrow transport for the documented Volcano
// endpoint, not a session endpoint. No URL, response, token, or error is logged.
export async function confirmEmail(request, { anonKey = process.env.COBO_AUTH_ANON_KEY, fetcher = fetch } = {}) {
  if (request.headers.get('origin') !== new URL(request.url).origin ||
      !['same-origin', null].includes(request.headers.get('sec-fetch-site'))) {
    return reply({ error: 'forbidden' }, 403);
  }
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return reply({ error: 'invalid_request' }, 415);
  }
  // Bound the streamed body too; Content-Length alone is untrusted.
  let body;
  try {
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: 'invalid_link' }, 400);
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        await reader.cancel();
        return reply({ error: 'invalid_request' }, 413);
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (!body || typeof body.token !== 'string' || !/^[a-f0-9]{64}$/i.test(body.token) || Object.keys(body).length !== 1) {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (!anonKey || anonKey.startsWith('sk-')) return reply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher('https://api.volcano.dev/auth/confirm', {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: body.token }), signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null);
    if (response.ok && ['Email confirmed successfully', 'Email already confirmed'].includes(result?.message)) {
      return reply({ confirmed: true }, 200);
    }
    // An invalid anon key is also 401; never mislabel configuration as token expiry.
    if (response.status === 401 && result?.error === 'invalid or expired confirmation token') {
      return reply({ error: 'invalid_link' }, 400);
    }
    if (response.status === 429) return reply({ error: 'rate_limited' }, 429);
    return reply({ error: 'unavailable' }, 502);
  } catch {
    return reply({ error: 'unavailable' }, 502);
  }
}
