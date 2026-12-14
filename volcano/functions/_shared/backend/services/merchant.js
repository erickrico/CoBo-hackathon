'use strict';

const db = require('../db');
const { activationAccess } = require('../merchant-eligibility');
const { getPilot, checkMode, requirePilot } = require('../live-pilot');
const { err, isUniqueViolation } = require('../errors');
const { Checker, isValidClabe, requestHash, PHONE_RE, EMAIL_RE } = require('../validate');
const { meView } = require('../views');
const { log } = require('../http');
const { accountEmail } = require('../account');

const MERCHANT_COLS = 'id, user_id, full_name, business_name, phone_e164, phone_verified_at, email, tips_enabled, created_at, updated_at';
const BANK_COLS =
  'id, user_id, merchant_id, holder_name, entity, clabe, alias, status, pey_bank_account_id, error_message, is_current, is_demo, idempotency_key, request_hash, submitted_at, last_checked_at, activated_at, created_at, updated_at';

const LOCKED_STATUSES = new Set(['SUBMITTING', 'PENDING', 'PROCESSING', 'ACTIVE']);
const REFRESHABLE = new Set(['PENDING', 'PROCESSING']);

/**
 * Pey's documented 400 `type`s for POST /bank-account (OpenAPI 2026-10-20).
 * A 400 with one of these is a KNOWN refusal of the request, but Pey does not
 * document that nothing was created, so it never frees the CLABE.
 */
const DOCUMENTED_REGISTER_400 = new Set(['INVALID_REQUEST', 'INCOMPLETE_PARAMETERS', 'INVALID_PARAMETER', 'INVALID_CLABE']);

/**
 * How a failed registerBankAccount call is recorded:
 *   'local'    the adapter refused the input before any network call
 *              (category invalid_input, no HTTP status): nothing was sent, the
 *              attempt row is dropped and the same CLABE may be retried.
 *   'rejected' Pey answered a documented 400 type: REJECTED. A different CLABE
 *              may follow; this CLABE stays reserved (creation not disproven).
 *   'unknown'  everything else: timeouts, network, 5xx, 429, malformed 2xx and
 *              every 4xx Pey does not document for this endpoint (401, 403,
 *              404, 409, 422, untyped or other-typed 400 ...): SUBMISSION_UNKNOWN.
 */
function classifyRegisterFailure(e) {
  if (!isPeyError(e)) return 'unknown';
  if (e.category === 'invalid_input' && e.httpStatus == null) return 'local';
  if (e.httpStatus === 400 && DOCUMENTED_REGISTER_400.has(e.peyType)) return 'rejected';
  return 'unknown';
}

/**
 * A CLABE may have at most one Pey registration attempt that reached Pey.
 * Pey has no idempotency key, no list, no update/delete endpoint, and does
 * not document that ERROR is terminal or how it treats a CLABE registered
 * twice, so re-registering such a CLABE could duplicate it at Pey/Banxico.
 * Same merchant: always checked (demo too, so the app sees live behavior).
 * Other merchants: checked for live rows (one Pey API key serves every
 * merchant); demo rows never reach Pey. Also enforced by a partial UNIQUE
 * index on live rows (migration 090).
 * @returns {Promise<null|'clabe_already_registered'|'clabe_unavailable'>}
 */
async function clabeRegistrationConflict(deps, userId, clabe) {
  // Every stored attempt reached Pey (local refusals are deleted), and no Pey
  // response documents "nothing was created", so every row reserves its CLABE.
  const own = await db.selectOne(deps.db, 'bank_accounts', 'id', (q) =>
    q.eq('clabe', clabe).eq('user_id', userId).eq('is_demo', Boolean(deps.pey.demo)));
  if (own) return 'clabe_already_registered';
  if (!deps.pey.demo && await db.selectOne(deps.db, 'bank_accounts', 'id', (q) => q.eq('clabe', clabe).eq('is_demo', false))) {
    return 'clabe_unavailable';
  }
  return null;
}

function isPeyError(e) {
  return Boolean(e) && e.name === 'PeyError' && typeof e.retry === 'string';
}

/** True only with the PERSISTENT demo provider (PEY_MODE=demo): demo-controls works. */
function demoEnabled(deps) {
  return Boolean(deps.pey && deps.pey.demo === true && deps.pey.persistent === true && deps.pey.demoControls);
}

/**
 * Which payment provider this backend runs, independent of the client's
 * transport: a real HTTPS backend in 'demo' mode never moves money.
 */
function paymentMode(deps) {
  if (!deps.pey) return 'unconfigured';
  return deps.pey.demo === true ? 'demo' : 'live';
}

/**
 * Which provider the payment mode runs against. 'live' paymentMode covers both
 * real Pey environments, so clients must read this too: only 'production' can
 * move real money; 'sandbox' is Pey's test environment and must be labelled
 * as such. 'demo' never calls Pey.
 * @returns {'demo'|'sandbox'|'production'|'unconfigured'}
 */
function providerEnvironment(deps) {
  if (!deps.pey) return 'unconfigured';
  if (deps.pey.demo === true) return 'demo';
  const e = deps.config && deps.config.providerEnvironment;
  return e === 'sandbox' || e === 'production' ? e : 'unconfigured';
}

function capabilities(deps) {
  // Delivery is necessary, but each recovery destination must be verified independently.
  const email = Boolean(deps.config && deps.config.emailDelivery);
  return {
    paymentMode: paymentMode(deps), // 'demo' | 'live' | 'unconfigured'
    providerEnvironment: providerEnvironment(deps), // 'demo' | 'sandbox' | 'production' | 'unconfigured'
    demoControls: demoEnabled(deps),
    phoneOtp: false, // Volcano Auth has no phone/SMS method (contract §2)
    emailPasswordAuth: true,
    emailDelivery: email,
    emailVerification: email,
    passwordReset: email && Boolean(deps.config.passwordReset),
    emailChange: email && Boolean(deps.config.emailChange),
    accountDeletion: true, // self-service account-delete anonymizes profile & removes photos/devices while retaining ledger rows
    webhooks: deps.secrets.webhook.length > 0,
    pushDelivery: Boolean(deps.pushSender),
    cancelCharge: false, // Pey public API has no QR revocation
  };
}

function getMerchant(d, userId) {
  return db.selectOne(d, 'merchants', MERCHANT_COLS, (q) => q.eq('user_id', userId));
}

function getCurrentBank(deps, userId) {
  if (!deps.pey) return null;
  return db.selectOne(deps.db, 'bank_accounts', BANK_COLS, (q) => q.eq('user_id', userId).eq('is_current', true).eq('is_demo', Boolean(deps.pey.demo)));
}

/** Re-reads a PENDING/PROCESSING account from Pey (GET: safe). Returns the fresh row. */
async function refreshBankAccount(deps, bank) {
  if (!bank || !bank.pey_bank_account_id || !REFRESHABLE.has(bank.status)) return bank;
  if (!deps.pey || Boolean(deps.pey.demo) !== Boolean(bank.is_demo)) return bank;
  let remote;
  try {
    remote = await deps.pey.getBankAccount(bank.pey_bank_account_id);
  } catch (e) {
    log('warn', 'bank refresh failed', { bankAccountId: bank.id, retry: e && e.retry, category: e && e.category });
    return bank;
  }
  const patch = { last_checked_at: deps.now().toISOString() };
  if (remote.codiStatus && remote.codiStatus !== bank.status) patch.status = remote.codiStatus;
  if (remote.codiStatus === 'ERROR') patch.error_message = remote.errorMessage || null;
  const rows = await db.update(deps.db, 'bank_accounts', patch, (q) =>
    q.eq('id', bank.id).eq('user_id', bank.user_id).in('status', ['PENDING', 'PROCESSING']),
  );
  return rows[0] || (await db.selectOne(deps.db, 'bank_accounts', BANK_COLS, (q) => q.eq('id', bank.id)));
}

/**
 * `emailVerified` is true only when Volcano Auth reports the caller's account
 * email confirmed AND it is the email on the merchant profile. Any lookup
 * failure is "not verified" (fail closed).
 */
async function emailVerifiedFor(deps, auth, merchant) {
  if (!merchant || !merchant.email || typeof deps.lookupAccount !== 'function') return false;
  const account = await deps.lookupAccount(auth.accessToken);
  if (!account) {
    log('warn', 'account lookup failed', { user: auth.userId });
    return false;
  }
  return account.emailConfirmed && account.email === String(merchant.email).toLowerCase();
}

async function getMe({ deps, auth }) {
  const merchant = await getMerchant(deps.db, auth.userId);
  let bank = merchant ? await getCurrentBank(deps, auth.userId) : null;
  if (bank && REFRESHABLE.has(bank.status)) {
    const last = bank.last_checked_at ? new Date(bank.last_checked_at).getTime() : 0;
    if (deps.now().getTime() - last >= deps.config.bankRefreshMinIntervalMs) bank = await refreshBankAccount(deps, bank);
  }
  const emailVerified = await emailVerifiedFor(deps, auth, merchant);
  const caps = capabilities(deps);
  const pilot = caps.paymentMode === 'live' ? await getPilot(deps, auth.userId) : null;
  if (caps.paymentMode === 'live' && !pilot) caps.paymentMode = 'unconfigured';
  const response = meView(merchant, bank, {
    emailVerified,
    capabilities: caps,
    refreshAfterSeconds: Math.ceil(deps.config.bankRefreshMinIntervalMs / 1000),
  });
  const used = pilot ? await db.selectOne(deps.db, 'sales', 'id', (q) => q.eq('live_pilot_id', pilot.id)) : null;
  response.activation.access = activationAccess({
    merchant, bank, userId: auth.userId, providerReady: Boolean(deps.pey),
    demo: Boolean(deps.pey?.demo), pilot, pilotUsed: Boolean(used),
  });
  response.activation.paymentsEnabled = response.activation.access.paymentsEnabled;
  return response;
}

/**
 * The merchant email IS the signed-in account's email (Volcano Auth). The app
 * may echo it; a different address is refused (change it through the account
 * email-change flow instead). Only a session without a real account email
 * (anonymous) supplies it from input.
 *
 * `fullName` stays required: when a social provider supplies no name the app
 * asks the user for it. The server never derives it from the email, the
 * business name or the bank holder (contract §3).
 *
 * `phoneE164` is an OPTIONAL legacy contact (Pey needs no merchant phone):
 *   - key absent           → unchanged (kept on update, NULL on create)
 *   - `null` or `""`       → cleared
 *   - a string             → validated (`+52` + 10 digits) and stored
 * Never filled with a placeholder.
 */
function parseProfile(input, auth) {
  const c = new Checker(input);
  c.str('fullName', { min: 2, max: 120 });
  c.str('businessName', { min: 2, max: 60 });
  const raw = c.input;
  const phoneSent = Object.prototype.hasOwnProperty.call(raw, 'phoneE164');
  if (phoneSent && raw.phoneE164 != null && raw.phoneE164 !== '') {
    c.match('phoneE164', PHONE_RE, 'must be +52 followed by 10 digits');
  }
  const owned = accountEmail(auth);
  const sent = c.match('email', EMAIL_RE, 'invalid email', { max: 254, optional: Boolean(owned) });
  if (owned && sent && sent.toLowerCase() !== owned) c.fail('email', 'must match the signed-in account email');
  const out = c.done();
  out.email = owned || sent.toLowerCase();
  out.phoneSent = phoneSent;
  if (!phoneSent || out.phoneE164 === undefined) out.phoneE164 = null;
  return out;
}

async function upsertProfile({ deps, auth, input }) {
  const p = parseProfile(input, auth);
  const values = { full_name: p.fullName, business_name: p.businessName, email: p.email };
  if (p.phoneSent) values.phone_e164 = p.phoneE164;
  const existing = await getMerchant(deps.db, auth.userId);
  if (existing) {
    if (p.phoneSent && p.phoneE164 !== existing.phone_e164) values.phone_verified_at = null;
    await db.update(deps.db, 'merchants', values, (q) => q.eq('id', existing.id).eq('user_id', auth.userId));
  } else {
    try {
      await db.insertOne(deps.db, 'merchants', { ...values, user_id: auth.userId });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // concurrent first save: the row now exists, apply as update
      await db.update(deps.db, 'merchants', values, (q) => q.eq('user_id', auth.userId));
    }
  }
  return getMe({ deps, auth });
}

/**
 * v0.6: merchant settings (contract §3.2). Only `tipsEnabled` today; a field
 * that is absent is left unchanged. Profile upserts never touch settings.
 */
async function updateSettings({ deps, auth, input }) {
  const c = new Checker(input);
  c.bool('tipsEnabled');
  const p = c.done();
  const existing = await getMerchant(deps.db, auth.userId);
  if (!existing) throw err.profileRequired();
  if (Boolean(existing.tips_enabled) !== p.tipsEnabled) {
    await db.update(deps.db, 'merchants', { tips_enabled: p.tipsEnabled }, (q) => q.eq('id', existing.id).eq('user_id', auth.userId));
  }
  return getMe({ deps, auth });
}

function parseBank(input) {
  const c = new Checker(input);
  c.str('holderName', { min: 2, max: 255 });
  const clabe = c.match('clabe', /^[0-9]{18}$/, 'must be 18 digits', { trim: true });
  if (clabe && !isValidClabe(clabe)) c.fail('clabe', 'invalid control digit');
  c.oneOf('entity', ['PERSON', 'BUSINESS']);
  const confirmed = c.bool('ownershipConfirmed');
  if (confirmed === false) c.fail('ownershipConfirmed', 'must be true');
  c.uuid('idempotencyKey');
  // Accepted for v0.4 clients and IGNORED since v0.5: neither elapsed time nor
  // a user's acknowledgment proves an unknown POST failed at Pey.
  c.bool('acknowledgeUnknownPrevious', { optional: true, dflt: false });
  return c.done();
}

/**
 * Registers the merchant's receiving account with Pey. At most one POST per
 * idempotency key; an unknown outcome is persisted and never replayed.
 */
async function submitBankAccount({ deps, auth, input }) {
  const p = parseBank(input);
  checkMode(deps, input.expectedPaymentMode);
  const merchant = await getMerchant(deps.db, auth.userId);
  if (!merchant) throw err.profileRequired();
  const hash = requestHash({ holderName: p.holderName, clabe: p.clabe, entity: p.entity });

  const prior = await db.selectOne(deps.db, 'bank_accounts', BANK_COLS, (q) =>
    q.eq('user_id', auth.userId).eq('idempotency_key', p.idempotencyKey),
  );
  if (prior) {
    if (prior.is_demo !== Boolean(deps.pey.demo) || prior.request_hash !== hash) throw err.idempotencyConflict();
    if (prior.status === 'SUBMITTING') throw err.inProgress();
    if (prior.status === 'REJECTED' && prior.is_current) {
      throw err.providerRejected('PREVIOUSLY_REJECTED', prior.error_message || undefined);
    }
    return getMe({ deps, auth });
  }

  if (!deps.pey.demo) await requirePilot(deps, auth.userId, p.clabe);
  const current = await getCurrentBank(deps, auth.userId);
  if (current) {
    if (LOCKED_STATUSES.has(current.status)) throw err.bankAccountLocked(current.status.toLowerCase());
    if (current.status === 'SUBMISSION_UNKNOWN') {
      // Pey has no idempotency key, no list endpoint and no lookup by CLABE:
      // the earlier POST may have registered the account. Nothing the client
      // can send (acknowledgeUnknownPrevious, waiting) proves it did not, so
      // no new registration is accepted. Resolution: ACTIVE-webhook adoption
      // (jobs.adoptUnknownRegistration) or manual reconciliation with Pey.
      throw err.bankAccountLocked('submission_unknown');
    }
  }
  // Only REJECTED / ERROR remain here. A CLABE that may already exist at Pey
  // (ERROR included) is never registered again; a different CLABE is allowed.
  const conflict = await clabeRegistrationConflict(deps, auth.userId, p.clabe);
  if (conflict) throw err.bankAccountLocked(conflict);
  if (current) {
    // retire it (kept for audit)
    await db.update(deps.db, 'bank_accounts', { is_current: false }, (q) =>
      q.eq('id', current.id).eq('user_id', auth.userId).eq('is_current', true),
    );
  }
  const restoreCurrent = async () => {
    if (current) await db.update(deps.db, 'bank_accounts', { is_current: true }, (q) => q.eq('id', current.id).eq('user_id', auth.userId));
  };

  let row;
  try {
    row = await db.insertOne(deps.db, 'bank_accounts', {
      user_id: auth.userId,
      merchant_id: merchant.id,
      holder_name: p.holderName,
      entity: p.entity,
      clabe: p.clabe,
      alias: merchant.business_name,
      status: 'SUBMITTING',
      is_current: true,
      is_demo: Boolean(deps.pey.demo),
      idempotency_key: p.idempotencyKey,
      request_hash: hash,
      ownership_confirmed_at: deps.now().toISOString(),
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Concurrent submit for this user/key, or the live CLABE UNIQUE index.
    try { await restoreCurrent(); } catch { /* another submit became current */ }
    const raced = await clabeRegistrationConflict(deps, auth.userId, p.clabe);
    if (raced) throw err.bankAccountLocked(raced);
    throw err.inProgress();
  }

  const now = () => deps.now().toISOString();
  let result;
  try {
    result = await deps.pey.registerBankAccount({
      alias: merchant.business_name,
      name: p.holderName,
      clabe: p.clabe,
      entity: p.entity,
    });
  } catch (e) {
    const kind = classifyRegisterFailure(e);
    log('warn', 'pey registerBankAccount failed', { bankAccountId: row.id, kind, retry: e && e.retry, category: e && e.category, httpStatus: e && e.httpStatus });
    if (kind === 'local') {
      // Nothing was sent: drop the attempt and restore the previous current row.
      const removed = await db.remove(deps.db, 'bank_accounts', (q) => q.eq('id', row.id).eq('status', 'SUBMITTING'));
      if (!removed.length) return getMe({ deps, auth });
      await restoreCurrent();
      throw err.validation({ bankAccount: 'rejected before sending; correct the data' });
    }
    if (kind === 'rejected') {
      const rejected = await db.update(deps.db, 'bank_accounts', { status: 'REJECTED', error_message: e.message, last_checked_at: now() }, (q) =>
        q.eq('id', row.id).in('status', ['SUBMITTING', 'SUBMISSION_UNKNOWN']).is('pey_bank_account_id', null),
      );
      if (!rejected.length) return getMe({ deps, auth });
      throw err.providerRejected(e.peyType, e.message);
    }
    await db.update(deps.db, 'bank_accounts', { status: 'SUBMISSION_UNKNOWN', last_checked_at: now() }, (q) => q.eq('id', row.id).in('status', ['SUBMITTING', 'SUBMISSION_UNKNOWN']).is('pey_bank_account_id', null));
    return getMe({ deps, auth });
  }

  await db.update(
    deps.db,
    'bank_accounts',
    {
      status: result.codiStatus,
      pey_bank_account_id: result.bankAccountId,
      last_checked_at: now(),
      submitted_at: now(),
    },
    (q) => q.eq('id', row.id).in('status', ['SUBMITTING', 'SUBMISSION_UNKNOWN']).is('pey_bank_account_id', null),
  );
  return getMe({ deps, auth });
}

/**
 * Service-only import/reconciliation for an existing portal-registered Pey
 * bank account (#21). Never calls POST /bank-account; verifies ownership and
 * CLABE last-4 against GET /bank-account/{id} before persisting.
 */
async function importPortalBankAccount(deps, { userId, peyBankAccountId, clabe }) {
  if (!deps.pey) throw err.providerUnavailable();
  const c = new Checker({ userId, peyBankAccountId, clabe });
  const uid = c.uuid('userId');
  const remoteId = c.str('peyBankAccountId', { min: 1, max: 128 });
  const cleanClabe = c.str('clabe', { min: 18, max: 18 });
  if (cleanClabe && !isValidClabe(cleanClabe)) c.fail('clabe', 'invalid 18-digit CLABE');
  c.done();

  const merchant = await getMerchant(deps.db, uid);
  if (!merchant) throw err.notFound('merchant');

  const remote = await deps.pey.getBankAccount(remoteId);
  if (!remote || remote.bankAccountId !== remoteId) throw err.notFound('bank_account');
  if (!remote.clabeLast4 || !String(remote.clabeLast4).endsWith(cleanClabe.slice(-4))) {
    throw err.validation({ clabe: 'does not match Pey bank account last 4 digits' });
  }
  const existingRemote = await db.selectOne(deps.db, 'bank_accounts', 'id, user_id', (q) =>
    q.eq('pey_bank_account_id', remoteId).eq('is_demo', Boolean(deps.pey.demo)),
  );
  if (existingRemote && existingRemote.user_id !== uid) {
    throw err.conflict('CLABE_UNAVAILABLE', 'Bank account is already linked to another merchant');
  }

  const current = await getCurrentBank(deps, uid);
  if (current && current.pey_bank_account_id && current.pey_bank_account_id !== remoteId) {
    if (LOCKED_STATUSES.has(current.status)) {
      throw err.conflict('BANK_ACCOUNT_LOCKED', 'Merchant already has an active or pending bank account');
    }
    await db.update(deps.db, 'bank_accounts', { is_current: false }, (q) => q.eq('id', current.id).eq('user_id', uid));
  }

  const nowIso = deps.now().toISOString();
  if (existingRemote) {
    const updated = await db.update(
      deps.db,
      'bank_accounts',
      {
        status: remote.codiStatus || 'PENDING',
        is_current: true,
        error_message: remote.errorMessage || null,
        last_checked_at: nowIso,
      },
      (q) => q.eq('id', existingRemote.id).eq('user_id', uid),
    );
    return updated[0];
  }

  const crypto = require('node:crypto');
  const holderName = String(remote.name || merchant.full_name || 'Merchant').slice(0, 120);
  const alias = String(remote.alias || merchant.business_name || 'CoBo').slice(0, 80);
  const entity = remote.entity || 'INDIVIDUAL';
  return db.insertOne(deps.db, 'bank_accounts', {
    user_id: uid,
    merchant_id: merchant.id,
    holder_name: holderName,
    entity,
    clabe: cleanClabe,
    alias,
    status: remote.codiStatus || 'PENDING',
    pey_bank_account_id: remote.bankAccountId,
    is_current: true,
    is_demo: Boolean(deps.pey.demo),
    idempotency_key: crypto.randomUUID(),
    request_hash: requestHash({ userId: uid, remoteId, clabe: cleanClabe }),
    submitted_at: remote.dateCreated ? new Date(remote.dateCreated * 1000).toISOString() : nowIso,
    last_checked_at: nowIso,
  });
}

/**
 * Self-service account deletion (#22). Deletes product photos from storage,
 * removes registered devices, archives catalog items, and anonymizes the
 * merchant profile, while retaining financial ledger rows (sales, sale_items,
 * charges, payments, bank_accounts) for audit integrity.
 */
async function deleteAccount({ deps, auth, input }) {
  const c = new Checker(input);
  const confirmed = c.bool('confirm');
  if (confirmed !== true) c.fail('confirm', 'must be true to delete account');
  c.done();

  const d = deps.db;
  const nowIso = deps.now().toISOString();
  const productsWithPhotos = await db.select(d, 'products', 'id, photo_path', (q) => q.eq('user_id', auth.userId));
  let photosRemoved = 0;
  for (const p of productsWithPhotos) {
    if (p.photo_path && deps.storage) {
      try {
        await deps.storage.remove('product-photos', p.photo_path);
        photosRemoved += 1;
      } catch (e) {
        log('warn', 'account-delete photo remove failed', { user: auth.userId, error: e && e.message });
      }
    }
  }
  await db.update(d, 'products', { archived_at: nowIso, photo_path: null }, (q) => q.eq('user_id', auth.userId));
  await db.update(d, 'categories', { archived_at: nowIso }, (q) => q.eq('user_id', auth.userId));
  await db.remove(d, 'devices', (q) => q.eq('user_id', auth.userId));
  await db.update(
    d,
    'merchants',
    {
      full_name: 'Deleted Merchant',
      business_name: 'Deleted Merchant',
      phone_e164: null,
      phone_verified_at: null,
      email: null,
    },
    (q) => q.eq('user_id', auth.userId),
  );
  return { deleted: true, photosRemoved };
}

module.exports = {
  updateSettings,
  getMe,
  demoEnabled,
  paymentMode,
  providerEnvironment,
  capabilities,
  upsertProfile,
  submitBankAccount,
  refreshBankAccount,
  importPortalBankAccount,
  deleteAccount,
  getMerchant,
  getCurrentBank,
  isPeyError,
  clabeRegistrationConflict,
  BANK_COLS,
  MERCHANT_COLS,
};
