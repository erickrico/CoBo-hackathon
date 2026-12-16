# CoBo WooCommerce connector

Python Lambda/API Gateway, DynamoDB CAS ledger, KMS-encrypted credentials, SQS with DLQ and scheduled recovery. Implements the [backend contract](../../docs/contracts/woocommerce-connected-pos.md) for a merchant-authorized store. This is working connector code with local synthetic Woo proof, **not a deployed public connector or live Pey proof**.

## Verified behavior

- Implements Woo `/wc-auth/v1/authorize` with `scope=read_write`; separate unsigned provider `POST /auth/keys` and browser `GET /auth/return`. Protocol unit tests pass; actual public approval remains unverified.
- The provider callback consumes a 256-bit, 10-minute nonce bound to authenticated merchant, exact installation URL and connection version. A single conditional write stores the callback fingerprint and KMS ciphertext before HTTP **200**. Identical callbacks are safe; altered, expired and superseded callbacks fail. Queue failure after durable acceptance is recovered by the sweep.
- Keys stay server-side. Authenticated REST reads verify MXN, global stock management and order-read access before emitting provisional connection evidence. Callback `key_permissions=read_write` is required; actual write capability is still subject to the installed user's capabilities and is proven by the local order test, not by a destructive setup probe.
- A pending attempt is replaceable. A permanent binding and import start only after backend's atomic provider/store acceptance returns `{accepted:true}` for that attempt. `{accepted:false}` clears usable keys. Verified bindings survive disconnect. Backend owns cross-provider atomic exclusivity; connectors own provider credentials and local serialization.
- Fixed configured HTTPS native return; provider query parameters, nonce and credentials are never forwarded. Browser success is never connection/payment authority.
- Exact URL allowlist by default. Set `AllowPublicStores=true` to let each merchant enter their own public HTTPS store domain and installation path. Both modes preserve installation subpaths, no userinfo/query/fragment/non-443 ports, public-address validation, DNS-pinned TCP connection with original-host TLS verification, and no redirects. REST credentials use Basic authentication headers only. No production localhost exception exists.
- Products and variations are paginated separately. Staged records are durable; `importedCount` counts persisted eligible rows, including eligible zero-stock rows. Signed progress callbacks update the native counter. Available rows and unavailable rows remain separate; a complete snapshot alone replaces the projection. Duplicate changed IDs and oversized proof catalogs fail closed (260 KB snapshot cap).
- Simple, published, explicitly non-taxable, tracked merchandise without backorders. Own-stock variations are behind `ALLOW_OWN_STOCK_VARIATIONS`; inherited/parent stock and inherited tax are excluded. Negative/null stock, unsupported precision, unsupported product types and non-MXN stores fail eligibility. Manual refresh is supported; webhooks are intentionally absent.
- `/v1/validate` reads current settings and selected products before QR; it reserves nothing. Paid worker repeats eligibility/price/stock checks. Tips, tax, mixed/invalid remote lines and inconsistent totals never produce an order.
- Exactly one **attempt** to `POST /orders` after durable `submitting`. `set_paid=true`, exact decimal line totals, external Pey transaction reference and immutable metadata. No product stock writes, status cycling, payment retries or generic remote idempotency assumptions.
- After possible submission, every error becomes unknown/reconciliation. Paginate orders, match exact correlation metadata, retrieve the unique candidate and compare currency, reference, method, paid status/date, line identities/quantities/subtotals/totals, taxes, discounts, shipping, fees and refunds. No match stays unknown; multiple/mismatched candidates require review. A known order is never replaced.
- `synced` requires exact order evidence plus each line's `_reduced_stock` marker and fresh nonnegative owned stock. If an installed controller hides markers, retain `order_recorded` / `stock_evidence_pending`. No current-stock delta alone is treated as proof. A local Woo 11.3.1 instance exposed the markers and passed.
- Partial catalog generations are invalidated before possible order effects. Serialized import/export and monotonic catalog floors preserve backend's pending-stock protection. This is not a storefront reservation or a zero-oversell guarantee.

## Setup (no deployment performed)

1. Use an authorized controlled HTTPS staging store with pretty permalinks, MXN, global stock enabled, known release/plugins, non-taxable fixtures and working REST routes. Configure its **exact base**, e.g. `https://store.example/wordpress`; do not strip the installation folder.
2. Install local tooling and synthesize:

   ```sh
   cd integrations/woocommerce
   python3 -m venv .venv
   .venv/bin/pip install -r requirements.txt
   npm ci --ignore-scripts
   .venv/bin/pytest -q
   npm run synth
   ```

3. The synthesized stack has parameters `AllowedStoreUrls`, `NativeReturnUrl`, `VolcanoCallbackUrl`, `AllowDemoSales` and `AllowOwnStockVariations`. Set `AllowPublicStores=true` for dynamic store URLs or supply an exact allowlist. A merchant must authorize their installation in WooCommerce before import. Deployment is a separate authorized operation; this task did not deploy.
4. Populate the stack-created Secrets Manager configuration with separately generated `requestSecret` and `callbackSecret` through a secure operator mechanism. Set matching backend secrets and connector URL. Never print or commit secret values. Provider credentials are generated by Woo approval and encrypted with the stack's KMS key; no consumer credential environment variable is needed.
5. Use the API Gateway origin as `PUBLIC_URL`. Woo gets `/auth/keys` as credential callback and `/auth/return` as return. `NativeReturnUrl` must be the real associated-domain HTTPS `/woocommerce/callback` page. `VolcanoCallbackUrl` must be the actual signed `woocommerce-bridge` endpoint. Examples in `.env.example` are placeholders, not active paths.
6. Backend supplies `{merchantId,storeUrl,attemptId,attemptExpiresAt}` to signed `/v1/auth/start`. Native opens the returned `authorizeUrl`, then refreshes backend status. Callback provisional connected events include the same `attemptId`; backend must return explicit boolean `accepted` after its transaction, including idempotent replay. Never return acceptance before finalizing the provider/store slot.
7. Start/manual refresh queues a complete catalog import. Enable demo intents only for the isolated test store. Enable own-stock variations only after confirming child/sibling/parent stock on the target store; local proof does not qualify every plugin configuration.

Internal routes are POST `/v1/auth/start`, `/v1/status`, `/v1/import`, `/v1/disconnect`, `/v1/validate`, `/v1/sales`, `/v1/sales/retry`. They require method/path/raw-body-bound `X-CoBo-*` HMAC and durable request-ID digest checks. Provider `/auth/keys` deliberately does not require this HMAC. Errors are JSON `{errorCode}` and never echo upstream bodies. There is no anonymous paid-intent route, manual-key intake UI, generic product-write route or webhook.

## Operations and limitations

DynamoDB retains sale/dedupe/binding history; no TTL deletes a sale guard. Nonce expiration is checked by application code. The minute sweep repairs callback/queue gaps and unfinished work. SQS visibility is 15 minutes; locks are 180 seconds, longer than the longest 120-second worker deadline. DLQ alarms need operator monitoring. Do not enable API request/body tracing or log headers/secrets. Small proof scans and snapshots are intentionally bounded; this is not a large-catalog indexing design.

401/403 clears usable keys and blocks further connected work, while preserving paid queued/unknown intents. Reconnection remains to the same verified store and never resets a submitted ledger. Manual disconnect deletes usable local credential copies; revocation at WooCommerce → Settings → Advanced → REST API is a separate merchant action. KMS ciphertext may remain in retained backups; operational crypto/key retention policy is required before production.

Order creation may invoke configured fulfillment/email/plugin hooks. No email-suppression guarantee exists. Unknown reconciliation is read-only, including after an empty scan. There is no manual “create again” control. Missing stock markers remain pending; do not force `synced` to make a demo green.

## Isolated local proof

[Local store setup](../../docs/setup/woocommerce-test-store.md) owns `dev-store/`. `local_proof.py` is **outside the Lambda runtime** and accepts only `http://127.0.0.1:18888`; it signs OAuth1 HMAC-SHA256 in headers for that HTTP-only fixture. It cannot target another host and permits only GET and POST `/orders`. It consumes a mode-0600 ignored credential file without printing credentials.

By default this command runs a **read-only preflight**, including real paged catalog import into the temporary ledger and fixture eligibility/price checks. Add `--create-orders` to create **two synthetic paid Woo orders**, no Pey charge:

```sh
integrations/woocommerce/.venv/bin/python integrations/woocommerce/local_proof.py \
  --credentials .local/woocommerce-test-store/credentials.json \
  --fixtures .local/woocommerce-test-store/fixtures.json \
  --report integrations/woocommerce/LOCAL_PROOF.json --create-orders
```

The latest run is recorded in [LOCAL_PROOF.json](LOCAL_PROOF.json): normal order 18 and lost-response order 19; exact accounting, one decrement per purchased fixture, unchanged variation sibling/parent, duplicate dispatch without a second create, and reconciliation after a serialized ledger restart. Success requires `synced`, including stock markers; `order_recorded` is insufficient. Every fixture is checked after both orders, without resetting stock. This tests real Woo HTTP/order/stock behavior with an in-memory ledger snapshot; AWS persistence and public authentication remain separate proof. See the [acceptance and backend handoff](../../docs/research/woocommerce-real-testing.md).

## Current official references

Checked 2026-12-02/03: [authentication](https://developer.woocommerce.com/docs/apis/rest-api/authentication/), [WC_Auth implementation](https://raw.githubusercontent.com/woocommerce/woocommerce/trunk/plugins/woocommerce/includes/class-wc-auth.php), [products](https://developer.woocommerce.com/docs/apis/rest-api/v3/products/), [variations](https://developer.woocommerce.com/docs/apis/rest-api/v3/product-variations/), [orders](https://developer.woocommerce.com/docs/apis/rest-api/v3/orders/), [stock implementation](https://raw.githubusercontent.com/woocommerce/woocommerce/trunk/plugins/woocommerce/includes/wc-stock-functions.php). Runtime uses authenticated Woo `wc/v3`, not Store API. Upstream trunk is not a compatibility promise for the merchant's installed release.
