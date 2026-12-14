# Connector validation — 2026-12-02

Scope: only `integrations/shopify/**` modified. No branch changes, commits, pushes, deployments, secret retrieval, authenticated Shopify/AWS requests or account mutations.

## Executed

- `.venv/bin/pytest -q tests`: **34 passed**. Scripted real HTTP/GraphQL request shapes and durable recovery, plus SDK stubs and infrastructure assertions.
- `npm run synth`: **passed** using AWS CDK CLI `2.1149.0` / library `2.278.0`. Generated `cdk.out/CoBoShopifyConnector.template.json` locally (ignored). CDK printed only the informational unconfigured feature-flag notice.
- `.venv/bin/python -m compileall -q runtime`: **passed**.
- Python callback signature verified by the actual Node `volcano/functions/_shared/backend/shopify-transport.js`, including the fixed callback path and raw body.

## Evidence covered by tests

1. Paid order uses `BYPASS`, exact external `SALE` amount and explicit demo flag; only one adjustment uses the bound location/item and fresh expected stock. Duplicate paid intent performs no new remote mutations.
2. Order timeout enters unknown; empty search never recreates; exact existing order can be adopted.
3. Inventory timeout retries the identical persisted key/variables. At 23 hours it stops for review. CAS rejection never generates a fresh changed request.
4. Invalid location, changed default, tenant/shop/version mismatch, amount mismatch, unspecified tax and positive tip preserve the original paid intent and report attention. Stock conflict after creation retains the existing order, with safe later retry.
5. Catalog pagination, image fallback, exact cents, tracked stock/availability, completed snapshots and monotonic revisions. Inventory during pagination invalidates and restarts the snapshot; sale result records the catalog revision floor.
6. Method/path-bound bridge signature, changed-body/tenant replay rejection, timestamp skew and directional callback keys. Real Node verification accepts Python output.
7. Shopify raw-body webhook HMAC and durable dedupe; incoming stock values only request reread, never mutate the projection or payment authority directly.
8. OAuth merchant/shop/state binding, single-use expiry, expiring token exchange, encrypted token rotation, unknown refresh requiring reconnect, and permanent 1:1 shop binding after disconnect.
9. Conditional DynamoDB writes, strongly consistent reads and tenant/shop-bound KMS encryption context verified with botocore stubs. Lease contention blocks concurrent mutation; sweep repairs lost enqueue and terminal-result callback gaps.
10. Synthesized infrastructure contains retained/PITR DynamoDB, rotating KMS, Python Lambdas, signed/public route boundaries, SQS partial failures and minute recovery schedule.

## Not established

These tests do not prove real Shopify routing, external gateway rendering, fulfillment behavior, mutation atomicity, webhook delivery, token grants, or live inventory accounting. No real store exists for this task, and the known app version remains a placeholder. Basic validation is deliberately limited to non-taxable test assortment and zero tips; paid unsupported accounting is preserved with specific error codes.

Use [README.md](README.md) for exact callback/webhook URLs, scopes, environment/secret fields, deployment commands, signed operational import/retry entrypoints, supported accounting, bounded catalog limits, stable-egress gap, and the remaining real-account validation checklist. Deployment remains unperformed.
