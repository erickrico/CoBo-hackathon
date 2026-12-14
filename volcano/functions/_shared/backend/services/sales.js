'use strict';

const db = require('../db');
const shopify = require('./shopify');
const woocommerce = require('./woocommerce');
const commerce = require('./commerce');
const { merchantEligibility } = require('../merchant-eligibility');
const { checkMode, requirePilot, isMultiCharge, pilotCapacity } = require('../live-pilot');
const { err, isUniqueViolation } = require('../errors');
const { Checker, requestHash, UUID_RE, MAX_CENTS } = require('../validate');
const { saleView, activationState } = require('../views');
const { log } = require('../http');
const { getMerchant, getCurrentBank, isPeyError } = require('./merchant');
const { reconcileCharge, SALE_COLS, CHARGE_COLS } = require('./payments');
const { PRODUCT_COLS, summarizeStock } = require('./catalog');
const { breakdown, MAX_BASIS_POINTS } = require('../tips');
const { resolvePeriod } = require('../periods');
const { summarizeCategories, VIRTUAL_CATEGORIES } = require('./category-reports');

const ITEM_COLS = 'id, sale_id, line_no, product_id, external, size_snapshot, color_snapshot, name_snapshot, icon_snapshot, unit_price_cents, quantity, line_total_cents, category_snapshot_version, category_id_snapshot, category_name_snapshot, category_icon_snapshot';

function parseCreate(input) {
  const c = new Checker(input);
  c.uuid('idempotencyKey');
  const kind = c.oneOf('kind', ['quick', 'itemized']);
  if (kind === 'quick') {
    c.int('amountCents', { min: 1, max: MAX_CENTS });
    c.str('concept', { optional: true, max: 40 });
  } else if (kind === 'itemized') {
    const items = c.input.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
      c.fail('items', '1 to 50 lines');
    } else {
      const merged = new Map();
      items.forEach((it, i) => {
        const id = it && typeof it.productId === 'string' ? it.productId.toLowerCase() : null;
        const qty = it && it.quantity;
        if (!id || !UUID_RE.test(id)) return c.fail(`items[${i}].productId`, 'must be a UUID');
        if (!Number.isSafeInteger(qty) || qty < 1 || qty > 999) return c.fail(`items[${i}].quantity`, '1 to 999');
        merged.set(id, (merged.get(id) || 0) + qty);
        return undefined;
      });
      for (const [id, qty] of merged) if (qty > 999) c.fail('items', `quantity for ${id} exceeds 999`);
      c.out.items = [...merged.entries()].map(([productId, quantity]) => ({ productId, quantity }));
    }
    c.str('concept', { optional: true, max: 40 });
  }
  const tip = parseTip(c);
  const out = c.done();
  out.tip = tip;
  return out;
}

/**
 * v0.6 `tip` (contract §5.1). Absent / null / {mode:'none'} = no tip, which is
 * what every pre-v0.6 client sends. Percent is integer basis points; amount is
 * integer centavos. Non-integers, strings, NaN/Infinity, ≤ 0 and unknown keys
 * are refused rather than reinterpreted.
 */
function parseTip(c) {
  const t = c.input.tip;
  if (t == null) return { mode: 'none' };
  if (typeof t !== 'object' || Array.isArray(t)) return c.fail('tip', 'must be an object'), null;
  const keys = Object.keys(t);
  const allowed = { none: ['mode'], percent: ['mode', 'basisPoints'], amount: ['mode', 'amountCents'] }[t.mode];
  if (!allowed) return c.fail('tip.mode', 'one of none, percent, amount'), null;
  const extra = keys.filter((k) => !allowed.includes(k));
  if (extra.length) return c.fail(`tip.${extra[0]}`, `not allowed with mode ${t.mode}`), null;
  if (t.mode === 'none') return { mode: 'none' };
  if (t.mode === 'percent') {
    const bp = t.basisPoints;
    if (!Number.isSafeInteger(bp) || bp < 1) return c.fail('tip.basisPoints', 'must be an integer >= 1 (1500 = 15%)'), null;
    if (bp > MAX_BASIS_POINTS) return c.fail('tip.basisPoints', 'too large'), null;
    return { mode: 'percent', basisPoints: bp };
  }
  const cents = t.amountCents;
  if (!Number.isSafeInteger(cents) || cents < 1) return c.fail('tip.amountCents', 'must be an integer >= 1'), null;
  if (cents > MAX_CENTS) return c.fail('tip.amountCents', `max ${MAX_CENTS}`), null;
  return { mode: 'amount', amountCents: cents };
}

async function loadSaleBundle(d, userId, saleId) {
  const sale = await db.selectOne(d, 'sales', SALE_COLS, (q) => q.eq('id', saleId).eq('user_id', userId));
  if (!sale) return null;
  const [items, charge] = await Promise.all([
    db.select(d, 'sale_items', ITEM_COLS, (q) => q.eq('sale_id', sale.id).eq('user_id', userId)),
    db.selectOne(d, 'charges', CHARGE_COLS, (q) => q.eq('sale_id', sale.id).eq('user_id', userId)),
  ]);
  return { sale, items, charge };
}

async function viewOf(d, userId, saleId) {
  const b = await loadSaleBundle(d, userId, saleId);
  if (!b) throw err.notFound('sale');
  return { sale: { ...saleView(b.sale, b.items, b.charge), shopifySync: await shopify.syncView(d, userId, saleId), woocommerceSync: await woocommerce.syncView(d, userId, saleId) } };
}

async function createSale({ deps, auth, input }) {
  const p = parseCreate(input);
  checkMode(deps, input.expectedPaymentMode);
  const d = deps.db;
  // The tip joins the hash only when there is one, so a retry of a pre-v0.6
  // request (or an explicit "Sin propina") keeps the identical hash.
  const hashed = { kind: p.kind, amountCents: p.amountCents || null, concept: p.concept || null, items: p.items || null };
  if (p.tip.mode !== 'none') hashed.tip = p.tip;
  const hash = requestHash(hashed);

  const prior = await db.selectOne(d, 'sales', 'id, request_hash, is_demo', (q) =>
    q.eq('user_id', auth.userId).eq('idempotency_key', p.idempotencyKey),
  );
  if (prior) {
    if (prior.is_demo !== Boolean(deps.pey.demo) || prior.request_hash !== hash) throw err.idempotencyConflict();
    return viewOf(d, auth.userId, prior.id);
  }

  const merchant = await getMerchant(d, auth.userId);
  if (!merchant) throw err.profileRequired();
  const bank = await getCurrentBank(deps, auth.userId);
  const state = activationState(merchant, bank);
  if (state !== 'active') throw err.paymentsDisabled(state);
  const eligibility = merchantEligibility(merchant, bank, auth.userId);
  if (!eligibility.paymentsEligible) throw err.paymentsDisabled(eligibility.reason);
  if (p.tip.mode !== 'none' && !merchant.tips_enabled) throw err.tipsDisabled();

  // Price snapshot from the server catalog; the client never sends prices.
  let lines = [];
  let total = p.amountCents || 0;
  if (p.kind === 'itemized') {
    const ids = p.items.map((i) => i.productId);
    let products = await db.select(d, 'products', PRODUCT_COLS, (q) =>
      q.eq('user_id', auth.userId).in('id', ids).is('archived_at', null),
    );
    const provider = commerce.cartProvider(products, p.tip);
    if (provider) {
      const adapter = provider === 'shopify' ? shopify : woocommerce;
      await adapter.importCatalog(deps, auth.userId);
      products = await db.select(d, 'products', PRODUCT_COLS, q => q.eq('user_id', auth.userId).in('id', ids).is('archived_at', null));
      commerce.cartProvider(products, p.tip);
      await adapter.validateItems(deps, auth.userId, p.items, products);
    }
    const byId = new Map(products.map((x) => [x.id, x]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) throw err.productUnavailable(missing);
    if (provider === 'woocommerce') await commerce.revalidateWoo(deps, auth.userId, p.items, products);
    lines = p.items.map((it, i) => {
      const prod = byId.get(it.productId);
      return {
        line_no: i + 1,
        product_id: prod.id,
        name_snapshot: prod.name,
        icon_snapshot: prod.icon,
        unit_price_cents: prod.price_cents,
        quantity: it.quantity,
        line_total_cents: prod.price_cents * it.quantity,
      };
    });
    total = lines.reduce((s, l) => s + l.line_total_cents, 0);
    if (total > MAX_CENTS) throw err.validation({ items: `total exceeds ${MAX_CENTS} cents` });
  }
  // Snapshot subtotal / tip / total. The QR amount is the total; the tip is
  // never an item line, so it never affects stock.
  const money = breakdown(total, p.tip);
  if (money.totalCents > MAX_CENTS) throw err.validation({ tip: `total with tip exceeds ${MAX_CENTS} cents` });
  total = money.totalCents;
  const concept = (p.concept || merchant.business_name).slice(0, 40);

  const pilot = deps.pey.demo ? null : await requirePilot(deps, auth.userId, bank.clabe, total);
  if (pilot && !isMultiCharge(pilot)) {
    // Original single-sale grant: unchanged behavior.
    const used = await db.selectOne(d, 'sales', 'id, idempotency_key, request_hash', (q) => q.eq('live_pilot_id', pilot.id));
    if (used) {
      if (used.idempotency_key !== p.idempotencyKey) throw err.paymentsDisabled('live_pilot_consumed');
      if (used.request_hash !== hash) throw err.idempotencyConflict();
      return viewOf(d, auth.userId, used.id);
    }
  } else if (pilot && !(await pilotCapacity(deps, pilot)).available) {
    // Same-key retries already returned above (prior lookup), so this is a new sale.
    throw err.paymentsDisabled('live_pilot_consumed');
  }
  if (pilot) {
    let remote;
    try {
      remote = await deps.pey.getBankAccount(bank.pey_bank_account_id, bank.clabe);
    } catch {
      throw err.providerUnavailable();
    }
    const holder = (name) => String(name || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toUpperCase();
    if (holder(remote.name) !== holder(bank.holder_name) || remote.bankAccountId !== bank.pey_bank_account_id || remote.codiStatus !== 'ACTIVE' ||
        !remote.clabeMatches || remote.entity !== bank.entity) throw err.paymentsDisabled('recipient_unverified');
  }
  let sale;
  try {
    sale = await db.insertOne(d, 'sales', {
      user_id: auth.userId,
      merchant_id: merchant.id,
      live_pilot_id: pilot?.id || null,
      kind: p.kind,
      status: 'creating',
      total_cents: total,
      subtotal_cents: money.subtotalCents,
      tip_cents: money.tipCents,
      tip_mode: money.mode,
      tip_basis_points: money.basisPoints,
      concept,
      idempotency_key: p.idempotencyKey,
      request_hash: hash,
      bank_account_id: bank.id,
      pey_bank_account_id: bank.pey_bank_account_id,
      is_demo: Boolean(deps.pey.demo),
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const raced = await db.selectOne(d, 'sales', 'id, request_hash, is_demo', (q) =>
      q.eq('user_id', auth.userId).eq('idempotency_key', p.idempotencyKey),
    );
    if (!raced && pilot) throw err.paymentsDisabled('live_pilot_consumed');
    if (!raced) throw e;
    if (raced.is_demo !== Boolean(deps.pey.demo) || raced.request_hash !== hash) throw err.idempotencyConflict();
    return viewOf(d, auth.userId, raced.id);
  }

  // One database statement: all immutable lines (including category snapshots)
  // persist together, or none do. No provider request precedes this write.
  if (lines.length) await db.run(d.insert('sale_items', lines.map((l) => ({ ...l, sale_id: sale.id, user_id: auth.userId }))), 'insert sale_items');

  // Persist the attempt BEFORE calling Pey: a crash or timeout leaves a record.
  const expirationSeconds = deps.config.qrExpirationSeconds;
  const requestedAt = deps.now();
  const charge = await db.insertOne(d, 'charges', {
    sale_id: sale.id,
    user_id: auth.userId,
    status: 'requesting',
    amount_cents: total,
    pey_bank_account_id: bank.pey_bank_account_id,
    num_ref: String(sale.number % 10000000),
    expiration_seconds: expirationSeconds,
    requested_at: requestedAt.toISOString(),
    reconcile_until: new Date(requestedAt.getTime() + (expirationSeconds + deps.config.reconcileWindowSeconds) * 1000).toISOString(),
  });

  let qr;
  try {
    qr = await deps.pey.createQr({
      bankAccountId: bank.pey_bank_account_id,
      amountCents: total,
      concept,
      expirationSeconds,
      numRef: charge.num_ref,
      metadata: { saleId: sale.id, chargeId: charge.id },
    });
  } catch (e) {
    const knownRefusal = e?.category === 'invalid_input' || (e?.httpStatus === 400 &&
      ['INVALID_REQUEST', 'INVALID_AMOUNT', 'INVALID_PARAMETER', 'INVALID_STATE', 'PEY_CONSISTENCY_ERROR'].includes(e.peyType));
    const retry = isPeyError(e) && (deps.pey.demo || knownRefusal) ? e.retry : 'unknown_outcome';
    const providerError = { retry, category: e?.category || null, httpStatus: e?.httpStatus || null, peyType: e?.peyType || null };
    log('warn', 'pey createQr failed', { saleId: sale.id, retry, category: e && e.category });
    if (retry === 'no' || retry === 'safe') {
      await db.update(d, 'charges', { status: 'failed', provider_error: providerError }, (q) => q.eq('id', charge.id));
      await db.update(d, 'sales', { status: 'creation_failed' }, (q) => q.eq('id', sale.id).eq('status', 'creating'));
    } else {
      // Unknown outcome (timeout / 5xx / 429 after send): never replay; keep
      // the attempt and let reconciliation watch the merchant's account.
      await db.update(d, 'charges', { status: 'unknown', provider_error: providerError }, (q) => q.eq('id', charge.id));
      await db.update(d, 'sales', { status: 'creation_unknown' }, (q) => q.eq('id', sale.id).eq('status', 'creating'));
    }
    return viewOf(d, auth.userId, sale.id);
  }

  const expiresAt = new Date(requestedAt.getTime() + expirationSeconds * 1000);
  await db.update(
    d,
    'charges',
    { status: 'active', pey_qr_id: qr.qrId, qr_string: qr.qrString, expires_at: expiresAt.toISOString() },
    (q) => q.eq('id', charge.id).eq('status', 'requesting'),
  );
  await db.update(d, 'sales', { status: 'awaiting_payment' }, (q) => q.eq('id', sale.id).eq('status', 'creating'));
  return viewOf(d, auth.userId, sale.id);
}

async function getSale({ deps, auth, input }) {
  const c = new Checker(input);
  c.uuid('saleId');
  const { saleId } = c.done();
  const b = await loadSaleBundle(deps.db, auth.userId, saleId);
  if (!b || !deps.pey || b.sale.is_demo !== Boolean(deps.pey.demo)) throw err.notFound('sale');
  const { sale, charge } = b;
  if (['awaiting_payment', 'expired', 'cancelled'].includes(sale.status) && charge && charge.pey_qr_id) {
    const within = !charge.reconcile_until || new Date(charge.reconcile_until).getTime() > deps.now().getTime();
    const last = charge.last_reconciled_at ? new Date(charge.last_reconciled_at).getTime() : 0;
    if (within && deps.now().getTime() - last >= deps.config.pollMinIntervalMs) {
      try {
        await reconcileCharge(deps, { sale, charge, source: 'poll' });
      } catch (e) {
        // Reads are best effort here; the scheduler reconciles too.
        log('warn', 'poll reconcile failed', { saleId: sale.id, retry: e && e.retry, category: e && e.category });
      }
    }
  }
  return viewOf(deps.db, auth.userId, saleId);
}

async function listSales({ deps, auth, input }) {
  const c = new Checker(input);
  const limit = c.int('limit', { optional: true, min: 1, max: 50 }) || 30;
  const before = c.str('before', { optional: true, max: 40 });
  if (before && Number.isNaN(Date.parse(before))) c.fail('before', 'must be an ISO timestamp');
  const status = c.oneOf('status', ['paid', 'awaiting_payment', 'expired', 'cancelled'], { optional: true });
  c.done();
  const d = deps.db;
  const mode = deps.config.ledgerMode || (deps.pey && (deps.pey.demo ? 'demo' : 'live'));
  if (mode !== 'demo' && mode !== 'live') return { sales: [], nextCursor: null };
  const sales = await db.select(d, 'sales', SALE_COLS, (q) => {
    let b = q.eq('user_id', auth.userId).eq('is_demo', mode === 'demo');
    if (status) b = b.eq('status', status);
    if (before) b = b.lt('created_at', new Date(before).toISOString());
    return b.order('created_at', { ascending: false }).limit(limit);
  });
  if (sales.length === 0) return { sales: [], nextCursor: null };
  const ids = sales.map((s) => s.id);
  const [items, charges] = await Promise.all([
    db.select(d, 'sale_items', `${ITEM_COLS}`, (q) => q.eq('user_id', auth.userId).in('sale_id', ids)),
    db.select(d, 'charges', CHARGE_COLS, (q) => q.eq('user_id', auth.userId).in('sale_id', ids)),
  ]);
  const view = sales.map((s) =>
    saleView(
      s,
      items.filter((i) => i.sale_id === s.id),
      charges.find((ch) => ch.sale_id === s.id) || null,
    ),
  );
  return { sales: view, nextCursor: sales.length === limit ? view[view.length - 1].createdAt : null };
}

// ---------- v0.9 pending payments (docs/contracts/pending-payments.md §3) ----------

const OPEN_STATUSES = ['creating', 'awaiting_payment', 'creation_unknown'];
const RESOLVED_STATUSES = ['paid', 'expired'];
const PENDING_PAGE = 50;
const PENDING_REFRESH_MAX = 5;

async function viewsOf(d, userId, sales) {
  if (!sales.length) return [];
  const ids = sales.map((x) => x.id);
  const [items, charges] = await Promise.all([
    db.select(d, 'sale_items', ITEM_COLS, (q) => q.eq('user_id', userId).in('sale_id', ids)),
    db.select(d, 'charges', CHARGE_COLS, (q) => q.eq('user_id', userId).in('sale_id', ids)),
  ]);
  return sales.map((x) => saleView(x, items.filter((i) => i.sale_id === x.id), charges.find((ch) => ch.sale_id === x.id) || null));
}

/**
 * Open sales plus recently resolved ones, for "Cobros pendientes". Reads are
 * last known state; `refresh: true` reconciles a bounded few with the provider.
 */
async function pendingSales({ deps, auth, input }) {
  const c = new Checker(input);
  const got = c.int('recentHours', { optional: true, min: 0, max: 24 });
  const recentHours = got == null ? 0 : got;
  const refresh = c.bool('refresh', { optional: true, dflt: false });
  c.done();
  const d = deps.db;
  const serverTime = deps.now().toISOString();
  const mode = deps.config.ledgerMode || (deps.pey && (deps.pey.demo ? 'demo' : 'live'));
  if (mode !== 'demo' && mode !== 'live') return { open: [], recent: [], serverTime, refreshed: 0 };
  const since = new Date(deps.now().getTime() - recentHours * 3600 * 1000).toISOString();
  const load = () => Promise.all([
    db.select(d, 'sales', SALE_COLS, (q) => q.eq('user_id', auth.userId).eq('is_demo', mode === 'demo').in('status', OPEN_STATUSES)
      .order('created_at', { ascending: false }).limit(PENDING_PAGE)),
    recentHours > 0
      ? db.select(d, 'sales', SALE_COLS, (q) => q.eq('user_id', auth.userId).eq('is_demo', mode === 'demo').in('status', RESOLVED_STATUSES)
        .gte('created_at', since).order('created_at', { ascending: false }).limit(PENDING_PAGE))
      : [],
  ]);
  let [open, recent] = await load();

  let refreshed = 0;
  if (refresh && deps.pey && Boolean(deps.pey.demo) === (mode === 'demo')) {
    const candidates = [...open.filter((x) => x.status === 'awaiting_payment'), ...recent.filter((x) => x.status === 'expired')];
    const charges = candidates.length
      ? await db.select(d, 'charges', CHARGE_COLS, (q) => q.eq('user_id', auth.userId).in('sale_id', candidates.map((x) => x.id)))
      : [];
    const nowMs = deps.now().getTime();
    for (const sale of candidates) {
      if (refreshed >= PENDING_REFRESH_MAX) break;
      const charge = charges.find((ch) => ch.sale_id === sale.id);
      if (!charge || !charge.pey_qr_id) continue;
      if (charge.reconcile_until && new Date(charge.reconcile_until).getTime() <= nowMs) continue;
      const last = charge.last_reconciled_at ? new Date(charge.last_reconciled_at).getTime() : 0;
      if (nowMs - last < deps.config.pollMinIntervalMs) continue;
      refreshed += 1;
      try {
        await reconcileCharge(deps, { sale, charge, source: 'poll' });
      } catch (e) {
        log('warn', 'pending refresh reconcile failed', { saleId: sale.id, retry: e && e.retry, category: e && e.category });
      }
    }
    if (refreshed) [open, recent] = await load();
  }
  const [openViews, recentViews] = await Promise.all([viewsOf(d, auth.userId, open), viewsOf(d, auth.userId, recent)]);
  // Only charges that can still be paid on screen. The TTL itself is unchanged.
  const nowMs = deps.now().getTime();
  const stillOpen = openViews.filter((v) => v.status !== 'awaiting_payment' || !v.charge || !v.charge.expiresAt || new Date(v.charge.expiresAt).getTime() > nowMs);
  return { open: stillOpen, recent: recentViews, serverTime, refreshed };
}

// ---------- v0.9.1 local cancellation (docs/contracts/pending-payments.md §3a) ----------

function notCancellable(status) {
  if (status === 'paid') return err.saleNotCancellable('paid', status);
  if (status === 'creating' || status === 'creation_unknown') return err.saleNotCancellable('unresolved', status);
  if (status === 'expired') return err.saleNotCancellable('expired', status);
  return err.saleNotCancellable('not_payable', status);
}

/**
 * CoBo-only cancellation of a known, unpaid, still-payable sale. Never calls
 * Pey to cancel: the QR stays payable at the provider until its original
 * expiry, and a verified late payment still turns the sale paid.
 */
async function cancelSale({ deps, auth, input }) {
  const c = new Checker(input);
  c.uuid('saleId');
  const { saleId } = c.done();
  const d = deps.db;
  const mode = deps.config.ledgerMode || (deps.pey && (deps.pey.demo ? 'demo' : 'live'));
  let b = await loadSaleBundle(d, auth.userId, saleId);
  if (!b || (mode !== 'demo' && mode !== 'live') || Boolean(b.sale.is_demo) !== (mode === 'demo')) throw err.notFound('sale');

  const revoke = async () => {
    await db.update(d, 'payment_shares', { revoked_at: deps.now().toISOString() }, (q) => q.eq('sale_id', saleId).eq('user_id', auth.userId).is('revoked_at', null));
  };
  const result = async (alreadyCancelled) => {
    const v = await viewOf(d, auth.userId, saleId);
    return {
      ...v,
      cancellation: {
        cancelledAt: v.sale.cancelledAt,
        alreadyCancelled,
        linkRevoked: true,
        providerQrRevoked: false,
        payableUntil: v.sale.charge ? v.sale.charge.expiresAt : null,
      },
    };
  };

  if (b.sale.status === 'cancelled') {
    await revoke(); // repairs a crash between the two writes
    return result(true);
  }
  if (b.sale.status !== 'awaiting_payment') throw notCancellable(b.sale.status);
  const { sale, charge } = b;
  if (!charge || !charge.pey_qr_id || charge.status !== 'active' || sale.recipient_disputed) throw err.saleNotCancellable('not_payable', sale.status);
  if (!charge.expires_at || new Date(charge.expires_at).getTime() <= deps.now().getTime()) throw err.saleNotCancellable('expired', sale.status);

  // Best effort: do not hide a payment that already arrived.
  const last = charge.last_reconciled_at ? new Date(charge.last_reconciled_at).getTime() : 0;
  if (deps.pey && deps.now().getTime() - last >= deps.config.pollMinIntervalMs) {
    try {
      await reconcileCharge(deps, { sale, charge, source: 'poll' });
    } catch (e) {
      log('warn', 'cancel pre-read failed', { saleId, retry: e && e.retry, category: e && e.category });
    }
  }
  const rows = await db.update(d, 'sales', { status: 'cancelled' }, (q) =>
    q.eq('id', saleId).eq('user_id', auth.userId).eq('status', 'awaiting_payment').eq('recipient_disputed', false));
  if (!rows.length) {
    b = await loadSaleBundle(d, auth.userId, saleId);
    if (b && b.sale.status === 'cancelled') {
      await revoke();
      return result(true); // a concurrent cancel won
    }
    if (!b) throw err.notFound('sale');
    throw notCancellable(b.sale.status);
  }
  await revoke();
  log('info', 'sale cancelled locally', { saleId });
  return result(false);
}

// ---------- v0.6 Ventas reporting (contract §5.2) ----------

/** Status groups. Only `paid` is money the server verified as received. */
const STATUS_GROUPS = Object.freeze({
  paid: ['paid'],
  pending: ['creating', 'awaiting_payment'],
  not_paid: ['expired', 'creation_failed', 'cancelled'],
  review: ['creation_unknown'],
});
const REPORT_PAGE_MAX = 50;
const SUMMARY_PAGE = 1000;
const SUMMARY_MAX_ROWS = 20000;
const CURSOR_RE = /^n([1-9][0-9]{0,9})$/;

/** Strips LIKE metacharacters (no escape semantics are documented for the query API). */
function conceptPattern(raw) {
  if (raw == null) return null;
  const term = String(raw).replace(/[%_\\]/g, ' ').trim().replace(/\s+/g, ' ');
  return term ? `%${term}%` : null;
}

function parseReport(input) {
  const c = new Checker(input);
  const period = c.input.period && typeof c.input.period === 'object' && !Array.isArray(c.input.period) ? c.input.period : null;
  let range = null;
  if (!period) c.fail('period', 'required');
  else range = resolvePeriod(period, (f, r) => (c.fail(f, r), null));
  const status = c.oneOf('status', Object.keys(STATUS_GROUPS), { optional: true });
  const concept = c.str('concept', { optional: true, max: 40 });
  const tip = c.oneOf('tip', ['with_tip', 'without_tip'], { optional: true });
  const limit = c.int('limit', { optional: true, min: 1, max: REPORT_PAGE_MAX }) || 30;
  const cursorRaw = c.input.cursor;
  let cursor = null;
  if (cursorRaw != null) {
    const m = typeof cursorRaw === 'string' ? CURSOR_RE.exec(cursorRaw) : null;
    if (!m) c.fail('cursor', 'invalid cursor');
    else cursor = Number(m[1]);
  }
  const includeSummary = c.bool('includeSummary', { optional: true, dflt: true });
  let categoryKey = c.input.categoryKey;
  if (categoryKey != null && !Object.hasOwn(VIRTUAL_CATEGORIES, categoryKey)) categoryKey = c.uuid('categoryKey');
  const includeCategorySummary = c.bool('includeCategorySummary', { optional: true, dflt: false }) || categoryKey != null;
  c.done();
  return { range, status, pattern: conceptPattern(concept), tip, limit, cursor, includeSummary, categoryKey, includeCategorySummary };
}

/** Owner + ledger mode + period + concept + tip. Status and cursor are added by callers. */
function scoped(q, { userId, mode, range, pattern, tip }) {
  let b = q
    .eq('user_id', userId)
    .eq('is_demo', mode === 'demo')
    .gte('created_at', new Date(range.fromMs).toISOString())
    .lt('created_at', new Date(range.toMs).toISOString());
  if (pattern) b = b.ilike('concept', pattern);
  if (tip === 'with_tip') b = b.gt('tip_cents', 0);
  if (tip === 'without_tip') b = b.eq('tip_cents', 0);
  return b;
}

const emptyBucket = () => ({ count: 0, subtotalCents: 0, tipCents: 0, totalCents: 0 });

/**
 * Aggregates EVERY persisted sale matching the filters (not just one page),
 * walking the stable number-desc keyset. Bounded; `complete: false` if capped.
 */
async function summarize(d, f) {
  const groups = Object.fromEntries(Object.keys(STATUS_GROUPS).map((k) => [k, emptyBucket()]));
  const groupOf = new Map(Object.entries(STATUS_GROUPS).flatMap(([g, sts]) => sts.map((st) => [st, g])));
  let paidWithTip = 0;
  let averageTipSampleCount = 0;
  let rateSum = 0;
  let rateCorrection = 0;
  const result = (complete) => ({ groups, paidWithTip, complete, rows, averageTipSampleCount,
    averageTipBasisPoints: complete && averageTipSampleCount > 0 && averageTipSampleCount === paidWithTip
      ? Math.round(rateSum / averageTipSampleCount) : null });
  let before = null;
  let rows = 0;
  for (;;) {
    const page = await db.select(d, 'sales', 'number, status, subtotal_cents, tip_cents, total_cents', (q) => {
      let b = scoped(q, f);
      if (before != null) b = b.lt('number', before);
      return b.order('number', { ascending: false }).limit(SUMMARY_PAGE);
    });
    for (const r of page) {
      const g = groups[groupOf.get(r.status)];
      if (!g) continue;
      const tip = r.tip_cents || 0;
      g.count += 1;
      g.tipCents += tip;
      g.totalCents += r.total_cents;
      g.subtotalCents += r.subtotal_cents == null ? r.total_cents - tip : r.subtotal_cents;
      if (r.status === 'paid' && tip > 0) {
        paidWithTip += 1;
        const subtotal = r.subtotal_cents == null ? r.total_cents - tip : r.subtotal_cents;
        if (subtotal > 0) {
          averageTipSampleCount += 1;
          // Compensated sum of per-sale effective rates, no per-sale rounding.
          // Fixed amount tips participate exactly like percentage tips.
          const adjusted = (10000 * tip / subtotal) - rateCorrection;
          const next = rateSum + adjusted;
          rateCorrection = (next - rateSum) - adjusted;
          rateSum = next;
        }
      }
    }
    rows += page.length;
    if (page.length < SUMMARY_PAGE) return result(true);
    if (rows >= SUMMARY_MAX_ROWS) return result(false);
    before = page[page.length - 1].number;
  }
}

async function reportSales({ deps, auth, input }) {
  const p = parseReport(input);
  const d = deps.db;
  if (p.categoryKey && !Object.hasOwn(VIRTUAL_CATEGORIES, p.categoryKey)) {
    const category = await db.selectOne(d, 'categories', 'id', (q) => q.eq('user_id', auth.userId).eq('id', p.categoryKey));
    if (!category) throw err.notFound('category');
  }
  const mode = deps.config.ledgerMode || (deps.pey && (deps.pey.demo ? 'demo' : 'live'));
  const period = {
    kind: p.range.kind,
    from: new Date(p.range.fromMs).toISOString(),
    to: new Date(p.range.toMs).toISOString(),
    timeZone: p.range.timeZone,
    date: p.range.date || null,
  };
  const wantSummary = p.includeSummary && !p.categoryKey;
  const emptySummary = (stock) => ({
    paid: emptyBucket(), pending: emptyBucket(), notPaid: emptyBucket(), review: emptyBucket(),
    tips: { paidSalesWithTip: 0, tipCents: 0, averageTipBasisPoints: null, averageTipSampleCount: 0 },
    lowStockCount: stock.lowStockCount,
    outOfStockCount: stock.outOfStockCount,
    complete: true,
  });
  if (mode !== 'demo' && mode !== 'live') {
    const stock = wantSummary ? await summarizeStock(d, auth.userId) : null;
    return { period, sales: [], nextCursor: null, summary: wantSummary ? emptySummary(stock) : null,
      categorySummary: p.includeCategorySummary ? { buckets: [], complete: true } : null };
  }
  const f = { userId: auth.userId, mode, range: p.range, pattern: p.pattern, tip: p.tip };

  const [page, sum, stock, categorySummary] = await Promise.all([
    db.select(d, p.categoryKey ? 'sale_category_totals' : 'sales',
      p.categoryKey ? 'sale_id, number, attributed_subtotal_cents, category_data_complete' : SALE_COLS, (q) => {
      let b = scoped(q, f);
      if (p.categoryKey) b = b.eq('category_key', p.categoryKey);
      if (p.status) b = b.in('status', STATUS_GROUPS[p.status]);
      if (p.cursor != null) b = b.lt('number', p.cursor);
      return b.order('number', { ascending: false }).limit(p.limit);
    }),
    wantSummary ? summarize(d, f) : null,
    wantSummary ? summarizeStock(d, auth.userId) : null,
    p.includeCategorySummary ? summarizeCategories(d, (q) => scoped(q, f), STATUS_GROUPS) : null,
  ]);

  let sales = page;
  if (p.categoryKey && page.length) {
    const records = await db.select(d, 'sales', SALE_COLS, (q) => scoped(q, f).in('id', page.map((r) => r.sale_id)).limit(p.limit));
    const byId = new Map(records.map((r) => [r.id, r]));
    sales = page.map((r) => byId.get(r.sale_id)).filter(Boolean);
  }

  let view = [];
  if (sales.length) {
    const ids = sales.map((x) => x.id);
    const [items, charges] = await Promise.all([
      db.select(d, 'sale_items', ITEM_COLS, (q) => q.eq('user_id', auth.userId).in('sale_id', ids)),
      db.select(d, 'charges', CHARGE_COLS, (q) => q.eq('user_id', auth.userId).in('sale_id', ids)),
    ]);
    view = sales.map((x) => saleView(x, items.filter((i) => i.sale_id === x.id), charges.find((ch) => ch.sale_id === x.id) || null));
    if (p.categoryKey) {
      const attribution = new Map(page.map((r) => [r.sale_id, r]));
      view = view.map((sale) => ({ ...sale,
        categorySubtotalCents: attribution.get(sale.id).attributed_subtotal_cents,
        categoryAttributionComplete: attribution.get(sale.id).category_data_complete,
      }));
    }
  }
  let summary = null;
  if (sum) {
    summary = {
      paid: sum.groups.paid,
      pending: sum.groups.pending,
      notPaid: sum.groups.not_paid,
      review: sum.groups.review,
      // "Propinas": only tips on verified-paid sales count as received.
      tips: { paidSalesWithTip: sum.paidWithTip, tipCents: sum.groups.paid.tipCents,
        averageTipBasisPoints: sum.averageTipBasisPoints, averageTipSampleCount: sum.averageTipSampleCount },
      lowStockCount: stock.lowStockCount,
      outOfStockCount: stock.outOfStockCount,
      complete: sum.complete,
    };
  }
  return {
    period,
    sales: view,
    nextCursor: page.length === p.limit ? `n${page[page.length - 1].number}` : null,
    summary,
    categorySummary,
  };
}

module.exports = { createSale, getSale, listSales, reportSales, pendingSales, cancelSale, loadSaleBundle, conceptPattern, STATUS_GROUPS };
