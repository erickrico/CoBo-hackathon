import {
  checkSameOriginPost,
  coboError,
  getAnonKey,
  isPlainObject,
  jsonResponse,
  normalizeUpstreamError,
  readBoundedJson,
  resolveApiUrlOrNull,
  applicationApiUrl,
} from './bff-http.mjs';
import { withSessionRefresh } from './session.mjs';

export const RPC_ALLOWLIST = new Set([
  'merchant-me',
  'merchant-profile-upsert',
  'bank-account-submit',
  'products-list',
  'products-upsert',
  'products-archive',
  'products-import',
  'product-photo-prepare',
  'product-photo-attach',
  'product-photo-remove',
  'sales-create',
  'sales-get',
  'sales-list',
  'sales-report',
  'demo-controls',
  'sheets-connect',
  'sheets-sync',
  'sheets-disconnect',
  'account-delete',
  'categories-list',
  'categories-upsert',
  'categories-archive',
  'merchant-settings-update',
]);

const MAX_RPC_BYTES = 512 * 1024;

function sanitizePayload(rawPayload) {
  const clean = {};
  for (const [k, v] of Object.entries(rawPayload)) {
    if (k === '__volcano_auth' || k === '__volcano_http') continue;
    clean[k] = v;
  }
  return clean;
}

export async function proxyRpc(request, { functionName, anonKey, apiUrl, fetcher = fetch, nowMs } = {}) {
  if (!checkSameOriginPost(request)) {
    return coboError(403, 'FORBIDDEN', 'Cross-origin request rejected');
  }
  if (typeof functionName !== 'string' || !RPC_ALLOWLIST.has(functionName)) {
    return coboError(404, 'NOT_FOUND', 'Unknown RPC function');
  }
  const key = getAnonKey(anonKey);
  const resolvedApiUrl = resolveApiUrlOrNull(apiUrl);
  const applicationUrl = applicationApiUrl(resolvedApiUrl);
  if (!key || !resolvedApiUrl || !applicationUrl) {
    return coboError(503, 'UNAVAILABLE', 'Service unavailable');
  }

  const parsed = await readBoundedJson(request, MAX_RPC_BYTES);
  if (!parsed.ok) {
    return coboError(parsed.status, parsed.code, parsed.message);
  }

  const body = parsed.value;
  const keys = Object.keys(body);
  let rawPayload;
  if (keys.length === 0) {
    rawPayload = {};
  } else if (keys.length === 1 && keys[0] === 'payload') {
    if (!isPlainObject(body.payload)) {
      return coboError(400, 'INVALID_REQUEST', 'payload must be a plain JSON object');
    }
    rawPayload = body.payload;
  } else {
    return coboError(400, 'INVALID_REQUEST', 'Request body must be {} or { payload: object }');
  }

  const cleanPayload = sanitizePayload(rawPayload);

  return withSessionRefresh(
    request,
    async ({ accessToken }) => {
      try {
        const response = await fetcher(`${applicationUrl}/functions/${functionName}/invoke`, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ payload: cleanPayload }),
        });

        if (response.status === 401) {
          return coboError(401, 'UNAUTHENTICATED', 'Authentication required');
        }

        const data = await response.json().catch(() => null);
        if (response.status === 200) {
          if (data === null) {
            return coboError(502, 'TRANSPORT_ERROR', 'Invalid upstream response', { retryable: true });
          }
          return jsonResponse(data, 200);
        }

        return jsonResponse(
          normalizeUpstreamError(response.status, data, 'Upstream function request failed'),
          response.status
        );
      } catch {
        return coboError(502, 'TRANSPORT_ERROR', 'Upstream function request failed', { retryable: true });
      }
    },
    { anonKey: key, apiUrl: resolvedApiUrl, fetcher, nowMs }
  );
}
