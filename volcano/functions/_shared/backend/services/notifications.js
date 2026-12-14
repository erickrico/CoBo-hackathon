'use strict';

/**
 * Turns one notification_outbox row into an APNs payload, re-checking the
 * CURRENT persisted state first: an outbox row is only ever written by a
 * verified server transition, and we still refuse to announce a payment
 * whose sale is not paid right now. Contract: docs/contracts/pending-payments.md §4.
 */

const db = require('../db');

const pesos = (cents) => `$${(Math.trunc(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

const SALE_KINDS = new Set(['payment_received', 'payment_needs_review', 'duplicate_payment']);

/**
 * @returns {Promise<{payload: object} | {skip: string}>}
 */
async function buildNotification(d, row) {
  const p = row.payload || {};
  if (SALE_KINDS.has(row.kind)) {
    if (!p.saleId) {
      // An unattributed (orphan) payment: nothing to open but Ventas.
      if (row.kind !== 'payment_needs_review') return { skip: 'missing_sale' };
      return { payload: envelope(row.kind, null, 'ventas', 'Revisa un cobro', 'Recibimos un pago que necesita revisión') };
    }
    const sale = await db.selectOne(d, 'sales', 'id, user_id, number, total_cents, status, is_demo, cancelled_at', (q) => q.eq('id', p.saleId));
    if (!sale || sale.user_id !== row.user_id) return { skip: 'sale_mismatch' };
    const label = sale.number == null ? 'Tu venta' : `Venta #${sale.number}`;
    if (row.kind === 'payment_received') {
      if (sale.status !== 'paid') return { skip: 'sale_not_paid' };
      const title = sale.is_demo ? 'Pago de prueba recibido' : 'Pago recibido';
      const note = sale.cancelled_at ? ' · cobro cancelado' : '';
      return { payload: envelope(row.kind, sale.id, 'sale', title, `${label} · ${pesos(sale.total_cents)}${note}`) };
    }
    if (row.kind === 'duplicate_payment') {
      return { payload: envelope(row.kind, sale.id, 'sale', 'Pago adicional recibido', `${label} recibió otro pago`) };
    }
    return { payload: envelope(row.kind, sale.id, 'sale', 'Revisa un cobro', `${label} necesita revisión`) };
  }
  if (row.kind === 'activation_active') return { payload: envelope(row.kind, null, 'account', 'Cuenta activada', 'Ya puedes cobrar con CoBo') };
  if (row.kind === 'activation_error') return { payload: envelope(row.kind, null, 'account', 'Revisa tu cuenta', 'No pudimos activar tu cuenta bancaria') };
  return { skip: 'unknown_kind' };
}

function envelope(kind, saleId, route, title, body) {
  const cobo = { v: 1, kind, route };
  if (saleId) cobo.saleId = saleId;
  return { aps: { alert: { title, body }, sound: 'default', 'thread-id': 'cobo-sales' }, cobo };
}

module.exports = { buildNotification, pesos };
