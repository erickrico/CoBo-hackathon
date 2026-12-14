'use strict';

/**
 * CoBo Pey provider adapter (backend only). See docs/pey/README.md and ./index.d.ts.
 * Covered: bank-account registration/status, CoDi QR creation, QR & bank-account transaction
 * listing, Standard Webhooks verification, normalized errors with retry classification,
 * reconciliation. Deliberately NOT covered (no public Pey support): QR cancellation,
 * idempotency keys, sandbox, phone OTP.
 */

const { createPeyClient, DEFAULT_TIMEOUT_MS } = require('./client');
const { createDemoPeyClient } = require('./demo');
const { PeyError, PeyWebhookError } = require('./errors');
const { verifyWebhook, signWebhook, normalizeEvent, DEFAULT_TOLERANCE_SECONDS } = require('./webhooks');
const { confirmQrPayment, collectPages, webhookRecipientEvidence } = require('./reconcile');
const { centsToMxn, mxnToCents } = require('./money');
const { isValidClabe, maskClabe, coarseBankStatus, MIN_QR_EXPIRATION_SECONDS, MAX_QR_EXPIRATION_SECONDS } = require('./schemas');

module.exports = {
  createPeyClient,
  createDemoPeyClient,
  PeyError,
  PeyWebhookError,
  verifyWebhook,
  signWebhook,
  normalizeEvent,
  confirmQrPayment,
  collectPages,
  webhookRecipientEvidence,
  centsToMxn,
  mxnToCents,
  isValidClabe,
  maskClabe,
  coarseBankStatus,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOLERANCE_SECONDS,
  MIN_QR_EXPIRATION_SECONDS,
  MAX_QR_EXPIRATION_SECONDS,
  PEY_OPENAPI_VERSION: '2026-10-20',
};
