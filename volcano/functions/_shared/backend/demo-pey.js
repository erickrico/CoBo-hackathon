'use strict';

/**
 * Persistent DEMO Pey provider (PEY_MODE=demo).
 *
 * Same interface as the adapter's PeyClient, but the simulated provider state
 * (bank accounts, QRs, transactions) lives in CoBo-owned `demo_pey_*` tables,
 * so every Volcano function and every cold start sees the same demo world.
 * The adapter's own in-memory demo client stays a per-process fixture tool.
 *
 * Guarantees:
 *   - no network, no money: nothing here ever calls Pey;
 *   - ids are DEMO-prefixed (DEMOBA/DEMOQR/DEMOTX + 20 random chars) and QR
 *     strings are `DEMO-NOT-PAYABLE:<id>` (also enforced by table CHECKs);
 *   - inputs are validated by the adapter's schema builders and outputs are
 *     produced by the adapter's normalizers, so shapes match the live client;
 *   - every result carries `demo: true`.
 * Simulation controls (activate/fail account, simulate payment) are exposed
 * only through `demoControls`, used by the authenticated, merchant-scoped
 * `demo-controls` function, which refuses to run outside PEY_MODE=demo.
 */

const crypto = require('crypto');
const db = require('./db');
const { isUniqueViolation } = require('./errors');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SAMPLE_ULID = '01JBAVWE4NS5TGXHWGMX3KH23Q'; // only to run the adapter's validator on DEMO ids

function demoId(prefix) {
  const bytes = crypto.randomBytes(20);
  let out = prefix;
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

const toUnix = (v) => (v == null ? null : Math.floor(new Date(v).getTime() / 1000));
const centsToMxn = (c) => Math.round(c) / 100;

/**
 * @param {{ db: any, now: () => Date, peyLib: any, autoActivateSeconds?: number|null }} p
 */
function createPersistentDemoPeyClient({ db: d, now, peyLib, autoActivateSeconds = null }) {
  // eslint-disable-next-line global-require
  const S = require('../pey/schemas');
  const { PeyError } = peyLib;
  const notFound = (operation) =>
    new PeyError({ operation, message: `DEMO ${operation}: not found`, category: 'not_found', retry: 'no', httpStatus: 404 });

  const txRaw = (t) => ({
    id: t.id,
    status: t.status,
    amount: centsToMxn(t.amount_cents),
    amountBreakdown: { base: centsToMxn(t.base_amount_cents), tip: 0, fee: centsToMxn(t.amount_cents - t.base_amount_cents) },
    currency: 'MXN',
    paymentMethod: 'CODI',
    payableType: 'CODI_QR',
    payableId: t.qr_id,
    dateCreated: toUnix(t.created_at),
    datePaid: toUnix(t.paid_at),
  });
  const page = (op, rows) => {
    const pg = S.normalizeTransactionPage(op, { items: rows.map(txRaw), nextToken: null });
    return { demo: true, items: pg.items.map((t) => ({ ...t, demo: true })), nextToken: pg.nextToken };
  };

  async function loadAccount(id, op) {
    const a = await db.selectOne(d, 'demo_pey_bank_accounts', 'id, alias, name, clabe, entity, codi_status, error_message, auto_activate_at, created_at', (q) =>
      q.eq('id', String(id)),
    );
    if (!a) throw notFound(op);
    // Optional time-based progression for hands-free client testing.
    if (a.auto_activate_at && ['PENDING', 'PROCESSING'].includes(a.codi_status) && new Date(a.auto_activate_at) <= now()) {
      const rows = await db.update(d, 'demo_pey_bank_accounts', { codi_status: 'ACTIVE' }, (q) => q.eq('id', a.id).in('codi_status', ['PENDING', 'PROCESSING']));
      if (rows[0]) return rows[0];
    }
    return a;
  }

  const client = {
    demo: true,
    persistent: true,

    async registerBankAccount(input) {
      const body = S.buildRegisterBankAccountBody(input);
      const id = demoId('DEMOBA');
      await db.insertOne(d, 'demo_pey_bank_accounts', {
        id,
        alias: body.alias,
        name: body.name,
        clabe: body.clabe,
        entity: body.entity,
        codi_status: 'PENDING',
        auto_activate_at: autoActivateSeconds ? new Date(now().getTime() + autoActivateSeconds * 1000).toISOString() : null,
      });
      return { demo: true, ...S.normalizeRegisterResponse({ id, codiStatus: 'PENDING' }) };
    },

    async getBankAccount(bankAccountId) {
      const a = await loadAccount(bankAccountId, 'getBankAccount');
      return {
        demo: true,
        ...S.normalizeBankAccount({
          id: a.id,
          alias: a.alias,
          name: a.name,
          clabe: a.clabe,
          entity: a.entity,
          codiStatus: a.codi_status,
          errorMessage: a.error_message || undefined,
          dateCreated: toUnix(a.created_at),
        }),
      };
    },

    async createQr(input) {
      const isDemo = input && typeof input.bankAccountId === 'string' && /^DEMOBA/.test(input.bankAccountId);
      const sent = S.buildCreateQrBody({ ...input, bankAccountId: isDemo ? SAMPLE_ULID : input && input.bankAccountId });
      void sent;
      const a = await loadAccount(input.bankAccountId, 'createQr');
      if (a.codi_status !== 'ACTIVE') {
        throw new PeyError({ operation: 'createQr', message: 'DEMO createQr: account not ACTIVE', category: 'state', retry: 'no', httpStatus: 400, peyType: 'INVALID_STATE' });
      }
      const qrId = demoId('DEMOQR');
      const created = now();
      await db.insertOne(d, 'demo_pey_qrs', {
        id: qrId,
        bank_account_id: a.id,
        amount_cents: input.amountCents,
        concept: input.concept,
        num_ref: input.numRef || null,
        metadata: input.metadata || {},
        qr_string: `DEMO-NOT-PAYABLE:${qrId}`,
        expires_at: new Date(created.getTime() + input.expirationSeconds * 1000).toISOString(),
      });
      return {
        demo: true,
        qrId,
        qrString: `DEMO-NOT-PAYABLE:${qrId}`,
        bankAccountId: a.id,
        amountCents: input.amountCents,
        expiresAt: toUnix(created) + input.expirationSeconds,
      };
    },

    async listQrTransactions(qrId) {
      const qr = await db.selectOne(d, 'demo_pey_qrs', 'id', (q) => q.eq('id', String(qrId)));
      if (!qr) throw notFound('listQrTransactions');
      const rows = await db.select(d, 'demo_pey_transactions', 'id, qr_id, status, amount_cents, base_amount_cents, created_at, paid_at', (q) =>
        q.eq('qr_id', qr.id).order('created_at', { ascending: false }).limit(20),
      );
      return page('listQrTransactions', rows);
    },

    async listBankAccountTransactions(bankAccountId) {
      await loadAccount(bankAccountId, 'listBankAccountTransactions');
      const rows = await db.select(d, 'demo_pey_transactions', 'id, qr_id, status, amount_cents, base_amount_cents, created_at, paid_at', (q) =>
        q.eq('bank_account_id', String(bankAccountId)).order('created_at', { ascending: false }).limit(20),
      );
      return page('listBankAccountTransactions', rows);
    },

    async getTransaction(transactionId) {
      const t = await db.selectOne(d, 'demo_pey_transactions', 'id, qr_id, status, amount_cents, base_amount_cents, created_at, paid_at', (q) =>
        q.eq('id', String(transactionId)),
      );
      if (!t) throw notFound('getTransaction');
      return { demo: true, ...S.normalizeTransactionPage('getTransaction', { items: [txRaw(t)], nextToken: null }).items[0] };
    },

    /** Simulation controls. Never reachable without an authenticated, merchant-scoped caller. */
    demoControls: {
      async setAccountStatus(bankAccountId, codiStatus, errorMessage = null) {
        if (!['PROCESSING', 'ACTIVE', 'ERROR'].includes(codiStatus)) throw new Error('invalid demo status');
        const rows = await db.update(
          d,
          'demo_pey_bank_accounts',
          { codi_status: codiStatus, error_message: codiStatus === 'ERROR' ? errorMessage || 'DEMO: registro rechazado' : null },
          (q) => q.eq('id', String(bankAccountId)),
        );
        if (!rows[0]) throw notFound('demoSetAccountStatus');
        return { demo: true, bankAccountId: rows[0].id, codiStatus: rows[0].codi_status };
      },

      /** Records a SIMULATED PAID transaction on a DEMO QR. Not money. */
      async simulatePayment(qrId, amountCents) {
        const qr = await db.selectOne(d, 'demo_pey_qrs', 'id, bank_account_id, amount_cents', (q) => q.eq('id', String(qrId)));
        if (!qr) throw notFound('demoSimulatePayment');
        const amount = amountCents == null ? qr.amount_cents : amountCents;
        const at = now().toISOString();
        let row;
        for (let i = 0; i < 3 && !row; i += 1) {
          try {
            row = await db.insertOne(d, 'demo_pey_transactions', {
              id: demoId('DEMOTX'),
              qr_id: qr.id,
              bank_account_id: qr.bank_account_id,
              status: 'PAID',
              amount_cents: amount,
              base_amount_cents: amount,
              created_at: at,
              paid_at: at,
            });
          } catch (e) {
            if (!isUniqueViolation(e)) throw e;
          }
        }
        return { demo: true, simulated: true, transactionId: row.id, qrId: qr.id, amountCents: amount };
      },
    },
  };
  return client;
}

module.exports = { createPersistentDemoPeyClient, demoId };
