'use strict';

const db = require('../db');
const { isUniqueViolation } = require('../errors');
const { log } = require('../http');
const { reconcileCharge, scanOrphans, addIssue, enqueue, SALE_COLS, CHARGE_COLS } = require('./payments');
const { refreshBankAccount, BANK_COLS } = require('./merchant');
const { sweepAbandonedPhotos } = require('./photos');
const { buildNotification } = require('./notifications');

const norm = (v) => String(v || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toUpperCase();

/**
 * Pey reported an ACTIVE account id CoBo never recorded. Adopt it into the
 * merchant's unknown-outcome attempt only when EVERY check binds it to that
 * exact attempt; anything else is left for manual reconciliation and nothing
 * is ever re-posted. Evidence, in order:
 *   1. The event is Standard-Webhooks-signed by Pey (verified by the caller;
 *      replays of the same webhook-id are deduplicated before this runs) and
 *      says ownerType API_KEY.
 *   2. The id is not already attached to any CoBo row.
 *   3. Exactly one CURRENT SUBMITTING / SUBMISSION_UNKNOWN row (same demo/live mode) has
 *      the event's full CLABE, and the event's holder name and entity match it.
 *   4. An authoritative GET /bank-account/{id} under CoBo's API key (Pey
 *      answers 404 for other keys) returns the same id, ACTIVE, the same
 *      CLABE suffix (the adapter exposes only the last 4), entity, holder
 *      name and alias (the business name snapshotted at submission), and a
 *      dateCreated within [attempt − 10 min, attempt + 1 h].
 * @returns {Promise<'adopted'|'no_candidate'|'ambiguous'|'not_confirmed'>}
 */
async function adoptUnknownRegistration(deps, event) {
  const d = deps.db;
  if (!event.clabe || !deps.pey) return 'no_candidate';
  if (event.ownerType !== 'API_KEY') return 'not_confirmed';
  const taken = await db.selectOne(d, 'bank_accounts', 'id', (q) => q.eq('pey_bank_account_id', event.bankAccountId));
  if (taken) return 'ambiguous';
  const candidates = await db.select(d, 'bank_accounts', BANK_COLS, (q) =>
    q.eq('clabe', event.clabe).in('status', ['SUBMITTING', 'SUBMISSION_UNKNOWN'])
      .eq('is_demo', Boolean(deps.pey.demo)).eq('is_current', true).limit(2),
  );
  const live = candidates.filter((b) => Boolean(b.is_demo) === Boolean(deps.pey.demo));
  if (live.length === 0) return 'no_candidate';
  if (live.length > 1) return 'ambiguous';
  const bank = live[0];
  if (event.entity !== bank.entity || norm(event.name) !== norm(bank.holder_name)) return 'not_confirmed';
  let remote;
  try {
    remote = await deps.pey.getBankAccount(event.bankAccountId);
  } catch (e) {
    if (e && e.retry === 'safe') throw e; // transient: let Pey redeliver
    return 'not_confirmed';
  }
  const attemptMs = new Date(bank.submitted_at || bank.created_at).getTime();
  const createdMs = remote.dateCreated == null ? NaN : remote.dateCreated * 1000;
  const ok =
    remote.bankAccountId === event.bankAccountId &&
    Boolean(remote.clabeLast4) && remote.clabeLast4.endsWith(bank.clabe.slice(-4)) &&
    remote.entity === bank.entity &&
    norm(remote.name) === norm(bank.holder_name) &&
    norm(remote.alias) === norm(bank.alias) &&
    Number.isFinite(createdMs) && createdMs >= attemptMs - 10 * 60 * 1000 && createdMs <= attemptMs + 3600 * 1000;
  if (!ok) return 'not_confirmed';
  // The signed ACTIVE event can beat the provider's GET read model too.
  if (['PENDING', 'PROCESSING'].includes(remote.codiStatus)) throw new Error('bank activation not yet visible');
  if (remote.codiStatus !== 'ACTIVE') return 'not_confirmed';
  const rows = await db.update(
    d,
    'bank_accounts',
    { pey_bank_account_id: remote.bankAccountId, status: 'ACTIVE', error_message: null, last_checked_at: deps.now().toISOString() },
    (q) => q.eq('id', bank.id).eq('user_id', bank.user_id).in('status', ['SUBMITTING', 'SUBMISSION_UNKNOWN']).is('pey_bank_account_id', null).eq('is_current', true),
  );
  if (rows.length) log('info', 'adopted unknown-outcome bank registration', { bankAccountId: bank.id });
  // A POST or another delivery may have settled while GET was in flight.
  // Never consume this event on a compare-and-set miss; redelivery reads fresh state.
  if (!rows.length) throw new Error('bank registration changed during confirmation');
  return 'adopted';
}

/**
 * Scheduled reconciliation (every minute). Every step is idempotent, so
 * overlapping runs are safe; each item's failure is isolated and counted.
 */
async function runReconciliation(deps, { limit = 50 } = {}) {
  const d = deps.db;
  const nowIso = deps.now().toISOString();
  const summary = { stuck: 0, charges: 0, paid: 0, expired: 0, banks: 0, orphans: 0, photosSwept: 0, errors: 0 };

  if (deps.storage && typeof deps.storage.list === 'function') {
    const sweep = await sweepAbandonedPhotos(deps, { graceSeconds: deps.config.photoSweepGraceSeconds || 3600, limit });
    summary.photosSwept += sweep.deleted;
    summary.errors += sweep.errors;
  }

  if (!deps.pey) return summary;

  // 1. Sales stuck in `creating` (crash mid-request) become creation_unknown.
  const stuckBefore = new Date(deps.now().getTime() - deps.config.stuckCreatingSeconds * 1000).toISOString();
  const stuck = await db.select(d, 'sales', 'id, user_id', (q) => q.eq('is_demo', Boolean(deps.pey?.demo)).eq('status', 'creating').lt('created_at', stuckBefore).limit(limit));
  for (const s of stuck) {
    try {
      await db.update(d, 'charges', { status: 'unknown' }, (q) => q.eq('sale_id', s.id).eq('status', 'requesting'));
      const rows = await db.update(d, 'sales', { status: 'creation_unknown' }, (q) => q.eq('id', s.id).eq('status', 'creating'));
      summary.stuck += rows.length;
    } catch (e) {
      summary.errors += 1;
      log('error', 'stuck sale cleanup failed', { saleId: s.id, error: e.message });
    }
  }

  // 2. Active, recently expired, and just-paid QRs (repeat-payment watch):
  //    read transactions back from Pey.
  const charges = await db.select(d, 'charges', CHARGE_COLS, (q) =>
    q.eq('is_demo', Boolean(deps.pey.demo)).in('status', ['active', 'expired', 'paid']).gt('reconcile_until', nowIso).order('last_reconciled_at', { ascending: true }).limit(limit),
  );
  for (const charge of charges) {
    try {
      const sale = await db.selectOne(d, 'sales', SALE_COLS, (q) => q.eq('id', charge.sale_id));
      if (!sale || !['awaiting_payment', 'expired', 'paid', 'cancelled'].includes(sale.status)) continue;
      const r = await reconcileCharge(deps, { sale, charge, source: 'reconciliation' });
      summary.charges += 1;
      if (r.applied.includes('applied')) summary.paid += 1;
      const after = await db.selectOne(d, 'sales', 'status', (q) => q.eq('id', sale.id));
      if (sale.status === 'awaiting_payment' && after && after.status === 'expired') summary.expired += 1;
    } catch (e) {
      summary.errors += 1;
      log('error', 'charge reconcile failed', { chargeId: charge.id, retry: e && e.retry, error: e && e.message });
    }
  }

  // 2b. Bank registrations stuck in SUBMITTING (crash during the POST) are
  //     an unknown outcome: never re-posted, never left locked forever.
  const stuckBanks = await db.select(d, 'bank_accounts', 'id, user_id', (q) =>
    q.eq('is_demo', Boolean(deps.pey?.demo)).eq('status', 'SUBMITTING').lt('created_at', stuckBefore).limit(limit),
  );
  for (const b of stuckBanks) {
    try {
      const rows = await db.update(d, 'bank_accounts', { status: 'SUBMISSION_UNKNOWN', last_checked_at: nowIso }, (q) =>
        q.eq('id', b.id).eq('status', 'SUBMITTING'),
      );
      summary.stuck += rows.length;
    } catch (e) {
      summary.errors += 1;
      log('error', 'stuck bank submission cleanup failed', { bankAccountId: b.id, error: e.message });
    }
  }

  // 3. Bank accounts still being registered (poll: Pey only webhooks ACTIVE).
  const banks = await db.select(d, 'bank_accounts', BANK_COLS, (q) =>
    q.eq('is_demo', Boolean(deps.pey?.demo)).in('status', ['PENDING', 'PROCESSING']).eq('is_current', true).limit(limit),
  );
  for (const bank of banks) {
    try {
      const fresh = await refreshBankAccount(deps, bank);
      if (fresh && fresh.status !== bank.status) summary.banks += 1;
    } catch (e) {
      summary.errors += 1;
      log('error', 'bank refresh failed', { bankAccountId: bank.id, error: e.message });
    }
  }

  // 4. Orphan scan for merchants with unknown-outcome QRs inside the window.
  const unknown = await db.select(d, 'charges', 'user_id, pey_bank_account_id', (q) => q.eq('is_demo', Boolean(deps.pey.demo)).eq('status', 'unknown').gt('reconcile_until', nowIso).limit(limit));
  const seenBanks = new Set();
  for (const charge of unknown) {
    const identity = charge.user_id + '/' + charge.pey_bank_account_id;
    if (seenBanks.has(identity)) continue;
    seenBanks.add(identity);
    try {
      const bank = await db.selectOne(d, 'bank_accounts', BANK_COLS, (q) =>
        q.eq('user_id', charge.user_id).eq('pey_bank_account_id', charge.pey_bank_account_id).eq('is_demo', Boolean(deps.pey.demo)));
      if (bank) summary.orphans += (await scanOrphans(deps, bank)).orphans;
    } catch (e) {
      summary.errors += 1;
      log('error', 'orphan scan failed', { userId: charge.user_id, error: e.message });
    }
  }
  return summary;
}

/**
 * Pey webhook: verify the Standard Webhooks signature over the exact raw body,
 * store the event id once, then re-read state from Pey. The webhook body is a
 * hint; it never marks a sale paid by itself.
 * @returns {Promise<{status: number, body: object}>}
 */
async function handleWebhook(deps, { rawBody, headers }) {
  const d = deps.db;
  if (!deps.secrets.webhook.length) return { status: 503, body: { error: 'webhook secret not configured' } };
  let verified;
  try {
    verified = await deps.peyLib.verifyWebhook({
      rawBody,
      headers,
      secret: deps.secrets.webhook,
      nowSeconds: Math.floor(deps.now().getTime() / 1000),
    });
  } catch (e) {
    const code = e && e.code;
    const status = code === 'malformed_payload' || code === 'raw_body_required' ? 400 : code === 'bad_secret' ? 500 : 401;
    log('warn', 'webhook rejected', { code });
    return { status, body: { error: code || 'invalid' } };
  }
  if (!deps.pey) return { status: 503, body: { error: 'payment provider not configured' } };
  const { webhookId, event } = verified;

  const provider = !deps.pey.demo ? 'pey-live' : 'pey';
  let stored;
  try {
    stored = await db.insertOne(d, 'webhook_events', {
      provider,
      event_id: webhookId,
      event_type: event.providerType || event.kind,
      payload: event && event.clabe ? { ...event, clabe: null, clabeLast4: event.clabe.slice(-4) } : event,
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    stored = await db.selectOne(d, 'webhook_events', 'id, status, attempts', (q) => q.eq('provider', provider).eq('event_id', webhookId));
    if (stored && (stored.status === 'processed' || stored.status === 'ignored')) {
      return { status: 200, body: { received: true, duplicate: true } };
    }
  }

  const finish = (status, extra = {}) =>
    db.update(d, 'webhook_events', { status, processed_at: deps.now().toISOString(), attempts: (stored.attempts || 0) + 1, ...extra }, (q) =>
      q.eq('id', stored.id),
    );

  try {
    if (event.kind === 'qr.payment_received') {
      const charge = await db.selectOne(d, 'charges', CHARGE_COLS, (q) => q.eq('pey_qr_id', event.qrId));
      if (!charge) {
        await finish('ignored', { last_error: 'unknown qr' });
        return { status: 200, body: { received: true } };
      }
      const sale = await db.selectOne(d, 'sales', SALE_COLS, (q) => q.eq('id', charge.sale_id));
      if (!sale || sale.is_demo !== Boolean(deps.pey.demo)) {
        await finish('ignored', { last_error: 'provider mode mismatch' });
        return { status: 200, body: { received: true } };
      }
      if (deps.peyLib.webhookRecipientEvidence(event, charge.pey_bank_account_id) === 'mismatch') {
        await db.update(d, 'sales', { recipient_disputed: true }, (q) => q.eq('id', sale.id));
        await addIssue(d, sale, 'recipient_mismatch');
        await enqueue(d, sale.user_id, 'payment_needs_review', `payment_needs_review:recipient:${sale.id}`, { saleId: sale.id, reason: 'recipient_mismatch' });
        await finish('failed', { last_error: 'recipient mismatch' });
        log('error', 'webhook recipient mismatch', { chargeId: charge.id });
        return { status: 200, body: { received: true } };
      }
      const result = await reconcileCharge(deps, { sale, charge, source: 'webhook' });
      if (!sale.is_demo && !result.verifiedIds?.includes(event.transactionId)) {
        await finish('failed', { last_error: 'transaction awaiting provider confirmation' });
        return { status: 503, body: { error: 'awaiting confirmation' } };
      }
    } else if (event.kind === 'bank_account.activated') {
      const bank = await db.selectOne(d, 'bank_accounts', BANK_COLS, (q) =>
        q.eq('pey_bank_account_id', event.bankAccountId).eq('is_demo', Boolean(deps.pey?.demo)).eq('is_current', true),
      );
      if (bank) {
        await refreshBankAccount(deps, { ...bank, last_checked_at: null });
      } else {
        const outcome = await adoptUnknownRegistration(deps, event);
        if (outcome !== 'adopted') {
          await finish('ignored', { last_error: `bank account not matched: ${outcome}` });
          return { status: 200, body: { received: true } };
        }
      }
    } else {
      await finish('ignored');
      return { status: 200, body: { received: true } };
    }
    await finish('processed');
    return { status: 200, body: { received: true } };
  } catch (e) {
    log('error', 'webhook processing failed', { webhookId, error: e && e.message });
    await finish('failed', { last_error: String((e && e.message) || e).slice(0, 500), processed_at: null });
    return { status: 500, body: { error: 'processing failed' } }; // Pey retries; reconciliation also covers it
  }
}

const STALE_MS = 6 * 3600 * 1000;
const MAX_ATTEMPTS = 8;
const DEVICES_PER_USER = 10;

/**
 * Notification outbox dispatcher (contract: docs/contracts/pending-payments.md §4, §6).
 *
 * - Without a push sender rows stay pending and are re-checked later;
 *   attempts are not consumed (`pushProvider: 'unavailable'`, nothing delivered).
 * - With a sender, each (event, device) is attempted until it has a TERMINAL
 *   outcome stored in notification_deliveries; a retry never re-sends to a
 *   device APNs already accepted. Invalid tokens disable the device row.
 * - Rows older than 6 h are skipped (no stale burst when push is first enabled).
 * - `sent` = APNs accepted for at least one device. Never "seen".
 */
async function dispatchNotifications(deps, { limit = 50 } = {}) {
  const d = deps.db;
  const now = deps.now();
  const nowIso = now.toISOString();
  const rows = await db.select(d, 'notification_outbox', 'id, user_id, kind, dedupe_key, payload, attempts, created_at', (q) =>
    q.eq('status', 'pending').lte('next_attempt_at', nowIso).order('next_attempt_at', { ascending: true }).limit(limit),
  );
  const summary = { pushProvider: deps.pushSender ? 'configured' : 'unavailable', claimed: 0, sent: 0, deferred: 0, failed: 0, skipped: 0, invalidated: 0, deliveries: 0 };
  const setRow = (id, values) => db.update(d, 'notification_outbox', values, (q) => q.eq('id', id).eq('status', 'sending'));
  try {
    for (const row of rows) {
      const claimed = await db.update(
        d,
        'notification_outbox',
        { status: 'sending', claimed_until: new Date(now.getTime() + 60000).toISOString() },
        (q) => q.eq('id', row.id).eq('status', 'pending'),
      );
      if (!claimed.length) continue;
      summary.claimed += 1;
      if (!deps.pushSender) {
        await setRow(row.id, { status: 'pending', next_attempt_at: new Date(now.getTime() + 15 * 60000).toISOString(), last_error: 'no_push_provider' });
        summary.deferred += 1;
        continue;
      }
      try {
        const outcome = await deliverRow(deps, row, now, summary);
        if (outcome.status === 'pending') {
          const attempts = row.attempts + 1;
          const giveUp = attempts >= MAX_ATTEMPTS;
          await setRow(row.id, {
            status: giveUp ? 'failed' : 'pending',
            attempts,
            last_error: outcome.error,
            next_attempt_at: new Date(now.getTime() + Math.min(3600, 2 ** attempts * 15) * 1000).toISOString(),
          });
          summary[giveUp ? 'failed' : 'deferred'] += 1;
        } else {
          await setRow(row.id, { status: outcome.status, attempts: row.attempts + 1, last_error: outcome.error || null });
          summary[outcome.status === 'sent' ? 'sent' : outcome.status === 'skipped' ? 'skipped' : 'failed'] += 1;
        }
      } catch (e) {
        // Our own failure (DB, bug): retry later without consuming the event.
        log('error', 'notification dispatch failed', { outboxId: row.id, error: e && e.message });
        await setRow(row.id, { status: 'pending', attempts: row.attempts + 1, last_error: 'dispatch_error', next_attempt_at: new Date(now.getTime() + 60000).toISOString() });
        summary.deferred += 1;
      }
    }
  } finally {
    if (deps.pushSender && deps.pushSender.close) deps.pushSender.close();
  }
  // Release claims abandoned by a crashed dispatcher.
  await db.update(d, 'notification_outbox', { status: 'pending' }, (q) => q.eq('status', 'sending').lt('claimed_until', nowIso));
  return summary;
}

/** @returns {Promise<{status: 'sent'|'skipped'|'failed'|'pending', error?: string}>} */
async function deliverRow(deps, row, now, summary) {
  const d = deps.db;
  if (now.getTime() - new Date(row.created_at).getTime() > STALE_MS) return { status: 'skipped', error: 'stale' };
  const built = await buildNotification(d, row);
  if (built.skip) return { status: 'skipped', error: built.skip };

  const [devices, done] = await Promise.all([
    db.select(d, 'devices', 'id, apns_token, environment', (q) => q.eq('user_id', row.user_id).eq('enabled', true).order('updated_at', { ascending: false }).limit(DEVICES_PER_USER)),
    db.select(d, 'notification_deliveries', 'device_id, status', (q) => q.eq('outbox_id', row.id)),
  ]);
  const finished = new Map(done.map((x) => [x.device_id, x.status]));
  const notification = {
    payload: built.payload,
    collapseKey: row.dedupe_key,
    id: row.id, // stable apns-id across retries of the same event
    expiresAt: new Date(new Date(row.created_at).getTime() + STALE_MS).toISOString(),
  };
  let retry = null;
  for (const dev of devices) {
    if (finished.has(dev.id)) continue;
    const r = await deps.pushSender.send({ token: dev.apns_token, environment: dev.environment, notification });
    if (r.outcome === 'skipped_environment') continue;
    if (r.outcome === 'retry') {
      retry = r.reason || 'retry';
      if (r.config) {
        log('error', 'apns rejected provider configuration', { reason: r.reason, status: r.status });
        break; // same credentials would fail for every other device too
      }
      continue;
    }
    const status = r.outcome === 'sent' ? 'sent' : r.outcome === 'invalid_token' ? 'invalid_token' : 'failed';
    try {
      await db.insertOne(d, 'notification_deliveries', {
        outbox_id: row.id, device_id: dev.id, status, environment: dev.environment,
        http_status: r.status, reason: r.reason, apns_id: r.apnsId,
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // another dispatcher recorded it first
    }
    finished.set(dev.id, status);
    summary.deliveries += 1;
    if (status === 'invalid_token') {
      const off = await db.update(d, 'devices', { enabled: false, invalidated_at: now.toISOString(), invalid_reason: r.reason },
        (q) => q.eq('id', dev.id).eq('apns_token', dev.apns_token).eq('enabled', true));
      summary.invalidated += off.length;
    }
  }
  if (retry) return { status: 'pending', error: String(retry).slice(0, 500) };
  const outcomes = [...finished.values()];
  if (outcomes.includes('sent')) return { status: 'sent' };
  if (outcomes.includes('failed')) return { status: 'failed', error: 'apns_rejected' };
  return { status: 'skipped', error: outcomes.length ? 'no_valid_device' : 'no_device' };
}

module.exports = { runReconciliation, handleWebhook, dispatchNotifications, adoptUnknownRegistration };
