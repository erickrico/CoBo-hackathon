import {
  coboError,
  getAnonKey,
  isAnonKeyMisconfigError,
  isHttpsRequest,
  resolveApiUrlOrNull,
  withAppendedCookies,
} from './bff-http.mjs';

export const ACCESS_COOKIE = 'access_token';
export const REFRESH_COOKIE = 'refresh_token';
export const OAUTH_STATE_COOKIE = 'oauth_state';

export const DEFAULT_COOKIE_NAMES = Object.freeze({ access: ACCESS_COOKIE, refresh: REFRESH_COOKIE, oauth: OAUTH_STATE_COOKIE });

const REFRESH_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const PROACTIVE_REFRESH_SKEW_MS = 60 * 1000;

export function parseCookies(request) {
  const header = request.headers.get('cookie');
  if (!header) return {};
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

export function buildSessionCookies({ accessToken, refreshToken, expiresIn }, isHttps, names = DEFAULT_COOKIE_NAMES) {
  const secure = isHttps ? '; Secure' : '';
  const accessMaxAge = Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : 3600;
  const cookies = [
    `${names.access}=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${accessMaxAge}${secure}`,
  ];
  if (typeof refreshToken === 'string' && refreshToken.length > 0) {
    cookies.push(
      `${names.refresh}=${encodeURIComponent(refreshToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${REFRESH_MAX_AGE_SECONDS}${secure}`
    );
  }
  return cookies;
}

export function clearSessionCookies(isHttps, names = DEFAULT_COOKIE_NAMES) {
  const secure = isHttps ? '; Secure' : '';
  return [
    `${names.access}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    `${names.refresh}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
  ];
}

export function buildOAuthStateCookie(value, isHttps, maxAgeSeconds = 600, names = DEFAULT_COOKIE_NAMES) {
  const secure = isHttps ? '; Secure' : '';
  return `${names.oauth}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearOAuthStateCookie(isHttps, names = DEFAULT_COOKIE_NAMES) {
  const secure = isHttps ? '; Secure' : '';
  return `${names.oauth}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

// Used solely as a proactive expiry hint before calling upstream; never trust
// unverified JWT claims for authorization or identity decisions.
export function decodeJwtExp(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp;
    }
    return null;
  } catch {
    return null;
  }
}

export function isExpiringSoon(token, { nowMs = Date.now(), skewMs = PROACTIVE_REFRESH_SKEW_MS } = {}) {
  const exp = decodeJwtExp(token);
  if (exp === null) return false;
  return exp * 1000 <= nowMs + skewMs;
}

export function safeUser(user) {
  if (!user || typeof user !== 'object') return null;
  return {
    id: typeof user.id === 'string' ? user.id : null,
    email: typeof user.email === 'string' ? user.email : null,
    emailConfirmed: Boolean(user.email_confirmed ?? user.emailConfirmed),
    userMetadata: user.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : null,
  };
}

export async function fetchVerifiedUser({ accessToken, apiUrl, fetcher = fetch }) {
  try {
    const response = await fetcher(`${apiUrl}/auth/user`, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const data = await response.json().catch(() => null);
    if (response.status === 200) {
      const user = data?.user ?? data;
      if (user && typeof user.id === 'string' && user.id.length > 0) {
        return { ok: true, status: 200, user };
      }
      return { ok: false, status: 502, code: 'TRANSPORT_ERROR' };
    }
    if (response.status === 401) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED' };
    }
    if (response.status === 403) {
      return { ok: false, status: 403, code: 'FORBIDDEN' };
    }
    if (response.status === 429) {
      return { ok: false, status: 429, code: 'RATE_LIMITED' };
    }
    return { ok: false, status: 502, code: 'TRANSPORT_ERROR' };
  } catch {
    return { ok: false, status: 502, code: 'TRANSPORT_ERROR' };
  }
}

export async function refreshSession({ refreshToken, anonKey, apiUrl, fetcher = fetch }) {
  const key = getAnonKey(anonKey);
  if (!key) {
    return { ok: false, status: 503, code: 'UNAVAILABLE', clearCookies: false };
  }
  const resolvedApiUrl = resolveApiUrlOrNull(apiUrl);
  if (!resolvedApiUrl) {
    return { ok: false, status: 503, code: 'UNAVAILABLE', clearCookies: false };
  }
  try {
    const response = await fetcher(`${resolvedApiUrl}/auth/refresh`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 200) {
      if (typeof data?.access_token === 'string' && data.access_token.length > 0) {
        const nextRefresh =
          typeof data.refresh_token === 'string' && data.refresh_token.length > 0
            ? data.refresh_token
            : refreshToken;
        return {
          ok: true,
          status: 200,
          accessToken: data.access_token,
          refreshToken: nextRefresh,
          expiresIn: data.expires_in,
          user: data.user ?? null,
        };
      }
      return { ok: false, status: 502, code: 'TRANSPORT_ERROR', clearCookies: false };
    }
    if (response.status === 401) {
      if (isAnonKeyMisconfigError(401, data)) {
        return { ok: false, status: 503, code: 'UNAVAILABLE', clearCookies: false };
      }
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', clearCookies: true };
    }
    if (response.status === 403) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', clearCookies: true };
    }
    if (response.status === 429) {
      return { ok: false, status: 429, code: 'RATE_LIMITED', clearCookies: false };
    }
    return { ok: false, status: 502, code: 'TRANSPORT_ERROR', clearCookies: false };
  } catch {
    return { ok: false, status: 502, code: 'TRANSPORT_ERROR', clearCookies: false };
  }
}

function refreshFailureResponse(failed, isHttps, names) {
  if (failed.clearCookies) {
    return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
      setCookies: clearSessionCookies(isHttps, names),
    });
  }
  const retryable = failed.status === 429 || failed.status >= 500;
  const message =
    failed.status === 429
      ? 'Too many authentication requests'
      : failed.status === 503
        ? 'Authentication service unavailable'
        : 'Unable to refresh session';
  return coboError(failed.status, failed.code, message, { retryable });
}

export async function withSessionRefresh(request, action, deps = {}) {
  const { anonKey, apiUrl, fetcher = fetch, nowMs = Date.now(), cookieNames: names = DEFAULT_COOKIE_NAMES } = deps;
  const key = getAnonKey(anonKey);
  const resolvedApiUrl = resolveApiUrlOrNull(apiUrl);
  if (!key || !resolvedApiUrl) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }
  const isHttps = isHttpsRequest(request);
  const cookies = parseCookies(request);
  let accessToken = cookies[names.access] || null;
  let refreshToken = cookies[names.refresh] || null;
  if (!accessToken && !refreshToken) {
    return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
  }

  let rotatedCookies = null;
  let refreshedUser = null;
  let hasRefreshed = false;

  if (refreshToken && (!accessToken || isExpiringSoon(accessToken, { nowMs }))) {
    const refreshed = await refreshSession({
      refreshToken,
      anonKey: key,
      apiUrl: resolvedApiUrl,
      fetcher,
    });
    hasRefreshed = true;
    if (!refreshed.ok) {
      return refreshFailureResponse(refreshed, isHttps, names);
    }
    accessToken = refreshed.accessToken;
    refreshToken = refreshed.refreshToken;
    refreshedUser = refreshed.user;
    rotatedCookies = buildSessionCookies(
      { accessToken, refreshToken, expiresIn: refreshed.expiresIn },
      isHttps, names
    );
  }

  let result = await action({
    accessToken,
    refreshToken,
    refreshedUser,
    apiUrl: resolvedApiUrl,
    isHttps,
    rotatedCookies,
  });

  if (result.status === 401) {
    if (!hasRefreshed && refreshToken) {
      const refreshed = await refreshSession({
        refreshToken,
        anonKey: key,
        apiUrl: resolvedApiUrl,
        fetcher,
      });
      hasRefreshed = true;
      if (!refreshed.ok) {
        return refreshFailureResponse(refreshed, isHttps, names);
      }
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      refreshedUser = refreshed.user;
      rotatedCookies = buildSessionCookies(
        { accessToken, refreshToken, expiresIn: refreshed.expiresIn },
        isHttps, names
      );
      result = await action({
        accessToken,
        refreshToken,
        refreshedUser,
        apiUrl: resolvedApiUrl,
        isHttps,
        rotatedCookies,
      });
      if (result.status === 401) {
        return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
          setCookies: clearSessionCookies(isHttps, names),
        });
      }
    } else {
      return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
        setCookies: clearSessionCookies(isHttps, names),
      });
    }
  }

  return withAppendedCookies(result, rotatedCookies);
}
