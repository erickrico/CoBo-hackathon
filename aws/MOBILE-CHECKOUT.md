# Public mobile checkout

`CoBo-mobile-checkout` runs independently of `CoBo-pilot` in us-east-2. The landing site at `www.cobo.run/app` and the gateway's own [/app](https://02a6bh02k7.execute-api.us-east-2.amazonaws.com/app) use the same production ledger. Each origin has separate local storage and history.

- The API accepts only catalog, create, status and history. Creation requires a confirmed amount from 1 to 3,000 MXN centavos and the live mode flag. The handler checks the current shop binding, merchant-owned Pey connection, stock and server prices before requesting a QR. A verified payment creates one order per store and may update inventory in Shopify and WooCommerce.
- The merchant, Shopify version, secondary WooCommerce URL and version, and Pey connection are pinned during deployment. If the owner reconnects either provider, verify ownership and update the binding explicitly. Keep the credential encrypted in the pilot ledger. Never copy merchant keys into the site, deployment package, logs or stack parameters.
- Public attempts are limited per minute to five per visitor, 25 per network address and 60 overall. Counters expire after an hour. The history index expires after eight days. The UI lists up to 50 recent sales per browser, excluding other visitors and native sales.
- A private function requests imports through the signed bridges and verifies WooCommerce stock and prices before issuing a QR. The public handler can invoke that function without access to either bridge signing secret. Catalog refreshes are coalesced. A stale cart cannot bypass the five-minute freshness check.
- The live QR expires after ten minutes. Reloading and retrying the original request reuse its idempotency key. A verified payment from Pey is required for a paid state. Leaving the page does not cancel a QR.

## Release and rollback

From the repository root, build and test with the project's pinned dependencies.

```sh
(cd apps/landing && npm ci && npm run build && node --test tests/*.test.mjs)
uv run --python 3.12 --with-requirements aws/requirements-dev.txt pytest -q aws/tests
uv run --python 3.12 --with-requirements aws/requirements-dev.txt python aws/checkout_stack.py /tmp/cobo-stack.json
python3 aws/package_checkout.py /tmp/cobo-checkout.zip
```

The packager prints the SHA-256 digest and includes only Python runtime files and the current service worker's public assets. Publish the zip under a new immutable key in the private CDK assets bucket. Review a change set for the mobile stack using the project's CloudFormation deployment role. Preserve the existing owner, payment connection, table, KMS key, store addresses, connection versions, connector origins and signing key references on ordinary updates. For the initial WooCommerce deployment, set `WooStore` to the verified store URL without a trailing slash and `WooVersion` to its connection version. Use the same `WooOrigin` and `WooBridgeKeyArn` as the pilot WooCommerce merchant function. Only the private function can read that secret. Roll back a release by restoring the previous asset key and template. To suspend new public requests, disable the mobile POST route. Existing provider QRs remain payable until expiry and the pilot's reconciliation worker continues processing them.

Verify both entry points, the installed app shell, catalog, a fresh visitor's empty history, and rejection of an over-limit request. A live QR creates a real ledger entry. Test with fixtures unless the store has authorized that specific live test. Never send a payment as part of a smoke test.
