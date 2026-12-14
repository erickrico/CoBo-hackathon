'use strict';

/**
 * CoBo stores money as integer centavos. Pey's API uses JSON numbers in MXN.
 * These helpers make the conversion exact and reject values that are not
 * representable as whole centavos.
 */

const MAX_CENTS = 99_999_999_999; // ~1e9 MXN; far above any plausible CoDi charge, guards float precision.

/** @param {unknown} v */
function isValidCents(v) {
  return Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 && /** @type {number} */ (v) <= MAX_CENTS;
}

/**
 * 15050 -> 150.5 (the JSON number Pey expects).
 * @param {number} cents
 */
function centsToMxn(cents) {
  if (!isValidCents(cents)) throw new RangeError(`not a valid centavo amount: ${cents}`);
  // Division by 100 of a safe integer yields the nearest double, which JSON.stringify
  // prints with the shortest round-trip representation (e.g. 0.01, 150.5).
  return cents / 100;
}

/**
 * 150.5 -> 15050. Returns null when the number is not a whole-centavo amount
 * (e.g. 1.005) or is negative / non-finite.
 * @param {unknown} mxn
 * @returns {number|null}
 */
function mxnToCents(mxn) {
  if (typeof mxn !== 'number' || !Number.isFinite(mxn) || mxn < 0) return null;
  const scaled = mxn * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) return null;
  if (!isValidCents(rounded)) return null;
  return rounded;
}

module.exports = { centsToMxn, mxnToCents, isValidCents, MAX_CENTS };
