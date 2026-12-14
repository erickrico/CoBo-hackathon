# Shopify connector (basic-flow validation)

Real development-store acceptance: see [the current runbook](../../docs/research/shopify-real-testing.md)
for observed portal configuration, exact deployment prerequisites, and the guarded
`acceptance.py preflight` / `acceptance.py run` commands. No live-store acceptance
has been established by the local tests.

Python Lambda + API Gateway HTTP API + DynamoDB, with CDK infrastructure. Volcano remains the sole payment authority. This directory owns Shopify OAuth, encrypted expiring offline tokens, catalog/stock reads, authenticated webhooks, a durable externally-paid order/inventory workflow, and signed Volcano callbacks. No existing Shopify online checkout is changed.

**Implemented and tested with scripted transport; not deployed or validated against a real store.** The known app is ID `455165181953`, organization `251805961`, client ID `503961d29ae4649ad2b9ffc229fbc818`. Existing `cobo-1` is still a placeholder (`example.com`, embedded, no scopes/callbacks). No client secret or development store was available. Configuration placeholders do not constitute a working connection.

The coordinator confirmed the first validation slice on 2026-12-02: **explicitly non-taxable test merchandise, zero tips, MXN, one shop/default location**. Existing CoBo tips remain enabled. A paid tip, unknown tax, mixed local line, or unsupported case is retained as `needs_attention`; it is never exported with amounts omitted or presented as unpaid. The full immutable paid payload remains in the ledger.

## Verify locally

From `integrations/shopify`:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm ci --ignore-scripts
.venv/bin/pytest -q tests
npm run synth
```

The runtime uses only the Python standard library and Lambda's provided `boto3`; the asset includes only `runtime/`, never the local environment or secret files. Tests use injectable scripted HTTP, an in-memory implementation of the same conditional store interface, and synthesized CloudFormation assertions. They do not contact Shopify, AWS or Volcano. `npm run synth` runs the actual CDK CLI; it performs no deployment. Node 24 and Python 3.14 were used locally; Lambda targets Python 3.13.

## Infrastructure and configuration

CDK provisions three Lambda functions (HTTP 28 s, worker/sweep 120 s), API Gateway, retained DynamoDB with point-in-time recovery, a retained rotating KMS key, Secrets Manager configuration, encrypted SQS work/dead-letter queues, a one-minute recovery schedule, short-retention logs, and a DLQ CloudWatch alarm. Conditional 180-second leases outlive the longest Lambda invocation. SQS uses batch size one and partial failure reporting. Database mutation and queue enqueue are deliberately repairable: the scheduled sweep requeues persisted work after crashes or enqueue failures.

Deployment commands, **for a later authorized operator**:

```sh
npx cdk bootstrap aws://ACCOUNT_ID/REGION
npx cdk deploy CoBoShopifyConnector \
  --parameters NativeReturnUrl=https://FRONTEND_HOST/shopify/callback \
  --parameters VolcanoCallbackUrl=https://VOLCANO_HOST/shopify-bridge \
  --parameters AllowDemoSales=true
```

Use `AllowDemoSales=true` only for explicit synthetic development-store validation. The default is false. The trusted intent's `isDemo` flag is preserved as the Shopify transaction `test` flag; it does not authorize real payments on a development store.

After deployment, securely populate the output `ConfigurationSecretArn` with a JSON object containing `shopifyClientSecret`, `requestSecret`, and `callbackSecret`. Use independently generated directional bridge secrets. Do not place secrets in command arguments, git, screenshots, or CDK context. The generated initial secret intentionally has empty application fields, so `/health` reports `unconfigured`. Restart Lambda execution environments after configuration-secret rotation (or redeploy) because configuration is cached per environment.

Volcano needs:

| Variable | Value |
| --- | --- |
| `COBO_SHOPIFY_CONNECTOR_URL` | CDK `BaseUrl` output, HTTPS origin without trailing slash |
| `COBO_SHOPIFY_REQUEST_SECRET` | Same secret as `requestSecret` |
| `COBO_SHOPIFY_CALLBACK_SECRET` | Same secret as `callbackSecret` |
| `COBO_SHOPIFY_CALLBACK_URL` | Exact externally reachable `shopify-bridge` HTTP URL, also passed to CDK |

Lambda environment details are in [.env.example](.env.example). `PUBLIC_URL` is generated from API Gateway; `RETURN_URL` is a fixed associated-domain HTTPS URL. Use the approved CoBo frontend host, currently one of `ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run` or `72417802-6f15-4c1f-8608-b1c770ddb6d1.frontends.volcano.run`. The frontend/native owners must host `/shopify/callback` and associate the app with that HTTPS return. This service redirects there with only `shopify=connected`; native must reread authoritative status. It never trusts the browser return as payment or sync proof.

**Egress limitation:** this stack does not provision a VPC/NAT/static outbound IP. An own-organization development-store proof is the intended initial setup. New custom installations outside the app organization may require an outbound IP allowlist; provision and verify stable egress before that deployment. Public App Store external-POS eligibility and custom-distribution policy are separate unresolved matters.

## Shopify app setup and exact routes

Configure a new standalone app version, `embedded=false`, using [shopify.app.example.toml](shopify.app.example.toml) as the reviewable configuration. Replace all URL placeholders. Do not treat the example as an installed webhook subscription. Use pinned Admin API/webhook version `2026-10`.

Required scopes: `read_products,read_inventory,read_locations,read_orders,write_orders,write_inventory`. No customer, payment-app, checkout, product-write, or all-orders scopes are requested. Order data access still needs the appropriate Shopify app/development-store permissions.

| Method/path on connector | Authentication and behavior |
| --- | --- |
| `GET /health` | Configuration status only; `configured` does not prove installed store access |
| `POST /v1/oauth/start` | Signed Volcano `{merchantId,shopDomain}` → `{authorizeUrl,callbackUrl}` |
| `GET /oauth/callback` | **Shopify allowed redirect URL**, HMAC + bound single-use state; exchange expiring offline tokens; redirect to fixed native return |
| `POST /v1/status` | Signed Volcano `{merchantId}` → connection DTO |
| `POST /v1/import` | Signed Volcano `{merchantId}` → `complete:false` and durable paginated import; full signed catalog callback on completion |
| `POST /v1/disconnect` | Signed Volcano; delete usable token ciphertext, retain permanent shop binding and paid history |
| `POST /v1/sales` | Signed trusted paid intent; persist before enqueue; no client-paid claim accepted |
| `POST /v1/sales/retry` | Exact same immutable intent; safe retry/reconciliation only |
| `POST /webhooks/shopify` | **Shopify webhook URL**, raw-body HMAC and durable webhook-ID dedupe |

The OAuth callback URL is `<BaseUrl>/oauth/callback`; the webhook URL is `<BaseUrl>/webhooks/shopify`. These differ from native `<frontend>/shopify/callback`. Subscribe app-config webhooks for products create/update/delete, inventory levels update/connect/disconnect, locations create/update/delete, orders create/updated/cancelled, app uninstalled and app scopes update. The provided TOML contains those exact topics. Webhooks are hints: never trust their stock values, arrival order, or order-payment status. Persist a refresh request before acknowledging, then reread Shopify. Uninstall/scope changes are confirmed by authenticated API failure; unsigned headers alone never revoke a different tenant. Full stock/catalog reconciliation also runs every 15 minutes and on explicit refresh, recovering missed events.

## Durable workflow and retry semantics

Wire contract: [docs/contracts/shopify-connected-pos.md](../../docs/contracts/shopify-connected-pos.md). HMAC is lowercase SHA-256 hex over `timestamp + "\n" + requestId + "\n" + METHOD + "\n" + PATH + "\n" + exact raw UTF-8 body`. Five-minute skew; constant-time comparison; persistent request-ID/digest/merchant binding. Callbacks use a separate key, fixed server-configured URL, and `eventId` as request ID, retaining identical body across retries. Connection/catalog/sale revisions prevent older callbacks rolling newer projections back. Request IDs and sale ledgers have no automatic expiry: deleting them indiscriminately defeats replay protection.

OAuth state binds merchant and exact `*.myshopify.com` domain, expires after ten minutes, and is consumed once. A shop can bind only one merchant and a merchant cannot change shops, even after disconnect. Token and refresh-token material is KMS encrypted with merchant/shop encryption context. Access/refresh expirations and scopes are stored; refresh has a conditional lease and saves rotated credentials together. An ambiguous refresh cannot blindly reuse an already-rotated token: it requires reconnect.

Default location comes from GraphQL **`location` with no `id` argument**, which returns the shop primary location. Require MXN, active location, online fulfillment eligibility, and no fulfillment-service location. This is deliberately conservative. Per-variant stock comes only from `inventoryItem.inventoryLevel(locationId: boundLocation).quantities(names:["available"])`; missing/untracked inventory is unavailable. Catalog pagination retains variant/product/item IDs, options, image fallback and exact decimal prices. No SKU/name matching or multi-location aggregation. A default change yields `default_location_changed`, never silent rebinding of old intents.

One stock strategy only:

1. Persist immutable paid intent and validate binding, exact amounts, variant/item relation and stock.
2. Persist `submitting` **before** `orderCreate` with `inventoryBehaviour:BYPASS`, successful external `SALE` transaction named `Pey (external)`, and exact snapshotted prices. No Shopify Payments claim, customer information, receipt email, shipping or fulfillment mutation.
3. Check returned order lines, correlation fingerprint, financial status, transaction and total against the immutable intent; save the order ID.
4. Freshly reread only the bound location; persist one `inventoryAdjustQuantities` payload, expected `changeFromQuantity`, negative delta, UUID `@idempotent` key, and submission time **before** sending. This is the sole inventory effect.
5. Persist inventory evidence, then `synced`, emit result, and import fresh stock. Payment remains paid throughout.

`sourceIdentifier` is only correlation. After timeout/crash during creation, search recent orders and adopt exactly one matching fingerprint/lines/total/paid transaction. Zero results do **not** prove no creation; stay `unknown`. Multiple/different matches need attention. Never recreate an unknown order. Inventory retries reuse identical variables/key within a conservative **23-hour** limit inside Shopify's documented 24-hour idempotency retention. After that, retain `inventory_idempotency_window_expired`; no automatic fresh key. CAS errors remain `inventory_adjustment_rejected`, with original variables retained; current stock alone is not evidence of prior application.

`sales/retry` can resume the original saved phase after reconnect, restocking a definite pre-adjustment stock conflict, or restoring an invalid/changed default. It cannot change the payload, shop, version, location, strategy, total, or key. It will not automatically retry rejected/ambiguous stock mutations with new inputs. Manual investigation must compare the saved order ID, fingerprint and provider evidence; there is deliberately no “force resend” route. Late paid intents use this same path. Online Shopify order webhooks only refresh the projection and never emit a CoBo paid intent or decrement again.

Catalog page reads and sale work share a per-merchant activity lease. Every inventory attempt advances an inventory epoch; a paginated import spanning that epoch restarts before producing a complete snapshot. A `synced` result includes a `catalogRevision` floor (highest revision already generated when it completed). Volcano must retain the pending stock effect until a strictly newer catalog revision, even if an old pre-adjustment snapshot arrives after the result. This protects callback ordering; it is still not a Shopify-side stock reservation.

For explicit operations, set operator-only `COBO_SHOPIFY_CONNECTOR_URL` and `COBO_SHOPIFY_REQUEST_SECRET` in a secure environment, then:

```sh
.venv/bin/python ops.py status --merchant-id MERCHANT_UUID
.venv/bin/python ops.py import --merchant-id MERCHANT_UUID
.venv/bin/python ops.py sales/retry --payload-file ORIGINAL_TRUSTED_PAID_INTENT.json
```

The retry file must come from the existing verified-payment outbox. This script never verifies or manufactures a payment. Scheduled sweeps also retry callbacks and repair lost queue sends. Inspect DLQ/ledger error codes when requests remain unresolved; no payloads, tokens or raw webhooks are logged by this implementation.

## Accounting and explicit limits

Current supported fixture: all lines map to tracked Shopify variants; each is explicitly non-taxable, `taxMinor:0`, `tipMinor:0`, no discounts/shipping, subtotal equals line-price sum and the actual paid total. Exact decimal conversion rejects fractional cents. Returned order total is verified before any stock adjustment. Native tipping is unchanged; positive tips produce `unsupported_tip_representation`, unspecified taxes `tax_details_required`, nonzero taxes `unsupported_tax_representation`, local/mixed lines `unsupported_mixed_local_lines`. Those codes are carried independently from paid status.

Shopify's [order input](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/OrderCreateOrderInput) exposes `taxesIncluded` and tax lines but no dedicated tip input. [Custom line inputs](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/OrderCreateLineItemInput) could encode a clearly named tip without an inventory variant, but that is custom-line reporting, not native Shopify tip reporting. [Tax lines](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/OrderCreateTaxLineInput) require a rate/title and can carry an exact amount. CoBo's current signed intent lacks those tax details and an approved tip-tax convention. Expanding beyond the approved basic proof therefore needs immutable tax breakdown/inclusive semantics from the payment authority and an explicit decision on custom tip accounting; this connector does not invent either.

The demo import is bounded to 1,000 variants and 280 KB serialized full snapshot (often fewer variants), fitting DynamoDB's callback item. Exceeding the limit is an explicit `catalog_demo_limit`, never a truncated successful import. Free prices or prices over 9,999,999 cents yield `unsupported_catalog_price`, matching the current CoBo product constraints. Pagination duplicate IDs yield `catalog_changed_during_import`. Untracked/archived products are unavailable. Callbacks/full snapshots are not globally atomic with ongoing Shopify sales; pre-QR validation and paid-stock conflict handling reduce but cannot eliminate overselling.

This stack uses scan-based recovery suitable for one pilot merchant; it needs a due-work index, lifecycle/retention policy, monitoring destinations and larger-catalog paging before broader use. No automatic fulfillment, refunds, returns, location picker, multi-currency, tax engine, tip accounting, store-switching or cross-organization static egress is included. An unfulfilled/nonshipping externally paid order's exact Shopify operational behavior still needs real-store verification.

## Remaining authorized account validation

1. Create an own-organization development store and explicitly non-taxable tracked fixture products; keep a second location with sentinel stock to prove it is unchanged.
2. Obtain the real client secret securely, configure/deploy the standalone app version/scopes/redirect/webhooks, deploy AWS only with authorization, configure Volcano bridge secrets and host the native return URL.
3. Verify OAuth cancellation/replay, granted scopes, expiring offline refresh/rotation, disconnect/reconnect, protected order access and actual subscription delivery.
4. Import catalog/prices/images and compare primary-location quantities. Execute synthetic trusted paid intents with demo flag and verify exact external transaction/order total and **one** bound-location stock effect; repeat delivery/retry, include a second-location sentinel and default-location change.
5. Induce order timeout, inventory timeout/CAS conflict, key-expiry scenario, webhook replay, revoked token, and callback outage. Confirm independent paid/sync states and immutable retry behavior.
6. Inspect actual Shopify order fulfillment/stock accounting for BYPASS plus explicit adjustment and the external gateway label. Scripted fixtures prove request construction and recovery logic; they cannot establish Shopify's real routing or storefront behavior.

Primary API references checked 2026-12-02: [primary location](https://shopify.dev/docs/api/admin-graphql/latest/queries/location), [order creation](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCreate), [inventory adjustment](https://shopify.dev/docs/api/admin-graphql/latest/mutations/inventoryAdjustQuantities), [idempotency](https://shopify.dev/docs/apps/build/apis/graphql-admin/implementing-idempotency), [standalone OAuth](https://shopify.dev/docs/apps/build/authentication-authorization/authenticate-standalone-apps), and [token lifecycle](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens).
