'use strict';

/**
 * DEMO Pey client. Same interface as createPeyClient, with NO network and NO money.
 * Every value it returns carries `demo: true` and DEMO-prefixed identifiers. It must never be
 * used to mark a real sale paid; backend code should refuse to fulfill when result.demo is true
 * outside an explicitly demo-labelled environment.
 */

const S = require('./schemas');
const { PeyError } = require('./errors');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NAMESPACE_LENGTH = 12; // 60 random bits per client instance
const SEQ_LENGTH = 8;

/** Random per-instance namespace so ids never collide across instances / cold starts. */
function randomNamespace() {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('DEMO client needs crypto.getRandomValues');
  const bytes = c.getRandomValues(new Uint8Array(NAMESPACE_LENGTH));
  let out = '';
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

/**
 * @param {{nowSeconds?: () => number, namespace?: string}} [opts]
 *   namespace: optional deterministic id namespace for tests (1-12 chars, A-Z0-9). Omit in
 *   deployed code: a random namespace is generated per instance.
 * Id shape: DEMO{BA|QR|TX} + 12-char namespace + 8-digit per-instance sequence (26 chars).
 */
function createDemoPeyClient(opts) {
  const nowSeconds = (opts && opts.nowSeconds) || (() => Math.floor(Date.now() / 1000));
  let namespace;
  if (opts && opts.namespace !== undefined) {
    if (typeof opts.namespace !== 'string' || !/^[0-9A-Z]{1,12}$/.test(opts.namespace)) {
      throw new Error('DEMO namespace must be 1-12 chars of A-Z0-9');
    }
    namespace = opts.namespace.padStart(NAMESPACE_LENGTH, '0');
  } else {
    namespace = randomNamespace();
  }
  let seq = 0;
  const id = (prefix) => {
    seq++;
    if (seq >= 10 ** SEQ_LENGTH) throw new Error('DEMO id sequence exhausted for this instance');
    return `${prefix}${namespace}${String(seq).padStart(SEQ_LENGTH, '0')}`;
  };
  const accounts = new Map();
  const qrs = new Map();

  const notFound = (operation) =>
    new PeyError({ operation, message: `DEMO ${operation}: not found`, category: 'not_found', retry: 'no', httpStatus: 404 });

  return {
    demo: true,

    async registerBankAccount(input) {
      const body = S.buildRegisterBankAccountBody(input);
      const bankAccountId = id('DEMOBA');
      accounts.set(bankAccountId, { ...body, codiStatus: 'PENDING', dateCreated: nowSeconds() });
      return { demo: true, ...S.normalizeRegisterResponse({ id: bankAccountId, codiStatus: 'PENDING' }) };
    },

    async getBankAccount(bankAccountId) {
      const a = accounts.get(bankAccountId);
      if (!a) throw notFound('getBankAccount');
      return { demo: true, ...S.normalizeBankAccount({ id: bankAccountId, ...a }) };
    },

    async createQr(input) {
      // Demo IDs are not ULIDs; accept DEMO accounts, validate everything else identically.
      const probe = { ...input, bankAccountId: accounts.has(input && input.bankAccountId) ? '01JBAVWE4NS5TGXHWGMX3KH23Q' : input && input.bankAccountId };
      S.buildCreateQrBody(probe);
      const a = accounts.get(input.bankAccountId);
      if (!a || a.codiStatus !== 'ACTIVE') {
        throw new PeyError({ operation: 'createQr', message: 'DEMO createQr: account not ACTIVE', category: 'state', retry: 'no', httpStatus: 400, peyType: 'INVALID_STATE' });
      }
      const qrId = id('DEMOQR');
      qrs.set(qrId, { bankAccountId: input.bankAccountId, amountCents: input.amountCents, txs: [] });
      return {
        demo: true,
        qrId,
        qrString: `DEMO-NOT-PAYABLE:${qrId}`,
        bankAccountId: input.bankAccountId,
        amountCents: input.amountCents,
        expiresAt: nowSeconds() + input.expirationSeconds,
      };
    },

    async listQrTransactions(qrId) {
      const q = qrs.get(qrId);
      if (!q) throw notFound('listQrTransactions');
      return { demo: true, items: q.txs.slice().reverse(), nextToken: null };
    },

    async listBankAccountTransactions(bankAccountId) {
      if (!accounts.has(bankAccountId)) throw notFound('listBankAccountTransactions');
      const items = [];
      for (const q of qrs.values()) if (q.bankAccountId === bankAccountId) items.push(...q.txs.filter((t) => t.status === 'PAID'));
      return { demo: true, items: items.reverse(), nextToken: null };
    },

    async getTransaction(transactionId) {
      for (const q of qrs.values()) {
        const t = q.txs.find((x) => x.transactionId === transactionId);
        if (t) return { ...t };
      }
      throw notFound('getTransaction');
    },

    /** Demo-only controls. */
    demoControls: {
      activateAccount(bankAccountId) {
        const a = accounts.get(bankAccountId);
        if (!a) throw notFound('demoActivate');
        a.codiStatus = 'ACTIVE';
      },
      failAccount(bankAccountId, errorMessage) {
        const a = accounts.get(bankAccountId);
        if (!a) throw notFound('demoFail');
        a.codiStatus = 'ERROR';
        a.errorMessage = errorMessage || 'DEMO registration error';
      },
      /** Records a SIMULATED payment. Not real money. */
      simulatePayment(qrId, amountCents) {
        const q = qrs.get(qrId);
        if (!q) throw notFound('demoPay');
        const cents = amountCents === undefined ? q.amountCents : amountCents;
        const t = {
          demo: true,
          transactionId: id('DEMOTX'),
          status: 'PAID',
          amountCents: cents,
          baseAmountCents: cents,
          tipCents: null,
          feeCents: null,
          currency: 'MXN',
          paymentMethod: 'CODI',
          payableType: null,
          payableId: null,
          dateCreated: nowSeconds(),
          datePaid: nowSeconds(),
        };
        q.txs.push(t);
        return { ...t };
      },
    },
  };
}

module.exports = { createDemoPeyClient };
