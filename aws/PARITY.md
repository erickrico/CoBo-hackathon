# CoBo migration parity

Release baseline `cb37d7c` retains the 44 function names from `b3e1531`. The two November 25 Volcano PR30 deployment receipts each list 23 active functions. The column marked “PR30” refers to those receipts for CoBo-App and Live-Pilot. “Unlisted” means that current Volcano deployment status still needs a read from the target project. The December 7 AWS rehearsal verified the demo API and both connector stacks in `us-east-2`. The pilot was synthesized locally. [CoBo-App receipt](../docs/backend/pr30-backend-deployment.md) · [Live-Pilot receipt](../docs/backend/pr30-pilot-deployment.md) · [Volcano manifest](../volcano/volcano-config.yaml)

## Function entry points

Merchant routes use a Volcano access token and derive the owner from Volcano's account response. The public bridges authenticate connector callbacks. EventBridge invokes private jobs. Each group below lists the deployed function names or, for connector families, the two explicit prefixes and their suffixes.

| Volcano function names | Access | AWS owner and behavior | PR30 |
| --- | --- | --- | --- |
| `merchant-me`, `merchant-profile-upsert`, `merchant-settings-update`, `devices-register` | Merchant | Merchant Lambda, merchant profile and device registrations | Active |
| `account-delete` | Merchant | Merchant Lambda and private cleanup job archive data and release devices | Unlisted |
| `categories-list`, `categories-upsert`, `categories-archive`, `categories-reorder` | Merchant | Merchant Lambda, versioned catalog | Active |
| `products-list`, `products-upsert`, `products-archive` | Merchant | Merchant Lambda, versioned catalog | Active |
| `products-import` | Merchant | Merchant Lambda, CSV import receipt and atomic catalog publish | Unlisted |
| `product-photo-prepare`, `product-photo-attach`, `product-photo-remove` | Merchant | Merchant Lambda, upload tickets and private S3 objects | Active |
| `bank-account-submit`, `demo-controls`, `sales-create`, `sales-get`, `sales-list`, `sales-report` | Merchant | Merchant Lambda, demo ledger. Live operations require separate pilot settings and grants | Active |
| `sales-pending`, `sales-cancel` | Merchant | Merchant Lambda, owner-scoped pending sales and local cancellation | Unlisted |
| `sales-share` | Merchant | PaymentLinkIssue Lambda, eligible live charges only | Unlisted |
| `payment-share-resolve` | Public | PaymentLinkResolve Lambda, token lookup against the originating ledger | Unlisted |
| `pey-webhook` | Public, signed | Pilot webhook Lambda, authoritative provider readback and conditional settlement. Demo uses simulated payments | Active |
| `sheets-connect`, `sheets-sync`, `sheets-disconnect` | Merchant | MerchantSheets Lambda, KMS-encrypted refresh tokens | Unlisted |
| `shopify-connect`, `shopify-status`, `shopify-refresh`, `shopify-disconnect` and `woocommerce-connect`, `woocommerce-status`, `woocommerce-refresh`, `woocommerce-disconnect` | Merchant | Per-provider merchant Lambda calls its matching connector | Unlisted |
| `shopify-bridge`, `woocommerce-bridge` | Public, signed | Per-provider callback Lambda applies verified store changes | Unlisted |
| `notifications-dispatch` | Private | DispatchPush Lambda, per-device receipts. Push scheduling is disabled on the demo | Active |
| `reconcile-payments` | Private | ReconcileDemoPayments in demo, gated provider reconciliation in pilot | Active |
| `shopify-dispatch`, `woocommerce-dispatch` | Private | Per-provider dispatch jobs forward verified paid orders when enabled | Unlisted |

The totals are 36 merchant routes, four public routes and four private jobs. The pilot route check covers 40 HTTP entry points and all four jobs. The demo omits the live Pey webhook. Both hosted connector health endpoints returned 200 with the providers unconfigured. [Route check](tests/check_routes.py) · [AWS runtime routes](runtime/routes.py)

## Client and payment contracts

| Surface | Runtime and acceptance evidence |
| --- | --- |
| Native sign-in, refresh, verification and recovery | The iOS client uses Volcano Auth, Keychain and the registered callback. Its application URL selects the AWS API Gateway stage. Hosted sign-in, refresh and revocation require designated sessions. |
| Web landing, dashboard and merchant RPCs | The Next.js release image serves the landing page, static dashboard and same-origin `/api/rpc/[functionName]`. The local release image passed smoke checks. ECS deployment awaits the public demo auth key. |
| Web identity and callbacks | Volcano stays the issuer. Next.js handles `/api/auth/{signin,signup,session,logout,oauth/google}`, `/auth/oauth/google/authorize`, `/auth/{callback,web-callback}`, `/confirm`, `/confirm/resend`, `/confirm-email-change`, and `/reset`. Verify the associated-domain file and callback registrations on the eventual hosted origin. |
| Photo bytes | iOS uses the authorized API Gateway storage path. Web uses `/api/photos/upload` and `/api/photos/[...path]`. A 5 MiB fixture imported twice into private S3 produced one object version with matching bytes. The signed-out gateway returned 401 and anonymous S3 access returned 403. Two-merchant client upload and replacement are pending. |
| Pending sale, cancellation and late settlement | The hosted signed-out pending RPC returned 401. The two-merchant script exercises out-of-order settlement, cancellation, ownership, stock and reports once the designated sessions are available. |
| Payment links | The web page `/p/[token]` and status route `/p/status` require the approved resolver for the originating ledger. Demo sales are ineligible for payable links. A nonexistent token returned HTTP 404 on the isolated resolver. Valid historical links require the pilot ledger, original sharing key and verified bindings. |
| Store setup and callbacks | The Shopify and WooCommerce connectors expose distinct provider return and webhook or key-exchange routes. Hosted health passed for both. Completing store setup and paid-order delivery requires authorized test stores and matching return URLs. |

The existing public origin, Volcano merchant auth and production payment writer continue to serve released clients. The isolated demo endpoint and test results are tracked in [#39](https://github.com/erickrico/CoBo-app/issues/39). The two outstanding Volcano handoffs are [the public key](https://github.com/erickrico/CoBo-app/issues/47) and [designated merchant sessions](https://github.com/erickrico/CoBo-app/issues/48).
