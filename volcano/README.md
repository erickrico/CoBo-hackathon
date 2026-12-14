# CoBo backend (Volcano)

API contract: [`../contracts/cobo-api.md`](../contracts/cobo-api.md) ·
Existing-charge sharing: [`../docs/contracts/payment-sharing.md`](../docs/contracts/payment-sharing.md) ·
Design, research, test results and risks: [`../docs/backend/README.md`](../docs/backend/README.md).

The legacy application functions in CoBo-App and CoBo-Live-Pilot were retired on December 11, 2026. This directory retains their source and migrations for history and recovery; do not redeploy them as part of routine work. See [the retirement record](../docs/setup/volcano-legacy-retirement-20261211.md).

Volcano Auth, users, frontend callback pages, databases, and stored photos remain. Current native application requests use AWS. Do not delete either Volcano project or its auth resources. Always select the intended project explicitly; the global CLI default may belong to another project. Cloud mutations require explicit authorization.

```sh
npm ci                      # dev deps (pg, for tests only)
npm test                    # unit tests, no Docker
npm run test:sql            # schema tests in a throwaway Postgres container
npm run test:integration    # services + real schema + real Pey adapter (Docker)
npm run gen:migrations      # regenerate migrations/ from scripts/gen-migrations.js
```

Integration tests start their own `postgres:16-alpine` container (or use
`COBO_TEST_PG_URL`). They never touch the shared local Volcano stack, cloud,
or Pey; Pey is the adapter's demo client or its live client over scripted
fixture responses.

## Pending payments and push (v0.9, not deployed)

Contract and configuration: [`docs/contracts/pending-payments.md`](../docs/contracts/pending-payments.md).
`sales-pending` lists open/recent sales; `notifications-dispatch` delivers verified
outbox events through APNs (`functions/_shared/backend/apns.js`) only when
`COBO_PUSH_ENABLED=true` and the scoped `APNS_*` variables are valid. Live grants
stay single-sale unless an operator raises `max_sales`/`max_open_sales` AND the
deployment sets `COBO_LIVE_MULTI_CHARGE_ENABLED=true` (migrations 151–163).
