'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { importPortalBankAccount, deleteAccount } = require('../../../functions/_shared/backend/services/merchant');
const { scanOrphans, reconcileCharge } = require('../../../functions/_shared/backend/services/payments');
const { activationAccess } = require('../../../functions/_shared/backend/merchant-eligibility');

function makeChain(exec) {
  const chain = {
    select() { return chain; },
    eq() { return chain; },
    in() { return chain; },
    limit() { return Promise.resolve(exec()); },
    then(resolve, reject) { return Promise.resolve(exec()).then(resolve, reject); },
  };
  return chain;
}

function makeFakeDb({ onSelect = () => [], onInsert = (_t, r) => [r], onUpdate = () => [{}], onDelete = () => [] } = {}) {
  return {
    from(table) {
      return makeChain(() => ({ data: onSelect(table), error: null }));
    },
    insert(table, values) {
      return makeChain(() => ({ data: onInsert(table, values), error: null }));
    },
    update(table, values) {
      return makeChain(() => ({ data: onUpdate(table, values), error: null }));
    },
    delete(table) {
      return makeChain(() => ({ data: onDelete(table), error: null }));
    },
  };
}

test('importPortalBankAccount adopts portal-registered Pey account via GET without POST', async () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const inserted = [];
  const fakeDb = makeFakeDb({
    onSelect: (table) => (table === 'merchants' ? [{ id: 'm1', user_id: uid, full_name: 'Ana', business_name: 'Café Ana' }] : []),
    onInsert: (table, row) => { inserted.push({ table, row }); return [row]; },
  });
  let postCalled = false;
  const fakePey = {
    demo: false,
    async registerBankAccount() { postCalled = true; throw new Error('must not call POST'); },
    async getBankAccount(id) {
      return { bankAccountId: id, clabeLast4: '5713', codiStatus: 'ACTIVE', name: 'Ana', alias: 'Café Ana', entity: 'INDIVIDUAL', dateCreated: 1700000000 };
    },
  };
  const row = await importPortalBankAccount(
    { db: fakeDb, pey: fakePey, now: () => new Date('2026-11-30T12:00:00Z') },
    { userId: uid, peyBankAccountId: 'pey_bank_1', clabe: '012180015826225713' },
  );
  assert.equal(postCalled, false);
  assert.equal(row.pey_bank_account_id, 'pey_bank_1');
  assert.equal(row.status, 'ACTIVE');
});

test('deleteAccount removes photos/devices, anonymizes merchant, and retains ledger tables', async () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const ops = [];
  const removedStorage = [];
  const fakeDb = makeFakeDb({
    onSelect: (table) => (table === 'products' ? [{ id: 'p1', photo_path: 'u/products/p1/a.jpg' }] : []),
    onUpdate: (table, patch) => { ops.push({ op: 'update', table, patch }); return [{}]; },
    onDelete: (table) => { ops.push({ op: 'delete', table }); return []; },
  });
  const res = await deleteAccount({
    deps: {
      db: fakeDb,
      storage: { async remove(_b, path) { removedStorage.push(path); } },
      now: () => new Date('2026-11-30T12:00:00Z'),
    },
    auth: { userId: uid },
    input: { confirm: true },
  });
  assert.equal(res.deleted, true);
  assert.equal(res.photosRemoved, 1);
  assert.deepEqual(removedStorage, ['u/products/p1/a.jpg']);
  assert.equal(ops.some((o) => ['sales', 'sale_items', 'charges', 'payments', 'bank_accounts'].includes(o.table)), false);
  const mUpdate = ops.find((o) => o.table === 'merchants');
  assert.equal(mUpdate.patch.email, null);
  assert.equal(mUpdate.patch.full_name, 'Deleted Merchant');
});

test('scanOrphans persists externalMetadata.saleId and reconcileCharge emits settlement diagnostics', async () => {
  const inserted = [];
  const fakeDb = makeFakeDb({
    onInsert: (table, row) => { inserted.push({ table, row }); return [{ id: 'pay_1', ...row }]; },
  });
  const deps = {
    db: fakeDb,
    now: () => new Date('2026-11-30T12:00:00Z'),
    config: { orphanScanMaxPages: 1, qrConfirmMaxPages: 1, expiryGraceSeconds: 60 },
    peyLib: {
      async confirmQrPayment() {
        return {
          state: 'paid',
          complete: true,
          paidTransactions: [{ transactionId: 'tx_1', status: 'PAID', amountCents: 5000, baseAmountCents: 5000, currency: 'USD', paymentMethod: 'CODI', datePaid: 1700000000 }],
        };
      },
      async collectPages(fn) {
        const res = await fn();
        return { items: res.items, complete: true };
      },
    },
    pey: {
      demo: false,
      async listBankAccountTransactions() {
        return {
          items: [
            { transactionId: 'tx_orphan', status: 'PAID', amountCents: 1500, baseAmountCents: 1500, datePaid: 1700000000, externalMetadata: { saleId: 'sale-ext-99' } },
          ],
          nextToken: null,
        };
      },
    },
  };
  const orphanRes = await scanOrphans(deps, { id: 'b1', user_id: 'u1', pey_bank_account_id: 'pb1', is_demo: false });
  assert.equal(orphanRes.orphans, 1);
  const payInsert = inserted.find((i) => i.table === 'payments');
  assert.equal(payInsert.row.external_sale_id, 'sale-ext-99');

  const diagRes = await reconcileCharge(deps, {
    sale: { id: 's1', user_id: 'u1', bank_account_id: 'b1', pey_bank_account_id: 'pb1', total_cents: 5000, recipient_disputed: false, is_demo: false, status: 'awaiting_payment' },
    charge: { id: 'c1', sale_id: 's1', user_id: 'u1', pey_bank_account_id: 'pb1', pey_qr_id: 'qr1', amount_cents: 5000, expires_at: '2026-11-30T13:00:00Z' },
    source: 'reconciliation',
  });
  assert.equal(diagRes.state, 'recipient_unverified');
  assert.equal(diagRes.diagnostics[0].codes.includes('missing_bank_tx'), true);
});

test('activationAccess supports multi-merchant pilot eligibility when enabled', () => {
  const res = activationAccess({
    merchant: { id: 'm1', user_id: 'u1' },
    bank: { user_id: 'u1', merchant_id: 'm1', pey_bank_account_id: 'pb1', status: 'ACTIVE', clabe: '012180015826225713' },
    userId: 'u1',
    providerReady: true,
    demo: false,
    pilot: { enabled: true, multi_merchant_enabled: true, terms_accepted: true, charge_enabled: true },
    pilotUsed: false,
  });
  assert.equal(res.paymentsEnabled, true);
});
