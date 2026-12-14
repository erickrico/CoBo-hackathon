import {
  API_SECURITY_HEADERS,
  PHOTO_SECURITY_HEADERS,
  applySetCookies,
  checkSameOriginGet,
  checkSameOriginPost,
  coboError,
  getAnonKey,
  isHttpsRequest,
  jsonResponse,
  normalizeUpstreamError,
  resolveApiUrlOrNull,
  applicationApiUrl,
  withAppendedCookies,
} from './bff-http.mjs';
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  buildSessionCookies,
  clearSessionCookies,
  fetchVerifiedUser,
  isExpiringSoon,
  parseCookies,
  refreshSession,
  withSessionRefresh,
} from './session.mjs';

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const ALLOWED_PHOTO_MIME = new Set(['image/jpeg', 'image/png', 'image/heic']);
const EXT_TO_MIME = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
});
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const RAW_TRAVERSAL_RE = /%2e|%2f|%5c|%25|%00|\\|\/\//i;

export function validatePhotoPath(pathOrSegments, { rawPathname = null } = {}) {
  if (typeof rawPathname === 'string' && RAW_TRAVERSAL_RE.test(rawPathname)) {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
  }

  let segments;
  if (typeof pathOrSegments === 'string') {
    if (!pathOrSegments || RAW_TRAVERSAL_RE.test(pathOrSegments) || pathOrSegments.includes('%') || pathOrSegments.includes('\0')) {
      return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
    }
    if (pathOrSegments.startsWith('/') || pathOrSegments.endsWith('/')) {
      return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
    }
    segments = pathOrSegments.split('/');
  } else if (Array.isArray(pathOrSegments)) {
    segments = pathOrSegments;
  } else {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
  }

  if (segments.length < 3) {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
  }

  for (const seg of segments) {
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || !SEGMENT_RE.test(seg) || RAW_TRAVERSAL_RE.test(seg)) {
      return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
    }
  }

  if (segments[1] !== 'products') {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Invalid photo path' };
  }

  const filename = segments[segments.length - 1];
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx <= 0) {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Photo extension is required' };
  }
  const ext = filename.slice(dotIdx + 1).toLowerCase();
  const expectedMime = EXT_TO_MIME[ext];
  if (!expectedMime) {
    return { ok: false, status: 400, code: 'INVALID_PATH', message: 'Unsupported photo extension' };
  }

  return {
    ok: true,
    segments,
    normalizedPath: segments.join('/'),
    encodedPath: segments.map(encodeURIComponent).join('/'),
    ext,
    expectedMime,
    filename,
  };
}

function getRawPathname(request) {
  try {
    return new URL(request.url).pathname;
  } catch {
    return '';
  }
}

export async function proxyPhotoDownload(request, { path, anonKey, apiUrl, fetcher = fetch, nowMs } = {}) {
  if (!checkSameOriginGet(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }

  const key = getAnonKey(anonKey);
  if (!key) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }

  const resolvedApiUrl = resolveApiUrlOrNull(apiUrl);
  const applicationUrl = applicationApiUrl(resolvedApiUrl);
  if (!resolvedApiUrl || !applicationUrl) {
    return coboError(503, 'UNAVAILABLE', 'Storage service unavailable');
  }

  const rawPathname = getRawPathname(request);
  const pathArg =
    path !== undefined
      ? path
      : rawPathname.replace(/^\/api\/photos\/?/, '').split('/').filter((s) => s.length > 0);
  const validated = validatePhotoPath(pathArg, { rawPathname });
  if (!validated.ok) {
    return coboError(validated.status, validated.code, validated.message);
  }

  return withSessionRefresh(
    request,
    async ({ accessToken, apiUrl: targetApiUrl }) => {
      const verified = await fetchVerifiedUser({ accessToken, apiUrl: targetApiUrl, fetcher });
      if (!verified.ok) {
        if (verified.status === 401) {
          return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
        }
        return coboError(verified.status, verified.code, 'Unable to verify session', {
          retryable: verified.status === 429 || verified.status >= 500,
        });
      }

      if (validated.segments[0].toLowerCase() !== verified.user.id.toLowerCase()) {
        return coboError(403, 'FORBIDDEN', 'Access denied');
      }

      try {
        const upstream = await fetcher(`${applicationUrl}/storage/product-photos/${validated.encodedPath}`, {
          method: 'GET',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        });

        if (upstream.status === 401) {
          return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
        }

        if (upstream.status !== 200) {
          const data = await upstream.json().catch(() => null);
          if (upstream.status === 404) {
            return coboError(404, 'NOT_FOUND', 'Photo not found');
          }
          if (upstream.status === 403) {
            return coboError(403, 'FORBIDDEN', 'Access denied');
          }
          return jsonResponse(
            normalizeUpstreamError(upstream.status, data, 'Unable to fetch photo'),
            upstream.status >= 400 ? upstream.status : 502
          );
        }

        const contentType = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (!contentType || !ALLOWED_PHOTO_MIME.has(contentType)) {
          return coboError(502, 'TRANSPORT_ERROR', 'Invalid upstream photo content type');
        }

        const headers = new Headers(PHOTO_SECURITY_HEADERS);
        headers.set('Content-Type', contentType);
        const contentLength = upstream.headers.get('content-length');
        if (contentLength && /^\d+$/.test(contentLength.trim())) {
          headers.set('Content-Length', contentLength.trim());
        }

        return new Response(upstream.body, {
          status: 200,
          headers,
        });
      } catch {
        return coboError(502, 'TRANSPORT_ERROR', 'Unable to fetch photo', { retryable: true });
      }
    },
    { anonKey: key, apiUrl: resolvedApiUrl, fetcher, nowMs }
  );
}

function refreshErrorToResponse(failed, isHttps) {
  if (failed.clearCookies) {
    return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
      setCookies: clearSessionCookies(isHttps),
    });
  }
  return coboError(failed.status, failed.code, 'Unable to refresh session', {
    retryable: failed.status === 429 || failed.status >= 500,
  });
}

export async function proxyPhotoUpload(request, { anonKey, apiUrl, fetcher = fetch, nowMs = Date.now() } = {}) {
  if (!checkSameOriginPost(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }

  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'multipart/form-data') {
    return coboError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be multipart/form-data');
  }

  const key = getAnonKey(anonKey);
  if (!key) {
    return coboError(503, 'UNAVAILABLE', 'Authentication service unavailable');
  }

  const resolvedApiUrl = resolveApiUrlOrNull(apiUrl);
  const applicationUrl = applicationApiUrl(resolvedApiUrl);
  if (!resolvedApiUrl || !applicationUrl) {
    return coboError(503, 'UNAVAILABLE', 'Storage service unavailable');
  }

  const declaredLength = request.headers.get('content-length');
  if (declaredLength && /^\d+$/.test(declaredLength.trim())) {
    if (Number(declaredLength.trim()) > MAX_PHOTO_BYTES + 512 * 1024) {
      return coboError(413, 'PAYLOAD_TOO_LARGE', 'Photo upload exceeds maximum allowed size');
    }
  }

  const isHttps = isHttpsRequest(request);
  const cookies = parseCookies(request);
  let accessToken = cookies[ACCESS_COOKIE] || null;
  let refreshToken = cookies[REFRESH_COOKIE] || null;
  if (!accessToken && !refreshToken) {
    return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
  }

  let rotatedCookies = null;
  let hasRefreshed = false;

  if (refreshToken && (!accessToken || isExpiringSoon(accessToken, { nowMs }))) {
    const refreshed = await refreshSession({ refreshToken, anonKey: key, apiUrl: resolvedApiUrl, fetcher });
    hasRefreshed = true;
    if (!refreshed.ok) {
      return refreshErrorToResponse(refreshed, isHttps);
    }
    accessToken = refreshed.accessToken;
    refreshToken = refreshed.refreshToken;
    rotatedCookies = buildSessionCookies(
      { accessToken, refreshToken, expiresIn: refreshed.expiresIn },
      isHttps
    );
  }

  let verified = await fetchVerifiedUser({ accessToken, apiUrl: resolvedApiUrl, fetcher });
  if (!verified.ok && verified.status === 401) {
    if (!hasRefreshed && refreshToken) {
      const refreshed = await refreshSession({ refreshToken, anonKey: key, apiUrl: resolvedApiUrl, fetcher });
      hasRefreshed = true;
      if (!refreshed.ok) {
        return refreshErrorToResponse(refreshed, isHttps);
      }
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      rotatedCookies = buildSessionCookies(
        { accessToken, refreshToken, expiresIn: refreshed.expiresIn },
        isHttps
      );
      verified = await fetchVerifiedUser({ accessToken, apiUrl: resolvedApiUrl, fetcher });
    }
    if (!verified.ok && verified.status === 401) {
      return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
        setCookies: clearSessionCookies(isHttps),
      });
    }
  }
  if (!verified.ok) {
    return withAppendedCookies(
      coboError(verified.status, verified.code, 'Unable to verify session', {
        retryable: verified.status === 429 || verified.status >= 500,
      }),
      rotatedCookies
    );
  }

  let formData;
  try {
    formData = await request.formData();
  } catch {
    return withAppendedCookies(
      coboError(400, 'INVALID_REQUEST', 'Malformed multipart form data'),
      rotatedCookies
    );
  }

  const rawPath = formData.get('path');
  if (typeof rawPath !== 'string') {
    return withAppendedCookies(
      coboError(400, 'INVALID_PATH', 'Photo path is required'),
      rotatedCookies
    );
  }
  const validated = validatePhotoPath(rawPath);
  if (!validated.ok) {
    return withAppendedCookies(
      coboError(validated.status, validated.code, validated.message),
      rotatedCookies
    );
  }

  if (validated.segments[0].toLowerCase() !== verified.user.id.toLowerCase()) {
    return withAppendedCookies(
      coboError(403, 'FORBIDDEN', 'Access denied'),
      rotatedCookies
    );
  }

  const file = formData.get('file');
  if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
    return withAppendedCookies(
      coboError(400, 'INVALID_REQUEST', 'Photo file is required'),
      rotatedCookies
    );
  }

  const fileMime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_PHOTO_MIME.has(fileMime) || fileMime !== validated.expectedMime) {
    return withAppendedCookies(
      coboError(400, 'INVALID_PHOTO_TYPE', 'File content type must match photo extension'),
      rotatedCookies
    );
  }

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return withAppendedCookies(
      coboError(400, 'INVALID_REQUEST', 'Unable to read photo file'),
      rotatedCookies
    );
  }

  if (bytes.byteLength < 1) {
    return withAppendedCookies(
      coboError(400, 'INVALID_REQUEST', 'Photo file cannot be empty'),
      rotatedCookies
    );
  }
  if (bytes.byteLength > MAX_PHOTO_BYTES) {
    return withAppendedCookies(
      coboError(413, 'PAYLOAD_TOO_LARGE', 'Photo file exceeds 5 MiB limit'),
      rotatedCookies
    );
  }

  const sendUpload = async (token) => {
    const outgoing = new FormData();
    outgoing.append('file', new Blob([bytes], { type: fileMime }), validated.filename);
    return fetcher(`${applicationUrl}/storage/product-photos/${validated.encodedPath}`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: outgoing,
    });
  };

  try {
    let upstream = await sendUpload(accessToken);
    if (upstream.status === 401) {
      if (!hasRefreshed && refreshToken) {
        const refreshed = await refreshSession({ refreshToken, anonKey: key, apiUrl: resolvedApiUrl, fetcher });
        hasRefreshed = true;
        if (!refreshed.ok) {
          return refreshErrorToResponse(refreshed, isHttps);
        }
        accessToken = refreshed.accessToken;
        refreshToken = refreshed.refreshToken;
        rotatedCookies = buildSessionCookies(
          { accessToken, refreshToken, expiresIn: refreshed.expiresIn },
          isHttps
        );
        upstream = await sendUpload(accessToken);
      }
      if (upstream.status === 401) {
        return coboError(401, 'UNAUTHENTICATED', 'Authentication required', {
          setCookies: clearSessionCookies(isHttps),
        });
      }
    }

    const data = await upstream.json().catch(() => null);
    if (upstream.status === 200 || upstream.status === 201) {
      const headers = new Headers(API_SECURITY_HEADERS);
      applySetCookies(headers, rotatedCookies);
      return Response.json(data ?? { ok: true, path: validated.normalizedPath }, {
        status: upstream.status,
        headers,
      });
    }

    return withAppendedCookies(
      jsonResponse(
        normalizeUpstreamError(upstream.status, data, 'Photo upload failed'),
        upstream.status >= 400 ? upstream.status : 502
      ),
      rotatedCookies
    );
  } catch {
    return withAppendedCookies(
      coboError(502, 'TRANSPORT_ERROR', 'Photo upload failed', { retryable: true }),
      rotatedCookies
    );
  }
}
