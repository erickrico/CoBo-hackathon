# CoBo API contract (v0.6 draft, 2026-11-23; v0.5 deployed)

Authoritative contract between the CoBo iOS app, the Volcano backend
(`volcano/`), and the Pey adapter (`volcano/functions/_shared/pey/`).
Owner: backend. Changes are additive within v0.x; breaking changes bump the
version line above and are announced to the coordinator.

> **Status legend.** `IMPLEMENTED`: code and unit tests exist in this repo
> (not deployed). `BLOCKED`: depends on a platform or provider capability
> that has not been established. Nothing in this document has been exercised
> against the live CoBo-App project or live Pey. No payment shown by a demo
> fixture is real.

---

## 0a. v0.6 delta (propinas + Ventas reporting) — IMPLEMENTED, NOT DEPLOYED

All changes are additive. Old clients keep working: they never send
`tip`, decode no new fields, and their sales read as tip 0.

1. **Merchant setting `tipsEnabled`** (default `false`), returned as
   `merchant.settings` and changed with `merchant-settings-update` (§3.2).
2. **`sales-create.tip`**: optional. `{mode:"none"}`, `{mode:"percent", basisPoints}` (presets
   10/15/20 % and custom percentages), or `{mode:"amount", amountCents}` (custom fixed tip).
   Absent means no tip. The server computes and snapshots the tip (§5.1).
3. **Sale breakdown**: every Sale has `subtotalCents`, `tipCents` and `tip {mode, basisPoints}`.
   `totalCents` keeps its meaning: the QR amount, now `subtotalCents + tipCents`.
4. **`sales-report`** (§5.2): day / week / custom range in the merchant's time
   zone, concept search, Propina filter, status groups, complete server-side
   summary and stable keyset pagination. `sales-list` is unchanged.
5. Migrations `107`–`118` (additive columns, a tip-snapshot trigger, a math
   CHECK, two indexes). Nothing is deployed.

**Pey contract (re-read `/tmp/pey-audit-openapi.json`, OpenAPI 2026-10-20):**
`POST /codi/qr` has no tip field. `hasTip` exists only on payment links,
which CoBo does not use. CoBo therefore folds its tip into the single QR
`amount` and keeps the breakdown itself. Transactions carry
`amountBreakdown {base, tip, fee}`; reconciliation keeps comparing `base`
with the QR amount (`totalCents`), so a payer-side tip that Pey might report
in `amountBreakdown.tip` is never added to CoBo's tip and never double-counted.
It is stored only in `payments.amount_cents` (the raw total), as before.

## 0. v0.5 delta (social-first onboarding) — IMPLEMENTED, NOT DEPLOYED

All changes are additive and backward compatible with TestFlight 0.1.0(2)
(which sends `phoneE164` and decodes `fullName` as a non-optional string).

1. **No merchant phone.** Pey `POST /bank-account` requires only `alias`,
   `name`, `clabe`, `entity` (OpenAPI 2026-10-20, re-read 2026-11-21). The only
   phone in Pey's spec is the **payer's** `phoneNumber` on `/codi/pn` (CoDi
   push requests), which is out of scope (CoBo is QR-only, with no payment links).
   `merchant-profile-upsert.phoneE164` is now optional (semantics in §3), and
   `merchant.phoneE164` may be `null`. Migration `088` drops `NOT NULL`. Existing
   values are kept, nothing is backfilled, and no placeholder is ever stored.
2. **`fullName` stays required** (2–120). When a social provider supplies no
   name (Apple sends it only on first consent), the app asks for it (design
   02a). The server never derives it from the email, the business name or the bank
   holder. `businessName` (the Pey alias) and `holderName` (the legal account holder,
   bank step) stay independent fields.
3. **Additive `activation` fields** (`catalogEnabled`, `bankAccountOptional`,
   `bankSubmission`, `refreshAfterSeconds`, `recovery`). See §3.1. Old clients
   ignore them. **No new `activation.state` values** (TestFlight maps unknown
   states to `pending`).
4. **No re-registration that could duplicate a Pey record (behaviour change).**
   - `submission_unknown`: **no** new registration is accepted, ever.
     `acknowledgeUnknownPrevious` is still parsed (for v0.4 clients) but is
     **ignored**: neither elapsed time nor a user's acknowledgment proves that
     the lost POST failed at Pey. → `409 BANK_ACCOUNT_LOCKED`, `reason: submission_unknown`.
   - `ERROR`: Pey keeps that record (no delete, ERROR not documented as terminal), so the
     **same CLABE is refused** (`409 BANK_ACCOUNT_LOCKED`, `reason: clabe_already_registered`,
     ERROR account stays current). A **different** CLABE is accepted.
   - Provider responses never free a CLABE: no Pey response documents that nothing was created.
     A documented 400 (`INVALID_REQUEST|INCOMPLETE_PARAMETERS|INVALID_PARAMETER|INVALID_CLABE`) is
     `REJECTED`: a different CLABE may follow, the same one is refused (`clabe_already_registered`).
     Every other failure (timeout, network, 5xx, 503, 429, malformed 2xx, and 401/403/404/409/422 or a
     400 with another or no type) is `SUBMISSION_UNKNOWN`. Only a local adapter refusal
     **before any network call** stores nothing and allows the same CLABE again (`400 VALIDATION_FAILED`).
   - A live CLABE with any stored attempt (any status) cannot be registered by another merchant
     (`reason: clabe_unavailable`). DB backstop: partial UNIQUE index on live rows, migration `090`.
     Demo rows are exempt across merchants.
   - A `SUBMITTING` row left by a crash becomes `SUBMISSION_UNKNOWN` (scheduler, after 120 s).
   - Adoption: a signed ACTIVE `bank.account.updated` for an id CoBo never recorded is
     attached only to the single matching unknown attempt, after an authoritative `GET`
     (§3.1 "Adoption"). It is never re-posted.
5. No change to sign-in yet. Google/Apple status: §2.7 and
   `docs/backend/native-auth.md`.

## 1. Transport

Volcano has no REST router. Every backend operation is one Volcano Function,
invoked over HTTPS:

```
POST {VOLCANO_API_URL}/functions/{function-name}/invoke
Authorization: Bearer {access_token}        # Volcano user JWT
Content-Type: application/json

{ "payload": { ...request object... } }      # request object MUST be a JSON object
```

> v0.2 correction: the direct invoke endpoint takes the request wrapped in
> `{"payload": …}` (Volcano docs `platform/functions/invoking-functions.md`
> "Choose an invocation mode"; SDK 2.3.0 sends `JSON.stringify({ payload })`).
> The response body is the function's body unwrapped.

- The HTTP status of the response **is** the function's status. The body is
  the function's JSON body. Volcano itself may also answer 401 (bad/expired
  token), 403, 404 (function not deployed or private) or 5xx before the
  function runs; such bodies are not CoBo envelopes, so the client must
  treat any non-CoBo-shaped error as `TRANSPORT_ERROR`.
- The `payload` must be a JSON object: Volcano injects the verified caller
  (`__volcano_auth`) only into object payloads. Send `{}` when there are no
  parameters. Never send `__volcano_auth` yourself; the server ignores
  client-sent values and uses the platform-verified one.
- On 401 from Volcano: refresh the session once (section 2) and retry the
  same call **with the same `idempotencyKey`** when the call has one.
- Base URL and anon key are public configuration (Volcano `cloud.env`). The
  app never holds a Volcano service key or any Pey credential.
- Reference: SDK `@volcano.dev/sdk@2.3.0` sends exactly this request
  (`functionInvokeUrl` → `${apiUrl}/functions/${name}/invoke`). In cloud the
  SDK may first call `GET /functions/resolve?name=` to find a per-function
  geo-routed `invoke_url` (`https://{functionId}.functions.volcano.run/`, same
  `{payload}` body). The `/functions/{name}/invoke` path on the API host is the
  documented direct endpoint and is what native clients should use.

### Conventions

| Item | Rule |
|---|---|
| Money | Integer **centavos** (MXN), field suffix `Cents`. Never floats. |
| Time | ISO-8601 UTC strings, e.g. `2026-11-21T18:04:05.123Z`. |
| IDs | UUID strings (CoBo). Pey IDs are never required by the client. |
| Phone | E.164, Mexico only this wave: `+52` followed by 10 digits. |
| Null vs absent | Optional response fields are always present, `null` when empty. |
| Success status | Always `200` (Volcano CLI treats other 2xx as failures). |

### Error envelope

Every CoBo error response:

```json
{ "error": { "code": "PAYMENTS_DISABLED", "message": "Human readable (es-MX)", "retryable": false, "details": null } }
```

| HTTP | `code` | Meaning / client action |
|---|---|---|
| 400 | `VALIDATION_FAILED` | `details.fields` = `{ fieldName: "reason" }`. Show inline. |
| 401 | `UNAUTHENTICATED` | No/invalid session. Refresh or sign in again. |
| 404 | `NOT_FOUND` | Resource does not exist **for this merchant** (cross-tenant ids also return 404). |
| 409 | `PROFILE_REQUIRED` | Call `merchant-profile-upsert` first. |
| 409 | `PAYMENTS_DISABLED` | Bank account not `ACTIVE`. `details.activationState` tells why. |
| 409 | `BANK_ACCOUNT_LOCKED` | A bank account is pending/active; changes need assisted recovery. |
| 409 | `IDEMPOTENCY_CONFLICT` | Same `idempotencyKey` reused with a different body. Generate a new key only if the user really intends a new operation. |
| 409 | `OPERATION_IN_PROGRESS` | Same key is still being processed. Retry the same call after `details.retryAfterMs`. |
| 409 | `PRODUCT_UNAVAILABLE` | Product archived or not found while building a sale. `details.productIds`. |
| 501 | `NOT_AVAILABLE` | Capability not established (e.g. phone OTP). See section 2. |
| 502 | `PROVIDER_REJECTED` | Pey rejected the request deterministically (e.g. invalid CLABE at Pey). `details.providerCode`. |
| 503 | `PROVIDER_UNAVAILABLE` | Pey unreachable/5xx **and no side effect happened** (`retryable: true`). |
| 503 | `STORAGE_UNAVAILABLE` | Volcano Storage could not be checked during a photo attach; nothing changed (`retryable: true`). |
| 500 | `INTERNAL` | Unexpected. `retryable` says whether retrying the same key is safe. |

Unknown provider outcomes are **not** errors: they are explicit resource
states (`creation_unknown`, `submission_unknown`) returned with `200`.

---

## 2. Authentication and session

### 2.1 Method: email + password (Volcano Auth) — chosen, verified on CoBo-App 2026-11-21

CoBo signs merchants in with **Volcano Auth email + password**, called
directly from the app over HTTPS. CoBo never mints JWTs, stores passwords,
or derives credentials from a phone number. Phone/SMS OTP does not exist in
Volcano Auth (no phone, SMS, OTP or magic-link method in SDK 2.3.0 OpenAPI or
the docs corpus), so `capabilities.phoneOtp` is always `false` and the phone
is an **optional contact field only** (§3). Google and Apple are not configured;
see §2.7 for the blockers.

Every row below was exercised against `https://api.volcano.dev` with
isolated `cobo-validation-email-*@example.com` users that were soft-deleted
afterwards (`docs/backend/email-auth.md`).

### 2.2 Live auth configuration of CoBo-App (read 2026-11-21)

| Setting | Value | Consequence for the app |
|---|---|---|
| `enable_email_password` / `enable_signup` | `true` / `true` | Sign-up and sign-in work. |
| `require_email_confirmation` | **`false`** | Sign-in works right after sign-up; nobody is locked out. |
| `email_enabled` / SMTP | **`false`** / no host, `smtp_password_configured: false` | **No email is ever delivered**: no confirmation, reset, password-changed or email-change message. |
| Password policy (`GET /auth/password-policy`) | `effective_min_length: 15`, `max_length: 128`, no character-class rules, `compromised_passwords_rejected: true` | Validate ≥ 15 and ≤ 128 Unicode characters client-side; still show the server message. |
| `allow_password_reset` | `true` | The endpoint answers 200, but no email is sent (see 2.5). |
| `access_token_lifetime` / `refresh_token_lifetime` | 3600 s / 30 days | Refresh before expiry. |
| Anonymous sign-in, OAuth, managed pages | off / none / off | Not available. |

### 2.3 Endpoints (Volcano platform, not CoBo functions)

Base `{API} = https://api.volcano.dev`. `{ANON}` = the public anon key
(`COBO_VOLCANO_ANON_KEY`). JSON bodies, `Content-Type: application/json`.

| Purpose | Request | Verified response |
|---|---|---|
| Password policy | `GET /auth/password-policy`, `Bearer {ANON}` | `200 {effective_min_length, max_length, require_*, compromised_passwords_rejected}` |
| Sign up | `POST /auth/signup`, `Bearer {ANON}`, `{email, password, user_metadata?}` | `201 {"confirmation_required": false, "message": "If the account was created, you can now sign in."}` — **no session**. The **same 201** is returned for an email that already exists (enumeration-safe), so the app must not claim "account created" as fact. |
| Sign in | `POST /auth/signin`, `Bearer {ANON}`, `{email, password}` | `200 AuthTokenResponse`. Email is case-insensitive. |
| Current user | `GET /auth/user`, `Bearer {access_token}` | `200 {"user": AuthUser}` |
| Refresh | `POST /auth/refresh`, `Bearer {ANON}`, `{refresh_token}` | `200 AuthTokenResponse`. Store whatever `refresh_token` comes back (it was unchanged on CoBo-App, but rotation must be tolerated). |
| Sign out | `POST /auth/logout`, **`Bearer {ANON}`**, `{refresh_token}` | `204`. The session is revoked server-side immediately: the refresh token → `401`, the access token → `401 "session has been revoked"`. Sending the *access token* as bearer fails with `401 "invalid anon key"` and revokes nothing. |
| Change password (signed in) | `PUT /auth/user`, `Bearer {access_token}`, `{password}` | `200 {"user": …}`. **Does not ask for the current password and does not revoke other sessions** (verified). App rule: re-authenticate first with `POST /auth/signin {email, currentPassword}` and only then send the new one. |
| Update metadata | `PUT /auth/user`, `{user_metadata}` | shallow merge. CoBo keeps profile data in `merchant-profile-upsert`, not here. |
| List / revoke sessions | `GET /auth/user/sessions`, `DELETE /auth/user/sessions/{id}`, `DELETE /auth/user/sessions` (all others) | `200` list with `is_current`. |

`AuthTokenResponse = { access_token, token_type: "bearer", expires_in: 3600, refresh_token, user: AuthUser }`
`AuthUser = { id, project_id, email, email_confirmed, user_metadata, status, created_at, updated_at, last_sign_in_at? }`

Verified error strings (match on status + substring, show a Spanish message):

| Case | Status | `error` |
|---|---|---|
| Password too short (sign-up / change) | 400 | `password must be at least 15 characters` |
| Bad email format | 400 | `invalid email format` |
| Wrong password **or** unknown email | 401 | `invalid email or password` |
| Expired/revoked token | 401 | `invalid or expired token` / `session has been revoked` |
| Rate limited | 429 | `rate limit exceeded, try again later` |

Client session rules: keep `access_token` + `refresh_token` in the Keychain
(`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`); refresh proactively
before `expires_in` and once on any `401` from a CoBo function; if refresh
fails, clear the Keychain and show sign-in. Never log tokens or put them in URLs.

Sign-up journey: `POST /auth/signup` → `POST /auth/signin` with the same
credentials → `merchant-me`. A `401` on that sign-in after a `201` sign-up
means the email already belonged to an account with another password: show
"Ya existe una cuenta con este correo. Inicia sesión." (do not reveal more).

### 2.4 Interrupted sign-up and routing (server-authoritative)

The auth account and the merchant profile are separate: an account can exist
with no `merchants` row (the app died between sign-in and profile save).
After **every** sign-in or session restore the app calls `merchant-me` and
routes only by `activation.state`: `needs_profile` → profile form (prefill
email from the session, never ask for it again) → `needs_bank_account` → …
The app must not infer progress from local state.

### 2.5 Email-dependent recovery — NOT AVAILABLE on the cloud demo

Volcano answers these endpoints with success even though nothing is sent
(verified with `email_enabled: false`):

| Endpoint | Live answer | Reality |
|---|---|---|
| `POST /auth/forgot-password {email}` | `200 "If the email exists, a password reset link has been sent"` (same for unknown emails) | **No email sent.** The reset token can never reach the user. |
| `POST /auth/reset-password {token, new_password}` | `401 invalid or expired recovery token` for any token the app could have | unusable |
| `POST /auth/resend-confirmation {email}` | `200` generic | **No email sent.** |
| `POST /auth/confirm {token}` | `401` for any token the app could have | unusable |
| `POST /auth/user/change-email {new_email}` | `200 "Email change requested (email service not configured - check server logs for token)"` | **No email sent**; a pending change is left. Cancel: `POST /auth/user/cancel-email-change`. |

Therefore, from `merchant-me.capabilities` (§3):

- `passwordReset: false` → hide "¿Olvidaste tu contraseña?" or show
  "La recuperación por correo aún no está disponible" — **never** show "Te
  enviamos un correo". Do not call `forgot-password`.
- `emailVerification: false` → no "verify your email" prompt, no resend
  button. `merchant.emailVerified` stays `false` and is not an error.
- `emailChange: false` → the email is read-only in the app.
- A merchant who forgets the password cannot recover the account in this
  demo. Recovery needs SMTP (requirements in `docs/backend/email-auth.md`).

When the backend ships `emailDelivery: true` the same endpoints become real;
the app then shows the generic "Si el correo existe, te enviamos un enlace"
copy and handles the link token. Deep-link handling for reset/confirm links
is not specified yet (needs an https redirect host; §2.7).

### 2.6 Account deletion — NOT AVAILABLE (`capabilities.accountDeletion: false`)

Volcano exposes no self-service deletion: `DELETE /auth/user` → `405`,
`DELETE /auth/users/{id}` with a user token → `404`. The only delete is the
project-admin `DELETE /projects/{id}/auth/users/{uid}` with a **platform
(owner account) token**, which must never ship in an app (soft delete,
sessions revoked; used for test cleanup). Whether a service key may call an
admin user-delete is undocumented and unverified. CoBo must not offer an
in-app "Eliminar cuenta" until a server-side path exists. Data rule when it
does: revoke sessions, delete the auth user, delete product photos and push
tokens, anonymize the merchant profile; **sales, charges, payment events and
bank-account records are retained** (financial audit trail), never bulk-deleted.

### 2.8 Email confirmation and resend — CONTRACT READY, GATED (not live)

Delivery is enabled on CoBo-App as of 2026-11-22; each flow must also check its
individual capability. Confirmation/resend is verified; reset and email-change
remain disabled pending their destination verification. Plan:
`docs/backend/email-confirmation-migration.md`. Volcano platform endpoints,
anon key as bearer, JSON bodies. Every response must be handled generically (anti-enumeration).

| Call | Request | Success | Handle |
|---|---|---|---|
| Resend | `POST /auth/resend-confirmation` `{ "email" }` | `200` generic "If the email exists and is unconfirmed, a confirmation link has been sent" | Always show "Si tu correo necesita confirmación, te enviamos un enlace." Never say that it was sent. Rotates the token (older links stop working). Cool down 60 s between taps. `429` → "Intenta más tarde" |
| Confirm | `POST /auth/confirm` `{ "token" }` | `"Email confirmed successfully"` or `"Email already confirmed"` (both = done) | `401` → link expired or used: offer Resend. Does **not** sign in. Normally done by the CoBo `/confirm` web page, not the app |
| Sign-in while unconfirmed (Stage 2 only) | `POST /auth/signin` | error text `"email confirmation required…"` (status to be confirmed in staging) | Match on that error, not on the status alone. Show "Confirma tu correo para entrar" with Resend (email prefilled). Never treat it as a wrong password |
| State | `merchant-me` → `merchant.emailVerified` | `true` once confirmed | Stage 1: show the "Confirma tu correo" banner + Resend while it is false. Stage 2: a session can only exist once confirmed |

Rules: no "te enviamos un correo" copy while `emailDelivery` is false; never
log or persist the token; the email stays read-only unless `emailChange`.

### 2.7 Not in this wave

Google / Apple sign-in. Re-validated 2026-11-21 (`docs/backend/native-auth.md`):
(B1) CoBo-App **rejects any OAuth provider** while email/password signup is
on unless `require_email_confirmation` + SMTP are configured (server
validation, verified by dry-run). (B2) Apple: Volcano asks Apple for
`response_mode=form_post`, but its callback answers `405` to POST. (B3) the Apple
secret format is undocumented. (B4) there is no PKCE or native id-token grant, so only
`ASWebAuthenticationSession` with an **https** callback (iOS 17.4+) is safe.
The app must not show Google/Apple buttons until the backend announces them
(no fake buttons, no fake sessions). Also not in this wave: phone OTP (not offered by
Volcano), anonymous merchants (disabled; losing the device would lose the
account), required email confirmation (would need SMTP first; enabling it
without delivery would lock every new merchant out).

---

## 3. Merchant and activation

### `merchant-me` — IMPLEMENTED

Beta additive activation gate (2026-11-22): `activation.access` contains
`paymentsEligible`, `registrationEnabled`, `paymentsEnabled`,
`publicProductionEnabled` (currently always false) and `operationReason`.
Product eligibility requires the authenticated merchant's own ACTIVE bank row,
matching merchant/user association and a provider account ID. It does not imply
provider authorization. Operational availability additionally requires a configured
provider and existing pilot restrictions; charging requires the exact recipient,
charge permission and an unused grant. `activation.paymentsEnabled` mirrors the
combined gate. No public production enablement switch is added.
Absent access fields are backward-compatible: new native clients permit only
matching demo registration and disable live registration. See
[beta merchant flow](../docs/backend/beta-merchant-flow.md) for the existing portal
account path, rollout/rollback and unresolved provider authorization.

Request `{}`. Returns the caller's whole onboarding state. If the bank
account is `PENDING`/`PROCESSING` and was last checked > 30 s ago, the server
re-reads it from Pey before answering (read-only, safe).

```json
{
  "merchant": {
    "id": "uuid", "fullName": "Ana López", "businessName": "Tacos Ana",
    "phoneE164": "+525512345678", "phoneVerified": false,
    "email": "ana@example.com", "emailVerified": false,
    "createdAt": "…", "updatedAt": "…"
  },
  "bankAccount": {
    "id": "uuid", "holderName": "Ana López", "entity": "PERSON",
    "clabeMasked": "•••• •••• •••• 1234", "alias": "Tacos Ana",
    "status": "PENDING", "errorMessage": null, "demo": true,
    "submittedAt": "…", "lastCheckedAt": "…"
  },
  "activation": { "state": "pending", "paymentsEnabled": false, "errorMessage": null },
  "capabilities": {
    "paymentMode": "demo", "demoControls": true,
    "phoneOtp": false, "emailPasswordAuth": true,
    "emailDelivery": true, "emailVerification": true, "passwordReset": false,
    "emailChange": false, "accountDeletion": false,
    "webhooks": false, "pushDelivery": false, "cancelCharge": false
  }
}
```

`merchant` is `null` before the profile exists; `bankAccount` is `null`
before submission.

Identity fields:

- `email` is the **signed-in Volcano account's email** (lowercased), bound
  server-side from the verified token (`__volcano_auth.email`); the client
  cannot set a different one (see `merchant-profile-upsert`).
- `emailVerified` is `true` only when Volcano Auth reports the account's
  `email_confirmed: true` (the server reads `GET /auth/user` with the
  caller's own forwarded access token) **and** it equals `merchant.email`.
  Lookup failures read as `false`. On CoBo-App it is always `false` today
  (no email delivery, §2.5): show nothing, it is not an error.
- `phoneE164` is an **optional legacy contact** number (v0.5), `null` when
  absent, never verified: `phoneVerified` is always `false`. Do not ask for it
  in onboarding, do not label it "verificado", and do not gate anything on it.

`activation.state` (derived, server-authoritative):

| state | when | app |
|---|---|---|
| `needs_profile` | no merchant row (incl. an interrupted sign-up, §2.4) | profile form |
| `needs_bank_account` | profile, no current bank account | "Cuenta para recibir" |
| `submission_unknown` | POST to Pey timed out / lost / crashed; outcome unknown | 07a / 08b. **No retry and no edit** in the app (see §3.1) |
| `pending` | Pey `PENDING` | "Solicitud recibida"; catalog allowed, charging blocked |
| `processing` | Pey `PROCESSING` | "Registro en proceso" |
| `active` | Pey `ACTIVE` | "Listo para cobrar"; `paymentsEnabled: true` |
| `error` | Pey `ERROR` or definitive rejection | "Revisar cuenta" with `errorMessage` if legible; resubmission per `recovery` (after `ERROR`: a different CLABE only) |

`paymentsEnabled` is `true` **only** in `active`. The server enforces it on
`sales-create` regardless of what the app shows.

### 3.1 Activation hints and recovery (v0.5, additive) — IMPLEMENTED

```json
"activation": {
  "state": "submission_unknown", "paymentsEnabled": false, "errorMessage": null,
  "catalogEnabled": true,
  "bankAccountOptional": true,
  "bankSubmission": "blocked_unknown_outcome",
  "refreshAfterSeconds": 30,
  "recovery": {
    "canResubmit": false, "sameClabeAllowed": false, "canCorrect": false,
    "autoResolution": "none", "manualReconciliation": true,
    "reason": "unknown_outcome"
  }
}
```

- `catalogEnabled` is always `true`: products work with no profile, no bank account,
  and in every bank state. Only charging needs `active`.
- `bankAccountOptional: true` (social-first): after the profile, route to Caja.
  Bank activation is an optional banner (04), not a gate.
- `bankSubmission`: `not_applicable` (no profile) · `allowed` (no account,
  or `ERROR`/`REJECTED`) · `locked` (`PENDING`/`PROCESSING`/`ACTIVE`) ·
  `blocked_unknown_outcome`.
- `refreshAfterSeconds`: call `merchant-me` again after this many seconds while the state
  is `pending`, `processing` or `submission_unknown` (`null` otherwise).
  `merchant-me` re-reads Pey (GET) at most every 30 s, and the scheduler polls
  every minute. Pey's webhook is sent **only** for the move to ACTIVE, so
  PENDING → PROCESSING → ERROR is seen by polling only.
- `recovery`. This is the **authoritative** answer; the app must not infer it from the status:

| state | `bankAccount.status` | `canResubmit` | `sameClabeAllowed` | `canCorrect` | `autoResolution` | `manualReconciliation` | `reason` |
|---|---|---|---|---|---|---|---|
| `needs_profile` | — | false | false | false | none | false | `no_profile` |
| `needs_bank_account` | — | **true** | **true** | false | none | false | `no_account` |
| `pending` / `processing` | PENDING / PROCESSING | false | false | false | `polling` | false | `in_review` |
| `error` | `REJECTED` | **true** (different CLABE only) | **false** | **true** | none | false | `provider_rejected` |
| `error` | `ERROR` | **true** (different CLABE only) | **false** | **true** | none | **true** (for this CLABE) | `provider_error` |
| `submission_unknown` | SUBMISSION_UNKNOWN | **false** | false | **false** | `none`, or `activation_webhook_only` when `capabilities.webhooks` | **true** | `unknown_outcome` |
| `active` | ACTIVE | false | false | false | none | false | `active` |

Evidence and limits. Pey primary sources, re-read 2026-11-21: OpenAPI `2026-10-20`, and the pages
Register Bank Account, Bank Account (type) and Bank Account Updated.
- **What Pey states:** `POST /bank-account` → 200 `{id, codiStatus}` (created `PENDING`), 400, 500, 503.
  The codiStatus values are PENDING "Received, not yet sent to Banxico", PROCESSING, ACTIVE, and ERROR
  "Registration failed. See `errorMessage`". The webhook is sent "only … for the transition to ACTIVE".
  There is no list, update, delete, lookup-by-CLABE or idempotency header.
- **What Pey does not state:** that ERROR is terminal; how a second POST of the same CLABE behaves (new
  record, rejection or reuse); that a 4xx/5xx had no side effect.
- **REJECTED** (`sameClabeAllowed: false`): Pey answered one of the 400 types documented for this
  endpoint. That is a known refusal, so a **different** CLABE is safe. Pey does not document that a
  400 created nothing, so the refused CLABE is never re-posted by CoBo. Any other 4xx (undocumented
  for `POST /bank-account`) is treated as an unknown outcome, not a rejection.
- **Nothing sent:** only when the adapter refuses the input locally before any network call
  (`invalid_input`, no HTTP status). No row is stored, the response is `400 VALIDATION_FAILED`, and the
  same CLABE may be retried. The server's own field validation (holder, CLABE check digit, entity)
  also runs before anything is sent.
- **ERROR** (`sameClabeAllowed: false`): Pey holds a record for this CLABE. Re-POSTing that CLABE
  could create a second record, and if ERROR can later change (undocumented), a duplicate
  registration. So the same CLABE is refused server-side (`409 clabe_already_registered`) and
  fixing it is manual. A different CLABE is a new, independent registration.
- **submission_unknown**: no proof is available to CoBo that the POST failed, and the server
  accepts no new registration. The only automatic resolution is webhook adoption (needs
  `capabilities.webhooks`, false on CoBo-App today). A lost POST that ends PENDING, PROCESSING or
  ERROR at Pey is invisible to CoBo. **No support channel is configured** (open dependency): copy for
  `manualReconciliation: true` must not promise resolution or name a contact.
- `canCorrect` (05c) = prefill holder and entity, **empty** CLABE, then a new POST with a new
  `idempotencyKey`. When `sameClabeAllowed` is false, the app should explain that a different
  account is needed. The server refuses the same CLABE either way.

**Adoption** (`jobs.adoptUnknownRegistration`). A Pey id CoBo never recorded is attached only when
**all** of these hold. Otherwise the event is stored `ignored` with the reason, and nothing is ever re-posted.
1. The Standard-Webhooks signature is valid (forged → 401, not stored). A replayed webhook-id is a
   deduplicated no-op. `ownerType` is `API_KEY`.
2. The id is not already on any CoBo row.
3. Exactly **one** current `SUBMITTING` or `SUBMISSION_UNKNOWN` row in the same mode has the event's full CLABE, and the
   event's holder name and entity equal that row's.
4. `GET /bank-account/{id}` under CoBo's API key (Pey answers 404 for other keys) returns the same id,
   `ACTIVE`, the same CLABE suffix, entity, holder name and alias (the business name snapshotted on
   the attempt), with `dateCreated` within [attempt − 10 min, attempt + 1 h].
Adoption may complete before the registration POST returns. Late POST results/errors and scheduler
updates cannot downgrade ACTIVE or replace its provider id. Transient GET failures and concurrent
state changes return 5xx and remain retryable under the same webhook id.
The full CLABE from the webhook is not persisted (`webhook_events` keeps `clabeLast4`).

`capabilities` is the server's statement of what is real on *this* backend.
The app must read it after every sign-in and not hard-code it:

| Field | Meaning | CoBo-App today |
|---|---|---|
| `paymentMode` | `"demo"` (persistent demo provider: DEMO ids, `DEMO-NOT-PAYABLE` QRs, **never money**), `"live"` (real Pey), `"unconfigured"` (charging fails closed) | `"demo"` |
| `providerEnvironment` | Prepared, additive, **not deployed**: `"demo"`, `"sandbox"` (Pey test environment, **never money**), `"production"` (real Pey), `"unconfigured"`. See "Provider environment" below | **absent** (v0.5 backend) |
| `demoControls` | `demo-controls` is callable (§9) | `true` |
| `phoneOtp` | phone/SMS sign-in exists | `false` (always) |
| `emailPasswordAuth` | §2 sign-in | `true` |
| `emailDelivery` | Volcano Auth can deliver transactional email | `true` (verified SMTP) |
| `emailVerification` | confirmation/resend delivery verified (§2.5) | `true` |
| `passwordReset` / `emailChange` | complete destination flow independently verified (§2.5) | `false` |
| `accountDeletion` | in-app account deletion exists (§2.6) | `false` |
| `webhooks` | Pey webhook secret configured | `false` |
| `pushDelivery` | APNs sender configured | `false` |
| `cancelCharge` | Pey can revoke a QR | `false` (always) |

**iOS fail-closed defaults.** Decode `capabilities` leniently: any missing
or unknown boolean is `false`. A missing or unrecognized `paymentMode` is
**unknown** and is handled exactly like `"unconfigured"`: do not start a
charge, do not offer `demo-controls`/simulation, and show "Cobros no
disponibles". Never infer `"demo"` (or `"live"`) from its absence. Older
backends (v0.3) return only `phoneOtp/webhooks/pushDelivery/cancelCharge`,
so with these defaults no charging, SMS, email or deletion feature is shown.
Copy must never promise an SMS code, a verification/reset email, a push or a
cancellation unless the matching flag is `true`. Independently of
`paymentMode`, every record the server flags `demo: true` (`sale.demo`,
`bankAccount.demo`) keeps its visible "Demo" label.

**A real HTTPS backend is not real payments.** The transport (the app's
`live` service talking to `api.volcano.dev`) says nothing about money: only
`paymentMode == "live"` does. With `"demo"` charging and simulation are
allowed but never money; the "Demo" label follows each record's own `demo`
flag. The server enforces the same fail-closed rule: `sales-create` refuses
when no provider is configured, and `demo-controls` answers `501` unless
`demoControls` is `true`.

### Provider environment (`capabilities.providerEnvironment`) — PREPARED, NOT DEPLOYED

The field is additive. It is not in the response example above because the
deployed v0.5 backend on CoBo-App does **not** return it. A client must treat
an **absent** field as unknown: an absent or unrecognized value is never read
as `"production"`, `"sandbox"` or `"demo"`.

Server rule (`deps.js` `peyEnvironment`, `merchant.js` `providerEnvironment`):

| Server config | `paymentMode` | `providerEnvironment` |
|---|---|---|
| `PEY_MODE=demo` (any `PEY_ENVIRONMENT`, which is ignored) | `"demo"` | `"demo"` |
| `PEY_MODE=live`, `PEY_ENVIRONMENT` unset, `""` or `production`, `PEY_BASE_URL=https://api.pey.mx` exactly, key present | `"live"` | `"production"` |
| `PEY_MODE=live`, `PEY_ENVIRONMENT=sandbox`, `PEY_BASE_URL=https://api.dev.pey.mx` exactly, key present | **`"live"`** | `"sandbox"` |
| any other combination (wrong or unknown value, URL mismatch, missing key, unset mode) | `"unconfigured"` | `"unconfigured"` |

- **Sandbox still reports `paymentMode: "live"`.** The server runs the same live code path, grants and guards, and it requires `expectedPaymentMode: "live"` on writes (see "Payment write intent" below). `paymentMode` alone therefore cannot tell a client whether money is real. Only `"production"` is the real-money provider.
- In a live pilot, `merchant-me` downgrades `paymentMode` to `"unconfigured"` for a user without a pilot row (see "Payment write intent" below). `providerEnvironment` still names the server's provider, so a client gates charging on `paymentMode`, not on `providerEnvironment`.
- **Client rules.**
  - Show a persistent, unmistakable sandbox / no-real-money label whenever the value is `"sandbox"`.
  - Treat a project as real money only when `paymentMode == "live"` **and** `providerEnvironment == "production"`.
  - A production-intent build must refuse to submit a bank account or create a sale when the value is absent, `"sandbox"` or unrecognized. A sandbox-intent build must refuse anything but `"sandbox"`. A demo build accepts `"demo"` or an absent field, for compatibility with the deployed v0.5 backend.
- **iOS status: implemented locally, not deployed, distributed or live-tested.** The current working tree (uncommitted iOS changes) does the following:
  - `Capabilities` (`Models.swift`) decodes `providerEnvironment` as optional. Absent stays `nil`. A non-string value becomes an unrecognized marker, so it can never pass as absent. `isRealMoney` is `paymentMode == "live" && providerEnvironment == "production"`.
  - `PaymentIntent` (`CoBoService.swift`) comes from `COBO_BACKEND_ENV`: `demo`, `sandbox`, or `live`/`production` (production). Anything else means no intent, and writes are disabled. `accepts(_:)` applies the three rules above.
  - `LiveService.verifiedPaymentMode()` re-reads `merchant-me` right before every bank-account submit and sale create. It refuses with "El entorno de pagos del servidor no coincide con esta versión. No se envió nada." unless both `paymentMode` and `providerEnvironment` match the build's intent. Writes still send `expectedPaymentMode: "live"` for sandbox and for production.
  - When the server reports `"sandbox"`, a "SANDBOX" header tag (spoken label "Sandbox de pagos: sin dinero real") and a persistent full-width "Sandbox · sin dinero real" strip appear on signed-in surfaces. Both are shown whatever the build's intent, and a mismatch also blocks writes.
  - Demo builds and the shared demo backend are unchanged.
  - Native tests reported by the iOS worker: 171 pass and 3 are opt-in skips. They include a 3×9 intent × capabilities matrix and a mutation regression.
- **Not yet ready for a sandbox release.** No sandbox backend project exists and Pey has not confirmed CoBo's sandbox access. No sandbox release configuration (`COBO_BACKEND_ENV = sandbox` pointing at a sandbox project) is in this tree; it is prepared separately. No build carrying these iOS changes has been distributed or exercised against a real sandbox or production backend.
- **Deployment prerequisites.** Sandbox and production rows are both `demo: false` / `is_demo=false`, so the schema cannot tell them apart. Each environment runs in its **own** Volcano project, database, auth users, Pey key, webhook URL and webhook secret. A project's environment is fixed for its lifetime: never repoint it between environments, never promote or relabel sandbox records, and never reset a ledger to reuse a project. In a sandbox project, every function scoped with `PEY_BASE_URL` must also be scoped with `PEY_ENVIRONMENT`. One without it falls back to production, sees a URL mismatch and stays unconfigured. The shared CoBo-App manifest stays demo-only. Steps: [live-payment-milestone.md](../docs/backend/live-payment-milestone.md#sandbox-rehearsal-addendum-prepared-not-enabled).

`emailDelivery` is a server constant (`volcano/functions/_shared/backend/deps.js`,
`DEFAULT_CONFIG.emailDelivery`), flipped only after SMTP is configured and a
test email succeeded; the platform endpoints cannot be used to detect it
because they answer 200 either way.

### `merchant-profile-upsert` — IMPLEMENTED

```json
{ "fullName": "Ana López", "businessName": "Tacos Ana" }
```

Validation: `fullName` 2–120 chars (required; never invented, see §0);
`businessName` 2–60 chars (it becomes the Pey alias).
`phoneE164` (v0.5) is **optional**:

| Request | Effect |
|---|---|
| key absent | unchanged: kept on update, `null` on create (**new clients: omit it**) |
| `null` or `""` | cleared (`phoneVerified` stays false) |
| string | must match `^\+52[0-9]{10}$`, else `400 VALIDATION_FAILED` `fields.phoneE164` |

TestFlight 0.1.0(2), which always sends a valid phone, behaves exactly as before.
`email` is **optional** for an email/password session and ignored as a
source: the server stores the account email. If sent, it must equal the
account email case-insensitively, else `400 VALIDATION_FAILED`
`fields.email: "must match the signed-in account email"`. (Only a session
without a real account email — anonymous, disabled on CoBo-App — must send
`email`.) Creates or updates the caller's single merchant row. Returns the
same shape as `merchant-me`. Changing `businessName` after a bank account
was submitted does **not** change the Pey alias already registered (alias is
snapshotted on the bank account).

### 3.2 `merchant-settings-update` — IMPLEMENTED (v0.6), NOT DEPLOYED

```json
{ "tipsEnabled": true }
```
→ same shape as `merchant-me`. `tipsEnabled` is required and boolean.
Requires a profile (`409 PROFILE_REQUIRED`). `merchant-profile-upsert` never
changes settings. `merchant-me` returns:

```json
"merchant": { …, "settings": { "tipsEnabled": false, "tipPercents": [10, 15, 20] } }
```

Tips are off by default and are not tied to any business type. Turning them
off later never changes sales already created, and retries of those sales
still return the original sale.

### Payment write intent and the live pilot

The prepared backend checks `expectedPaymentMode` on both `bank-account-submit` and `sales-create`, including idempotent replays. A demo deployment accepts `"demo"` or omission for legacy builds. A live deployment requires `"live"`. An explicit mismatch, null, or missing intent on live returns HTTP 409 `PAYMENTS_DISABLED` with `details.activationState = "payment_mode_mismatch"`. An unavailable provider returns HTTP 503 `PROVIDER_UNAVAILABLE`. Derive intent from the build's authorized environment and confirm the server mode at the time of the action.

In a live pilot, `merchant-me` reports `paymentMode: "unconfigured"` for a merchant without a server-side pilot row. An enrolled merchant retains live mode for ledger recovery when writes are frozen. New writes require the grant's authenticated user and receiving CLABE. Charging also requires its charge switch, exact approved centavos, and an unused grant. A missing or nonmatching grant returns HTTP 409 `PAYMENTS_DISABLED` with `live_pilot_restricted`. A different sale key against a consumed grant returns `live_pilot_consumed`. Same-key, same-payload recovery returns the existing sale even after writes are frozen. Cross-mode reuse of a previously accepted key with the correct new mode returns `409 IDEMPOTENCY_CONFLICT`.

A merchant has a separate current receiving account per provider mode. Sales reads and totals use the serving provider's mode. With no configured ledger mode, the sale list is empty. A correctly scoped history-only function can list its mode without Pey credentials. Individual sale lookups return 404 for other modes. Keep the shared demo group on its existing backend. The pilot uses an isolated deployment. [Pilot preparation and cutover](../docs/backend/live-payment-milestone.md)

### `bank-account-submit` — IMPLEMENTED

```json
{
  "holderName": "Ana López",
  "clabe": "002010077777777771",
  "entity": "PERSON",
  "ownershipConfirmed": true,
  "idempotencyKey": "uuid-v4 generated once per review screen",
  "acknowledgeUnknownPrevious": false
}
```

- `holderName` 2–255 (legal name, or *razón social* when `BUSINESS`).
- `clabe` exactly 18 digits with a valid control digit (validated
  server-side before calling Pey). Pey additionally checks the bank is
  CoDi-enabled → `502 PROVIDER_REJECTED` with `details.providerCode: "INVALID_CLABE"`.
- `entity` `PERSON | BUSINESS`.
- `ownershipConfirmed` must be `true`.
- Alias sent to Pey = merchant `businessName` (server side; not a client field).
- Allowed only when there is no current bank account, or the current one is
  `REJECTED`/`ERROR` (`activation.recovery.canResubmit`). Otherwise `409 BANK_ACCOUNT_LOCKED` with
  `details.reason`:
  - `pending` / `processing` / `active`
  - `submission_unknown`: always. `acknowledgeUnknownPrevious` is ignored since v0.5.
  - `clabe_already_registered`: this merchant already sent this CLABE to Pey (any status,
    e.g. the current `ERROR` or `REJECTED`).
  - `clabe_unavailable`: another merchant's live registration holds this CLABE.
- Idempotent per `idempotencyKey`: replaying returns the same result and
  never re-posts to Pey.

Returns the `merchant-me` shape. Pey outcome mapping:

| Pey result | `bankAccount.status` | activation.state |
|---|---|---|
| 200 `codiStatus` | that status | pending/processing/active/error |
| 400 with a documented type (`INVALID_REQUEST`, `INCOMPLETE_PARAMETERS`, `INVALID_PARAMETER`, `INVALID_CLABE`) | `REJECTED` | `error` (+ 502 `PROVIDER_REJECTED`); same CLABE reserved |
| adapter refused the input before any network call | not stored | `400 VALIDATION_FAILED`; same CLABE may be retried |
| everything else: timeout, network, 5xx, 503, 429, malformed 2xx, 401/403/404/409/422, 400 with an undocumented or missing type | `SUBMISSION_UNKNOWN` | `submission_unknown` (manual reconciliation) |

Bank account **changes** after `PENDING`/`PROCESSING`/`ACTIVE` are not
supported by Pey's public API; they are assisted recovery (support), never a
silent replace.

---

## 4. Catalog

Products are available in every activation state (including pending).

### Product object

```json
{
  "id": "uuid", "name": "Taco al pastor", "priceCents": 2500,
  "icon": "taco", "photoPath": null,
  "trackStock": true, "stockQuantity": 40,
  "quickAccess": true, "sortOrder": 0, "categoryId": null,
  "archived": false, "createdAt": "…", "updatedAt": "…"
}
```

- `icon`: string key matching `^[a-z0-9_-]{1,40}$`, stored verbatim (no
  server enum; iOS renders unknown keys as `bag`); default `"bag"`.
- `photoPath`: object path of the product's verified photo in the private
  Volcano Storage bucket `product-photos`
  (`{userId}/products/{productId}/{uploadId}.{jpg|png|heic}`), or `null`.
  Set it only through the photo flow in §4.1. Download it with the user's
  own token (`GET {api}/storage/product-photos/{photoPath}`).
- `stockQuantity`: integer or `null`; required when `trackStock` is true.
  May go **negative** when payments are confirmed for more units than were
  in stock (a confirmed payment is never rejected because of stock).

### `products-list` — IMPLEMENTED
`{ "includeArchived": false }` → `{ "products": [Product] }` ordered by
`quickAccess desc, sortOrder asc, name asc, id asc`. The additive v0.7 paging
contract below is implemented in source, **not deployed**; default 500 is
preserved for old clients, and a response page is never the whole catalog.

### `products-upsert` — IMPLEMENTED
`{ "id": null | "uuid", "name", "priceCents", "icon", "trackStock", "stockQuantity", "quickAccess", "sortOrder" }`
→ `{ "product": Product }`. `id: null` creates. `name` 1–80; `priceCents`
1–9 999 999; `stockQuantity` −999 999…999 999. Setting `stockQuantity` is an
absolute override (inventory count), not a delta.

v0.7 adds optional `categoryId` (UUID or null): omission preserves an existing
assignment; explicit null clears it; new products default null. A non-null ID
must be an active category owned by the caller. Category is independent of
`quickAccess`. This addition is implemented in source, not deployed.

> v0.3 change: `photoPath` is **read-only** here. Omitted or `null` keeps the
> current photo (it no longer clears it); a non-null value must equal the
> product's current `photoPath` or the call fails with `400
> VALIDATION_FAILED`, `fields.photoPath: "use product-photo-attach"`. Use
> §4.1 to set or remove a photo.

### `products-archive` — IMPLEMENTED
`{ "id": "uuid", "archived": true }` → `{ "product": Product }`. Products
are never hard-deleted (sales snapshot them anyway).

**v0.8 hidden products (source, not deployed; migration 144).** Product DTO adds
`hidden` (boolean). `products-upsert` accepts optional `hidden`; omission keeps the
current value. `products-list` accepts optional `hidden` (true/false; omitted = both).
Caja browse requests `hidden:false`; Inventario lists all and restores with
`hidden:false`. Hidden ≠ archived: a hidden product keeps its inventory, category and
favorite flag, and a cart that already holds it may still be charged. "Eliminar" in
Inventario is `products-archive` (soft delete, history preserved).

### `products-import` — IMPLEMENTED IN SOURCE, NOT DEPLOYED (v0.8)

Bulk CSV catalog import with stateless preview (`dry_run`) and atomic, idempotent execution (`apply`). Available in every `activation.state` (including `needs_profile`).

Request:
```json
{
  "mode": "dry_run" | "apply",
  "idempotencyKey": "uuid-v4",
  "items": [
    {
      "id": "uuid (optional)",
      "name": "Taco al pastor",
      "priceCents": 2500,
      "icon": "taco (optional, default 'bag')",
      "trackStock": true,
      "stockQuantity": 40,
      "quickAccess": true,
      "sortOrder": 0,
      "categoryId": "uuid | null (optional)"
    }
  ]
}
```

- `items` must contain 1–200 objects. Top-level validation errors (`mode`, `idempotencyKey`, `items` length/type) fail immediately with `400 VALIDATION_FAILED`.
- Row validation matches `products-upsert` (`name` 1–80 collapsed chars, integer `priceCents` `1..9999999`, `icon` matching `^[a-z0-9_-]{1,40}$`, `trackStock` boolean default `false`, integer `stockQuantity` `-999999..999999` required when `trackStock` is `true` and stored as `null` when `false`, `quickAccess` boolean default `false`, `sortOrder` integer `-100000..100000` default `0`, optional `categoryId` active owned UUID or `null`).
- **Photo guardrail:** `photoPath` / `photo_path` is **forbidden** (any non-null value fails that row with `400 VALIDATION_FAILED` / row error; use `product-photo-attach`). Existing `photo_path` on updated products is preserved untouched.
- **Matching & deduplication (tenant-isolated to `auth.userId`, active `archived: false` products only):**
  - If `id` is present, it must belong to an active product owned by the caller (otherwise row error).
  - If `id` is omitted/`null`, `name` is matched against active owned products using normalized comparison (NFKD diacritic-stripped, trimmed, whitespace-collapsed, lowercased). `0` matches → create; `1` match → update; `> 1` matches → row error requiring explicit `id`.
  - Duplicate `id`, duplicate normalized `name`, or multiple rows resolving to the same target product within the same `items` batch produce row errors.
- **`mode: "dry_run"`** (stateless, zero DB writes, safe to reuse the same `idempotencyKey` later for `apply`):
  → `{ "toCreate": 2, "toUpdate": 1, "errors": [ { "row": 0, "field": "priceCents", "message": "…" } ] }` (`row` is 0-based index into `items`; `products` is omitted).
- **`mode: "apply"`**:
  - If `errors.length > 0`, fails closed with `400 VALIDATION_FAILED` (`details: { fields, errors }`) and **zero partial writes**.
  - Otherwise executes all creates and updates in a single atomic database transaction (`product_imports` + trigger).
  - Returns `{ "toCreate": 2, "toUpdate": 1, "errors": [], "products": [Product] }` in input order.
  - Idempotent per `(auth.userId, idempotencyKey)`: replaying `apply` with the same key and identical `items` returns the original result without duplicating products; reusing the key with different `items` returns `409 IDEMPOTENCY_CONFLICT`.

### 4.0.1 Categories and catalog paging — IMPLEMENTED IN SOURCE, NOT DEPLOYED (v0.7)

One optional merchant-owned category per product. Categories share the product
icon key system (same regex and unknown-key `bag` rendering fallback). Categories
are catalog navigation, not sale lines, favorites or reporting allocation rules.

Category DTO: `{id, name, icon, archived, productCount, sortOrder, createdAt, updatedAt}` (`sortOrder` since v0.8).
`productCount` is an exact count of active products at read time, including items
beyond the loaded catalog page; it is not computed from the client's cache.

| Function | Request | Response |
| --- | --- | --- |
| `categories-list` | `{query?,includeArchived?:false,limit?:100,offset?:0}` | `{categories:[Category],uncategorizedCount,categoryPagingVersion:1,hasMore,nextOffset}` |
| `categories-upsert` | `{id?:UUID,name,icon?}` | `{category:Category}`; absent/null id creates, id edits an active owned category |
| `categories-reorder` | `{ids:[UUID]}` (v0.8) | `{categories:[Category], …list meta}`; `ids` is the caller's FULL active list in the new order |
| `categories-archive` | `{id:UUID,archived?:true}` | `{category:Category}`; false restores |
| `products-list` | `{includeArchived?:false,query?,limit?:500,offset?:0,categoryId?,uncategorized?:false,quickAccess?,ids?}` | `{products:[Product],categoryPagingVersion:1,hasMore,nextOffset}` |

Names collapse whitespace and must contain 1–80 characters. Active names are
case-insensitive unique per owner, accent-sensitive. New icon defaults `bag`;
omitted/null icon on edit preserves its current value. Blank/duplicate/invalid
names and invalid icons return `400 VALIDATION_FAILED`. Foreign/missing mutation
IDs return `404 NOT_FOUND`. Category assignment rejects foreign/archived/missing
IDs with a generic `400` categoryId field error. Archive returns `409
CATEGORY_IN_USE` while any active product is assigned; archived products may
retain it, but restore is refused until category is restored or assignment
explicitly cleared. No bulk detach, merge or hard-delete endpoint.

**v0.8 category order.** The merchant's order is Inventario's order and Caja's chip order
(built-in shortcuts stay first). Existing categories start tied at `sortOrder` 0 (name order);
new ones are appended. `categories-reorder` validates the list against the caller's active
categories before writing: repeated/invalid ids → `400 VALIDATION_FAILED`; missing, foreign,
archived or extra ids → `409 CATEGORY_ORDER_STALE` (refresh and retry). The write is one
statement over all of the caller's active rows, so it never applies partially. Clients treat a
list response without `sortOrder` as an older server and disable reordering.

Both lists accept limit 1–500 and offset 0–10,000,000. Categories order by
sortOrder, then name, then id (v0.8; before it, name then id); products preserve quickAccess/sortOrder/name order with id tie-breaker.
`query` is a case-insensitive, accent-sensitive literal name substring, max 80
characters; SQL LIKE metacharacters are escaped. A category UUID scopes product
search to an active owned category. Omitted/null categoryId means all categories;
`uncategorized:true` means categoryId IS NULL and cannot combine with a UUID.
`quickAccess` is an independent optional boolean. `ids` (1–50 UUIDs) hydrates
specific owned products; it combines with other filters, so omit category/query
filters when hydrating a cart. includeArchived allows explicit availability checks.

`hasMore` uses one lookahead row; `nextOffset` is null only at the end of that
filtered traversal. Counts and pages are live reads, not an export snapshot.
Concurrent catalog edits can move offset boundaries: merge/deduplicate by ID and
restart a traversal after mutations. A missing product on a page is NOT evidence
of deletion. Keep cart product snapshots/cache independent of visible results;
never prune cart IDs or compute totals only from a loaded page. Server checkout
revalidates owned active products/prices. Offline cache search must be labeled as
partial. Older servers lack `categoryPagingVersion`; disable category/paging UI
instead of pretending a missing endpoint or the first 500 items is complete.

Category counts come from a security-invoker database aggregate view over active
products, scoped by user. `uncategorizedCount` covers all active uncategorized
products for that user, independent of the category-list query/page.

Sale item DTOs add `categorySnapshotVersion`, `categoryId`, `categoryName` and
`categoryIcon` (all nullable). Version 1 + null ID is known uncategorized; null
version means historical classification unknown. An INSERT trigger captures
owned product/category identity, name and icon for old and new backend writers;
no existing sale is backfilled from current product assignments. Rows remain
immutable after rename/archive/reassignment. All lines of a new checkout are
inserted in one atomic batch before requesting a QR. Quick sales have no lines.

Category reports sum matching `lineTotalCents`, never the whole
matching sale or its tips. Bebidas 10000 + Comida 20000 + tip 4500 means category
subtotals 10000/20000, sale subtotal 30000 and total 34500. Tips stay sale-level;
category sale counts overlap and are not additive. Category reporting extends
`sales-report` as specified in §5.2 below; item analytics are deferred.

### 4.1 Product photos — IMPLEMENTED, deployed to CoBo-App (demo), verified 2026-11-21

Bucket `product-photos` exists in CoBo-App (private; 5 MiB =
5 242 880 bytes; `image/jpeg`, `image/png`, `image/heic`; four owner-prefix
policies `(storage.foldername(name))[1] = auth.uid()::text`: a user can
read/insert/update/delete only objects whose first path segment is their own
user id). No object is ever made public and the app
never holds a service key. The bytes go from the app straight to Volcano
Storage with the merchant's **own access token**; the backend chooses the path
and verifies the upload before referencing it.

```
1. product-photo-prepare  → { upload: { path, url, … } }        (CoBo function)
2. POST upload.url  multipart/form-data, field "file"            (Volcano Storage, user token)
3. product-photo-attach   { productId, path } → { product }      (CoBo function, verifies)
   product-photo-remove   { productId }        → { product }      (CoBo function)
```

Client-side, before step 1: re-encode to JPEG (recommended; HEIC is accepted
but is not rendered everywhere) and keep it ≤ 5 MiB (e.g. long edge 1600 px,
quality 0.8). Show a retry on any step's failure; each step is safe to retry.

#### `product-photo-prepare`
`{ "productId": "uuid", "contentType": "image/jpeg" | "image/png" | "image/heic", "sizeBytes": 1…5242880 }`

```json
{ "upload": {
    "bucket": "product-photos",
    "path": "{userId}/products/{productId}/{uploadId}.jpg",
    "url": "https://api.volcano.dev/storage/product-photos/{userId}/products/{productId}/{uploadId}.jpg",
    "method": "POST", "formField": "file", "contentType": "image/jpeg",
    "maxBytes": 5242880, "auth": "user_access_token" } }
```

Stateless and side-effect free: every call returns a fresh `uploadId`, so an
upload never overwrites an existing object. `contentType` must match exactly
(lower-case). Errors: `400 VALIDATION_FAILED` (`contentType`, `sizeBytes`,
`productId`), `404 NOT_FOUND` (not the caller's product),
`409 PRODUCT_UNAVAILABLE` (archived).

#### Upload (Volcano Storage, not a CoBo function)

```
POST {upload.url}
Authorization: Bearer {access_token}          # the merchant's Volcano user token
Content-Type: multipart/form-data; boundary=…
  part name="file"; filename="{uploadId}.jpg"; Content-Type: {upload.contentType}
```

`201` → `StorageObject { name, size, mime_type, is_public: false, owner_id, … }`.
Volcano errors (not CoBo envelopes): `400` MIME not allowed or over the bucket
limit, `401` expired token (refresh once, retry the same path), `403` path not
under the caller's id, `413` plan limit, `429` bandwidth cap. Use the URL
exactly as returned (each path segment is percent-encoded already).

#### `product-photo-attach`
`{ "productId": "uuid", "path": "<upload.path>" }` → `{ "product": Product }`
with `photoPath = path`.

The server checks, in order: the path has exactly the shape above **for the
caller's id and this product** (otherwise `400`, before any storage lookup);
the product is the caller's (`404`) and not archived (`409
PRODUCT_UNAVAILABLE`); the object exists (`404 NOT_FOUND`,
`details.resource: "photo"` — upload first); and, with the service key, that
the stored object was uploaded by the caller, is private, is ≤ 5 MiB, has the
stored MIME type matching the extension, and that its first bytes really are a
JPEG/PNG/HEIC image. A failed verification answers `400 VALIDATION_FAILED`
with `fields.path` naming the reason, and the object is deleted. Storage
unreachable → `503 STORAGE_UNAVAILABLE` (`retryable: true`, nothing changed).
Attaching the same path again is a no-op `200`. Attaching a new path replaces
the photo and deletes the previous object (best effort).

#### `product-photo-remove`
`{ "productId": "uuid" }` → `{ "product": Product }` with `photoPath: null`;
deletes the object (best effort). Idempotent; allowed on archived products.

#### Displaying photos
`GET {api}/storage/product-photos/{photoPath}` with
`Authorization: Bearer {access_token}` (owner-read policy) → image bytes.
There is no unauthenticated or signed URL, so a plain `AsyncImage(url:)` will
not work; fetch with `URLSession` (refresh once on 401) and cache by `photoPath` (paths are immutable, a new photo
gets a new path). There are no public URLs. Uploads that were never attached
(abandoned between steps 2 and 3) stay in the merchant's own prefix; there is
no automatic cleanup yet.

---

## 5. Sales and charges (cobros)

A **sale** is what the merchant charges; it owns exactly one QR **charge**.
"Cobro rápido" = sale of `kind: "quick"` (amount + optional concept).
Cart checkout = `kind: "itemized"`.

### Sale object

```json
{
  "id": "uuid", "kind": "itemized",
  "status": "awaiting_payment",
  "totalCents": 7500, "subtotalCents": 7500, "tipCents": 0, "tip": { "mode": "none", "basisPoints": null },
  "concept": "Tacos Ana",
  "items": [
    { "productId": "uuid", "name": "Taco al pastor", "icon": "taco",
      "unitPriceCents": 2500, "quantity": 3, "lineTotalCents": 7500 }
  ],
  "charge": {
    "qrString": "…CoDi payload…", "expiresAt": "…",
    "status": "active",
    "failureReason": null
  },
  "paidAt": null,
  "number": 25,
  "demo": false,
  "paymentIssues": [],
  "createdAt": "…", "updatedAt": "…"
}
```

- `items` is `[]` for quick sales. Item name/icon/price are **snapshots** at
  sale creation; later product edits never change a sale.
- `charge.qrString` is the CoDi payload to render as a QR on-device. It is
  `null` unless `status` is `awaiting_payment` (and also kept for `expired`
  for audit display only — do not show an expired QR as payable).
- `number`: per-merchant sequential integer from 1 ("Venta #025"), assigned
  atomically at creation; failed/unknown attempts consume numbers too.
- `demo`: `true` only when the backend runs with the Pey demo client
  (`PEY_MODE=demo`); such sales are never real money and the QR string is
  `DEMO-NOT-PAYABLE:…`.
- Pey QR id and transaction ids are internal; the app never sees or sends
  them. (QR id ≠ transaction id.)

### Sale status

| status | meaning | app |
|---|---|---|
| `creating` | server is talking to Pey | spinner; poll `sales-get` |
| `awaiting_payment` | QR exists and is payable until `charge.expiresAt` | show QR; poll |
| `paid` | **server verified** a Pey transaction `PAID` for this QR with the exact amount | "Pago recibido", success haptic, "Nuevo cobro" |
| `expired` | QR passed `expiresAt` with no verified payment | "El cobro venció". **Can still become `paid`** if a late payment is reconciled |
| `creation_failed` | Pey returned a documented rejection or input failed before transmission | show the error and retain the pilot attempt for review |
| `creation_unknown` | QR request outcome unknown (timeout, 5xx, 429 after send). The app never received a QR string | Keep the original sale and request key for review. A fresh key cannot issue a replacement pilot QR. The server keeps scanning the merchant's Pey transactions for 24 h; any payment it cannot attribute is recorded for review (`payment_needs_review`), never silently dropped |

Transitions (server-enforced): `creating → awaiting_payment | creation_failed | creation_unknown`;
`awaiting_payment → paid | expired`; `expired → paid` (late payment).
`paid`, `creation_failed`, `creation_unknown` are terminal.

**There is no `cancelled` status.** Pey's public API has no QR revocation
endpoint, so the server cannot cancel a charge. Leaving or closing the QR
screen does not change the sale: it stays `awaiting_payment` and can still
be paid until it expires (and can be reconciled late). The app must not
label a dismissed QR as cancelled; copy such as "Dejar de mostrar" plus
"este QR seguirá siendo válido hasta HH:MM" is accurate.
`capabilities.cancelCharge` will flip to `true` only if Pey confirms a real
revocation mechanism.

`paymentIssues` (array of strings), surfaced for merchant attention:
`duplicate_payment` (the same QR was paid more than once; extra money is
not auto-refunded), `amount_mismatch` (a paid transaction whose base amount
differs from `totalCents`; the sale is **not** marked paid by it), and `recipient_mismatch` (a signed recipient conflict requiring operator review). Live fulfillment matches the same transaction on both the QR and expected bank listings, including `API_CODI_QR`, QR ID, PAID, CODI, MXN, explicit base centavos and total. A bank listing that lags the webhook keeps the sale pending.

### `sales-create` — IMPLEMENTED (Pey call via adapter)

Quick:
```json
{ "idempotencyKey": "uuid-v4", "kind": "quick", "amountCents": 15000, "concept": "Pedido 12" }
```
Itemized:
```json
{ "idempotencyKey": "uuid-v4", "kind": "itemized", "items": [ { "productId": "uuid", "quantity": 3 } ] }
```

- `idempotencyKey` required (UUID). Generate once when the user taps
  "Cobrar"; reuse it for every retry of that same tap (timeouts, 401
  refresh, app relaunch). Same key + same body → the same sale is returned
  and Pey is called at most once. Same key + different body → `409
  IDEMPOTENCY_CONFLICT`. Concurrent duplicate while still in `creating` →
  returns the sale in `creating` (poll).
- `amountCents` 1…9 999 999 (quick). `concept` optional ≤ 40 chars; default
  `businessName`.
- Itemized: 1–50 lines, `quantity` 1–999, products must be the caller's and
  not archived (`409 PRODUCT_UNAVAILABLE`). Prices are taken from the server
  catalog; the client never sends prices. Stock is **not** checked or
  reserved at creation.
- Requires `activation.state == active` → otherwise `409 PAYMENTS_DISABLED`.
- The QR always targets the merchant's own Pey `bankAccountId`, expires in
  600 s, and is single-amount (never payer-entered amount).

Response `{ "sale": Sale }` with status `awaiting_payment`,
`creation_failed` or `creation_unknown` (or `creating` for a concurrent
duplicate). Provider failures are reported through the sale status, not as
HTTP errors; `sale.charge.failureReason` is one of `provider_rejected`,
`provider_unavailable`, `unknown_outcome`, or `null`. Preserve the exact request and original key across retries and relaunch. A live pilot grant permits one sale, including a failed or uncertain issuance. An operator must reconcile that attempt with the merchant and Pey before considering any separately authorized replacement.

### `sales-get` — IMPLEMENTED
`{ "saleId": "uuid" }` → `{ "sale": Sale }`. While the sale is
`awaiting_payment` or recently `expired`, the server re-reads the QR's
transactions from Pey when the last check is older than 3 s (bounded,
read-only), so polling every 2–3 s is enough to see `paid` even without
webhooks. Stop polling at `paid`, `creation_failed`, `creation_unknown`, or
when the user leaves; show `expired` after `expiresAt`.

### `sales-list` — IMPLEMENTED
`{ "limit": 30, "before": null | "ISO createdAt cursor", "status": null | "paid" | "awaiting_payment" | "expired" }`
→ `{ "sales": [Sale], "nextCursor": "ISO" | null }`, newest first,
`limit` ≤ 50. "Ventas" should request `status: "paid"`; totals are the sum
of `totalCents` of paid sales.

### 5.1 Propinas (tips) — IMPLEMENTED (v0.6), NOT DEPLOYED

`sales-create` accepts an optional `tip` for both kinds:

| `tip` | Meaning |
|---|---|
| absent, `null`, `{ "mode": "none" }` | no tip; always allowed. The request hash equals a pre-v0.6 request, so retries are safe across app versions |
| `{ "mode": "percent", "basisPoints": 1500 }` | integer basis points (1500 = 15 %, 1250 = 12.5 %) applied to the **subtotal** (never to subtotal + tip). Presets 10/15/20 % are 1000/1500/2000 |
| `{ "mode": "amount", "amountCents": 2550 }` | a fixed tip in integer centavos |

- If `tipsEnabled` is false, any tip other than none → `409 TIPS_DISABLED`, and nothing is persisted.
- Validation (`400 VALIDATION_FAILED`, field in `details.fields`):
  - `basisPoints` and `amountCents` must be JSON integers ≥ 1. Decimals, strings, `null` (JSON
    cannot carry NaN or Infinity), zero and negative values are refused.
  - Keys that do not belong to the mode (for example `amountCents` with `percent`) are refused
    (`tip.<key>`), never reinterpreted. An unknown `mode` → `tip.mode`.
  - `amountCents` ≤ 9 999 999. `basisPoints` ≤ 2 147 483 647, a storage bound.
  - `total = subtotal + tip` must be ≤ 9 999 999 (the existing QR amount limit, `fields.tip`).
- **No other cap.** The server does not check tip ≤ subtotal or ≤ 100 %, by product decision.
  Pey documents no maximum amount for `POST /codi/qr` (`amount` minimum 0, no maximum).
- Math, integer only: `percentTip = floor((subtotal × basisPoints + 5000) / 10000)`, which rounds
  half up to the centavo. It is computed with bigint, so it cannot overflow. A percent tip can
  round to 0 (it is stored as mode percent with tip 0). The same rule is a database CHECK
  (`sales_tip_math_chk`).
- `subtotal` is `amountCents` (quick) or the sum of the server-priced lines (itemized).
- The QR is issued for `total`. The live pilot amount is compared with `total`.
- The snapshot (`tip_mode`, `tip_basis_points`, `tip_cents`, `subtotal_cents`, `total_cents`) is
  immutable after insert (trigger `sales_tip_snapshot`).
- The tip is never an item line and never touches stock.
- The idempotency hash includes `tip` when the mode is not none. Key order inside `tip` does not
  matter. The same key with any other tip → `409 IDEMPOTENCY_CONFLICT`.
- Sale fields: `subtotalCents`, `tipCents`, `tip: { mode, basisPoints }` (`basisPoints` is null
  unless the mode is percent), and `totalCents` (= QR amount = subtotal + tip).
- UX contract (Paper p-9-0):
  - Chips: 10 % / 15 % / 20 % / "Otra ⌄". The Otra menu holds "Sin propina" (the default
    selection, zero tip) and "Otra cantidad…", which opens the Monto/Porcentaje editor.
  - No positive tip is ever preselected.
  - Subtotal, propina and total are shown before the QR is requested.
  - A percent tip recomputes when the subtotal changes; an amount tip stays as entered.
  - Switching between Monto and Porcentaje clears the entry rather than converting it.

### 5.2 `sales-report` — IMPLEMENTED (v0.6), NOT DEPLOYED

```json
{
  "period": { "kind": "day", "date": "2026-11-20", "timeZone": "America/Mexico_City" },
  "status": null, "concept": null, "tip": null,
  "limit": 30, "cursor": null, "includeSummary": true
}
```

- `period` (required):
  - `{kind:"day", date, timeZone}`: local midnight to local midnight.
  - `{kind:"week", date, timeZone, weekStart?:"monday"|"sunday"}`: the week
    containing `date`. Defaults to Monday.
  - `{kind:"range", from, to, timeZone?}`: ISO instants, half-open `[from, to)`,
    `to > from`, span ≤ 93 days.

  `timeZone` must be an IANA zone; send the device's `TimeZone.current.identifier`.
  Boundaries follow that zone, including DST. Sales are bucketed by **creation time**
  (`createdAt`), not `paidAt`.
- `status`: list filter by group: `paid` (`paid`), `pending` (`creating`,
  `awaiting_payment`), `not_paid` (`expired`, `creation_failed`), `review`
  (`creation_unknown`). There is no `cancelled` status. The filter narrows `sales` only,
  never `summary`.
- `concept`: case-insensitive substring of `sale.concept`, ≤ 40 chars. `%`, `_` and `\` are
  stripped. It is **not** accent-insensitive, and it does not search item names (see limitations).
- `tip`: `with_tip` (`tipCents > 0`) or `without_tip`. This is the "Propina" reporting concept.
- Ordering is `number` descending (unique and monotonic per merchant).
  `nextCursor` is an opaque `"n<number>"`. Concurrent new sales never shift
  later pages. The ISO `before` cursor of `sales-list` is not accepted here.

Response:
```json
{
  "period": { "kind": "day", "from": "2026-11-20T06:00:00.000Z", "to": "2026-11-21T06:00:00.000Z", "timeZone": "America/Mexico_City", "date": "2026-11-20" },
  "sales": [Sale],
  "nextCursor": "n41" ,
  "summary": {
    "paid":    { "count": 2, "subtotalCents": 25000, "tipCents": 3000, "totalCents": 28000 },
    "pending": { "count": 1, "subtotalCents": 8000,  "tipCents": 1600, "totalCents": 9600 },
    "notPaid": { "count": 1, "subtotalCents": 3000,  "tipCents": 0,    "totalCents": 3000 },
    "review":  { "count": 0, "subtotalCents": 0,     "tipCents": 0,    "totalCents": 0 },
    "tips":    { "paidSalesWithTip": 1, "tipCents": 3000, "averageTipBasisPoints": 1500, "averageTipSampleCount": 1 },
    "lowStockCount": 2,
    "outOfStockCount": 1,
    "complete": true
  }
}
```

- `summary` aggregates **every persisted sale** that matches period, concept and tip, across all
  pages. It is computed server-side, not from the loaded page. Pass `includeSummary:false` on later
  pages. `complete:false` means more than 20 000 sales matched and the summary is a lower bound;
  show "totales parciales".
- `lowStockCount` and `outOfStockCount` (additive v0.8 server-side stock summary):
  - `lowStockCount`: exact live count of the caller's active (`archived: false`), stock-tracked (`trackStock: true`) products with `1 <= stockQuantity <= 2` (*Pocas piezas*, `LOW_STOCK_THRESHOLD = 2`).
  - `outOfStockCount`: exact live count of the caller's active (`archived: false`), stock-tracked (`trackStock: true`) products with `stockQuantity <= 0` (*Agotado*, including negative stock from confirmed sales).
  - Desktop Caja total inventory alerts = `lowStockCount + outOfStockCount`.
  - Scoped strictly to `auth.userId` (ignoring payload user ids); independent of `period`, `status`, `concept`, `tip`, `is_demo`, and the 20,000-row sales scan cap (`complete`).
  - Populated whenever `includeSummary: true` and `categoryKey == null`, including when payment ledger mode is `unconfigured` (with sales buckets zeroed). When `includeSummary: false` or `categoryKey != null`, `summary` (and thus these counts) is `null`.
  - `sales-list` remains unchanged (`{ limit, before, status } -> { sales, nextCursor }`).
- Only `summary.paid` is money the server verified as received. `tips.tipCents` counts paid sales
  only. Pending and expired amounts must never be labelled as received.
- Ownership: only the caller's sales in the backend's ledger mode (demo vs live). Payload user ids
  are ignored.

Additive D06 statistics (**source implemented, not deployed**):
`tips.averageTipBasisPoints` is the arithmetic mean of `10000 * tipCents /
subtotalCents` over paid positive-tip sales, including fixed-amount tips and
custom percentages. Round half-up to an integer basis point once after averaging;
do not round each sale or compute a revenue-weighted ratio. `averageTipSampleCount`
counts eligible paid positive-tip rows with positive subtotal. Average is null
for zero samples, an invalid nonpositive subtotal on any paid tipped row, or
`complete:false`; clients display it only when complete and sampleCount equals
paidSalesWithTip > 0. Legacy responses omit these fields and show unavailable.
Example: 10000 subtotal/2500 fixed tip (25%) and 20000 subtotal/3000 tip (15%)
produce 2000 basis points (20%), sampleCount 2; they do not produce 18.33%.
For D06 “Con propina” and average across all paid sales in a period/search cohort,
request a separate summary with `tip`, `status`, `cursor` cleared and `limit:1`.
Use paidSalesWithTip / paid.count; preserve current summary filters everywhere
else. Null/no samples is unavailable rather than a fabricated zero-percent mean.

#### Category reporting extension — IMPLEMENTED IN SOURCE, NOT DEPLOYED

`sales-report` accepts `categoryKey` (UUID, `uncategorized`, `historical_unknown`,
`quick`, or omitted/null for all), plus `includeCategorySummary` (default false;
automatically true for a selected category). UUID filters accept owned categories
including archived ones; missing/foreign IDs return 404, invalid keys 400.

When requested, response `categorySummary` is:

```json
{
  "buckets": [{
    "key": "category-uuid", "categoryId": "category-uuid", "name": "Bebidas", "icon": "coffee",
    "paid": {"count": 1, "subtotalCents": 10000},
    "pending": {"count": 0, "subtotalCents": 0},
    "notPaid": {"count": 0, "subtotalCents": 0},
    "review": {"count": 0, "subtotalCents": 0}
  }],
  "complete": true
}
```

Otherwise categorySummary is null. Every bucket covers the full owner/ledger/
period/concept/tip cohort independent of row page, selected category and row
status. `count` is distinct matching sales, not lines. Counts overlap between
buckets; do not sum them to count all sales. Only paid.subtotalCents is collected
merchandise. There is no tip allocation, category tip amount, totalCents or item
analytics in these buckets. Named labels use the newest matching sale snapshot;
rename/reassignment/archive cannot rewrite past classification. Only nonempty
buckets in the filtered period are returned; no bucket means no observed records
only when complete is true.

Virtual keys have null categoryId: `uncategorized` → Sin categoría (version1
snapshot with null category ID); `historical_unknown` → Sin registro histórico
(pre-category snapshots); `quick` → Cobro rápido (quick-sale subtotal). A missing
or inconsistent itemized line set is entirely classified as historical_unknown
at the sale's subtotal and flags complete:false; no inflated sum of invalid
lines is presented as category revenue. Known line sets are never inferred from
today's product/category catalog.

Selecting categoryKey filters sale rows, each sale once, and adds
`categorySubtotalCents` and `categoryAttributionComplete`. Existing total/tip
fields still describe the whole transaction, so a 34500 transaction can have
categorySubtotalCents 10000. In selected-category responses **summary is null**:
use the selected bucket for category merchandise statistics. D06's separate
all-paid-cohort request must clear categoryKey as well as tip/status/cursor;
the unselected summary and arithmetic mean semantics remain unchanged.
Without selection the row fields remain absent and original list behavior is
unchanged. Row status and number-keyset cursor semantics remain as before.

Category summaries scan at most 20,000 sale/bucket records (not products or
displayed sales), using a unique number/category composite keyset so page
boundaries do not lose another bucket from the same sale. complete:false means
the scan hit its bound or a line set was inconsistent; label partial results and
suppress percentages/reconciliation claims. Category and sale summary completeness
are independent and live reads can observe concurrent payments, so a complete
flag does not establish a cross-query point-in-time export. Catalog counts are
also live reads. Server function/SDK view smoke testing remains a release gate.

### Payment confirmation and stock (server guarantees)

- A sale becomes `paid` only from a Pey transaction read back from Pey
  (`GET /transaction/codi/qr/{qrId}`) with status `PAID`, belonging to this
  sale's QR and to this merchant's bank account, with base amount equal to
  `totalCents`. Webhooks are hints that trigger the same read; they never
  mark a sale paid by themselves.
- Each Pey transaction id is recorded once (unique). Each webhook event id is
  processed once (unique).
- The `→ paid` transition is a single conditional UPDATE; a database trigger
  in the same transaction decrements `stockQuantity` for each tracked item
  line exactly once and enqueues the "payment received" notification. A
  second transaction, a duplicate webhook, or a concurrent reconciler finds
  the sale already paid and applies nothing.

---

## 6. Devices and notifications

### `devices-register` — IMPLEMENTED
`{ "apnsToken": "hex", "environment": "sandbox" | "production", "enabled": true }`
→ `{ "device": { "id", "environment", "enabled", "updatedAt" } }`.
Call after the user grants permission in the contextual prompt and on each
token change; `enabled: false` on sign-out. Tokens are unique per device; a
token re-registered by another user moves to that user.

Notifications are written to a durable outbox (dedup key per
user/event) for: `payment_received`, `activation_active`,
`activation_error`, `duplicate_payment`. Delivery (APNs) is **BLOCKED**: no
APNs credentials/sender this wave; rows stay `pending`
(`capabilities.pushDelivery: false`). The app must not depend on a push to
learn that a sale was paid — polling `sales-get` is the contract.

---

## 7. Server-only functions (not callable by the app)

| Function | Trigger | Status |
|---|---|---|
| `pey-webhook` | Pey → public HTTPS. Volcano HTTP-mode function (`invocation_mode: http`, `http_auth_mode: none`, `visibility: public`), which receives the exact raw `body` + headers (docs `platform/functions/invoking-functions.md#http-mode-request-event`); Standard Webhooks signature verified by the Pey adapter | IMPLEMENTED + tested with signed fixtures; not deployed; Pey webhook URL not registered |
| `reconcile-payments` | scheduler, every minute | IMPLEMENTED: active/expired QRs (≤ 24 h), stuck `creating` sales (→ `creation_unknown` after 120 s), bank accounts PENDING/PROCESSING |
| `notifications-dispatch` | scheduler, every minute | IMPLEMENTED with a null sender (no APNs) |

These run with the Volcano service key (RLS bypass). Scheduler functions are
`visibility: private` (service keys and schedulers only) and additionally
require the `CRON_SECRET` in their scheduler payload; the webhook requires a
valid signature.

---

## 8. Capability gaps and pending integration (honest status)

| Area | State |
|---|---|
| Phone/SMS OTP | BLOCKED — not offered by Volcano Auth. Email + password chosen (section 2); phone is an optional unverified legacy contact (v0.5). |
| Google / Apple sign-in | BLOCKED — B1 (SSO vs password signup needs SMTP + required confirmation), Apple B2/B3 upstream (§2.7, `docs/backend/native-auth.md`). |
| v0.5 backend | **Deployed and verified 2026-11-22:** migrations 088–090, all 17 functions active, 29 authenticated/recovery smoke checks passed; [exact versions and rollback](../docs/backend/v05-cloud-rollout.md). |
| Bank re-registration safety | Pey documents no idempotency, list, lookup, delete, ERROR terminality or duplicate handling. CoBo therefore never re-registers a CLABE with a possible Pey record, and unknown outcomes need manual reconciliation (no support channel yet). Ask Pey: is ERROR terminal; what does a second `POST /bank-account` with the same CLABE do; is there a way to find an account by CLABE; can an ERROR record be deleted or retried? |
| Support / manual bank reconciliation | No support channel configured. Needed for `recovery.manualReconciliation`. |
| Email delivery (reset / verification / email change) | SMTP + confirmation/resend verified; `emailDelivery/emailVerification: true` after v0.5 deployment. Reset/change remain independently OFF until complete destination flows are verified. Confirmation requirement remains optional. See `docs/backend/oauth-web-setup.md` and rollout receipt. |
| Account deletion | BLOCKED — no self-service or app-safe user delete in Volcano (§2.6). `capabilities.accountDeletion: false`. |
| Webhook ingress | Verified in cloud with signed test payloads over the real HTTP-mode URL (exact bytes, dedup, 401s). Pey-side registration with a real secret is pending. |
| Pey idempotency / cancel / sandbox | Not offered publicly. Handled by local attempt records, unknown states, no cancel. |
| APNs delivery | BLOCKED — needs APNs key + sender. Outbox only. |
| Product photos | §4.1 deployed to CoBo-App (demo) and verified live 2026-11-21: `volcano/tests/runtime/storage-photos.mjs` 37/37 (cross-user upload/read/delete/attach refused, MIME/size/magic-byte checks, replacement/removal). The bucket policies were corrected during that run (the earlier `split_part` form denied all requests). iOS client pending. |
| Demo mode | Persistent demo provider + `demo-controls` (section 9); demo only, never money. |
| Deployment | CoBo-App cloud, DEMO mode only (`PEY_MODE=demo`), 2026-11-21: 17 functions (incl. 3 `product-photo-*`), database `app` (87 migrations). Base URL `https://api.volcano.dev`. Verified results: `docs/backend/README.md` "Cloud deployment". No Pey key, no real payments. |
| v0.4 auth/capabilities backend | **Deployed to CoBo-App 2026-11-21** (`merchant-me`, `merchant-profile-upsert`, `bank-account-submit`, `demo-controls` only; config pull diff empty; auth settings, PEY_MODE, schedulers, Git auto-deploy unchanged). Cloud-verified 20/20 with isolated users (`docs/backend/email-auth.md`). The other 13 functions run the previous build of `_shared` with identical behavior. |
| Live verification | None. Unit + SQL tests only (see `docs/backend/README.md`). |

---

## 9. Demo mode and `demo-controls` (integration testing only)

When the backend runs with `PEY_MODE=demo`, Pey is replaced by a **persistent
demo provider** (`volcano/functions/_shared/backend/demo-pey.js`). Its simulated
provider state (bank accounts, QRs, transactions) lives in CoBo-owned,
service-only `demo_pey_*` tables, so every function and cold start shares it.
It never calls Pey and never moves money.

- Every demo object is flagged: `bankAccount.demo: true`, `sale.demo: true`.
- Provider ids are `DEMOBA…`, `DEMOQR…`, `DEMOTX…`; QR strings are always
  `DEMO-NOT-PAYABLE:DEMOQR…` (enforced by database CHECKs). The app must render
  a visible "Demo" label and never present such a QR as payable.
- In live mode (`PEY_MODE=live`) or when payments are unconfigured, demo
  objects are never created and `demo-controls` answers `501 NOT_AVAILABLE`.

### `demo-controls` — IMPLEMENTED (demo only)

Authenticated (`visibility: authenticated`), merchant-scoped: it acts only on
the caller's own current demo bank account or the caller's own demo sales.
No unauthenticated or cross-merchant access exists.

```json
{ "action": "process_account" }
{ "action": "activate_account" }
{ "action": "fail_account", "errorMessage": "DEMO: CLABE sin CoDi" }
{ "action": "simulate_payment", "saleId": "uuid", "amountCents": 7500 }
```

| action | effect | response |
|---|---|---|
| `process_account` / `activate_account` / `fail_account` | sets the demo provider status of the caller's current demo bank account to PROCESSING / ACTIVE / ERROR, then refreshes CoBo's copy | `{ "demo": true, …merchant-me shape }` |
| `simulate_payment` | records one simulated PAID provider transaction on the sale's demo QR; `amountCents` defaults to the sale total (a different amount exercises `amount_mismatch`) | `{ "demo": true, "simulated": true, "amountCents", "sale" }` with the sale **unchanged** |

A simulated payment does **not** mark the sale paid by itself. The sale becomes
`paid` only through the normal verified path: the next `sales-get` poll (or
the reconciler) reads the transaction back from the provider and applies it
exactly once. The success haptic therefore follows the same rule as live.

Errors: `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `404 NOT_FOUND`
(no demo bank account / sale not the caller's or not demo), `409 NOT_PAYABLE`
(sale has no demo QR, e.g. `creation_failed`), `501 NOT_AVAILABLE` (not demo
mode).

Optional server setting `COBO_DEMO_AUTO_ACTIVATE_SECONDS` makes new demo bank
accounts become ACTIVE that many seconds after registration (hands-free
testing); unset by default.
