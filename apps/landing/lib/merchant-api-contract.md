# Merchant PWA service contract

## Readiness follow-up: isolated pilot auth (2026-12-15)

The current client uses `/api/merchant/auth/{session,signin,signup,logout}`,
`/api/merchant/auth/oauth/google?returnTo=merchant`, and
`/api/merchant/rpc/{functionName}`. Public method signatures below are unchanged.
Google returns through `/auth/merchant-callback` to `/app/#merchant`.
The original `/api/auth`, `/api/rpc`, `/auth/web-callback`, `/confirm`, and `/reset`
remain legacy CoBo-App endpoints. They must not be used for pilot merchant data.

Merchant dependencies are explicitly `COBO_MERCHANT_AUTH_ANON_KEY` (pilot public
anon key), `COBO_MERCHANT_APPLICATION_BASE_URL` (native AWS application origin),
and fixed Volcano Auth origin. No legacy environment or cookie fallback exists.
Merchant HttpOnly cookies are `cobo_merchant_access`, `cobo_merchant_refresh`,
and `cobo_merchant_oauth`; sign-in, refresh, revocation, OAuth, and logout affect
only these cookies. Legacy `access_token`, `refresh_token`, `oauth_state` remain
untouched. This prevents a pilot login from breaking existing account recovery
or confusing one auth project's identity with the other's.

Authorized configuration changes applied and verified by before/after export:

- CoBo-Live-Pilot auth redirect allowlist gained only
  `https://www.cobo.run/auth/merchant-callback`; the native associated-domain
  `/auth/callback` remains. Both authorize preflights now return 307 to Google.
- CoBo-App gained the two merchant variables above with `shared=false` and its
  `cobo` frontend now selects those plus the unchanged `COBO_AUTH_ANON_KEY`.
  Custom domain, auth settings, confirmation/reset templates, provider secrets,
  native callbacks, and legacy key value were not changed.
- No source, backend, or broad deployment was performed. The integrated frontend
  deployment must retain **all three** scoped variable names; an old command
  selecting only `COBO_AUTH_ANON_KEY` would remove merchant configuration.

Using the existing authorized iCloud test account, pilot signin and verified
session both returned 200. Direct live API reads and the new local BFF code
against the same live API returned 200 for `merchant-me`, `products-list`,
`sales-list`, and `shopify-status`. No credentials, token values or keys were
printed or persisted by the service. The account has no merchant profile,
empty catalog/sales, `activation.state=needs_profile`, `catalogEnabled=true`,
`bankAccountOptional=true`, `paymentsEnabled=false`, `paymentMode=live`,
`providerEnvironment=production`, `merchantPeyAvailable=true`, and
`merchantPeyConnected=false`. Shopify is configured, disconnected, and has no
verified binding. No Erick merchant or trial catalog is substituted.

Pilot auth config separately confirms email/password, Google, signup, and email
delivery are enabled, email confirmation is required, minimum password length
is 15, and password reset is disabled. Existing pilot email templates point to
its existing native-associated frontend, which remains untouched. Application
capabilities nevertheless report `emailDelivery=false`, `emailVerification=false`,
`passwordReset=false`, `webhooks=false`, `pushDelivery=false`; report these actual
values rather than treating auth SMTP configuration as payment capability.

Remaining live readiness checks: deploy the integrated frontend source, complete
a real browser Google round trip, and perform explicit user-driven profile/store
setup. This audit intentionally did not mutate the test profile, create products,
connect a Shopify store, submit a Pey key, enroll a bank or create a charge. Those
write paths exist in source and are routed, but their live success is not claimed.
A disconnected test account cannot prove imported-stock synchronization or payment
delivery. Own-key connect-only versus charge mode cannot be inferred until an own
key is connected; always honor the fresh `activation.paymentsEnabled` response.
AWS CLI/credentials/venv were not found in this or the primary workspace, so direct
AWS environment inspection was unavailable; the authenticated capability responses
above are the deployed application's evidence. No new backend endpoint is required
for the requested basic flow; capability/configuration checks remain authoritative.

The initial audit below is retained as historical evidence; its deployment blockers
are superseded by this readiness follow-up.

Base: `origin/main` `ed0ab9e`. Client: `pwa/merchant-api.mjs`, exports
`merchantApi`, `createMerchantApi({fetcher})`, `MerchantApiError`.
All async methods accept a final `{signal}` argument. Requests use same-origin
HttpOnly BFF cookies, `no-store`, and reject redirects. No token/key storage,
logs, public checkout fallback, or automatic charge retry exists in this client.

## Methods and native wire responses

| Method | Request | Response |
| --- | --- | --- |
| `getSession(options)` | GET `/api/merchant/auth/session` | `{authenticated,user:{id,email,emailConfirmed,userMetadata}|null}` |
| `signIn(credentials, options)` | `{email,password}` | Same authenticated session shape; no tokens |
| `signUp(credentials, options)` | `{email,password}` | `{confirmation_required,message}`; no session; confirm email then sign in |
| `logout(options)` | Empty object | `{ok:true}`; clear all identity-scoped UI state |
| `googleSignInUrl()` | Navigate to returned `/api/merchant/auth/oauth/google?returnTo=merchant` | Google code exchange returns to `/app/#merchant` |
| `getMerchant(options)` | `merchant-me` | Native snapshot described below |
| `saveProfile(profile, options)` | `{fullName,businessName,email}` | Native snapshot; email must match verified session |
| `updateSettings(settings, options)` | `{tipsEnabled}` | Native snapshot |
| `submitBankAccount(payload, options)` | `{holderName,clabe,entity:'PERSON'|'BUSINESS',ownershipConfirmed:true,idempotencyKey}`; fresh registration eligibility check; supplies `expectedPaymentMode:'live'` | Native snapshot; errors after mutation can be ambiguous and must be resolved through `getMerchant`, never automatic retry |
| `connectPey({apiKey}, options)` | User-supplied key, capability preflight; sends `ownershipConfirmed:true, expectedPaymentMode:'live'` | Native snapshot; UI must obtain explicit ownership consent before calling |
| `getShopifyStatus(options)` | `shopify-status` | `{shopify,commerce?}` |
| `connectShopify({shopDomain}, options)` | `shopify-connect`; canonical `*.myshopify.com` | `{authorizeUrl,callbackUrl}` |
| `importShopify(options)` | `shopify-refresh` | `{shopify,commerce?}`; starts refresh/import, not proof it finished |
| `disconnectShopify(options)` | `shopify-disconnect` | `{shopify,commerce?}` |
| `listProducts(query={}, options)` | Native query: `limit,offset,query,categoryId,uncategorized,quickAccess,hidden,ids` | `{products,hasMore,nextOffset,...}` |
| `saveProduct(payload, options)` | `products-upsert`, native product fields | `{product}` |
| `archiveProduct({id}, options)` | `products-archive` | `{product}` |
| `listCategories(query={}, options)` | `categories-list` | `{categories,uncategorizedCount,hasMore,nextOffset,...}` |
| `listSales(query={}, options)` | `sales-list`, native `limit,before,status` | `{sales,nextCursor}` |
| `salesReport(query={}, options)` | `sales-report`, native report query | Native report envelope, unchanged |
| `pendingSales(query={}, options)` | `sales-pending`, `recentHours,refresh` | Native pending snapshot |
| `createSale(payload, options)` | `sales-create` after fresh eligibility check | `{sale}` |
| `getSale({saleId}, options)` | `sales-get` | `{sale}` |
| `cancelSale({saleId}, options)` | `sales-cancel` | `{sale}`; local cancellation does not revoke a Pey QR |
| `shareSale({saleId}, options)` | `sales-share` | Native share response |

Snapshot: `{merchant,bankAccount,activation,capabilities}`. Merchant may be null;
its fields include `id,fullName,businessName,email,emailVerified,settings`.
Activation includes `state,paymentsEnabled,access,recovery,refreshAfterSeconds`.
Capabilities include `paymentMode,providerEnvironment,merchantPeyAvailable,
merchantPeyConnected`. Only `activation.paymentsEnabled === true`, live mode,
and production environment allow this PWA to submit a charge. A connected key
alone does not imply payments are enabled (server connect-only mode exists).

Products include `id,name,priceCents,icon,photoPath,trackStock,stockQuantity,
quickAccess,sortOrder,categoryId,hidden,external,size,color`. Use integer cents.
Shopify-managed products must be edited at Shopify; backend enforces this.
Shopify status includes `configured,state,shopDomain,pendingShopDomain,
verifiedBinding,shopName,location,currency,lastSyncedAt,productCount,
pendingSalesCount,errorCode`. Never replace unconfigured/error with connected.

Sale requests require a caller-generated UUID `idempotencyKey`, plus either
`{kind:'quick',amountCents,concept?}` or `{kind:'itemized',items:[{productId,quantity}]}`,
and optional native `tip`. The client supplies `expectedPaymentMode:'live'`.
Sale status and `charge.qrString/expiresAt` come from the server; QR creation is
not receipt of money. Use the same key and unchanged payload for recovery.

Report query example: `{period:{kind:'day',date:'2026-12-15',
timeZone:'America/Mexico_City'},includeSummary:true,limit:50}`. Use `kind:'week'`
for the week containing that date, or `kind:'range',from,to` for ISO timestamp
bounds. Response: `{period:{from,to},sales,nextCursor,summary,categorySummary?}`.

Errors have `code,status,retryable,details,ambiguous`. Network failure, malformed
success, aborted mutation, and server errors may leave a mutation outcome unknown.
Keep pending sale payload/key scoped to the verified `session.user.id` (UI uses
sessionStorage), clear on logout, and never replay for a different user. Ordinary
read aborts retain `AbortError`. No fallback catalog or merchant is returned.

## Onboarding and callbacks

Restore session, then merchant snapshot. Unauthenticated means welcome; null
merchant means profile. After saving profile, offer activation or skip, then
Shopify or blank catalog. Skip is a local navigation decision as in native
`AppModel.skipActivation`; there is no backend onboarding-completed flag. Blank
means load the merchant's existing catalog, not delete imported products.
Catalog remains usable while activation is incomplete. Settings can later
submit the user's own Pey key; never prefill it or persist it in browser storage.
Bank registration is exported only with an explicit live/production registration gate (`activation.access.registrationEnabled`, `bankSubmission: allowed`, `recovery.canResubmit`). The UI validates the native CLABE control digit, requests explicit consent at review, and retains one UUID for that reviewed attempt. It never stores bank details in browser storage. Unknown/aborted POSTs block a new attempt locally until server state resolves them; pending/processing/unknown states never expose resubmission. `beforeMutation` on a client preflight error proves this client did not issue the bank RPC; provider errors do not have that property. Errors/rejections use authoritative correction permissions and require a different CLABE when the server says so.

Google uses `/auth/merchant-callback`, bound to a random HttpOnly state
cookie and code exchange. Only literal `returnTo=merchant` selects the fixed
hash route; arbitrary return URLs are ignored. Failure is
`/app/?auth_error=<code>#merchant`. Existing dashboard callers retain their return.

Shopify uses the connector's fixed `RETURN_URL` (native associated-domain
`/shopify/callback`), not a client-supplied return URL. Open authorization in a
separate tab and re-read status when the user returns, then import and re-read
catalog. Callback query parameters are never proof of binding/import/payment.
Changing the connector return URL is separate configuration work; this change
does not alter the native fallback page or provider settings.

## Ownership and transport

BFF strips injected Volcano metadata, rejects top-level caller tenant selectors,
and forwards only its cookie access token. AWS validates project/session claims
against Volcano `/auth/user`, then uses that verified user's ID for profile,
catalog, Shopify bindings, ledger and encrypted Pey connection partitions.
Product and sale IDs are resolved within that partition. BFF same-origin POST
checks protect writes and reads through RPC; refresh is once-only and retains
idempotency payload. Expired/revoked sessions clear cookies, never substitute a
public identity. Existing photo BFF also checks paths against the verified user.

Pey connect additionally requires an explicitly configured HTTPS application host
different from auth, validates its narrow body, rejects redirects, and suppresses
upstream credential-bearing error bodies. AWS encrypts the key with merchant-bound
KMS context and validates it using a read endpoint; it does not create a bank.

## Initial read-only deployment audit (superseded by follow-up above)

No session sign-in, account creation, mail sending, bank registration, provider
configuration, key connection or charge was performed. Public HTTP checks and
Volcano CLI v0.74.0 configuration export only; no secret values were printed.

| Flow | Observed deployment evidence | Remaining readiness requirement |
| --- | --- | --- |
| Session/email/password/signup | Site session GET 200 unauthenticated. CoBo-App config enables email/password and signup, requires confirmation, minimum password 15, email delivery enabled. | Site anon key belongs to CoBo-App `610bb980-0404-4082-95c3-cbde63dd8147`, not native pilot `2c121ef3-1579-4cec-bbc5-af6c52be9907`. Pilot email delivery/confirmation settings and authenticated round trip still need verification. |
| Google | Site start 307 to Volcano; upstream authorize 400 `invalid redirect_url`. Google enabled in CoBo-App config. | Approve correct pilot key and allow `https://www.cobo.run/auth/web-callback` in intended auth project. Existing allowed URLs are legacy frontend/native and ECS, not production web. |
| Confirmation/recovery | Existing `/confirm`, `/confirm/resend`, `/reset` routes; CoBo-App templates target its legacy frontend. | Global anon-key replacement also changes these recovery transports; preserve or deliberately migrate existing CoBo-App users. No verification email was sent. |
| Application routing | Frontend `cobo` exports only `COBO_AUTH_ANON_KEY`; CoBo-App exported functions list is empty. | Set intended `COBO_APPLICATION_BASE_URL` to native release `https://7jj5x9ggfi.execute-api.us-east-2.amazonaws.com/api`, with matching pilot identity. Do not use the public checkout gateway. |
| Profile/settings/activation/skip | Native AWS `merchant-me`, `merchant-profile-upsert`, `merchant-settings-update` return 401 without credentials. Source partitions by verified user; skip is UI-only. | Authenticated profile/eligibility check with intended user's pilot session. |
| Own Pey key/bank eligibility | AWS `pey-account-connect`, `bank-account-submit` return 401. Source supports merchant key KMS storage, `MERCHANT_PEY_MODE=connect` vs `charge`, environment/eligibility checks. | Read deployed flags and capabilities; no live key or bank test performed. No automatic enrollment is provided. |
| Shopify | AWS connect/status/refresh/disconnect each return 401. Source supports bindings, signed callbacks, catalog import and sale sync. | Deployed `CONNECTOR_ENABLED`, signing configuration, native fixed return URL, and own-store OAuth/import need verification; route existence does not prove configuration. |
| Blank/catalog | AWS products-list/upsert/archive and categories-list each return 401. Source supports tenant-partitioned CRUD and pagination. | Authenticated two-user isolation/catalog smoke test still required. |
| Sales/charge/status/sync | AWS sales-list/report/create/get/pending/cancel/share each return 401. Source supports idempotency, payment status and connector outbox. | Authenticated read-only ledger checks and deployed payment/sync flags; charge execution intentionally untested. |

401 probes used no credentials and empty payloads; they establish routed auth
gates, not successful business operations. AWS CLI/boto3 and the ignored native
pilot `cloud.xcconfig` were unavailable in this isolated worktree, so deployed
AWS capability flags and pilot auth settings remain unverified by this worker.
No backend endpoint gap was found in source for the requested core flow;
production auth/application wiring is currently incompatible. Cross-device
onboarding completion persistence would require a new backend preference if
desired; current native behavior does not require it.
