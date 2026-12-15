# CoBo — Cobro Bonito

CoBo is a point of sale for small businesses in Mexico, with a native iPhone/iPad app and a mobile web checkout for hackathon review. Sell from a Shopify catalog or enter a quick amount, generate a CoDi QR through Pey, and track the payment result and sale.

**Public source:** [CoBo-hackathon](https://github.com/erickrico/CoBo-hackathon) · **Website and demo:** [www.cobo.run](https://www.cobo.run/) · **Judge instructions:** [Testing CoBo](docs/testing/judge-guide.md) · **Contact:** hey@erickri.co

## Open the judge checkout

Open **[www.cobo.run/app](https://www.cobo.run/app)** on a phone. The page and PWA manifest are publicly accessible, verified December 15, 2026; the **[AWS fallback](https://02a6bh02k7.execute-api.us-east-2.amazonaws.com/app)** remains a backup entry point. No TestFlight invitation is needed. Erick’s store remains accessible without merchant login. The simulated web checkout has been removed. Installation in Safari on a physical iPhone still needs confirmation.

- **Probar la tienda de Erick:** browse the authorized Shopify catalog and create real CoDi charges to that store, capped at **$30 MXN per charge** on the server. Agree the exact test amount before generating a QR. This is a real store checkout, not a free simulation.

The web app now also includes a separate merchant flow: Google/email login, profile, capability-gated Pey activation or skip, the merchant’s own Pey key in Settings, Shopify authorization/import or a blank catalog, and their own Caja/sales. Merchant sessions use isolated HttpOnly cookies; keys are not stored in browser storage. Erick’s trial remains a single-store checkout with separate visitor history. Live pilot sign-in and read-only merchant APIs were verified; the browser Google sign-in round trip was also verified in production. Fresh-account bank/key/store setup remains an acceptance check. The web visuals approximate the native app and respect reduced motion; Safari haptics and device-tilt effects are not provided.

The December 15 web release adds visible loading states, retained content during refresh, iOS-style compact navigation on scroll, and a shader-only welcome background. Build and regression tests passed; the deployed assets were verified against the merged release.

## Current state

The app includes Google/email sign-in, merchant-owned Pey API-key setup, Shopify authorization and product import, quick charges, QR payment status, sales history, and catalog refresh. The live pilot uses **AWS for application data and payments**, **Volcano Auth for identity**, and **Volcano for the public website and authentication callback pages**. The previous Volcano application functions have been retired; their source remains for reference.

A working live flow depends on the deployed backend enabling payments and commerce for the account. Source code and a successful build alone do not establish that a fresh judge account is activated. TestFlight external distribution is being prepared; no public install link is confirmed in this document yet. See the testing guide for access status and acceptance checks.

- **Pey:** Each merchant connects their own live API key and confirms ownership of the linked CoDi account. Keys are submitted to the authenticated backend and stored encrypted server-side; no shared receiving account or payment secret is embedded in the app.
- **Shopify:** Authorize an eligible store you control, import its catalog, then use Caja. Availability for arbitrary external stores depends on Shopify app distribution and is not yet verified. Confirmed paid sales can be dispatched to the connector for order/inventory synchronization; inspect the resulting store order and inventory before claiming synchronization succeeded.
- **WooCommerce:** Connector implementation and a reproducible local test store are included. It was unavailable in the last recorded pilot check; treat it as unavailable until the deployed status and public store connectivity are verified.
- **Demo:** The default source configuration uses a local fixture with a visible DEMO label and non-payable QR codes. It is separate from the live pilot and cannot prove a real payment.

## Try CoBo

Start with the [Spanish judge walkthrough](docs/testing/judge-guide.md) for the public checkout and merchant onboarding. The guide also documents native installation, sign-in, Pey setup, Shopify import, and expected results. Native merchant setup uses your own account and store or separately supplied reviewer access; do not share the developer's login or Pey key.

The web checkout provides a review path without installing iOS. It also includes merchant sign-in and account/integration setup, subject to backend permissions.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/ios/` | Native SwiftUI app, Xcode project, assets, tests and release tooling |
| `apps/landing/` | Public website, mobile checkout PWA, and authentication/Shopify return pages |
| `aws/` | Current application API, payment reconciliation, infrastructure and tests |
| `integrations/shopify/` | Shopify OAuth, catalog, orders and inventory connector |
| `integrations/woocommerce/` | WooCommerce connector and reproducible local test store |
| `integrations/woocommerce/dev-store/` | Docker setup and fixture catalog; local credentials stay untracked |
| `volcano/` | Historical application backend and migration/fixture tests; do not redeploy retired functions |
| `apps/web/` | Separate merchant dashboard prototype |
| `contracts/` | Client/backend contracts |
| `docs/testing/` | Judge walkthrough and release acceptance |
| `mobile/` | Earlier Expo experiment; not the current native app |

## Build and test

Open `apps/ios/CoBo.xcodeproj` in Xcode and select the CoBo scheme. The committed default runs in demo mode. Live distribution requires the operator's ignored configuration and signing setup; the public repository does not supply secrets.

```sh
cd apps/ios
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  xcodebuild -project CoBo.xcodeproj -scheme CoBo \
  -destination 'platform=iOS Simulator,name=iPhone 17e' \
  -derivedDataPath build/DerivedData -only-testing:CoBoTests test
```

Choose an installed simulator if its name differs. See [iOS instructions](apps/ios/README.md) and [AWS instructions](aws/README.md) for configuration details. Some older design/QA documents describe earlier milestones; use this README and the judge guide for the current release status.

From the repository root:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r aws/requirements-dev.txt
pytest -q aws/tests
pytest -q integrations/shopify/tests
pytest -q integrations/woocommerce/tests
npm ci --prefix apps/landing
node --test apps/landing/tests/*.test.mjs
npm run build --prefix apps/landing
```

These tests use fixtures and do not initiate real charges. On December 14, 2026, the consolidation release passed 397 native iOS tests (3 skipped, 0 failures), 38 AWS tests, and 70 landing tests (1 skipped), plus the production website build and GitHub checks. These results validate code, not external TestFlight access or fresh-account backend readiness.

## Deployment and contributions

Deployments and TestFlight releases are explicit operations; committing code does not publish the website, change AWS configuration, or install the app. Never commit populated environment files, API keys, private signing keys, review passwords, or merchant data. Public anonymous client configuration is distinct from server credentials.

Use the [contribution guide](CONTRIBUTING.md). Preserve merchant isolation, integer-centavo arithmetic, signed webhook verification, idempotency, and explicit handling of uncertain payment outcomes. A generated QR is not proof of payment. Leaving a QR screen or cancelling a local sale does not revoke a QR at Pey.
