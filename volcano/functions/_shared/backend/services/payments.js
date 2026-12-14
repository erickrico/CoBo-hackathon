'use strict';

const db = require('../db');
const { isUniqueViolation } = require('../errors');
const { log } = require('../http');

const SALE_COLS =
  'id, user_id, merchant_id, number, kind, status, total_cents, subtotal_cents, tip_cents, tip_mode, tip_basis_points, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id, paid_at, winning_payment_id, recipient_disputed, payment_issues, cancelled_at, is_demo, created_at, updated_at';
const CHARGE_COLS =
  'id, sale_id, user_id, status, amount_cents, pey_bank_account_id, pey_qr_id, qr_string, num_ref, expiration_seconds, requested_at, expires_at, reconcile_until, last_reconciled_at, provider_error, created_at, updated_at';
const PAYMENT_COLS =
  'id, pey_transaction_id, charge_id, sale_id, user_id, bank_account_id, pey_qr_id, provider_status, amount_cents, base_amount_cents, disposition, provider_paid_at, source, is_demo, external_sale_id, created_at';

const toIso = (unixSeconds) => (unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null);
const baseCents = (tx) => (tx.baseAmountCents == null ? tx.amountCents : tx.baseAmountCents);

async function enqueue(d, userId, kind, dedupeKey, payload) {
  try {
    await db.insertOne(d, 'notification_outbox', { user_id: userId, kind, dedupe_key: dedupeKey, payload });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
  }
}

async function addIssue(d, sale, issue) {
  const fresh = await db.selectOne(d, 'sales', 'id, payment_issues', (q) => q.eq('id', sale.id));
  const issues = new Set((fresh && fresh.payment_issues) || []);
  if (issues.has(issue)) return;
  issues.add(issue);
  await db.update(d, 'sales', { payment_issues: [...issues] }, (q) => q.eq('id', sale.id).eq('user_id', sale.user_id));
}

/** Records a provider transaction exactly once; returns the stored row. */
async function recordPayment(d, row) {
  try {
    return await db.insertOne(d, 'payments', row);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    return db.selectOne(d, 'payments', PAYMENT_COLS, (q) => q.eq('pey_transaction_id', row.pey_transaction_id));
  }
}

async function setDisposition(d, paymentId, disposition) {
  await db.update(d, 'payments', { disposition }, (q) => q.eq('id', paymentId).eq('disposition', 'pending'));
}

/**
 * Applies one verified PAID transaction to its sale.
 * Exactly-once comes from: unique pey_transaction_id, the conditional
 * `status IN (awaiting_payment, expired) → paid` UPDATE, and the DB trigger
 * that decrements stock + enqueues the notification inside that UPDATE.
 */
async function applyPaidTransaction(deps, { sale, charge, tx, source }) {
  const d = deps.db;
  const payment = await recordPayment(d, {
    pey_transaction_id: tx.transactionId,
    charge_id: charge.id,
    sale_id: sale.id,
    user_id: sale.user_id,
    bank_account_id: sale.bank_account_id,
    pey_qr_id: charge.pey_qr_id,
    provider_status: 'PAID',
    amount_cents: tx.amountCents,
    base_amount_cents: baseCents(tx),
    disposition: 'pending',
    provider_paid_at: toIso(tx.datePaid),
    source,
    is_demo: Boolean(tx.demo),
  });
  if (!payment) return 'missing';
  if (payment.sale_id && payment.sale_id !== sale.id) {
    log('error', 'transaction already attributed to another sale', { transactionId: tx.transactionId });
    return 'conflict';
  }
  if (!['pending', 'applied'].includes(payment.disposition)) return payment.disposition;

  if (baseCents(tx) !== sale.total_cents) {
    await addIssue(d, sale, 'amount_mismatch');
    await enqueue(d, sale.user_id, 'payment_needs_review', `payment_needs_review:${tx.transactionId}`, {
      saleId: sale.id,
      reason: 'amount_mismatch',
    });
    await setDisposition(d, payment.id, 'amount_mismatch');
    return 'amount_mismatch';
  }

  const won = await db.update(
    d,
    'sales',
    { status: 'paid', winning_payment_id: payment.id, paid_at: toIso(tx.datePaid) || deps.now().toISOString() },
    (q) => q.eq('id', sale.id).eq('user_id', sale.user_id).eq('recipient_disputed', false).in('status', ['awaiting_payment', 'expired', 'cancelled']),
  );
  const current = won[0] || await db.selectOne(d, 'sales', 'id, status, winning_payment_id, cancelled_at', (q) => q.eq('id', sale.id));
  if (!current || current.status !== 'paid') return 'not_applicable';
  // Local cancellation never revoked the Pey QR. Informational, not a review state.
  if (current.cancelled_at) await addIssue(d, sale, 'paid_after_cancel');
  // Historical paid rows predate winning_payment_id. Only an already-applied
  // transaction is attributable there; an ambiguous pending row needs review.
  if (current.winning_payment_id === payment.id || (!current.winning_payment_id && payment.disposition === 'applied')) {
    await setDisposition(d, payment.id, 'applied');
    const watchUntil = new Date(Math.max(
      new Date(charge.reconcile_until || 0).getTime(),
      new Date(charge.expires_at || 0).getTime(),
      deps.now().getTime() + 3600 * 1000,
    )).toISOString();
    await db.update(d, 'charges', { status: 'paid', reconcile_until: watchUntil }, (q) => q.eq('id', charge.id).in('status', ['active', 'expired']));
    return 'applied';
  }
  if (!current.winning_payment_id) {
    const historical = await db.selectOne(d, 'payments', 'id', (q) => q.eq('sale_id', sale.id).eq('disposition', 'applied'));
    if (!historical) {
      await addIssue(d, sale, 'payment_needs_review');
      await enqueue(d, sale.user_id, 'payment_needs_review', `payment_needs_review:${tx.transactionId}`, { saleId: sale.id, reason: 'unattributed' });
      return 'not_applicable';
    }
  }
  await addIssue(d, sale, 'duplicate_payment');
  await enqueue(d, sale.user_id, 'duplicate_payment', `duplicate_payment:${tx.transactionId}`, { saleId: sale.id });
  await setDisposition(d, payment.id, 'duplicate_payment');
  return 'duplicate_payment';
}

/**
 * Reads the QR's transactions back from Pey (never trusts a webhook body) and
 * applies them. Also expires the sale once the QR window has passed with a
 * complete, payment-free scan.
 * @returns {Promise<{state: string, applied: string[]}>}
 */
async function reconcileCharge(deps, { sale, charge, source }) {
  const d = deps.db;
  if (!charge || !charge.pey_qr_id || !deps.pey) return { state: 'skipped', applied: [] };
  if (Boolean(deps.pey.demo) !== Boolean(sale.is_demo)) return { state: 'mode_mismatch', applied: [] };

  if (sale.user_id !== charge.user_id || sale.id !== charge.sale_id ||
      sale.pey_bank_account_id !== charge.pey_bank_account_id || sale.total_cents !== charge.amount_cents ||
      sale.recipient_disputed) return { state: 'recipient_unverified', applied: [] };

  const result = await deps.peyLib.confirmQrPayment(deps.pey, {
    qrId: charge.pey_qr_id,
    bankAccountId: charge.pey_bank_account_id,
    expectedAmountCents: charge.amount_cents,
    maxPages: deps.config.qrConfirmMaxPages,
  });
  await db.update(d, 'charges', { last_reconciled_at: deps.now().toISOString() }, (q) => q.eq('id', charge.id));

  const paid = (result.paidTransactions || []).slice().sort((a, b) => (a.datePaid || 0) - (b.datePaid || 0));
  let verified = paid;
  const diagnostics = [];
  if (!sale.is_demo && paid.length) {
    // QR listings lack recipient IDs. Independently match EACH transaction
    // to this exact QR on the snapshotted receiving account's PAID listing.
    const account = await deps.peyLib.collectPages(
      (nextToken) => deps.pey.listBankAccountTransactions(charge.pey_bank_account_id, { nextToken }),
      { maxPages: deps.config.qrConfirmMaxPages },
    );
    const byId = new Map(account.items.map((tx) => [tx.transactionId, tx]));
    verified = paid.filter((tx) => {
      const other = byId.get(tx.transactionId);
      const reasons = [];
      if (!other) reasons.push('missing_bank_tx');
      else {
        if (other.status !== 'PAID') reasons.push('bank_tx_not_paid');
        if (other.payableId !== charge.pey_qr_id) reasons.push('payable_mismatch');
        if (other.payableType !== 'API_CODI_QR') reasons.push('payable_type_mismatch');
        if (other.currency !== 'MXN' || tx.currency !== 'MXN') reasons.push('currency_mismatch');
        if (other.paymentMethod !== 'CODI' || tx.paymentMethod !== 'CODI') reasons.push('payment_method_mismatch');
        if (tx.baseAmountCents == null) reasons.push('missing_base_amount');
        else if (tx.baseAmountCents !== other.baseAmountCents || other.amountCents !== tx.amountCents) reasons.push('amount_mismatch');
      }
      if (reasons.length) {
        diagnostics.push({ transactionId: tx.transactionId, codes: reasons });
        log('warn', 'settlement verification diagnostic', { saleId: sale.id, transactionId: tx.transactionId, codes: reasons });
        return false;
      }
      return true;
    });
  }
  const applied = [];
  const verifiedIds = [];
  for (const tx of verified) {
    const disposition = await applyPaidTransaction(deps, { sale, charge, tx, source });
    applied.push(disposition);
    if (['applied', 'duplicate_payment', 'amount_mismatch'].includes(disposition)) verifiedIds.push(tx.transactionId);
  }

  if (sale.status === 'awaiting_payment' && !applied.includes('applied') && paid.length === 0 && result.complete) {
    const expiresAt = charge.expires_at ? new Date(charge.expires_at).getTime() : Infinity;
    if (deps.now().getTime() > expiresAt + deps.config.expiryGraceSeconds * 1000) {
      const rows = await db.update(d, 'sales', { status: 'expired' }, (q) =>
        q.eq('id', sale.id).eq('status', 'awaiting_payment'),
      );
      if (rows.length) await db.update(d, 'charges', { status: 'expired' }, (q) => q.eq('id', charge.id).eq('status', 'active'));
    }
  }
  // A cancelled sale stays cancelled; its QR window simply closes.
  if (sale.status === 'cancelled' && !applied.includes('applied') && paid.length === 0 && result.complete) {
    const expiresAt = charge.expires_at ? new Date(charge.expires_at).getTime() : Infinity;
    if (deps.now().getTime() > expiresAt + deps.config.expiryGraceSeconds * 1000) {
      await db.update(d, 'charges', { status: 'expired' }, (q) => q.eq('id', charge.id).eq('status', 'active'));
    }
  }
  return { state: verified.length < paid.length ? 'recipient_unverified' : result.state, applied, verifiedIds, diagnostics };
}

/**
 * Scans the merchant's bank-account transactions for PAID payments that no
 * known charge explains (e.g. a QR whose creation outcome was unknown).
 * Unexplained payments are recorded as `orphan` and flagged for review.
 */
async function scanOrphans(deps, bank) {
  const d = deps.db;
  if (!deps.pey || !bank.pey_bank_account_id || Boolean(deps.pey.demo) !== Boolean(bank.is_demo)) return { orphans: 0, matched: 0 };
  let nextToken;
  let orphans = 0;
  let matched = 0;
  for (let page = 0; page < deps.config.orphanScanMaxPages; page += 1) {
    const res = await deps.pey.listBankAccountTransactions(bank.pey_bank_account_id, nextToken ? { nextToken } : undefined);
    for (const tx of res.items || []) {
      if (tx.status !== 'PAID') continue;
      const known = await db.selectOne(d, 'payments', 'id', (q) => q.eq('pey_transaction_id', tx.transactionId));
      if (known) continue;
      const charge = tx.payableId
        ? await db.selectOne(d, 'charges', CHARGE_COLS, (q) => q.eq('pey_qr_id', tx.payableId).eq('user_id', bank.user_id).eq('pey_bank_account_id', bank.pey_bank_account_id))
        : null;
      if (charge) {
        const sale = await db.selectOne(d, 'sales', SALE_COLS, (q) => q.eq('id', charge.sale_id));
        if (sale && sale.bank_account_id === bank.id && sale.is_demo === bank.is_demo) {
          const result = await reconcileCharge(deps, { sale, charge, source: 'reconciliation' });
          matched += Number(result.verifiedIds?.includes(tx.transactionId) || false);
        }
        continue;
      }
      const externalSaleId = tx.externalMetadata && tx.externalMetadata.saleId != null
        ? String(tx.externalMetadata.saleId).slice(0, 128)
        : null;
      const row = await recordPayment(d, {
        pey_transaction_id: tx.transactionId,
        charge_id: null,
        sale_id: null,
        user_id: bank.user_id,
        bank_account_id: bank.id,
        pey_qr_id: tx.payableId || null,
        provider_status: 'PAID',
        amount_cents: tx.amountCents,
        base_amount_cents: baseCents(tx),
        disposition: 'orphan',
        provider_paid_at: toIso(tx.datePaid),
        source: 'reconciliation',
        is_demo: Boolean(tx.demo),
        external_sale_id: externalSaleId,
      });
      if (row && row.disposition === 'orphan') {
        orphans += 1;
        await enqueue(d, bank.user_id, 'payment_needs_review', `payment_needs_review:${tx.transactionId}`, {
          reason: 'unattributed_payment',
          amountCents: tx.amountCents,
          ...(externalSaleId ? { externalSaleId } : {}),
        });
      }
    }
    if (!res.nextToken) break;
    nextToken = res.nextToken;
  }
  return { orphans, matched };
}

module.exports = {
  reconcileCharge,
  addIssue,
  scanOrphans,
  enqueue,
  SALE_COLS,
  CHARGE_COLS,
  PAYMENT_COLS,
};
