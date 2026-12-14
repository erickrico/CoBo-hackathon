# Pey integration (CoBo backend)

Adapter: `volcano/functions/_shared/pey/` (CommonJS, no dependencies, Node 22/24, `require('./_shared/pey')`).
Types: `volcano/functions/_shared/pey/index.d.ts`. Tests: `node --test volcano/tests/pey/*.test.js`
(fixtures only, no network: the fake fetch only accepts the host `api.test.invalid`).

Sources re-read on 2026-11-21: `https://docs.pey.mx/openapi.json` (info.version `2026-10-20`, the same
content as `/tmp/pey-audit-openapi.json`), `llms.txt`, and the pages Webhooks Introduction, CoDi QR Payment
Received, Bank Account Updated, Bank Account type, Set Up Webhooks, Display CoDi QR and Create an API Key.

The API key and webhook secret stay on the backend only. The iOS app never calls Pey.

## What the adapter does

| Function | Pey call | Notes |
|---|---|---|
| `registerBankAccount` | `POST /bank-account` | `alias` is the business name; `name` is the legal holder; `entity` is `PERSON` or `BUSINESS`. The CLABE check digit is validated locally. Pey answers 200 with `{id, codiStatus}`. |
| `getBankAccount` | `GET /bank-account/{id}` | Keeps the raw `codiStatus` (PENDING, PROCESSING, ACTIVE, ERROR) and adds a coarse `status`. Only the last 4 CLABE digits are returned. |
| `createQr` | `POST /codi/qr` | Requires `bankAccountId`, integer `amountCents` ≥ 1, a non-empty `concept` and `expirationSeconds` between 360 and 86400. It never sends amount 0 (payer-chosen amount) and never sends expiration 0 (no expiry). |
| `listQrTransactions` | `GET /transaction/codi/qr/{IDC}` | Returns one page (20 items, newest first) and `nextToken`. |
| `listBankAccountTransactions` | `GET /transaction/bank-account/{id}` | Returns PAID items only, 80 per page, newest first. |
| `getTransaction` | `GET /transaction/{ULID}` | Takes a transaction id. **Never pass a QR id here.** |
| `confirmQrPayment` | the QR listing (+ bank-account listing when asked) | Reconciliation. See below. |
| `verifyWebhook` | n/a | Standard Webhooks HMAC-SHA256, 300 s tolerance, secret rotation list. Matches the public reference vector. |
| `createDemoPeyClient` | none | A DEMO double: `demo: true` on every result, a `DEMO-NOT-PAYABLE` QR string, and ids shaped `DEMO{BA,QR,TX}` + a 12-char namespace + an 8-digit sequence. The namespace is random for each instance, so ids do not collide across instances or cold starts. Pass `{ namespace }` for deterministic tests. State is in memory: one instance does not know ids created by another. |

Money is always in integer centavos. Pey's decimal MXN numbers are converted exactly. A value that is not
a whole number of centavos (for example 1.005) is rejected as malformed.

## Identifier rules

- **QR id ≠ transaction id.** `createQr` returns `qrId`, which is the Banxico IDC (for example `35a13c183a`).
  The payment is a separate transaction with its own ULID. You find it through
  `GET /transaction/codi/qr/{IDC}` or from the webhook's `transactionId`.
- **`bankAccountId` is mandatory on every QR.** If it is omitted, Pey routes the money to the CoDi account
  linked to the API key, which is not the merchant's account.
- The merchant account must be `codiStatus: ACTIVE`. Pey says registration takes up to 5 business days.
  The `bank.account.updated` webhook is sent **only** for the move to ACTIVE. Poll `getBankAccount` to
  see PENDING, PROCESSING and ERROR.

## Webhooks

- **The raw body is required.** Verify the exact bytes Pey sent. If the body is parsed and re-serialized,
  the signature check fails (there is a test for this). The backend must make sure the Volcano function
  receives the unparsed body. If the platform hands over a parsed object or a base64 body, decode it to
  the original bytes first. `verifyWebhook` rejects objects with `raw_body_required`.
- The headers are `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,<b64>`, separated by
  spaces). Header names are matched case-insensitively.
- **Deduplication.** The backend enforces two UNIQUE keys: `pey:webhook:<webhook-id>` and
  `pey:txn:<transactionId>`. The same transaction may arrive under different webhook ids.
- Event kinds:
  - `qr.payment_received`
  - `bank_account.activated`
  - `ignored` (push-notification and payment-link events, out of scope)
  - `unknown`
  A known event type with a bad structure throws `malformed_payload`.
- A valid signature only proves that Pey sent the event. **It does not mark a sale paid.** Before
  fulfilling, call `confirmQrPayment` with the QR, the merchant account and the exact expected amount.
- Pey's Python example returns 500 when the signature is invalid. This is only a suggestion: answer 401
  for signature or timestamp errors, 400 for malformed payloads, and 2xx only after the event row is
  stored durably. Pey's retry schedule is **not documented**.
- Webhook secrets can be rotated in the portal. During a rotation, pass `[current, previous]` as the
  secret.

## Reconciliation and the limits of the evidence

`confirmQrPayment` returns a `state`:

| `state` | Meaning |
|---|---|
| `paid` | A PAID transaction exists whose base amount (`baseAmountCents`, or `amountCents` when there is no breakdown) equals the expected amount exactly. |
| `pending` | A matching transaction exists but is not PAID yet. |
| `not_found` | The listing is complete and holds nothing that matches. |
| `amount_mismatch` | A PAID transaction exists, but its amount is not the expected one. |
| `incomplete` | Pagination stopped (the page limit was reached or a token repeated). Try again later. Do not fail the sale. |

Other fields in the result:

- `repeatedPayment`: true when the QR has more than one PAID transaction. Pey does **not** document QR
  codes as single-use. CoBo must treat any extra payment as an exception for the merchant to resolve
  (refunds are manual and outside the API). It must never be silently ignored, and the stock must not
  be decremented twice.
- `recipient.evidence`: one of `confirmed`, `none` or `not_checked`.
  - The QR transaction listing has **no bankAccountId**, so the listing alone does not prove who
    received the money.
  - Evidence exists only when:
    1. the webhook carries a `bankAccountId` (use `webhookRecipientEvidence`, which answers `match`,
       `mismatch` or `absent`), or
    2. the transaction appears in `GET /transaction/bank-account/{merchant}` (`checkRecipient: true`).
  - `none` means "not seen", **not** "a different recipient". `mismatch` should block fulfillment.
  - Ownership: every listing endpoint returns 404 for resources that belong to another API key. A QR
    listing that answers is therefore at least ours.
- **Pagination.** Listings come newest first, and Pey does not document how the `nextToken` cursor
  behaves while new transactions are being added. New items can appear on page 1 during a walk. The
  walk stops at `maxPages` (10 by default) and when a token repeats, and it reports `complete: false`.

## Errors and unknown outcomes

Every failure is a `PeyError` with these fields: `category`, `retry`, `operation`, `httpStatus`,
`peyType` and `requestId`. The adapter **never retries automatically**. `retry` takes these values:

| `retry` | When |
|---|---|
| `safe` | A GET that failed on the network, timed out, was rate limited (429), returned 5xx or 503, or returned a malformed body. Retry reads with backoff (exponential with jitter; honour `Retry-After` if Pey ever sends it, which is undocumented). |
| `unknown_outcome` | A POST that timed out, failed on the network, was rate limited (429), returned 5xx or 503, or returned a malformed 2xx. Pey may have created the resource. |
| `no` | 4xx validation errors (`INVALID_*`, `INCOMPLETE_PARAMETERS`), state errors (`INVALID_STATE` = CoDi not enabled on the key, `PEY_CONSISTENCY_ERROR`), 401/403, 404, and local input errors. |

**Why the outcome of a POST timeout is unknown, per operation:**

- **`createQr`.** Pey has no idempotency header and no endpoint that lists QR codes.
  - If a QR was created anyway, CoBo most likely never showed its `qrString`, but this is **not a
    guarantee**: the request may have completed at Pey while the response was lost, partly read or
    handled ambiguously (for example a timeout after the body arrived, or a crash after display). Do not
    treat an unknown-outcome QR as unpayable. Its expiration (always set by this adapter) bounds the
    window, and it may still be paid until then.
  - The backend must save the attempt as orphaned or unknown *before* any new QR is made, and keep
    reconciling it until it expires.
  - Making a new QR is a deliberate backend decision, never an automatic retry.
  - Payments on a QR id we never received cannot be found by QR id. They would only show up through
    `listBankAccountTransactions`, so reconciliation should scan the bank-account listing for paid
    transactions that no sale accounts for.
- **`registerBankAccount`.** There is no list endpoint and no idempotency key, so a retry may register the
  same CLABE twice with Banxico. Do not retry automatically. Store the attempt as `unknown` and resolve it
  in the Pey portal or with Pey support before registering again.
  Backend (v0.5): the attempt is stored as `SUBMISSION_UNKNOWN`. A crash mid-POST (`SUBMITTING`) is
  converted to `SUBMISSION_UNKNOWN` by the scheduler. The only automatic resolution is **adoption**: a
  `bank.account.updated` (ACTIVE) webhook for an id CoBo never recorded, whose full `clabe` matches exactly one
  current unknown attempt (and whose holder name and entity match it), is confirmed with `getBankAccount`
  (ACTIVE, CLABE suffix, entity, holder name, alias, and `dateCreated` near the attempt) and then adopted.
  Ambiguous or unconfirmed cases are left alone, and the raw CLABE is not stored in `webhook_events`. A lost
  POST that ends PENDING, PROCESSING or ERROR at Pey is **invisible** to CoBo (no webhook, no id), so it needs
  manual reconciliation. **No new registration is accepted while an attempt is unknown**: neither time nor an
  acknowledgment proves the POST failed.
- **ERROR is not documented as terminal**, and Pey doesn't say what a second POST of the same CLABE does.
  CoBo never re-registers a CLABE it has sent to Pey (any status), for the same merchant or across merchants
  (live UNIQUE index, migration 090). Only a different CLABE can follow an ERROR or a rejection.
- **Bank POST failure classes (backend, v0.5).** Only a local adapter refusal before any network call
  (`invalid_input`, no HTTP status) means "nothing sent". A 400 with a documented type for this endpoint
  (`INVALID_REQUEST`, `INCOMPLETE_PARAMETERS`, `INVALID_PARAMETER`, `INVALID_CLABE`) is a known refusal (`REJECTED`), but Pey
  does not document that nothing was created, so the CLABE stays reserved. Everything else, including
  401/403/404/409/422 and other 400s (undocumented for `POST /bank-account`), is `SUBMISSION_UNKNOWN`.
  The adapter's own `retry` field is unchanged (`no` for 4xx); the stricter mapping is in
  `services/merchant.js` `classifyRegisterFailure`.
- **503 `SERVICE_UNAVAILABLE`.** The docs describe it as "under maintenance". Nothing guarantees that a
  write was not applied, so POST 503 stays `unknown_outcome`.
- **429 rate limited.** Pey does not document 429 at all. Without authoritative evidence that a rate-limited
  write had no side effect, POST 429 is `unknown_outcome` (persist the attempt, reconcile, decide
  deliberately). GET 429 is `safe` to retry with backoff.

## Gaps in Pey's public API (do not build around these as if they existed)

1. **No QR cancellation or revocation endpoint.** "Cancelar cobro" cannot be enforced at the provider.
   Hiding the QR is **not** a cancel: a payer who already scanned it can still pay until it expires. The
   adapter therefore forces a short expiration. Any "cancel" in the UI must mean "stop showing the QR,
   keep watching for late payments".
2. **No idempotency header** on any POST.
3. **No sandbox in the OpenAPI.** The spec says the test environment is "coming soon" and recommends
   real $0.01 tests in production. However, `llms.txt` mentions `https://api.dev.pey.mx` and
   `portal.dev.mipey.mx`. **This is unverified.** Do not point CoBo at it without confirmation from Pey.
   No automatic real-payment tests exist here.
4. **QR single-use is not documented.** Handle repeated payments (see `repeatedPayment`).
5. **Pey needs no merchant phone.** Re-read 2026-11-21 (OpenAPI `2026-10-20`): `POST /bank-account`
   requires exactly `alias`, `name`, `clabe` and `entity`, and `GET /bank-account/{id}` returns no phone. The only
   phone in the spec is `phoneNumber` (10 digits) on `POST /codi/pn`: the **payer's** number for CoDi push
   requests, which CoBo does not use (it is QR-only, with no payment links). CoBo's merchant phone is therefore optional
   (contract v0.5). **Phone OTP and auth are unrelated to Pey.** Pey offers no OTP, identity or user-auth API. Phone
   OTP must come from Volcano auth or another provider. Nothing in this adapter establishes it.
6. **Banking-account changes have no update or delete endpoint.** Changing a CLABE means registering a
   new account, which takes up to 5 business days to become ACTIVE. Keep the old ACTIVE account until
   the new one is ACTIVE. QR codes that were already issued keep paying the account they were created
   for.
7. **The QR-transaction listing items do not carry `payableType`, `payableId` or `bankAccountId`**
   (see "Reconciliation and the limits of the evidence").
8. **The fee and tip semantics of the `amount` field in the webhook are undocumented.**
   Reconcile against `amountBreakdown.base` through the API.
9. **The webhook retry policy and ordering are undocumented.** There is one webhook URL per API key.
10. **`concept` has no documented length limit.** The adapter caps it at 1000 characters (CoBo's own
    limit, not Pey's). Banks may truncate it.
11. **The expiry timestamp is not returned.** `expiresAt` is a local estimate.
