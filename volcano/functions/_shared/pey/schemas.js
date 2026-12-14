'use strict';

/**
 * Input validation and output normalization for the Pey public API
 * (OpenAPI "CoDi API" version 2026-10-20, https://docs.pey.mx/openapi.json).
 * Hand-written to avoid runtime dependencies in Volcano functions.
 */

const { invalidInput, malformedResponse } = require('./errors');
const { centsToMxn, mxnToCents, isValidCents } = require('./money');

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const CLABE_RE = /^[0-9]{18}$/;
const NUM_REF_RE = /^[0-9]{1,7}$/;
const CODI_STATUSES = ['PENDING', 'PROCESSING', 'ACTIVE', 'ERROR'];
const ENTITIES = ['PERSON', 'BUSINESS'];
const TX_STATUSES = ['PENDING', 'PAID'];

/** Documented minimum non-zero QR expiration. */
const MIN_QR_EXPIRATION_SECONDS = 360;
/** CoBo policy ceiling (not a Pey limit): a cashier QR should not stay payable for days. */
const MAX_QR_EXPIRATION_SECONDS = 24 * 60 * 60;

/** Banxico CLABE check digit: weights 3,7,1 repeating over first 17 digits. */
function isValidClabe(clabe) {
  if (typeof clabe !== 'string' || !CLABE_RE.test(clabe)) return false;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += ((clabe.charCodeAt(i) - 48) * w[i % 3]) % 10;
  return (10 - (sum % 10)) % 10 === clabe.charCodeAt(17) - 48;
}

function maskClabe(clabe) {
  return typeof clabe === 'string' && clabe.length >= 4 ? `…${clabe.slice(-4)}` : null;
}

function isUlid(v) {
  return typeof v === 'string' && ULID_RE.test(v);
}

function nonEmptyString(v, max) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

/** Coarse status for UI; the raw `codiStatus` must also be kept (PENDING != PROCESSING). */
function coarseBankStatus(codiStatus) {
  if (codiStatus === 'ACTIVE') return 'active';
  if (codiStatus === 'ERROR') return 'error';
  return 'pending'; // PENDING or PROCESSING
}

// ---------------------------------------------------------------- inputs

/**
 * @param {any} input
 * @returns {{alias: string, name: string, clabe: string, entity: 'PERSON'|'BUSINESS'}}
 */
function buildRegisterBankAccountBody(input) {
  const op = 'registerBankAccount';
  if (!input || typeof input !== 'object') throw invalidInput(op, 'input object required');
  const { alias, name, clabe, entity } = input;
  if (!nonEmptyString(alias, 255)) throw invalidInput(op, 'alias (business name) must be 1-255 chars');
  if (!nonEmptyString(name, 255)) throw invalidInput(op, 'name (legal account holder) must be 1-255 chars');
  if (typeof clabe !== 'string' || !CLABE_RE.test(clabe)) throw invalidInput(op, 'clabe must be exactly 18 digits');
  if (!isValidClabe(clabe)) throw invalidInput(op, 'clabe check digit is invalid');
  if (!ENTITIES.includes(entity)) throw invalidInput(op, 'entity must be PERSON or BUSINESS');
  return { alias: alias.trim(), name: name.trim(), clabe, entity };
}

/**
 * @param {any} input
 */
function buildCreateQrBody(input) {
  const op = 'createQr';
  if (!input || typeof input !== 'object') throw invalidInput(op, 'input object required');
  const { bankAccountId, amountCents, concept, expirationSeconds, numRef, metadata } = input;

  // Mandatory: when omitted Pey routes to the API key's default CoDi account, i.e. NOT the merchant.
  if (bankAccountId === undefined || bankAccountId === null || bankAccountId === '') {
    throw invalidInput(op, 'bankAccountId is mandatory (omitting it routes money to the API key default account)');
  }
  if (!isUlid(bankAccountId)) throw invalidInput(op, 'bankAccountId must be a Pey ULID');

  if (!isValidCents(amountCents)) throw invalidInput(op, 'amountCents must be a safe non-negative integer');
  if (amountCents < 1) throw invalidInput(op, 'amountCents must be >= 1 (amount 0 = payer-chosen amount, not allowed)');

  if (!nonEmptyString(concept, 1000)) throw invalidInput(op, 'concept must be a non-empty string');

  if (!Number.isSafeInteger(expirationSeconds)) {
    throw invalidInput(op, 'expirationSeconds is mandatory (no cancel endpoint exists; a non-expiring QR stays payable)');
  }
  if (expirationSeconds < MIN_QR_EXPIRATION_SECONDS || expirationSeconds > MAX_QR_EXPIRATION_SECONDS) {
    throw invalidInput(op, `expirationSeconds must be between ${MIN_QR_EXPIRATION_SECONDS} and ${MAX_QR_EXPIRATION_SECONDS}`);
  }

  /** @type {Record<string, unknown>} */
  const body = {
    amount: centsToMxn(amountCents),
    concept: concept.trim(),
    expiration: expirationSeconds,
    bankAccountId,
    generateImage: false,
  };

  if (numRef !== undefined && numRef !== null) {
    if (typeof numRef !== 'string' || !NUM_REF_RE.test(numRef)) throw invalidInput(op, 'numRef must be 1-7 digits');
    body.numRef = numRef;
  }

  if (metadata !== undefined && metadata !== null) {
    if (typeof metadata !== 'object' || Array.isArray(metadata)) throw invalidInput(op, 'metadata must be a flat object');
    const keys = Object.keys(metadata);
    if (keys.length > 50) throw invalidInput(op, 'metadata allows at most 50 keys');
    for (const k of keys) {
      const v = metadata[k];
      if (k.length > 40) throw invalidInput(op, `metadata key too long: ${k.slice(0, 40)}…`);
      const scalar = v === null || ['string', 'number', 'boolean'].includes(typeof v);
      if (!scalar) throw invalidInput(op, `metadata.${k} must be a scalar`);
      if (typeof v === 'string' && v.length > 500) throw invalidInput(op, `metadata.${k} exceeds 500 chars`);
    }
    body.metadata = { ...metadata };
  }
  return body;
}

// ---------------------------------------------------------------- outputs

function obj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function optInt(v) {
  return Number.isSafeInteger(v) ? v : null;
}

function optCents(op, field, v) {
  if (v === undefined || v === null) return null;
  const c = mxnToCents(v);
  if (c === null) throw malformedResponse(op, `${field} is not a whole-centavo MXN amount`);
  return c;
}

function normalizeRegisterResponse(body) {
  const op = 'registerBankAccount';
  if (!obj(body)) throw malformedResponse(op, 'body is not an object');
  if (typeof body.id !== 'string' || body.id.length === 0) throw malformedResponse(op, 'missing id');
  if (!CODI_STATUSES.includes(body.codiStatus)) throw malformedResponse(op, 'unknown codiStatus');
  return {
    bankAccountId: body.id,
    codiStatus: body.codiStatus,
    status: coarseBankStatus(body.codiStatus),
    canReceivePayments: body.codiStatus === 'ACTIVE',
  };
}

function normalizeBankAccount(body) {
  const op = 'getBankAccount';
  if (!obj(body)) throw malformedResponse(op, 'body is not an object');
  if (typeof body.id !== 'string' || body.id.length === 0) throw malformedResponse(op, 'missing id');
  if (!CODI_STATUSES.includes(body.codiStatus)) throw malformedResponse(op, 'unknown codiStatus');
  return {
    bankAccountId: body.id,
    alias: typeof body.alias === 'string' ? body.alias : null,
    name: typeof body.name === 'string' ? body.name : null,
    clabeLast4: maskClabe(body.clabe),
    entity: ENTITIES.includes(body.entity) ? body.entity : null,
    codiStatus: body.codiStatus,
    status: coarseBankStatus(body.codiStatus),
    canReceivePayments: body.codiStatus === 'ACTIVE',
    errorMessage: body.codiStatus === 'ERROR' && typeof body.errorMessage === 'string' ? body.errorMessage : null,
    dateCreated: optInt(body.dateCreated),
  };
}

/**
 * @param {any} body
 * @param {{bankAccountId: string, amountCents: number, expirationSeconds: number}} sent
 * @param {number} nowSeconds
 */
function normalizeCreateQrResponse(body, sent, nowSeconds) {
  const op = 'createQr';
  if (!obj(body)) throw malformedResponse(op, 'body is not an object');
  if (typeof body.id !== 'string' || body.id.length === 0) throw malformedResponse(op, 'missing id (IDC)');
  if (typeof body.qrString !== 'string' || body.qrString.length === 0) throw malformedResponse(op, 'missing qrString');
  return {
    qrId: body.id, // Banxico IDC. NOT a transaction id.
    qrString: body.qrString,
    bankAccountId: sent.bankAccountId,
    amountCents: sent.amountCents,
    expiresAt: nowSeconds + sent.expirationSeconds, // local estimate; Pey does not return an expiry timestamp
  };
}

function normalizeTransaction(op, t) {
  if (!obj(t)) throw malformedResponse(op, 'transaction is not an object');
  if (typeof t.id !== 'string' || t.id.length === 0) throw malformedResponse(op, 'transaction missing id');
  if (!TX_STATUSES.includes(t.status)) throw malformedResponse(op, `transaction ${t.id} has unknown status`);
  const amountCents = mxnToCents(t.amount);
  if (amountCents === null) throw malformedResponse(op, `transaction ${t.id} amount is not whole centavos`);
  const b = obj(t.amountBreakdown) ? t.amountBreakdown : {};
  return {
    transactionId: t.id,
    status: t.status,
    amountCents,
    baseAmountCents: optCents(op, 'amountBreakdown.base', b.base),
    tipCents: optCents(op, 'amountBreakdown.tip', b.tip),
    feeCents: optCents(op, 'amountBreakdown.fee', b.fee),
    currency: typeof t.currency === 'string' ? t.currency : null,
    paymentMethod: typeof t.paymentMethod === 'string' ? t.paymentMethod : null,
    payableType: typeof t.payableType === 'string' ? t.payableType : null,
    payableId: typeof t.payableId === 'string' ? t.payableId : null,
    dateCreated: optInt(t.dateCreated),
    datePaid: optInt(t.datePaid),
  };
}

function normalizeTransactionPage(op, body) {
  if (!obj(body)) throw malformedResponse(op, 'body is not an object');
  if (!Array.isArray(body.items)) throw malformedResponse(op, 'items is not an array');
  if (body.nextToken !== undefined && body.nextToken !== null && typeof body.nextToken !== 'string') {
    throw malformedResponse(op, 'nextToken is not a string');
  }
  return {
    items: body.items.map((t) => normalizeTransaction(op, t)),
    nextToken: typeof body.nextToken === 'string' && body.nextToken.length > 0 ? body.nextToken : null,
  };
}

module.exports = {
  isValidClabe,
  isUlid,
  maskClabe,
  coarseBankStatus,
  buildRegisterBankAccountBody,
  buildCreateQrBody,
  normalizeRegisterResponse,
  normalizeBankAccount,
  normalizeCreateQrResponse,
  normalizeTransaction,
  normalizeTransactionPage,
  MIN_QR_EXPIRATION_SECONDS,
  MAX_QR_EXPIRATION_SECONDS,
  CODI_STATUSES,
};
