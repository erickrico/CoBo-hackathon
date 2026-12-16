# CoBo public website

The reviewed marketing page is `index.html`, `styles.css`, and `assets/`. A small Next.js wrapper serves its HTML verbatim as a prerendered response because Volcano frontends currently require Next.js. The separate dynamic `/p/<token>` payment page requires the server-only `COBO_PAYMENT_SHARE_RESOLVER_URL`; it never receives payment secrets or creates a charge. Missing or invalid resolver configuration returns HTTP 503 from `/p/status` and shows a retryable availability error.

```sh
npm ci
npm run build
npm start
```

`npm run build` copies CSS and assets into ignored `public/`. The original files remain authoritative. The merchant dashboard lives separately in `apps/web`.

## Mobile checkout

The production build also bundles `pwa/` into `public/app/`. The entry point is `/app`. The service worker caches only the public files named by the build, never the catalog, a receipt, or a payment QR. In the signed-in merchant area, open **Mi cuenta → Tienda en línea**. A merchant can connect multiple Shopify and WooCommerce stores, including several installations of the same provider. Use the public HTTPS address with the WordPress installation subdirectory if applicable. The provider handles authorization. The browser checks the verified binding and the completed catalog sync before displaying success.

A mixed basket shows one subtotal per store and one total in MXN. CoBo issues one QR to the merchant's configured payment account and submits independent orders after a verified payment. The receipt tracks each store's progress. There is no split payout. Mixed-store carts accept up to 50 product lines, with no tips or manual lines. If prices or inventory change, refresh the corresponding store and review the basket again.

The public checkout for Tienda de Erick uses a separate, fixed AWS gateway. Its API validates the approved Shopify and WooCommerce stores and the merchant’s Pey connection on the server and caps each real charge at 3,000 centavos. The web app never authenticates as the merchant. Only the current browser's visitor key can retrieve its sales. Clearing browser data loses those references. See [deployment notes](../../aws/MOBILE-CHECKOUT.md).

From the repo root, run `sh scripts/publicar-caja.sh --check` to build a clean export of the checked-out commit. To publish that commit from a Volcano session with access to CoBo-App, run `sh scripts/publicar-caja.sh`. This updates only the existing frontend and preserves the frontend's selected variables. Do not use an older ZIP after pulling.

## Existing shared payments

Before deployment, obtain approval for the exact HTTPS `payment-share-resolve` HTTP-mode invoke URL from the project holding the originating charge ledger. The website's **CoBo-App** project and **Live-Pilot** ledger are distinct: do not infer a same-project route or choose App as a fallback. Set `COBO_PAYMENT_SHARE_RESOLVER_URL` in the website project's variables to that approved URL, then explicitly select it when deploying. Preserve existing `COBO_AUTH_ANON_KEY` selection for the email recovery routes. Never select service keys or `all` variables for this frontend.

From the repository root, after verifying the linked website project and receiving deployment approval:

```sh
volcano cloud frontends deploy --name cobo --path apps/landing --framework nextjs --variable-scope scoped --variable COBO_PAYMENT_SHARE_RESOLVER_URL --variable COBO_AUTH_ANON_KEY
volcano cloud frontends get cobo
```

Wait for an active deployment and verify marketing HTML/assets, `/p/<invalid-token>` availability behavior and private headers, and an authorized existing-charge link from the correct ledger. Check payable QR/amount/merchant/expiry and verified terminal states without initiating a payment. Configure platform access-log path/body redaction and edge request limits before enabling backend sharing. Early-access email collection remains unimplemented.

For rollback, first disable backend share issuance through its deployment owner, then restore the prior approved frontend build and variable selection. Hiding a page does not cancel an issued provider QR or revoke saved images. Keep the known-good resolver target unchanged unless the ledger owner approves a replacement; verify existing links and private headers after any rollback. This source change does not deploy or enable the backend capability.

See [shared payment page design and tests](../../docs/design/shared-payment-page.md) and [public contract](../../docs/contracts/payment-sharing.md). From this directory, run `node --test tests/*.test.mjs`; enable disposable PostgreSQL integration with `COBO_PAYMENT_INTEGRATION=1 node --test tests/payment-integration.test.mjs`. No live payment is needed.

Live site: https://ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run/

Deployment verified: public HTML matches source and all 10 linked assets return HTTP 200.
