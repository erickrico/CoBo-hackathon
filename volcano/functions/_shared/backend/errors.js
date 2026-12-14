'use strict';

/** An error that maps 1:1 to a CoBo error envelope (contracts/cobo-api.md §1). */
class AppError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code contract error code
   * @param {string} message human readable (es-MX)
   * @param {{ retryable?: boolean, details?: unknown }} [opts]
   */
  constructor(status, code, message, opts = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.retryable = Boolean(opts.retryable);
    this.details = opts.details === undefined ? null : opts.details;
  }
}

const err = {
  validation: (fields) =>
    new AppError(400, 'VALIDATION_FAILED', 'Revisa los datos marcados.', { details: { fields } }),
  unauthenticated: () => new AppError(401, 'UNAUTHENTICATED', 'Inicia sesión para continuar.'),
  notFound: (what = 'resource') => new AppError(404, 'NOT_FOUND', 'No encontramos lo que buscas.', { details: { resource: what } }),
  categoryOrderStale: () => new AppError(409, 'CATEGORY_ORDER_STALE', 'Tus categorías cambiaron. Actualiza la lista e inténtalo de nuevo.'),
  profileRequired: () => new AppError(409, 'PROFILE_REQUIRED', 'Primero completa los datos de tu cuenta.'),
  paymentsDisabled: (activationState) =>
    new AppError(409, 'PAYMENTS_DISABLED', 'Podrás cobrar cuando tu cuenta esté activa.', { details: { activationState } }),
  bankAccountLocked: (reason, extra = {}) =>
    new AppError(409, 'BANK_ACCOUNT_LOCKED', 'Tu cuenta receptora ya está registrada o en revisión.', { details: { reason, ...extra } }),
  idempotencyConflict: () =>
    new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Esta operación ya se envió con otros datos.'),
  inProgress: (retryAfterMs = 1500) =>
    new AppError(409, 'OPERATION_IN_PROGRESS', 'Seguimos procesando tu solicitud.', { retryable: true, details: { retryAfterMs } }),
  tipsDisabled: () =>
    new AppError(409, 'TIPS_DISABLED', 'Activa las propinas en Ajustes para agregarlas al cobro.'),
  productUnavailable: (productIds) =>
    new AppError(409, 'PRODUCT_UNAVAILABLE', 'Algunos productos ya no están disponibles.', { details: { productIds } }),
  providerRejected: (providerCode, message) =>
    new AppError(502, 'PROVIDER_REJECTED', message || 'El banco rechazó la solicitud.', { details: { providerCode } }),
  providerUnavailable: () =>
    new AppError(503, 'PROVIDER_UNAVAILABLE', 'El servicio de pagos no responde. Intenta de nuevo.', { retryable: true }),
  storageUnavailable: () =>
    new AppError(503, 'STORAGE_UNAVAILABLE', 'No pudimos revisar la foto. Intenta de nuevo.', { retryable: true }),
  saleNotCancellable: (reason, status) =>
    new AppError(409, 'SALE_NOT_CANCELLABLE', 'Este cobro ya no se puede cancelar.', { details: { reason, status } }),
  internal: (retryable = false) => new AppError(500, 'INTERNAL', 'Algo salió mal. Intenta de nuevo.', { retryable }),
};

/** Database error wrapper: keeps the driver message for logs, never for clients. */
class DbError extends Error {
  constructor(error, op) {
    super(`${op}: ${error && error.message ? error.message : String(error)}`);
    this.name = 'DbError';
    this.cause = error;
    this.code = error && error.code ? error.code : null;
  }
}

/** Postgres unique violation, as surfaced by the Volcano query API or pg. */
function isUniqueViolation(error) {
  if (!error) return false;
  const e = error instanceof DbError ? error.cause || error : error;
  if (e && e.code === '23505') return true;
  const msg = String((e && e.message) || error.message || '');
  return /23505|duplicate key|unique constraint|violates unique/i.test(msg);
}

module.exports = { AppError, DbError, err, isUniqueViolation };
