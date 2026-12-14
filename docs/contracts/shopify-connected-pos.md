# Shopify-connected POS contract v1

Shopify is optional. Existing RPC envelopes and standalone products/quick charges remain unchanged. All amounts are integer MXN cents. Shopify credentials never reach native clients. One CoBo authenticated user (the connector `merchantId`, a UUID) binds one shop permanently, including after disconnect. Default location is automatically bound; no picker.

## Native authenticated RPCs

- `shopify-status {}` → `{shopify: Status}`.
- `shopify-connect {shopDomain: "name.myshopify.com"}` → `{authorizeUrl: string, callbackUrl: string}`. Both are HTTPS. Callback URL is server-configured by the connector, a distinct associated-domain HTTPS path for the native authentication session. Returning from browser is only a hint: refresh authoritative status.
- `shopify-refresh {}` → `{shopify: Status}`. Reads connector catalog/status and attempts queued paid exports. Never charges.
- `shopify-disconnect {}` → `{shopify: Status}`. Preserves products/history/outbox; blocks new Shopify-backed sales.

`Status = {configured: boolean, state: "unconfigured"|"disconnected"|"connecting"|"connected"|"needs_attention", shopDomain: string|null, shopName: string|null, location: {id:string,name:string}|null, currency: "MXN"|null, lastSyncedAt: ISO8601|null, productCount: integer, pendingSalesCount: integer, errorCode: string|null}`.

`products-list.products[]` adds `external: null | {source:"shopify", shopDomain:string, productId:string, variantId:string, inventoryItemId:string, locationId:string, productTitle:string, variantTitle:string, options:[{name:string,value:string}], photoUrl:string|null, inventorySource:"shopify", available:boolean, lastSyncedAt:string}`. Existing CoBo `id` is stable per user/shop/variant; `stockQuantity` is last confirmed remote quantity, never decremented locally. Imported products are read-only. Local products retain `external:null`.

`sales-get.sale` adds `shopifySync: null | {state:"queued"|"submitting"|"unknown"|"order_recorded"|"inventory_applied"|"synced"|"needs_attention", orderId:string|null, errorCode:string|null, updatedAt:string|null}`. Paid status is independent. No retry can charge again. Sale item `external` snapshots immutable variant/inventory/location mapping.

## Trusted connector HTTP contract

POST `/v1/oauth/start`, `/v1/import`, `/v1/status`, `/v1/disconnect`, `/v1/sales`, `/v1/sales/retry`. Request body always contains `merchantId` (CoBo auth user UUID); user clients cannot choose it. Headers: `X-CoBo-Timestamp` decimal Unix seconds, `X-CoBo-Request-Id` UUID, `X-CoBo-Signature` lowercase hex HMAC-SHA256 over `timestamp + "\n" + requestId + "\n" + METHOD + "\n" + PATH + "\n" + raw UTF-8 body`. Five-minute skew; receiver persists request ID/body digest, rejects mismatching replay. Secret server-only: `COBO_SHOPIFY_REQUEST_SECRET` (outbound) and `COBO_SHOPIFY_CALLBACK_SECRET` (inbound). Connector base URL `COBO_SHOPIFY_CONNECTOR_URL` must be HTTPS. No redirects. Missing config leaves integration disabled.

`oauth/start`: `{merchantId,shopDomain}` → `{authorizeUrl,callbackUrl}`.
`status`, `disconnect`: `{merchantId}` → connection DTO below.
`import`: `{merchantId}` → `{connection, variants, complete:boolean, catalogRevision:integer}`. `complete:false` leaves existing projection unchanged while asynchronous import runs; callback delivers the completed snapshot. Only a complete authoritative snapshot may remove missing variants. Connection = `{shopDomain,shopName,state,currency,connectionVersion,defaultLocation:{id,name,eligible},errorCode?}`. Versions are positive integers. Variant = `{productId,variantId,inventoryItemId,productTitle,variantTitle,options,photoUrl,priceCents,stockQuantity,available,tracked,taxable}`. Only eligible default location + MXN accepted. A changed default location blocks new Shopify sales with `default_location_changed`; old sale snapshots remain unchanged. Untracked or otherwise unsupported variants are unavailable.

`sales`: `{merchantId,shopDomain,connectionVersion,saleId,paymentId,currency:"MXN",paidTotalMinor,subtotalMinor,tipMinor,taxMinor:null|0,paidAt,locationId,isDemo,lines:[{productId,variantId,inventoryItemId,quantity,unitPriceMinor,title}]}`. All sale lines included; local lines have null remote IDs. Connector must preserve totals/tips or return `needs_attention` with an honest accounting error. `sales/retry` accepts identical immutable payload; connector owns remote idempotency and unknown-outcome reconciliation. Response `{saleId,state,orderId:null|string,errorCode:null|string}`.

Exactly one inventory strategy: connector orderCreate BYPASS plus explicit bound-location inventory adjustment. Volcano never uploads absolute stock. Verified settlement inserts one durable intent transactionally; demo flag remains explicit, and live setup must not confuse simulated payments with real collections. Pending/cancelled sales emit nothing; late verified settlement emits normally. Unknown remote outcomes remain unresolved; no blind fresh creation.

## Connector callbacks

`shopify-bridge` is public HTTP but authenticates the same method/path-bound HMAC (PATH from configured `COBO_SHOPIFY_CALLBACK_URL`) over the exact raw body before processing; not a merchant RPC. Callback `{eventId:UUID,type:"catalog"|"connection"|"sale_result",merchantId,shopDomain,connectionVersion,...}`. Catalog includes `connection,variants,complete:true`; connection includes `connection`; sale_result includes `saleId,state,orderId,errorCode`. Merchant/shop/version must match the stored binding. Signed request ID must equal eventId. Complete catalog callbacks carry monotonically increasing `catalogRevision`; duplicate/older revisions are ignored. `taxMinor:0` is emitted only when every snapshot line explicitly has `taxable:false`; otherwise null. Durable event IDs deduplicate replay; old versions cannot overwrite new projections. Connector must use a fixed configured callback URL, never one supplied by iOS. Export-result callbacks cannot create intents or mark payment paid.

## Deployment and operational boundary

Migrations 179–196 add server-only RLS connection/event/outbox tables, product metadata and immutable item snapshots; the original migrations are unchanged. Functions are `shopify-status`, `shopify-connect`, `shopify-refresh`, `shopify-disconnect` (authenticated), `shopify-bridge` (signed HTTP), and `shopify-dispatch` (private cron-secret scheduler). Configure the four `COBO_SHOPIFY_*` variables documented above only in the scopes declared in `volcano-config.yaml`; no package additions. `sales-create` receives outbound connector configuration for refresh requests. The dispatcher runs each minute and `shopify-refresh` also attempts queued work. Configuration, migrations and functions have **not** been deployed.

Catalog imports are asynchronous. New sales require a connected, eligible projection refreshed within five minutes; pending QR does not reserve remote stock. A paid unresolved intent reduces local sellable availability separately from the displayed last-confirmed `stockQuantity`. Even after a sync acknowledgement, that effect remains until a newer catalog revision arrives. No absolute stock is uploaded. A default-location change stops new connected sales and requires operational review; prior intents retain their original location.

Connection DTO also carries monotonic `connectionRevision`; catalog callbacks use `catalogRevision`; export results carry `saleRevision`. Older revisions cannot roll state back. Unsupported tip/tax/mixed-local accounting preserves the full paid intent and surfaces the connector's needs-attention reason. Initial happy-path export requires every merchandise line explicitly non-taxable (`taxable:false`), zero tips, and connector demo opt-in for simulated sales. Tips remain enabled in CoBo and are never silently discarded. Live store OAuth, scopes, stable egress, native associated-domain callback hosting, Shopify inventory/order behavior, tax/tip representation and real credentials remain setup/verification work outside this implementation.

## Local validation (2026-12-02)

- Installed CLI inspected: Volcano 0.74.0; no upgrade or deployment.
- `npm test`: 70 unit tests passed, including injectable signed transport and callback skew/path binding.
- `npm run test:integration`: 117 tests passed on disposable Postgres, including seven Shopify cases covering optional standalone/quick sales, tenant isolation, immutable variant/location mapping, revision ordering, verified late payment, exactly one intent, paid-but-unsynced, pending stock effects, immutable retry payload, and concurrent dispatch claims.
- `npm run test:sql`: passed; migrations applied twice and existing settlement/RLS/concurrency assertions passed.
- Actual Python `connector.security.bridge_signature` and Node `shopify-transport.signature` returned identical signatures for the same fixed method/path/body fixture.
- `git diff --check`: clean. No secrets, deployments, live payments, commits or pushes were performed.

## Local product size/color labels (additive)

Agreed with native iOS: `products-upsert` and `products-import.items[]` accept optional `size` and `color`, each a **single descriptive string**, at most 40 Unicode characters after whitespace normalization. Omission preserves the current field; explicit `null`, empty string or whitespace-only string clears it. Non-strings and control characters are rejected. `products-list` and all product mutation responses expose nullable `size`/`color`; existing simple products default to null. Shopify-managed products remain read-only and continue using `external.options` as their authoritative options.

These fields do not create a variant matrix, option selector, extra stock bucket or price override. Price and stock still belong to the one existing product ID. Independently stocked sizes/colors require separate local products. `sales-create` still accepts only productId/quantity per line: the database snapshots the current size/color, and SaleItem returns nullable `size`/`color` from those immutable snapshots. Later product edits never rewrite receipts. Migrations 197–203 add this support without changing previous migrations.

Migration 204 adds a separate Shopify safety correction: synced callback and HTTP results carry `catalogRevision`, the highest catalog revision generated before/at the completed adjustment. The pending-effect floor is the maximum of the prior floor, the locally known catalog revision and this remote floor. Delayed snapshots at or below that floor cannot release stock protection; a newer authoritative snapshot can. The connector invalidates in-progress imports across inventory adjustments, making that later revision meaningful.

Follow-up validation: 19 focused disposable-Postgres integration tests passed (local attributes, bulk import, Shopify including callback and HTTP delayed-catalog recovery), 70 unit tests passed, and the SQL suite passed with all 204 migrations applied twice. No deployments or live payments were performed.
