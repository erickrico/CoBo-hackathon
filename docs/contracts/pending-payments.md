# Asynchronous pending payments and payment-status push

Contract v1.1 (adds §3a cancellation), 2026-11-26. Backend owner: `volcano/**`. iOS owner: `apps/ios/**`. Additive to the existing CoBo API and [payment sharing](payment-sharing.md); no existing field changes meaning. Backend implemented and locally tested (§8); **not deployed**.

## 1. Lifecycle (what the server guarantees)

- A sale with a confirmed QR (`status: awaiting_payment`) stays on the server whether or not any screen shows it. The merchant may start another sale while it is pending. Each verified payment is attributed to **the sale that owns the QR** (signed webhook → stored `charges.pey_qr_id` → `charges.sale_id`; reconciliation reads the same QR back). Settling sale A never changes sale B.
- Idempotency is unchanged: `sales-create` with the same `idempotencyKey` (same body) always returns the same sale and never posts a second QR, including after an unknown outcome (`creation_unknown`). A **new** sale needs a **new** key. The client must keep blocking a fresh charge only while it holds an **unresolved create** (no `saleId` known yet); a known open sale no longer blocks.
- Stock is decremented once, at verified settlement (DB trigger). It is not reserved while pending; parallel open sales can oversell (stock may go negative). Duplicate/late payments: unchanged (`paymentIssues` contains `duplicate_payment`; never a second stock decrement).
- QR lifetime is still 600 s from the create request. Short-lived remote checkout, not invoicing. `expired` means the QR window ended; a delayed payment can still turn it `paid` (reconciliation watches for 24 h).

## 2. Device registration — `devices-register` (existing RPC, additive response)

Request (unchanged): `{ "apnsToken": "<hex 32–200>", "environment": "sandbox" | "production", "enabled": true }`.

- `environment` must be the APNs environment the build's token belongs to: Xcode debug builds → `sandbox`; TestFlight and App Store builds → `production` (follow the `aps-environment` entitlement of the signed build, not the CoBo ledger mode).
- Call after every successful sign-in and whenever iOS hands a (possibly new) token. A token belongs to one device; registering it under another user moves it.
- Sign-out: call **before** dropping the session with `enabled: false`. Re-registering re-enables a token the server previously invalidated.

Response 200:
```json
{ "device": { "id": "<uuid>", "environment": "production", "enabled": true, "updatedAt": "<ISO8601>" },
  "push": { "configured": false, "environmentAccepted": false } }
```
`push.configured` reflects the deployment's declared `COBO_PUSH_ENABLED` (this function does not hold APNs credentials, so it cannot prove the sender works); `environmentAccepted` whether `APNS_ENVIRONMENTS` includes this token's environment. Both `false` is normal today. **Never tell the merchant notifications are active based on registration success alone.**

## 3. Pending list and status — `sales-pending` (new authenticated RPC)

Request: `{ "recentHours": 0..24 (default 0), "refresh": false }`. The pending list shows only `open`; changed statuses live in Ventas. `recent` stays for compatibility and is empty unless `recentHours > 0`.

Response 200:
```json
{ "open": [Sale...], "recent": [Sale...], "serverTime": "<ISO8601>", "refreshed": 0 }
```
- `open`: this ledger mode's sales with status `creating`, `awaiting_payment` (QR not past `charge.expiresAt`) or `creation_unknown`, newest first, max 50. Never `cancelled`. These are "Pendiente" (or "En revisión" for `creation_unknown`).
- `recent`: sales created within the last `recentHours` that are now `paid` or `expired` (including those with `paymentIssues`), newest first, max 50. `recentHours: 0` returns none. Request field types are validated (400 `VALIDATION_FAILED`). Use it to show an old sale turning "Pagado" / "Vencido" / "En revisión" without disturbing Caja.
- `Sale` is the exact existing sale object (`id`, `number`, `status`, `totalCents`, `charge.qrString` only while payable, `charge.expiresAt`, `paymentIssues`, …).
- `refresh: true` reconciles at most 5 open/expired-in-window sales with the provider (same 3 s per-sale throttle as `sales-get`), best effort; `refreshed` counts them. Use it on screen entry/foreground and manual pull-to-refresh, not on a timer. Otherwise data is last known (the 1-minute scheduler and webhook keep it current).
- Single sale: `sales-get { saleId }` (existing; reconciles, throttled). Re-share: `sales-share` (existing). Never re-create a QR to revisit a sale.

Display mapping: `awaiting_payment` → Pendiente (until `charge.expiresAt`, then show Vencido locally); `paid` with no `paymentIssues` other than `paid_after_cancel` → Pagado (plus a note if `paid_after_cancel`); `expired` → Vencido; `cancelled` → Cancelado; `creation_unknown` or any other `paymentIssues` → En revisión.

## 3a. Local cancellation — `sales-cancel` (new authenticated RPC, v1.1)

Request: `{ "saleId": "<UUID>" }`. No idempotency key: idempotent per `saleId`.

Cancels a **known, unpaid, still-payable** sale inside CoBo only: owner's sale, `status: awaiting_payment`, `charge.expiresAt` in the future. It does **not** contact Pey to cancel anything and does **not** revoke the QR at the provider (Pey publishes no revoke API): a QR the payer already saved can still be paid until its original `expiresAt`. The 600 s TTL is unchanged.

Effects: sale `status` → `cancelled`, `cancelledAt` set once; every share token of the sale is revoked (public page → same 404 as an unknown token; `sales-share` → 409 `SHARE_NOT_PAYABLE`); the sale leaves `sales-pending.open`; sale, items, charge and payments are retained (never deleted). Before cancelling, the server does a best-effort status read (same 3 s throttle as `sales-get`) so an already received payment is not hidden.

Response 200:
```json
{ "sale": Sale, "cancellation": { "cancelledAt": "<ISO8601>", "alreadyCancelled": false, "linkRevoked": true,
  "providerQrRevoked": false, "payableUntil": "<ISO8601 = original charge.expiresAt>" } }
```
Repeat on an already cancelled sale: 200, same sale, `alreadyCancelled: true`, original `cancelledAt` (re-revokes links if needed). On a sale that was cancelled and then paid, repeat returns 409 `paid`.

Errors (existing envelope): 401 `UNAUTHENTICATED`; 404 `NOT_FOUND` (missing, other owner, other ledger mode); 400 `VALIDATION_FAILED` (bad `saleId`); 409 `SALE_NOT_CANCELLABLE` with `details: { reason, status }`:
- `reason: "paid"` — verified paid (including a paid race during cancel). Refresh and show Pagado.
- `reason: "unresolved"` — `creating` / `creation_unknown`. Unknown-create recovery (retry with the original key) is unchanged and still blocks a fresh charge.
- `reason: "expired"` — `expired`, or `awaiting_payment` past `charge.expiresAt`.
- `reason: "not_payable"` — `creation_failed` or a disputed/invalid charge.

Sale DTO (additive): `status` may be `"cancelled"`; new `cancelledAt` (ISO or null) on every sale; `charge.qrString` is null while cancelled.
- `cancelled` → "Cancelado", grouped under No pagado. Never pending, never collected.
- **Verified late payment after cancel**: `status: "paid"` (stock once, normal accounting), `cancelledAt` kept, and `paymentIssues` gains the informational `"paid_after_cancel"`. Show **Pagado** plus a secondary note; `paid_after_cancel` alone is NOT "En revisión" (other issues such as `duplicate_payment` still are).

Lists and reports: `sales-pending.open` excludes `cancelled` and any `awaiting_payment` past `charge.expiresAt`. `sales-list` accepts `status: "cancelled"`. `sales-report`: `cancelled` is in the `notPaid` group (summary and `status: "not_paid"` filter); a cancelled-then-paid sale is `paid` and counts as collected.

Push: no new kind. Cancelling sends nothing. A later verified payment sends the existing `payment_received` exactly once (outbox dedupe; replays send nothing), body "Venta #N · $X · cobro cancelado", `route: "sale"`.

Live pilot: a cancelled sale counts toward `max_open_sales` until its QR's original expiry (it can still be paid) and always toward `max_sales`.

## 4. Push notifications

Sent only for **verified** server events, each at most once per event (outbox `dedupe_key`), at most once per (event, device):

| `cobo.kind` | When | Alert (es-MX) |
|---|---|---|
| `payment_received` | Sale turned `paid` by a verified transaction | "Pago recibido" · "Venta #N · $X.XX" |
| `payment_needs_review` | Amount mismatch, recipient mismatch, or unattributable payment | "Revisa un cobro" · "Venta #N necesita revisión" |
| `duplicate_payment` | An additional verified payment arrived for an already paid sale | "Pago adicional recibido" · "Venta #N recibió otro pago" |
| `activation_active` / `activation_error` | Bank account activation outcome (pre-existing kinds) | "Cuenta activada" / "Revisa tu cuenta" |

Expiry is silent. Demo-ledger sales say "Pago de prueba recibido". Events older than 6 h when the sender first sees them are skipped (never a stale burst after enabling).

APNs payload:
```json
{ "aps": { "alert": { "title": "Pago recibido", "body": "Venta #12 · $150.00" }, "sound": "default", "thread-id": "cobo-sales" },
  "cobo": { "v": 1, "kind": "payment_received", "saleId": "<uuid>", "route": "sale" } }
```
`route`: `"sale"` (open sale detail for `saleId`, then `sales-get` for current truth), `"ventas"` (needs-review for a payment not attributable to any sale; no `saleId`) or `"account"` (activation kinds, no `saleId`). The push is a hint: always re-read the sale; never mark paid, celebrate, or touch the **current** cart from a push. `apns-collapse-id` is stable per event, so a retried delivery replaces instead of stacking. Unknown `kind`/`v` → open Ventas.

Token handling: APNs 410 `Unregistered`, 400 `BadDeviceToken` and `DeviceTokenNotForTopic` disable that device row (re-register to re-enable). Tokens of an environment the deployment does not accept are skipped, not disabled.

## 5. Live-pilot multi-charge policy (operator-controlled)

Default unchanged: a live grant (`live_payment_pilots`) authorizes **one** sale. A grant can explicitly allow more only with **both**:
1. Grant columns set by an operator: `max_sales` (1–50, default 1), `max_open_sales` (1–10, default 1; counts `creating`/`awaiting_payment`/`creation_unknown`), and optionally `amount_policy = 'max'` (default `'exact'`: `amount_cents` must equal the total; `'max'`: total ≤ `amount_cents`).
2. Deployment variable `COBO_LIVE_MULTI_CHARGE_ENABLED=true` on `sales-create`. If a grant has `max_sales > 1` or `max_open_sales > 1` and the variable is not `true`, live creation fails closed with `PAYMENTS_DISABLED` / `live_pilot_policy_unconfirmed`.

Enforcement is a DB trigger under the grant row lock, so concurrent creates with different keys cannot exceed the limits. Exceeding either limit → `PAYMENTS_DISABLED` with activation state `live_pilot_consumed` (same code as before). Retrying the same key still returns its sale. No grant was changed by this work; Pey's own concurrent-open-QR limit is unknown (§7).

## 6. Server configuration (APNs sender, `notifications-dispatch` only)

| Variable | Meaning |
|---|---|
| `COBO_PUSH_ENABLED` | `true` to build a sender; anything else keeps today's behavior (rows deferred, `pushProvider: unavailable`). |
| `APNS_KEY_ID` | 10-char key ID of an APNs Auth Key (.p8). |
| `APNS_TEAM_ID` | 10-char Apple Developer Team ID. |
| `APNS_PRIVATE_KEY` | The .p8 PEM contents (literal `\n` accepted). Secret: server only. |
| `APNS_TOPIC` | App bundle ID. |
| `APNS_ENVIRONMENTS` | Comma list of accepted device environments: `production`, `sandbox` (default `production`). |

Missing/invalid values → no sender (fail closed, logged once per instance, naming the variable, never its value). `COBO_PUSH_ENABLED` and `APNS_ENVIRONMENTS` are also scoped to `devices-register` for §2 reporting; the key is scoped to `notifications-dispatch` only. Provider JWT (ES256) is cached ≤ 40 min. One HTTP/2 session per host per dispatch run. Per-device outcome is stored in `notification_deliveries`; outbox status `sent` means **APNs accepted** at least one device (HTTP 200), not that the merchant saw it. Rows with no deliverable device become `skipped`. Transient failures (429, 5xx, network, provider-token errors) retry with backoff up to 8 attempts.

## 7. Unknowns (provider / operational)

- Pey maximum concurrent open QRs per key/recipient and API quota: not published. Keep `max_open_sales` small.
- Webhook latency/retry/order: not documented; reconciliation every minute is the fallback, so push latency is "webhook latency, else ≤ ~1–2 min".
- Volcano function outbound HTTP/2 to `api.push.apple.com:443` has not been exercised in a deployed function; only scripted-transport tests ran. First deploy must verify one real sandbox push to a test device before enabling production.
- APNs acceptance ≠ display (Focus, notification permission, device offline beyond APNs storage).

## 8. Implementation and local evidence

Files: `volcano/functions/sales-pending.js`, `_shared/backend/apns.js`, `services/notifications.js`, dispatcher in `services/jobs.js`, slot policy in `live-pilot.js` / `services/sales.js`, migrations 161–173 (generator-maintained), `volcano-config.yaml`, `volcano.env.example`.

Migrations 161–173: grant columns `max_sales`, `max_open_sales`, `amount_policy` (defaults = old behavior); `sales.live_pilot_seq` + unique `(live_pilot_id, COALESCE(seq,1))` replacing `UNIQUE(live_pilot_id)` (index built before the constraint is dropped); `cobo_sales_pilot_slot` BEFORE INSERT trigger; `devices.invalidated_at/invalid_reason`; `notification_deliveries` (service-only, RLS without policies). Apply in order on the approved DB; no grant row is modified.

Local runs (2026-11-26): `npm test` 49 passed (incl. 8 APNs sender tests: config fail-closed, ES256 JWT verified with the public key, headers, all answer classes, token re-sign, payload limit, real local HTTP/2 round-trip and timeout); `npm run test:pey` 45 passed; `npm run test:sql` passed, 163 migrations applied twice; `npm run test:integration` 95 passed, including `pending-payments.test.js` (A pending → B → settle A only, stock/outbox once, repeated reconciliation; late payment after expiry; default single-use grant unchanged; opt-in required; unknown create retried by key without a second POST; concurrent creates respect `max_open_sales`/`max_sales`; trigger authoritative; per-device delivery dedupe, 429 retry only for that device, 410 disables device, re-register re-enables; stale/unpaid/config-error behavior; recipient-mismatch webhook → one needs-review event).

Not verified: any real APNs request, a deployed Volcano function's outbound HTTP/2, real Pey multi-QR behavior, iOS handling.

### 8a. Cancellation (v1.1) evidence

Files: `volcano/functions/sales-cancel.js`, `cancelSale` in `services/sales.js`, late-payment handling in `services/payments.js`, migrations 174–178 (`sales.cancelled_at`; status check now includes `cancelled`; guard trigger allows `awaiting_payment → cancelled → paid` with write-once `cancelled_at`; pilot slot counts cancelled sales as open until their QR's original expiry). `sales-cancel` added to `volcano-config.yaml` (same scope as `sales-get`). No TTL, provider, scheduler or webhook change; no provider cancellation exists or is claimed.

Local runs (2026-11-26): `npm test` 49, `npm run test:pey` 45, `npm run test:sql` passed with 168 migrations applied twice, `npm run test:integration` 100 passed. New cases: cross-owner cancel 404 (no change), validation, repeated and concurrent cancel (one wins, write-once `cancelledAt`), pending excludes cancelled and past-expiry sales, history in `sales-list status: cancelled`, no outbox on cancel, guard refuses clearing history or un-cancelling; verified late payment after cancel → paid, stock once, one applied payment, `paid_after_cancel`, one outbox event and one push across replays, re-cancel 409 `paid`; paid race 409 `paid` with no cancellation history; expired 409; `creation_unknown` 409 `unresolved` with original-key recovery and no second QR POST; share revoked (public 404, `SHARE_NOT_PAYABLE`, row kept); pilot open slot held until QR expiry. Not deployed; iOS integration not verified here.

### Main integration (2026-12-02)

Main’s published migrations 151–160 retain their numbers. The branch-only, not-yet-deployed pending-payment and cancellation migrations now follow as 161–178. Historical test receipts above retain their original numbering. APNs uses the per-device sender and `COBO_PUSH_ENABLED`, `APNS_TOPIC`, and `APNS_ENVIRONMENTS` configuration from this contract; the overlapping batch sender from main is superseded.
