import { privateHeaders } from './auth-pages.mjs';

const reply = (body, status) => Response.json(body, { status, headers: privateHeaders });

// Volcano's documented floor (max(15, configured)) and maximum; counted in Unicode code points.
export const PASSWORD_MIN = 15;
export const PASSWORD_MAX = 128;
const UPSTREAM = 'https://api.volcano.dev/auth/reset-password';
// Exact messages from Volcano's AuthResetPassword handler (internal/handlers/auth_password_reset.go).
const TOKEN_ERRORS = new Set(['invalid or expired recovery token', 'recovery token has expired']);
const SUCCESS = 'Password reset successful. Please sign in with your new password.';

// Upstream password-policy text is mapped to a closed set of codes; it is never echoed to the page.
export function passwordProblem(message) {
  if (typeof message !== 'string') return 'weak_password';
  if (/data breach|compromised/i.test(message)) return 'compromised_password';
  if (/used recently|cannot reuse/i.test(message)) return 'reused_password';
  if (/too short|at least \d+ characters/i.test(message)) return 'short_password';
  return 'weak_password';
}

async function readBoundedJSON(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return { error: 400 };
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return { error: 413 };
    }
    chunks.push(value);
  }
  return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
}

// Same-origin, explicit-action transport for POST /auth/reset-password. Public anon key only.
// Never logs, stores or reflects the token, the password or upstream text. Never creates a session:
// Volcano revokes every session of the account on success and the merchant signs in again in CoBo.
export async function resetPassword(request, { anonKey = process.env.COBO_AUTH_ANON_KEY, fetcher = fetch } = {}) {
  if (request.headers.get('origin') !== new URL(request.url).origin ||
      !['same-origin', null].includes(request.headers.get('sec-fetch-site'))) {
    return reply({ error: 'forbidden' }, 403);
  }
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return reply({ error: 'invalid_request' }, 415);
  }
  let body;
  try {
    // 64-hex token + up to 128 code points (≤ 4 bytes each, JSON-escaped) fit well under 2 KiB.
    const read = await readBoundedJSON(request, 2048);
    if (read.error === 413) return reply({ error: 'invalid_request' }, 413);
    if (read.error) return reply({ error: 'invalid_link' }, 400);
    body = read.value;
  } catch {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
      typeof body.token !== 'string' || !/^[a-f0-9]{64}$/i.test(body.token)) {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (typeof body.password !== 'string') return reply({ error: 'invalid_request' }, 400);
  const length = [...body.password.normalize('NFC')].length;
  if (length < PASSWORD_MIN) return reply({ error: 'short_password' }, 400);
  if (length > PASSWORD_MAX) return reply({ error: 'long_password' }, 400);
  if (!anonKey || anonKey.startsWith('sk-')) return reply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher(UPSTREAM, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: body.token, new_password: body.password }),
    });
    const result = await response.json().catch(() => null);
    if (response.status === 200 && result?.message === SUCCESS) return reply({ reset: true }, 200);
    // An invalid anon key is also 401; only Volcano's recovery-token errors mean the link is dead.
    if (response.status === 401 && TOKEN_ERRORS.has(result?.error)) return reply({ error: 'invalid_link' }, 400);
    if (response.status === 400 && typeof result?.error === 'string' && result.error.startsWith('password')) {
      return reply({ error: passwordProblem(result.error) }, 400);
    }
    // 403 "password reset is disabled for this project": the capability is off; say so honestly.
    if (response.status === 403 && /password reset is disabled/.test(result?.error ?? '')) {
      return reply({ error: 'disabled' }, 503);
    }
    if (response.status === 429) return reply({ error: 'rate_limited' }, 429);
    return reply({ error: 'unavailable' }, 502);
  } catch {
    return reply({ error: 'unavailable' }, 502);
  }
}
