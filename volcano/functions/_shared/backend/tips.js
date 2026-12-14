'use strict';

/**
 * Propinas (tips), contract §5.1. Amounts are integer centavos; percentages
 * are integer basis points (1500 = 15 %). Never floating point.
 *
 * Pey's CoDi QR endpoint has no tip field (`hasTip` exists only on payment
 * links, which CoBo does not use), so the tip is folded into the single QR
 * amount: QR amount = sale.total_cents = subtotal + tip. CoBo keeps the
 * breakdown itself. A payer-side tip that Pey might report in
 * `amountBreakdown.tip` is never added to CoBo's tip (reconciliation compares
 * `amountBreakdown.base` with the QR amount).
 *
 * Modes:
 *   none     no tip
 *   percent  basisPoints applied to the SUBTOTAL (never subtotal + tip), round half up
 *   amount   fixed amountCents
 */

const PRESET_PERCENTS = Object.freeze([10, 15, 20]);
const MODES = Object.freeze(['none', 'percent', 'amount']);
/** Storage bound of tip_basis_points (Postgres INTEGER); larger values cannot be persisted. */
const MAX_BASIS_POINTS = 2147483647;

/** Round half up: floor((subtotal * bp + 5000) / 10000). Mirrors sales_tip_math_chk (bigint). */
function percentTipCents(subtotalCents, basisPoints) {
  if (!Number.isSafeInteger(subtotalCents) || subtotalCents < 0) throw new RangeError('subtotalCents must be a non-negative integer');
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 1) throw new RangeError('basisPoints must be a positive integer');
  const tip = (BigInt(subtotalCents) * BigInt(basisPoints) + 5000n) / 10000n;
  return tip > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(tip);
}

/**
 * @param {number} subtotalCents
 * @param {{mode: 'none'|'percent'|'amount', basisPoints?: number|null, amountCents?: number|null}} tip
 * @returns {{ subtotalCents: number, mode: string, basisPoints: number|null, tipCents: number, totalCents: number }}
 */
function breakdown(subtotalCents, tip) {
  const mode = tip ? tip.mode : 'none';
  let tipCents = 0;
  let basisPoints = null;
  if (mode === 'percent') {
    basisPoints = tip.basisPoints;
    tipCents = percentTipCents(subtotalCents, basisPoints);
  } else if (mode === 'amount') {
    if (!Number.isSafeInteger(tip.amountCents) || tip.amountCents < 1) throw new RangeError('amountCents must be a positive integer');
    tipCents = tip.amountCents;
  } else if (mode !== 'none') {
    throw new RangeError('unsupported tip mode');
  }
  return { subtotalCents, mode, basisPoints, tipCents, totalCents: subtotalCents + tipCents };
}

module.exports = { PRESET_PERCENTS, MODES, MAX_BASIS_POINTS, percentTipCents, breakdown };
