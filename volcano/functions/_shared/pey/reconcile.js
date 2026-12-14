'use strict';

/**
 * Reconciliation helpers. A signed webhook is a hint; these confirm against Pey's API.
 *
 * Evidence boundary (what Pey's public API can and cannot prove):
 *  - QR -> transactions: GET /transaction/codi/qr/{IDC} lists transactions of a QR created with
 *    this API key (404 otherwise). Items carry NO bankAccountId, so this alone does not prove
 *    the recipient.
 *  - Recipient: only (a) webhook `bankAccountId` (present only if it was sent at QR creation) or
 *    (b) the transaction appearing in GET /transaction/bank-account/{id} is evidence. Without
 *    either, recipient.evidence is 'none' — never 'confirmed'.
 *  - Amount: compared on amountBreakdown.base when present (fee/tip may be added for the payer),
 *    otherwise on total amount.
 */

const { invalidInput } = require('./errors');
const { isValidCents } = require('./money');

const DEFAULT_MAX_PAGES = 10;

/**
 * Walk a paginated listing until nextToken is null, maxPages is reached, or a token repeats.
 * @param {(nextToken: string|undefined) => Promise<{items: any[], nextToken: string|null}>} fetchPage
 * @param {{maxPages?: number, stopWhen?: (items: any[]) => boolean}} [opts]
 * @returns {Promise<{items: any[], complete: boolean, pages: number}>}
 */
async function collectPages(fetchPage, opts) {
  const maxPages = (opts && opts.maxPages) || DEFAULT_MAX_PAGES;
  const stopWhen = opts && opts.stopWhen;
  const seen = new Set();
  const items = [];
  let token;
  let pages = 0;
  while (pages < maxPages) {
    const page = await fetchPage(token);
    pages++;
    items.push(...page.items);
    if (!page.nextToken) return { items, complete: true, pages };
    if (seen.has(page.nextToken)) return { items, complete: false, pages }; // provider loop; stop
    seen.add(page.nextToken);
    token = page.nextToken;
    if (stopWhen && stopWhen(page.items)) return { items, complete: false, pages, stoppedEarly: true };
  }
  return { items, complete: false, pages };
}

function comparableAmount(t) {
  return t.baseAmountCents !== null ? t.baseAmountCents : t.amountCents;
}

/**
 * Compare a verified webhook's bankAccountId with the merchant account the QR was created for.
 * @returns {'match'|'mismatch'|'absent'}
 */
function webhookRecipientEvidence(event, expectedBankAccountId) {
  if (!event || !event.bankAccountId) return 'absent';
  return event.bankAccountId === expectedBankAccountId ? 'match' : 'mismatch';
}

/**
 * Confirm whether a CoBo QR has been paid, by reading Pey.
 *
 * @param {ReturnType<import('./client').createPeyClient>} client
 * @param {object} p
 * @param {string} p.qrId                 Banxico IDC returned by createQr (not a transaction id)
 * @param {string} p.bankAccountId        merchant account the QR was created for
 * @param {number} p.expectedAmountCents  exact amount CoBo charged
 * @param {string} [p.transactionId]      from a verified webhook, if any
 * @param {number} [p.maxPages]
 * @param {boolean} [p.checkRecipient]    also scan bank-account transactions for recipient evidence
 * @param {number} [p.recipientMaxPages]
 */
async function confirmQrPayment(client, p) {
  const op = 'confirmQrPayment';
  if (!p || typeof p.qrId !== 'string' || !p.qrId) throw invalidInput(op, 'qrId required');
  if (typeof p.bankAccountId !== 'string' || !p.bankAccountId) throw invalidInput(op, 'bankAccountId required');
  if (!isValidCents(p.expectedAmountCents) || p.expectedAmountCents < 1) throw invalidInput(op, 'expectedAmountCents must be integer >= 1');

  const listing = await collectPages((nextToken) => client.listQrTransactions(p.qrId, { nextToken }), {
    maxPages: p.maxPages,
  });

  const all = listing.items;
  const paid = all.filter((t) => t.status === 'PAID');
  const pending = all.filter((t) => t.status === 'PENDING');
  const paidMatching = paid.filter((t) => comparableAmount(t) === p.expectedAmountCents && (t.currency === null || t.currency === 'MXN'));

  /** @type {'paid'|'pending'|'not_found'|'amount_mismatch'|'incomplete'} */
  let state;
  let transaction = null;

  if (p.transactionId) {
    transaction = all.find((t) => t.transactionId === p.transactionId) || null;
    if (!transaction) state = listing.complete ? 'not_found' : 'incomplete';
    else if (transaction.status !== 'PAID') state = 'pending';
    else if (!paidMatching.includes(transaction)) state = 'amount_mismatch';
    else state = 'paid';
  } else if (paidMatching.length > 0) {
    state = 'paid';
    transaction = paidMatching[paidMatching.length - 1]; // oldest matching (list is newest first)
  } else if (paid.length > 0) {
    state = 'amount_mismatch';
  } else if (pending.length > 0) {
    state = 'pending';
  } else {
    state = listing.complete ? 'not_found' : 'incomplete';
  }

  /** @type {{evidence: 'confirmed'|'none'|'not_checked', scanComplete: boolean|null}} */
  let recipient = { evidence: 'not_checked', scanComplete: null };
  if (p.checkRecipient && transaction && transaction.status === 'PAID') {
    const targetId = transaction.transactionId;
    let found = false;
    const scan = await collectPages(
      (nextToken) => client.listBankAccountTransactions(p.bankAccountId, { nextToken }),
      {
        maxPages: p.recipientMaxPages || 5,
        stopWhen: (items) => {
          if (items.some((t) => t.transactionId === targetId)) found = true;
          return found;
        },
      },
    );
    if (!found) found = scan.items.some((t) => t.transactionId === targetId);
    // Not found is NOT proof of a different recipient (scan may be partial or eventually consistent).
    recipient = { evidence: found ? 'confirmed' : 'none', scanComplete: found ? true : scan.complete };
  }

  return {
    state,
    transaction,
    paidTransactions: paid,
    // A QR may be paid more than once; Pey does not document single-use. Backend must handle extras.
    repeatedPayment: paid.length > 1,
    complete: listing.complete,
    recipient,
  };
}

module.exports = { confirmQrPayment, collectPages, webhookRecipientEvidence };
