'use strict';

const { createHash, createHmac } = require('node:crypto');
const db = require('../db');
const { AppError, err, isUniqueViolation } = require('../errors');
const { UUID_RE } = require('../validate');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SNAPSHOT_COLS = 'sale_id, charge_id, user_id, merchant_id, token_hash, recipient_id, total_cents, qr_hash, expires_at, revoked_at, sale_status, sale_demo, recipient_disputed, paid_at, winning_payment_id, sale_total, sale_recipient, sale_user, sale_merchant, charge_status, charge_demo, amount_cents, charge_recipient, charge_user, charge_sale, qr_string, charge_expiry, business_name, merchant_user, bank_user, bank_merchant, bank_recipient, bank_demo, bank_status';
const hash = (s) => createHash('sha256').update(s).digest('hex');
const unavailable = () => new AppError(503, 'SHARING_NOT_CONFIGURED', 'Compartir enlaces no está disponible.');
const notPayable = () => new AppError(409, 'SHARE_NOT_PAYABLE', 'Este cobro ya no se puede compartir.');
const limited = () => new AppError(429, 'RATE_LIMITED', 'Intenta de nuevo en un minuto.', { retryable: true });

function configuration(env) {
  if (env.COBO_PAYMENT_SHARING_ENABLED !== 'true' || env.PEY_MODE !== 'live' ||
      env.COBO_PAYMENT_SHARE_ORIGIN !== 'https://www.cobo.run' ||
      !/^[a-f0-9]{64}$/.test(env.COBO_PAYMENT_SHARE_SECRET || '')) return null;
  return { origin: env.COBO_PAYMENT_SHARE_ORIGIN, secret: env.COBO_PAYMENT_SHARE_SECRET };
}
function configured(deps) {
  if (!deps.sharing) throw unavailable();
  return deps.sharing;
}
function tokenFor(secret, saleId, chargeId) {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`cobo-payment-share-v1\n${saleId}\n${chargeId}`).digest('base64url');
}

// Fixed singleton, cross-instance compare-and-swap. Contention fails closed.
// Counts even invalid tokens; never allocates attacker-selected database keys.
async function budget(deps) {
  const minute = Math.floor(deps.now().getTime() / 60000);
  for (let i = 0; i < 8; i += 1) {
    const row = await db.selectOne(deps.db, 'payment_share_budget', 'id, window_start, used', q => q.eq('id', 1));
    if (!row) throw unavailable();
    const sameWindow = minute <= Number(row.window_start);
    if (sameWindow && row.used >= 600) throw limited();
    const changed = await db.update(deps.db, 'payment_share_budget', {
      window_start: sameWindow ? row.window_start : minute, used: sameWindow ? row.used + 1 : 1,
    }, q => q.eq('id', 1).eq('window_start', row.window_start).eq('used', row.used));
    if (changed.length) return;
  }
  throw limited();
}

function payment(row, now) {
  if (!row || row.revoked_at || row.sale_demo || row.charge_demo || row.bank_demo ||
      row.user_id !== row.bank_user || row.merchant_id !== row.bank_merchant || row.recipient_id !== row.bank_recipient ||
      row.user_id !== row.sale_user || row.user_id !== row.charge_user || row.user_id !== row.merchant_user ||
      row.sale_id !== row.charge_sale || row.merchant_id !== row.sale_merchant ||
      row.total_cents !== row.sale_total || row.total_cents !== row.amount_cents ||
      row.recipient_id !== row.sale_recipient || row.recipient_id !== row.charge_recipient ||
      !row.qr_string || hash(row.qr_string) !== row.qr_hash ||
      !Number.isFinite(new Date(row.expires_at).getTime()) ||
      new Date(row.expires_at).getTime() !== new Date(row.charge_expiry).getTime()) throw err.notFound();
  let status = 'unavailable';
  if (!row.recipient_disputed) {
    if (row.sale_status === 'paid' && row.paid_at && row.winning_payment_id) status = 'paid';
    else if (new Date(row.expires_at) <= now || row.sale_status === 'expired' || row.charge_status === 'expired') status = 'expired';
    else if (row.sale_status === 'awaiting_payment' && row.charge_status === 'active' && row.bank_status === 'ACTIVE') status = 'pending';
  }
  return { merchantDisplayName: row.business_name, totalCents: row.total_cents, currency: 'MXN',
    expiresAt: new Date(row.expires_at).toISOString(), status, qrString: status === 'pending' ? row.qr_string : null };
}
const snapshot = (deps, tokenHash) => db.selectOne(deps.db, 'payment_share_snapshot', SNAPSHOT_COLS, q => q.eq('token_hash', tokenHash));

async function shareSale({ input, auth, deps }) {
  const config = configured(deps);
  if (!input || typeof input.saleId !== 'string' || !UUID_RE.test(input.saleId)) throw err.validation({ saleId: 'UUID' });
  const saleId = input.saleId.toLowerCase();
  const sale = await db.selectOne(deps.db, 'sales', 'id, user_id, merchant_id, status, total_cents, pey_bank_account_id, is_demo, recipient_disputed', q => q.eq('id', saleId).eq('user_id', auth.userId));
  if (!sale) throw err.notFound();
  const charge = await db.selectOne(deps.db, 'charges', 'id, sale_id, user_id, status, amount_cents, pey_bank_account_id, qr_string, expires_at, is_demo', q => q.eq('sale_id', saleId).eq('user_id', auth.userId));
  if (!charge || sale.is_demo || charge.is_demo || sale.recipient_disputed || sale.status !== 'awaiting_payment' ||
      charge.status !== 'active' || !charge.qr_string || !charge.expires_at ||
      !(new Date(charge.expires_at) > deps.now()) || sale.total_cents !== charge.amount_cents ||
      sale.pey_bank_account_id !== charge.pey_bank_account_id) throw notPayable();
  const token = tokenFor(config.secret, sale.id, charge.id);
  const tokenHash = hash(token);
  try {
    await db.insertOne(deps.db, 'payment_shares', { sale_id: sale.id, charge_id: charge.id, user_id: auth.userId,
      merchant_id: sale.merchant_id, token_hash: tokenHash, recipient_id: sale.pey_bank_account_id,
      total_cents: sale.total_cents, qr_hash: hash(charge.qr_string), expires_at: new Date(charge.expires_at).toISOString() });
  } catch (e) { if (!isUniqueViolation(e)) throw e; }
  // Re-read current status after racing inserts and settlement. No stale preflight response.
  const row = await snapshot(deps, tokenHash);
  if (!row) throw unavailable(); // secret rotated: never silently replace an existing bearer
  const dto = payment(row, deps.now());
  if (dto.status !== 'pending') throw notPayable();
  return { share: { url: `${config.origin}/p/${token}`, expiresAt: dto.expiresAt, status: dto.status } };
}
async function resolveShare(deps, token) {
  configured(deps);
  await budget(deps);
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw err.notFound();
  return { payment: payment(await snapshot(deps, hash(token)), deps.now()) };
}
module.exports = { configuration, shareSale, resolveShare, payment, budget, tokenFor, hash, TOKEN_RE };
