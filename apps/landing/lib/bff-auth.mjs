import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  API_SECURITY_HEADERS,
  applySetCookies,
  checkSameOriginGet,
  checkSameOriginPost,
  coboError,
  getAnonKey,
  getEffectiveOrigin,
  isAnonKeyMisconfigError,
  isHttpsRequest,
  isPlainObject,
  jsonResponse,
  readBoundedJson,
  resolveApiUrlOrNull,
} from './bff-http.mjs';
import {
  DEFAULT_COOKIE_NAMES,
  buildOAuthStateCookie,
  buildSessionCookies,
  clearOAuthStateCookie,
  clearSessionCookies,
  fetchVerifiedUser,
  parseCookies,
  safeUser,
  withSessionRefresh,
} from './session.mjs';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 15;
const PASSWORD_MAX = 128;

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeDashboardPath(rawPath) {
  if (typeof rawPath !== 'string') return '/dashboard';
  const trimmed = rawPath.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    /[\\\s\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return '/dashboard';
  }
  return trimmed;
}

function buildRedirectLocation(dashboardPath, errorCode = null) {
  const url = new URL(dashboardPath, 'https://cobo.local');
  if (errorCode) {
    url.searchParams.set('auth_error', errorCode);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function redirectResponse(location, status, setCookies) {
  const headers = new Headers(API_SECURITY_HEADERS);
  headers.set('Location', location);
  applySetCookies(headers, setCookies);
  return new Response(null, { status, headers });
}

function extractMessage(data) {
  const msg = data?.error?.message ?? data?.error ?? data?.message;
  return typeof msg === 'string' ? msg : '';
}

export async function signIn(request, deps = {}) {
  if (!checkSameOriginPost(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  const parsed = await readBoundedJson(request, 4096);
  if (!parsed.ok) {
    return coboError(parsed.status, parsed.code, parsed.message);
  }
  const body = parsed.value;
  const keys = Object.keys(body);
  if (!keys.every((k) => k === 'email' || k === 'password')) {
    return coboError(400, 'INVALID_REQUEST', 'Unexpected fields in request');
  }
  if (typeof body.email !== 'string' || typeof body.password !== 'string') {
    return coboError(400, 'INVALID_REQUEST', 'Email and password are required');
  }
  const email = body.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_REGEX.test(email)) {
    return coboError(400, 'INVALID_REQUEST', 'Invalid email address');
  }
  if (body.password.length === 0 || body.password.length > 512) {
    return coboError(400, 'INVALID_REQUEST', 'Password is required');
  }

  const key = getAnonKey(deps.anonKey);
  const apiUrl = resolveApiUrlOrNull(deps.apiUrl);
  if (!key || !apiUrl) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }

  const fetcher = deps.fetcher || fetch;
  try {
    const response = await fetcher(`${apiUrl}/auth/signin`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password: body.password }),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 200) {
      if (typeof data?.access_token !== 'string' || !data.access_token || !data?.user || typeof data.user.id !== 'string') {
        return coboError(502, 'TRANSPORT_ERROR', 'Invalid authentication response', { retryable: true });
      }
      const isHttps = isHttpsRequest(request);
      const setCookies = buildSessionCookies(
        {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresIn: data.expires_in,
        },
        isHttps, deps.cookieNames
      );
      return jsonResponse({ authenticated: true, user: safeUser(data.user) }, 200, { setCookies });
    }
    if (response.status === 401) {
      if (isAnonKeyMisconfigError(401, data)) {
        return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
      }
      return coboError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    if (response.status === 403) {
      const msg = extractMessage(data);
      if (/confirm/i.test(msg)) {
        return coboError(403, 'EMAIL_CONFIRMATION_REQUIRED', 'Email confirmation is required before signing in');
      }
      return coboError(403, 'FORBIDDEN', 'Sign in is not permitted for this account');
    }
    if (response.status === 400) {
      return coboError(400, 'INVALID_REQUEST', 'Invalid sign-in request');
    }
    if (response.status === 429) {
      return coboError(429, 'RATE_LIMITED', 'Too many sign-in attempts', { retryable: true });
    }
    return coboError(502, 'TRANSPORT_ERROR', 'Authentication service error', { retryable: true });
  } catch {
    return coboError(502, 'TRANSPORT_ERROR', 'Authentication service error', { retryable: true });
  }
}

export async function signUp(request, deps = {}) {
  if (!checkSameOriginPost(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  const parsed = await readBoundedJson(request, 8192);
  if (!parsed.ok) {
    return coboError(parsed.status, parsed.code, parsed.message);
  }
  const body = parsed.value;
  const allowedKeys = new Set(['email', 'password', 'user_metadata']);
  if (!Object.keys(body).every((k) => allowedKeys.has(k))) {
    return coboError(400, 'INVALID_REQUEST', 'Unexpected fields in request');
  }
  if (typeof body.email !== 'string' || typeof body.password !== 'string') {
    return coboError(400, 'INVALID_REQUEST', 'Email and password are required');
  }
  const email = body.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_REGEX.test(email)) {
    return coboError(400, 'INVALID_REQUEST', 'Invalid email address');
  }
  const passwordLength = [...body.password.normalize('NFC')].length;
  if (passwordLength < PASSWORD_MIN) {
    return coboError(400, 'SHORT_PASSWORD', `Password must be at least ${PASSWORD_MIN} characters`);
  }
  if (passwordLength > PASSWORD_MAX) {
    return coboError(400, 'LONG_PASSWORD', `Password must be at most ${PASSWORD_MAX} characters`);
  }
  if (body.user_metadata !== undefined && !isPlainObject(body.user_metadata)) {
    return coboError(400, 'INVALID_REQUEST', 'user_metadata must be a plain object');
  }

  const key = getAnonKey(deps.anonKey);
  const apiUrl = resolveApiUrlOrNull(deps.apiUrl);
  if (!key || !apiUrl) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }

  const fetcher = deps.fetcher || fetch;
  const payload = {
    email,
    password: body.password,
    ...(body.user_metadata !== undefined ? { user_metadata: body.user_metadata } : {}),
  };
  try {
    const response = await fetcher(`${apiUrl}/auth/signup`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 201 || response.status === 200) {
      return jsonResponse(
        {
          confirmation_required: Boolean(data?.confirmation_required),
          message:
            typeof data?.message === 'string' && data.message
              ? data.message
              : 'If the account was created, check your email to confirm before signing in.',
        },
        201
      );
    }
    if (response.status === 401) {
      if (isAnonKeyMisconfigError(401, data)) {
        return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
      }
      return coboError(502, 'TRANSPORT_ERROR', 'Authentication service error', { retryable: true });
    }
    if (response.status === 400) {
      const msg = extractMessage(data);
      if (/data breach|compromised/i.test(msg)) {
        return coboError(400, 'COMPROMISED_PASSWORD', 'Choose a password that has not appeared in a data breach');
      }
      if (/too short|at least/i.test(msg)) {
        return coboError(400, 'SHORT_PASSWORD', `Password must be at least ${PASSWORD_MIN} characters`);
      }
      return coboError(400, 'INVALID_REQUEST', 'Invalid sign-up request');
    }
    if (response.status === 403) {
      return coboError(403, 'FORBIDDEN', 'Sign up is not permitted');
    }
    if (response.status === 429) {
      return coboError(429, 'RATE_LIMITED', 'Too many sign-up attempts', { retryable: true });
    }
    if (response.status === 503) {
      return coboError(503, 'UNAVAILABLE', 'Sign-up verification temporarily unavailable', { retryable: true });
    }
    return coboError(502, 'TRANSPORT_ERROR', 'Authentication service error', { retryable: true });
  } catch {
    return coboError(502, 'TRANSPORT_ERROR', 'Authentication service error', { retryable: true });
  }
}

export async function logout(request, deps = {}) {
  if (!checkSameOriginPost(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  const isHttps = isHttpsRequest(request);
  const cookies = parseCookies(request);
  const refreshToken = cookies[(deps.cookieNames || DEFAULT_COOKIE_NAMES).refresh];
  const key = getAnonKey(deps.anonKey);
  const apiUrl = resolveApiUrlOrNull(deps.apiUrl);
  const fetcher = deps.fetcher || fetch;

  if (refreshToken && key && apiUrl) {
    try {
      await fetcher(`${apiUrl}/auth/logout`, {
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
    } catch {
      // Best-effort upstream revocation; always clear local session cookies.
    }
  }

  return jsonResponse({ ok: true }, 200, { setCookies: clearSessionCookies(isHttps, deps.cookieNames) });
}

export async function getSession(request, deps = {}) {
  if (!checkSameOriginGet(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  const key = getAnonKey(deps.anonKey);
  const resolvedApiUrl = resolveApiUrlOrNull(deps.apiUrl);
  if (!key || !resolvedApiUrl) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }
  const cookies = parseCookies(request);
  if (!cookies[(deps.cookieNames || DEFAULT_COOKIE_NAMES).access] && !cookies[(deps.cookieNames || DEFAULT_COOKIE_NAMES).refresh]) {
    return jsonResponse({ authenticated: false, user: null }, 200);
  }

  const fetcher = deps.fetcher || fetch;
  const response = await withSessionRefresh(
    request,
    async ({ accessToken, apiUrl }) => {
      const verified = await fetchVerifiedUser({ accessToken, apiUrl, fetcher });
      if (verified.ok) {
        return jsonResponse({ authenticated: true, user: safeUser(verified.user) }, 200);
      }
      if (verified.status === 401) {
        return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
      }
      return coboError(verified.status, verified.code, 'Unable to verify session', {
        retryable: verified.status === 429 || verified.status >= 500,
      });
    },
    { ...deps, anonKey: key, apiUrl: resolvedApiUrl }
  );

  if (response.status === 401) {
    const clearHeaders = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    return jsonResponse({ authenticated: false, user: null }, 200, { setCookies: clearHeaders });
  }
  return response;
}

export async function startGoogleOAuth(request, deps = {}) {
  if (!checkSameOriginGet(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  const key = getAnonKey(deps.anonKey);
  const apiUrl = resolveApiUrlOrNull(deps.apiUrl);
  if (!key || !apiUrl) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }
  const origin = getEffectiveOrigin(request);
  if (!origin) {
    return coboError(400, 'INVALID_REQUEST', 'Unable to determine callback origin');
  }

  const rawCallback = (deps.callbackUrl || process.env.COBO_WEB_OAUTH_CALLBACK_URL || `${origin}/auth/web-callback`).trim();
  let callbackUrl;
  try {
    const parsed = new URL(rawCallback);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
      return coboError(503, 'UNAVAILABLE', 'Invalid OAuth callback configuration');
    }
    callbackUrl = parsed.toString();
  } catch {
    return coboError(503, 'UNAVAILABLE', 'Invalid OAuth callback configuration');
  }

  const state = randomBytes(32).toString('hex');
  const isHttps = isHttpsRequest(request);
  const returnPath = new URL(request.url).searchParams.get('returnTo') === 'merchant' ? '/app/#merchant' : null;
  const stateCookieValue = JSON.stringify({ state, redirectUrl: callbackUrl, returnPath });
  const target = new URL(`${apiUrl}/auth/oauth/google/authorize`);
  target.searchParams.set('anon_key', key);
  target.searchParams.set('redirect_url', callbackUrl);
  target.searchParams.set('response_mode', 'code');
  target.searchParams.set('client_state', state);

  return redirectResponse(target.toString(), 307, [buildOAuthStateCookie(stateCookieValue, isHttps, 600, deps.cookieNames)]);
}

export async function handleWebOAuthCallback(request, deps = {}) {
  const isHttps = isHttpsRequest(request);
  const clearState = clearOAuthStateCookie(isHttps, deps.cookieNames);
  let dashboardPath = safeDashboardPath(deps.dashboardPath ?? process.env.COBO_WEB_DASHBOARD_PATH);

  const key = getAnonKey(deps.anonKey);
  const apiUrl = resolveApiUrlOrNull(deps.apiUrl);
  if (!key || !apiUrl) {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'unavailable'), 302, [clearState]);
  }

  let searchParams;
  try {
    searchParams = new URL(request.url).searchParams;
  } catch {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'invalid_callback'), 302, [clearState]);
  }

  for (const param of ['state', 'code', 'error', 'vh_status']) {
    if (searchParams.getAll(param).length > 1) {
      return redirectResponse(buildRedirectLocation(dashboardPath, 'invalid_callback'), 302, [clearState]);
    }
  }

  const cookies = parseCookies(request);
  let stored;
  try {
    stored = JSON.parse(cookies[(deps.cookieNames || DEFAULT_COOKIE_NAMES).oauth] || '');
  } catch {
    stored = null;
  }
  const storedState = stored && typeof stored.state === 'string' ? stored.state : null;
  // Only this fixed destination can be selected by the initiating web client.
  if (stored?.returnPath === '/app/#merchant') dashboardPath = stored.returnPath;
  const storedRedirectUrl = stored && typeof stored.redirectUrl === 'string' ? stored.redirectUrl : null;
  let validRedirectUrl = false;
  if (storedRedirectUrl) {
    try {
      const parsedRedirect = new URL(storedRedirectUrl);
      validRedirectUrl = ['http:', 'https:'].includes(parsedRedirect.protocol) && !parsedRedirect.username && !parsedRedirect.password && !parsedRedirect.hash;
    } catch {
      validRedirectUrl = false;
    }
  }

  const stateParam = searchParams.get('state');
  if (!storedState || !validRedirectUrl || !timingSafeEqualStrings(stateParam, storedState)) {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'invalid_state'), 302, [clearState]);
  }

  const errorParam = searchParams.get('error');
  if (errorParam) {
    const mapped =
      errorParam === 'access_denied'
        ? 'cancelled'
        : errorParam === 'account_exists' || errorParam === 'email_exists'
          ? 'account_exists'
          : 'oauth_failed';
    return redirectResponse(buildRedirectLocation(dashboardPath, mapped), 302, [clearState]);
  }

  if (searchParams.get('vh_status') === 'confirmation_required') {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'confirmation_required'), 302, [clearState]);
  }

  const code = searchParams.get('code');
  if (!code || !code.trim()) {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'invalid_callback'), 302, [clearState]);
  }

  const fetcher = deps.fetcher || fetch;
  try {
    const response = await fetcher(`${apiUrl}/auth/oauth/exchange`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code, redirect_url: storedRedirectUrl }),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 200) {
      if (typeof data?.access_token !== 'string' || !data.access_token || !data?.user || typeof data.user.id !== 'string') {
        return redirectResponse(buildRedirectLocation(dashboardPath, 'oauth_exchange_failed'), 302, [clearState]);
      }
      const sessionCookies = buildSessionCookies(
        {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresIn: data.expires_in,
        },
        isHttps, deps.cookieNames
      );
      return redirectResponse(buildRedirectLocation(dashboardPath), 302, [clearState, ...sessionCookies]);
    }
    if (response.status === 409) {
      return redirectResponse(buildRedirectLocation(dashboardPath, 'account_exists'), 302, [clearState]);
    }
    if (response.status === 403) {
      const msg = extractMessage(data);
      const codeName = /confirm/i.test(msg) ? 'confirmation_required' : 'oauth_forbidden';
      return redirectResponse(buildRedirectLocation(dashboardPath, codeName), 302, [clearState]);
    }
    if (response.status === 401) {
      const codeName = isAnonKeyMisconfigError(401, data) ? 'unavailable' : 'oauth_exchange_failed';
      return redirectResponse(buildRedirectLocation(dashboardPath, codeName), 302, [clearState]);
    }
    if (response.status === 429) {
      return redirectResponse(buildRedirectLocation(dashboardPath, 'rate_limited'), 302, [clearState]);
    }
    return redirectResponse(buildRedirectLocation(dashboardPath, 'oauth_exchange_failed'), 302, [clearState]);
  } catch {
    return redirectResponse(buildRedirectLocation(dashboardPath, 'oauth_exchange_failed'), 302, [clearState]);
  }
}
