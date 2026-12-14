import { privateHeaders } from './auth-pages.mjs';

export const DEFAULT_VOLCANO_API_URL = 'https://api.volcano.dev';

export const API_SECURITY_HEADERS = Object.freeze({
  ...privateHeaders,
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
});

export const PHOTO_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'private, max-age=3600',
  'Vary': 'Cookie',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
});

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function getApiUrl(override) {
  const raw = (override || process.env.VOLCANO_API_URL || DEFAULT_VOLCANO_API_URL).trim();
  const normalized = raw.replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Invalid VOLCANO_API_URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Invalid VOLCANO_API_URL');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  }
  return parsed.origin;
}

export function resolveApiUrlOrNull(override) {
  try {
    return getApiUrl(override);
  } catch {
    return null;
  }
}

export function applicationApiUrl(authUrl, configured = process.env.COBO_APPLICATION_BASE_URL) {
  if (!configured) return authUrl;
  try {
    const target = new URL(configured);
    if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash) return null;
    return target.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getAnonKey(override) {
  const raw = override !== undefined ? override : process.env.COBO_AUTH_ANON_KEY;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('sk-')) return null;
  return trimmed;
}

function normalizeHostname(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f,/\\@?#]/.test(trimmed)) return null;
  const hostInput = trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
  try {
    return new URL(`http://${hostInput}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isUnspecifiedBindHostname(hostname) {
  return hostname === '0.0.0.0' || hostname === '[::]' || hostname === '::';
}

function isInternalServerHostname(hostname) {
  if (!hostname) return false;
  const lower = hostname.toLowerCase();
  if (
    isUnspecifiedBindHostname(lower) ||
    lower === 'localhost' ||
    lower === '[::1]' ||
    lower === '::1' ||
    /^127(?:\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)){3}$/.test(lower)
  ) {
    return true;
  }
  const envHostname = normalizeHostname(process.env.HOSTNAME);
  return envHostname !== null && lower === envHostname;
}

function parseSingleProtoHeader(value) {
  if (typeof value !== 'string') return null;
  if (value.includes(',')) return null;
  const proto = value.trim().toLowerCase();
  return proto === 'http' || proto === 'https' ? proto : null;
}

function parseSingleHostHeader(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f,/\\@?#]/.test(trimmed)) return null;
  return trimmed;
}

export function getEffectiveOrigin(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  if (isInternalServerHostname(url.hostname)) {
    const rawXfProto = request.headers.get('x-forwarded-proto');
    let proto;
    if (rawXfProto !== null) {
      proto = parseSingleProtoHeader(rawXfProto);
      if (!proto) return null;
    } else {
      proto = url.protocol.slice(0, -1);
    }

    const rawHost = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    let host;
    if (rawHost !== null) {
      host = parseSingleHostHeader(rawHost);
      if (!host) return null;
    } else if (isUnspecifiedBindHostname(url.hostname.toLowerCase())) {
      return null;
    } else {
      host = url.host;
    }

    try {
      const candidate = new URL(`${proto}://${host}`);
      if (candidate.pathname !== '/' || candidate.username || candidate.password || candidate.search || candidate.hash) {
        return null;
      }
      const defaultPort = proto === 'https' ? '443' : '80';
      const normalizedInput = host.toLowerCase();
      const canonicalHost = candidate.host.toLowerCase();
      if (normalizedInput !== canonicalHost && normalizedInput !== `${canonicalHost}:${defaultPort}`) {
        return null;
      }
      return candidate.origin;
    } catch {
      return null;
    }
  }
  return url.origin;
}

export function isHttpsRequest(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (isInternalServerHostname(url.hostname)) {
    const rawXfProto = request.headers.get('x-forwarded-proto');
    if (rawXfProto !== null) {
      return parseSingleProtoHeader(rawXfProto) === 'https';
    }
  }
  return url.protocol === 'https:';
}

export function checkSameOriginPost(request) {
  const expectedOrigin = getEffectiveOrigin(request);
  const origin = request.headers.get('origin');
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (!expectedOrigin || !origin || origin !== expectedOrigin) return false;
  return ['same-origin', null].includes(secFetchSite);
}

export function checkSameOriginGet(request) {
  const secFetchSite = request.headers.get('sec-fetch-site');
  return ['same-origin', 'none', null].includes(secFetchSite);
}

export async function readBoundedJson(request, maxBytes) {
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Content-Type must be application/json',
    };
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body is required',
    };
  }
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request payload exceeds maximum allowed size',
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Unable to read request body',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body must be valid JSON',
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body must be a JSON object',
    };
  }
  return { ok: true, value: parsed };
}

export function applySetCookies(headers, setCookies) {
  if (!Array.isArray(setCookies)) return;
  for (const cookie of setCookies) {
    if (typeof cookie === 'string' && cookie.length > 0) {
      headers.append('Set-Cookie', cookie);
    }
  }
}

export function jsonResponse(body, status = 200, { setCookies = null, extraHeaders = null } = {}) {
  const headers = new Headers(API_SECURITY_HEADERS);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  applySetCookies(headers, setCookies);
  return Response.json(body, { status, headers });
}

export function coboError(status, code, message, { retryable = false, details = null, setCookies = null } = {}) {
  return jsonResponse({ error: { code, message, retryable, details } }, status, { setCookies });
}

export function withAppendedCookies(response, setCookies) {
  if (!Array.isArray(setCookies) || setCookies.length === 0) return response;
  const headers = new Headers(response.headers);
  applySetCookies(headers, setCookies);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function isAnonKeyMisconfigError(status, body) {
  if (status !== 401) return false;
  const msg = body?.error?.message ?? body?.error ?? body?.message;
  return typeof msg === 'string' && /anon|key|proxy/i.test(msg);
}

export function normalizeUpstreamError(status, body, fallbackMessage = 'Upstream request failed') {
  if (
    body &&
    typeof body === 'object' &&
    body.error &&
    typeof body.error === 'object' &&
    typeof body.error.code === 'string' &&
    typeof body.error.message === 'string'
  ) {
    return {
      error: {
        code: body.error.code,
        message: body.error.message,
        retryable: Boolean(body.error.retryable),
        details: body.error.details ?? null,
      },
    };
  }
  return {
    error: {
      code: 'TRANSPORT_ERROR',
      message: fallbackMessage,
      retryable: status >= 500 || status === 429,
      details: null,
    },
  };
}
