'use strict';

/**
 * Reads the caller's own Volcano Auth account with the access token Volcano
 * forwarded in `__volcano_auth` (docs: platform/functions/user-context.md).
 * This is the only platform source for `email_confirmed`: the access token's
 * claims carry no confirmation flag (verified on CoBo-App 2026-11-21).
 *
 * Returns `{ email, emailConfirmed }` or `null` when the account can't be read
 * (no token, revoked session, network). Callers must treat `null` as
 * "not verified" (fail closed). The token is never logged.
 */
function createAccountLookup({ apiUrl, fetchImpl = globalThis.fetch, timeoutMs = 3000 }) {
  return async function lookupAccount(accessToken) {
    if (!accessToken || !apiUrl || typeof fetchImpl !== 'function') return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${apiUrl}/auth/user`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const body = await res.json();
      const u = body && typeof body === 'object' ? body.user || body : null;
      if (!u || typeof u.email !== 'string') return null;
      return { email: u.email.toLowerCase(), emailConfirmed: u.email_confirmed === true };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Volcano's internal address for anonymous users; never a contact email. */
const ANON_EMAIL_DOMAINS = ['anonymous.volcano.internal', 'volcano.local'];

/** The signed-in account's real email (lowercased), or null for anonymous/none. */
function accountEmail(auth) {
  if (!auth || auth.role === 'anonymous' || typeof auth.email !== 'string') return null;
  const e = auth.email.trim().toLowerCase();
  const domain = e.split('@')[1] || '';
  if (!e.includes('@') || ANON_EMAIL_DOMAINS.includes(domain)) return null;
  return e;
}

module.exports = { createAccountLookup, accountEmail };
