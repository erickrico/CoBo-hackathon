'use strict';

/**
 * Normalized Pey errors and retry classification.
 *
 * retry:
 *  - 'safe'            the request had no side effect (or is a read); retrying is fine.
 *  - 'unknown_outcome' a write (POST) may or may not have been applied by Pey.
 *                      Never auto-retry blindly; see docs/pey/README.md "Unknown outcomes".
 *  - 'no'              retrying the same input will fail the same way.
 */

class PeyError extends Error {
  /**
   * @param {object} p
   * @param {string} p.message
   * @param {string} p.category
   * @param {'safe'|'unknown_outcome'|'no'} p.retry
   * @param {string} p.operation
   * @param {number|null} [p.httpStatus]
   * @param {string|null} [p.peyType]
   * @param {string|null} [p.requestId]
   * @param {unknown} [p.cause]
   */
  constructor(p) {
    super(p.message);
    this.name = 'PeyError';
    this.category = p.category;
    this.retry = p.retry;
    this.operation = p.operation;
    this.httpStatus = p.httpStatus == null ? null : p.httpStatus;
    this.peyType = p.peyType == null ? null : p.peyType;
    this.requestId = p.requestId == null ? null : p.requestId;
    if (p.cause !== undefined) this.cause = p.cause;
  }

  toJSON() {
    return {
      name: this.name,
      message: this.message,
      category: this.category,
      retry: this.retry,
      operation: this.operation,
      httpStatus: this.httpStatus,
      peyType: this.peyType,
      requestId: this.requestId,
    };
  }
}

class PeyWebhookError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PeyWebhookError';
    this.code = code;
  }
}

/** Operations that create state at Pey. Everything else is a read. */
const WRITE_OPERATIONS = new Set(['registerBankAccount', 'createQr']);

function isWrite(operation) {
  return WRITE_OPERATIONS.has(operation);
}

/** Pey error `type` values that describe a bad request; never retry. */
const VALIDATION_TYPES = new Set([
  'INVALID_REQUEST',
  'INCOMPLETE_PARAMETERS',
  'INVALID_PARAMETER',
  'INVALID_PARAMETERS',
  'INVALID_CLABE',
  'INVALID_AMOUNT',
]);

/** Pey error `type` values that describe account/key configuration state. */
const STATE_TYPES = new Set(['INVALID_STATE', 'PEY_CONSISTENCY_ERROR']);

/**
 * Classify an HTTP response that is not 2xx.
 * @param {string} operation
 * @param {number} status
 * @param {{message?: string, type?: string, requestId?: string|null}|null} body
 * @returns {PeyError}
 */
function errorFromHttp(operation, status, body) {
  const peyType = body && typeof body.type === 'string' ? body.type : null;
  const requestId = body && typeof body.requestId === 'string' ? body.requestId : null;
  const providerMessage = body && typeof body.message === 'string' ? body.message : '';
  const write = isWrite(operation);
  const base = { operation, httpStatus: status, peyType, requestId };
  const msg = (what) => `Pey ${operation} failed: ${what}${providerMessage ? ` (${providerMessage})` : ''}`;

  if (status === 401 || status === 403) {
    return new PeyError({ ...base, message: msg(`HTTP ${status} auth rejected`), category: 'auth', retry: 'no' });
  }
  if (status === 404) {
    return new PeyError({ ...base, message: msg('not found or not owned by this API key'), category: 'not_found', retry: 'no' });
  }
  if (status === 429) {
    // 429 semantics are undocumented by Pey: nothing guarantees a rate-limited write had no
    // side effect, so POST 429 is unknown_outcome. Reads are safe to retry with backoff.
    return new PeyError({
      ...base,
      message: msg('rate limited'),
      category: 'rate_limited',
      retry: write ? 'unknown_outcome' : 'safe',
    });
  }
  if (status >= 400 && status < 500) {
    if (peyType && STATE_TYPES.has(peyType)) {
      return new PeyError({ ...base, message: msg('API key / account state does not allow this'), category: 'state', retry: 'no' });
    }
    // Known validation types (VALIDATION_TYPES) and any other 4xx: the same input fails again.
    return new PeyError({ ...base, message: msg(`HTTP ${status}`), category: 'validation', retry: 'no' });
  }
  if (status === 503) {
    return new PeyError({
      ...base,
      message: msg('provider unavailable'),
      category: 'provider_unavailable',
      // Documented as "under maintenance", but nothing guarantees the write was not applied.
      retry: write ? 'unknown_outcome' : 'safe',
    });
  }
  return new PeyError({
    ...base,
    message: msg(`HTTP ${status}`),
    category: 'provider_error',
    retry: write ? 'unknown_outcome' : 'safe',
  });
}

/**
 * Classify a transport failure (no HTTP response, or response never fully read).
 * @param {string} operation
 * @param {unknown} cause
 * @param {boolean} timedOut
 */
function errorFromTransport(operation, cause, timedOut) {
  return new PeyError({
    operation,
    message: `Pey ${operation} ${timedOut ? 'timed out' : 'network failure'}`,
    category: timedOut ? 'timeout' : 'network',
    retry: isWrite(operation) ? 'unknown_outcome' : 'safe',
    cause,
  });
}

/**
 * A 2xx response whose body does not match the documented schema.
 * For writes the resource may exist at Pey, so the outcome is unknown.
 * @param {string} operation
 * @param {string} detail
 */
function malformedResponse(operation, detail) {
  return new PeyError({
    operation,
    message: `Pey ${operation} returned a malformed response: ${detail}`,
    category: 'malformed_response',
    retry: isWrite(operation) ? 'unknown_outcome' : 'safe',
  });
}

/** Input rejected locally before any network call. */
function invalidInput(operation, detail) {
  return new PeyError({
    operation,
    message: `Invalid input for Pey ${operation}: ${detail}`,
    category: 'invalid_input',
    retry: 'no',
  });
}

module.exports = {
  PeyError,
  PeyWebhookError,
  errorFromHttp,
  errorFromTransport,
  malformedResponse,
  invalidInput,
  isWrite,
};
