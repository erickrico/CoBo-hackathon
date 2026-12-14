'use strict';

const db = require('../db');
const { AppError, err } = require('../errors');
const { Checker, MAX_CENTS } = require('../validate');
const { getMe, getCurrentBank, refreshBankAccount, demoEnabled } = require('./merchant');
const { SALE_COLS, CHARGE_COLS } = require('./payments');
const { saleView } = require('../views');

/**
 * Demo simulation controls for integration-testing the native client.
 * - Only when the backend runs the PERSISTENT demo provider (PEY_MODE=demo);
 *   otherwise 501 NOT_AVAILABLE (live mode can never simulate anything).
 * - Authenticated (userHandler) and merchant-scoped: acts only on the
 *   caller's own current DEMO bank account or own DEMO sales.
 * - Simulated payments only create a DEMO provider transaction; the sale
 *   becomes paid through the normal verified path (sales-get / reconciler).
 */
// demoEnabled lives in ./merchant (capabilities.demoControls reports it).

async function demoControl({ deps, auth, input }) {
  if (!demoEnabled(deps)) {
    throw new AppError(501, 'NOT_AVAILABLE', 'Los controles de demostración no están disponibles.');
  }
  const c = new Checker(input);
  const action = c.oneOf('action', ['process_account', 'activate_account', 'fail_account', 'simulate_payment']);
  if (action === 'simulate_payment') {
    c.uuid('saleId');
    c.int('amountCents', { optional: true, min: 1, max: MAX_CENTS });
  }
  if (action === 'fail_account') c.str('errorMessage', { optional: true, max: 200 });
  const p = c.done();

  if (action !== 'simulate_payment') {
    const bank = await getCurrentBank(deps, auth.userId);
    if (!bank || !bank.is_demo || !bank.pey_bank_account_id) throw err.notFound('demo_bank_account');
    const status = { process_account: 'PROCESSING', activate_account: 'ACTIVE', fail_account: 'ERROR' }[action];
    await deps.pey.demoControls.setAccountStatus(bank.pey_bank_account_id, status, p.errorMessage);
    await refreshBankAccount(deps, { ...bank, last_checked_at: null });
    return { demo: true, ...(await getMe({ deps, auth })) };
  }

  const sale = await db.selectOne(deps.db, 'sales', SALE_COLS, (q) => q.eq('id', p.saleId).eq('user_id', auth.userId));
  if (!sale || !sale.is_demo) throw err.notFound('demo_sale');
  const charge = await db.selectOne(deps.db, 'charges', CHARGE_COLS, (q) => q.eq('sale_id', sale.id).eq('user_id', auth.userId));
  if (!charge || !charge.pey_qr_id || !['awaiting_payment', 'expired', 'paid', 'cancelled'].includes(sale.status)) {
    throw new AppError(409, 'NOT_PAYABLE', 'Este cobro no tiene un QR de demostración pagable.', { details: { status: sale.status } });
  }
  const sim = await deps.pey.demoControls.simulatePayment(charge.pey_qr_id, p.amountCents);
  return { demo: true, simulated: true, amountCents: sim.amountCents, sale: saleView(sale, [], charge) };
}

module.exports = { demoControl, demoEnabled };
