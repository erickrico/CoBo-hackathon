'use strict';

/**
 * Typed Pey HTTP client. Backend only: requires the secret API key.
 * No automatic retries: callers decide based on PeyError.retry.
 */

const { PeyError, errorFromHttp, errorFromTransport, malformedResponse, invalidInput } = require('./errors');
const S = require('./schemas');

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * @param {object} config
 * @param {string} config.apiKey      Pey secret key (Bearer). Never log or return it.
 * @param {string} config.baseUrl     Required and explicit, e.g. https://api.pey.mx
 * @param {number} [config.timeoutMs]
 * @param {typeof fetch} [config.fetch]
 * @param {() => number} [config.nowSeconds]
 */
function createPeyClient(config) {
  if (!config || typeof config.apiKey !== 'string' || config.apiKey.length === 0) {
    throw invalidInput('createPeyClient', 'apiKey is required');
  }
  if (typeof config.baseUrl !== 'string' || !/^https:\/\/[^/]+/.test(config.baseUrl)) {
    throw invalidInput('createPeyClient', 'baseUrl is required and must be https');
  }
  const apiKey = config.apiKey;
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;
  const doFetch = config.fetch || globalThis.fetch;
  const nowSeconds = config.nowSeconds || (() => Math.floor(Date.now() / 1000));
  if (typeof doFetch !== 'function') throw invalidInput('createPeyClient', 'fetch is unavailable');

  /**
   * @param {string} operation
   * @param {'GET'|'POST'} method
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<any>}
   */
  async function request(operation, method, path, body) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    let res;
    let text;
    try {
      res = await doFetch(baseUrl + path, {
        method,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      text = await res.text();
    } catch (cause) {
      throw errorFromTransport(operation, cause, timedOut);
    } finally {
      clearTimeout(timer);
    }

    let parsed = null;
    let parseFailed = false;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parseFailed = true;
      }
    }

    if (res.status < 200 || res.status >= 300) {
      const errBody = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
      throw errorFromHttp(operation, res.status, errBody);
    }
    if (parseFailed || parsed === null) throw malformedResponse(operation, 'body is not JSON');
    return parsed;
  }

  function pathId(operation, field, id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128 || /[\/?#\s]/.test(id)) {
      throw invalidInput(operation, `${field} must be a non-empty identifier`);
    }
    return encodeURIComponent(id);
  }

  function tokenQuery(operation, opts) {
    const t = opts && opts.nextToken;
    if (t === undefined || t === null) return '';
    if (typeof t !== 'string' || t.length === 0) throw invalidInput(operation, 'nextToken must be a non-empty string');
    return `?nextToken=${encodeURIComponent(t)}`;
  }

  return {
    demo: false,

    /** POST /bank-account. Outcome of timeouts/5xx is unknown; there is no list endpoint to check. */
    async registerBankAccount(input) {
      const body = S.buildRegisterBankAccountBody(input);
      const res = await request('registerBankAccount', 'POST', '/bank-account', body);
      return S.normalizeRegisterResponse(res);
    },

    /** GET /bank-account/{id} */
    async getBankAccount(bankAccountId, expectedClabe) {
      const id = pathId('getBankAccount', 'bankAccountId', bankAccountId);
      const raw = await request('getBankAccount', 'GET', `/bank-account/${id}`);
      const account = S.normalizeBankAccount(raw);
      if (expectedClabe !== undefined) account.clabeMatches = S.isValidClabe(expectedClabe) && expectedClabe === raw.clabe;
      return account;
    },

    /** POST /codi/qr with mandatory merchant bankAccountId. */
    async createQr(input) {
      const body = S.buildCreateQrBody(input);
      const res = await request('createQr', 'POST', '/codi/qr', body);
      return S.normalizeCreateQrResponse(
        res,
        { bankAccountId: input.bankAccountId, amountCents: input.amountCents, expirationSeconds: input.expirationSeconds },
        nowSeconds(),
      );
    },

    /** GET /transaction/codi/qr/{qrId} — 20 per page, newest first. qrId is the IDC. */
    async listQrTransactions(qrId, opts) {
      const op = 'listQrTransactions';
      const id = pathId(op, 'qrId', qrId);
      return S.normalizeTransactionPage(op, await request(op, 'GET', `/transaction/codi/qr/${id}${tokenQuery(op, opts)}`));
    },

    /** GET /transaction/bank-account/{id} — PAID only, 80 per page, newest first. */
    async listBankAccountTransactions(bankAccountId, opts) {
      const op = 'listBankAccountTransactions';
      const id = pathId(op, 'bankAccountId', bankAccountId);
      return S.normalizeTransactionPage(op, await request(op, 'GET', `/transaction/bank-account/${id}${tokenQuery(op, opts)}`));
    },

    /** GET /transaction/{transactionId}. Do NOT pass a QR id here. */
    async getTransaction(transactionId) {
      const op = 'getTransaction';
      const id = pathId(op, 'transactionId', transactionId);
      return S.normalizeTransaction(op, await request(op, 'GET', `/transaction/${id}`));
    },
  };
}

module.exports = { createPeyClient, PeyError, DEFAULT_TIMEOUT_MS };
