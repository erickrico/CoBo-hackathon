'use strict';

const cutover = require('./cutover');
const { AppError, err } = require('./errors');

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function respond(statusCode, body) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

const ok = (body) => respond(200, body);

function errorResponse(e) {
  return respond(e.status, {
    error: { code: e.code, message: e.message, retryable: e.retryable, details: e.details },
  });
}

/**
 * Splits an RPC event into the caller's input and the platform-verified auth.
 * Volcano strips caller-supplied `__volcano_auth`/`__volcano_http` and only
 * injects `__volcano_auth` for a valid user token on an object payload.
 */
function parseRpcEvent(event) {
  const raw = event && typeof event === 'object' && !Array.isArray(event) ? event : {};
  if (raw.__volcano_http === true) return { input: null, auth: null, http: true };
  const { __volcano_auth: a, ...input } = raw;
  const auth =
    a && typeof a === 'object' && typeof a.user_id === 'string' && a.user_id
      ? { userId: a.user_id.toLowerCase(), email: typeof a.email === 'string' ? a.email : null, role: a.role || null }
      : null;
  if (auth) {
    // The caller's own access token, forwarded by Volcano. Used only to read the
    // caller's account (GET /auth/user). Non-enumerable so it never ends up in
    // a log line or a serialized object by accident.
    Object.defineProperty(auth, 'accessToken', {
      value: typeof a.access_token === 'string' && a.access_token ? a.access_token : null,
      enumerable: false,
    });
  }
  return { input, auth, http: false };
}

function log(level, msg, fields) {
  // Structured, secret-free logs (read with `volcano functions logs <name>`).
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

/**
 * Wraps an authenticated RPC handler: verifies the caller, builds deps, maps errors.
 * @param {string} name function name for logs
 * @param {(ctx: {input: any, auth: {userId: string, email: string|null}, deps: any}) => Promise<object>} fn
 * @param {{ getDeps: () => any }} opts
 */
function userHandler(name, fn, { getDeps }) {
  return async (event) => {
    const { input, auth, http } = parseRpcEvent(event);
    if (http || !auth) return errorResponse(err.unauthenticated());
    try {
      if (cutover.mode() !== 'local') return cutover.merchant(name, input, auth);
      const deps = getDeps();
      const body = await fn({ input, auth, deps });
      return ok(body);
    } catch (e) {
      if (e instanceof AppError) {
        if (e.status >= 500) log('error', `${name} failed`, { code: e.code, user: auth.userId });
        return errorResponse(e);
      }
      log('error', `${name} crashed`, { error: e && e.message, user: auth.userId });
      return errorResponse(err.internal(false));
    }
  };
}

module.exports = { ok, respond, errorResponse, parseRpcEvent, userHandler, log };
