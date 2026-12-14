'use strict';

const { maskClabe } = require('./validate');

const iso = (v) => (v == null ? null : new Date(v).toISOString());

function activationState(merchant, bank) {
  if (!merchant) return 'needs_profile';
  if (!bank) return 'needs_bank_account';
  switch (bank.status) {
    case 'SUBMITTING':
    case 'SUBMISSION_UNKNOWN':
      return 'submission_unknown';
    case 'PENDING':
      return 'pending';
    case 'PROCESSING':
      return 'processing';
    case 'ACTIVE':
      return 'active';
    default:
      return 'error'; // ERROR, REJECTED
  }
}

function merchantView(m, { emailVerified = false } = {}) {
  if (!m) return null;
  return {
    id: m.id,
    fullName: m.full_name,
    businessName: m.business_name,
    phoneE164: m.phone_e164 || null, // optional legacy contact (v0.5); never a placeholder
    phoneVerified: m.phone_verified_at != null,
    email: m.email,
    emailVerified: Boolean(emailVerified),
    // v0.6 additive: propinas opt-in (default off) and the offered percents.
    settings: { tipsEnabled: Boolean(m.tips_enabled), tipPercents: [10, 15, 20] },
    createdAt: iso(m.created_at),
    updatedAt: iso(m.updated_at),
  };
}

function bankView(b) {
  if (!b) return null;
  return {
    id: b.id,
    holderName: b.holder_name,
    entity: b.entity,
    clabeMasked: maskClabe(b.clabe),
    alias: b.alias,
    status: b.status === 'SUBMITTING' ? 'SUBMISSION_UNKNOWN' : b.status,
    errorMessage: b.error_message || null,
    demo: Boolean(b.is_demo),
    submittedAt: iso(b.submitted_at),
    lastCheckedAt: iso(b.last_checked_at),
  };
}

/**
 * What the app may do about the bank account right now (contract §3):
 *   'not_applicable'           no profile yet
 *   'allowed'                  no account, or the current one ERROR/REJECTED
 *   'locked'                   PENDING/PROCESSING/ACTIVE
 *   'blocked_unknown_outcome'  SUBMITTING/SUBMISSION_UNKNOWN: never offer a retry
 */
function bankSubmission(state) {
  switch (state) {
    case 'needs_profile':
      return 'not_applicable';
    case 'needs_bank_account':
    case 'error':
      return 'allowed';
    case 'submission_unknown':
      return 'blocked_unknown_outcome';
    default:
      return 'locked';
  }
}

/**
 * Authoritative recovery guidance (contract §3.1). Derived only from what the
 * server KNOWS: Pey has no update, delete, list, lookup-by-CLABE or
 * idempotency endpoint, and does not document ERROR as terminal.
 *   canResubmit      a new registration (fresh POST) may be offered now
 *   sameClabeAllowed that registration may reuse the current CLABE
 *                    (false: it may already exist at Pey; only a different CLABE)
 *   canCorrect       the app may offer "Corregir datos" (prefill holder/entity, empty CLABE)
 *   autoResolution   'polling' | 'activation_webhook_only' | 'none'
 *   manualReconciliation  only Pey support / the portal can settle (this CLABE)
 */
function recoveryView(state, bank, { webhooks }) {
  const base = { canResubmit: false, sameClabeAllowed: false, canCorrect: false, autoResolution: 'none', manualReconciliation: false, reason: state };
  switch (state) {
    case 'needs_profile':
      return { ...base, reason: 'no_profile' };
    case 'needs_bank_account':
      return { ...base, canResubmit: true, sameClabeAllowed: true, reason: 'no_account' };
    case 'pending':
    case 'processing':
      return { ...base, autoResolution: 'polling', reason: 'in_review' };
    case 'active':
      return { ...base, reason: 'active' };
    case 'error':
      if (bank && bank.status === 'REJECTED') {
        // Pey refused the request with a documented 400. That it created
        // nothing is not documented, so this CLABE stays reserved; a
        // different CLABE may be submitted.
        return { ...base, canResubmit: true, sameClabeAllowed: false, canCorrect: true, reason: 'provider_rejected' };
      }
      // Pey holds a record for this CLABE in ERROR. Not documented as
      // terminal; no delete/update. Re-registering THIS CLABE could
      // duplicate it, so only a different CLABE may be submitted, and fixing
      // this one is manual.
      return { ...base, canResubmit: true, sameClabeAllowed: false, canCorrect: true, manualReconciliation: true, reason: 'provider_error' };
    case 'submission_unknown':
      return { ...base, autoResolution: webhooks ? 'activation_webhook_only' : 'none', manualReconciliation: true, reason: 'unknown_outcome' };
    default:
      return base;
  }
}

function meView(merchant, bank, { emailVerified, capabilities, refreshAfterSeconds = 30 }) {
  const state = activationState(merchant, bank);
  const watching = state === 'pending' || state === 'processing' || state === 'submission_unknown';
  return {
    merchant: merchantView(merchant, { emailVerified }),
    bankAccount: bankView(bank),
    activation: {
      state,
      paymentsEnabled: state === 'active' && capabilities?.paymentMode !== 'unconfigured',
      errorMessage: state === 'error' ? (bank && bank.error_message) || null : null,
      // v0.5 additive fields (older clients ignore them).
      catalogEnabled: true, // products work in every state; only charging needs ACTIVE
      bankAccountOptional: true, // social-first: the merchant may skip bank activation
      bankSubmission: bankSubmission(state),
      refreshAfterSeconds: watching ? refreshAfterSeconds : null,
      recovery: recoveryView(state, bank, { webhooks: Boolean(capabilities && capabilities.webhooks) }),
    },
    capabilities,
  };
}

function productView(p) {
  return {
    id: p.id,
    name: p.name,
    size: p.size || null,
    color: p.color || null,
    priceCents: p.price_cents,
    icon: p.icon,
    photoPath: p.photo_path || null,
    external: p.external || null,
    trackStock: p.track_stock,
    stockQuantity: p.stock_quantity == null ? null : p.stock_quantity,
    quickAccess: p.quick_access,
    categoryId: p.category_id || null,
    sortOrder: p.sort_order,
    archived: p.archived_at != null,
    hidden: p.hidden_at != null,
    createdAt: iso(p.created_at),
    updatedAt: iso(p.updated_at),
  };
}

function failureReason(charge) {
  if (!charge) return null;
  if (charge.status === 'unknown') return 'unknown_outcome';
  if (charge.status !== 'failed') return null;
  const e = charge.provider_error || {};
  return e.retry === 'safe' ? 'provider_unavailable' : 'provider_rejected';
}

function saleView(sale, items, charge) {
  const payable = sale.status === 'awaiting_payment' || sale.status === 'expired';
  return {
    id: sale.id,
    number: sale.number,
    kind: sale.kind,
    status: sale.status,
    totalCents: sale.total_cents,
    // v0.6 additive breakdown. totalCents (= QR amount) = subtotalCents + tipCents.
    // Sales created before v0.6 report tip mode 'none', tipCents 0 and subtotal = total.
    subtotalCents: sale.subtotal_cents == null ? sale.total_cents - (sale.tip_cents || 0) : sale.subtotal_cents,
    tipCents: sale.tip_cents || 0,
    // How the tip was chosen: mode 'none' | 'percent' (basisPoints, 1500 = 15 %) | 'amount'.
    tip: { mode: sale.tip_mode || 'none', basisPoints: sale.tip_basis_points == null ? null : sale.tip_basis_points },
    concept: sale.concept,
    demo: Boolean(sale.is_demo),
    items: (items || [])
      .slice()
      .sort((a, b) => a.line_no - b.line_no)
      .map((i) => ({
        productId: i.product_id,
        external: i.external || null,
        name: i.name_snapshot,
        size: i.size_snapshot || null,
        color: i.color_snapshot || null,
        icon: i.icon_snapshot,
        unitPriceCents: i.unit_price_cents,
        quantity: i.quantity,
        lineTotalCents: i.line_total_cents,
        categorySnapshotVersion: i.category_snapshot_version || null,
        categoryId: i.category_id_snapshot || null,
        categoryName: i.category_name_snapshot || null,
        categoryIcon: i.category_icon_snapshot || null,
      })),
    charge: charge
      ? {
          qrString: payable ? charge.qr_string || null : null,
          expiresAt: iso(charge.expires_at),
          status: charge.status,
          failureReason: failureReason(charge),
        }
      : null,
    paidAt: iso(sale.paid_at),
    paymentIssues: Array.isArray(sale.payment_issues) ? sale.payment_issues : [],
    // v0.9.1: local cancellation history; kept when a late verified payment arrives.
    cancelledAt: iso(sale.cancelled_at),
    createdAt: iso(sale.created_at),
    updatedAt: iso(sale.updated_at),
  };
}

module.exports = { activationState, meView, merchantView, bankView, productView, saleView, iso };
