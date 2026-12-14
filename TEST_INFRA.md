# CoBo Opaque-Box E2E Test Infrastructure (`TEST_INFRA.md`)

Authoritative specification for the CoBo-app requirement-driven, opaque-box End-to-End (E2E) test suite under `tests/e2e/`, covering all 22 features (`F1`–`F22`) across GitHub issues `#18`–`#27`.

---

## 1. Architecture & Opaque-Box Principles

### 1.1 System Topology

```text
node tests/e2e/run.mjs [--tier 1|2|3|4|all] [--smoke] [--list] [--count] [--strict]
  │
  ├── lib/db.mjs                 ──▶ Throwaway Docker postgres:16-alpine (`cobo-e2e-pg-<pid>-<hex>`)
  │                                  Ephemeral `-p 127.0.0.1::5432` (NEVER port 5432)
  │                                  Applies `volcano/tests/sql/auth-shim.sql` + sorted `volcano/migrations/*.sql`
  │                                  Grants `app_user` privileges on tables, views, and sequences
  │
  ├── lib/external-emulators.mjs ──▶ Ephemeral local HTTP/HTTP2 doubles for 3rd-party services ONLY:
  │                                  1. Pey Live/Sandbox API (`https://api[.dev].pey.mx` via worker rewrite)
  │                                  2. Dual APNs HTTP/2 TLS (`api[.sandbox].push.apple.com`, ES256 JWT)
  │                                  3. Google OAuth + Google Sheets v4 API
  │
  ├── lib/volcano-emulator.mjs   ──▶ Ephemeral HTTP server (`127.0.0.1:0`):
  │   + lib/function-worker.cjs      • `/databases/:db/query/{select,insert,update,delete}` (real PG + RLS)
  │                                  • `/storage/product-photos/*` (owner-prefix policy + MIME/size checks)
  │                                  • `/auth/*` (HS256 JWTs w/ `project_id` + `session_id`, all 19 routes)
  │                                  • `/functions/:name/invoke` & `/http-functions/:name` running
  │                                    UNMODIFIED `volcano/functions/*.js` inside env-profile-keyed
  │                                    `worker_threads` (preserving `deps.js` per-mode singleton caching)
  │
  ├── lib/bff-server.mjs         ──▶ Real `apps/landing/` Next.js server (`next start -H 0.0.0.0 -p 0`, client URL `http://127.0.0.1:<port>`)
  │                                  `-H 0.0.0.0` aligns `apps/landing/lib/bff-http.mjs` `Host`-header origin check
  │                                  Pointed at `VOLCANO_API_URL` & `COBO_AUTH_ANON_KEY`; cross-process build lock in `os.tmpdir()`
  │                                  Plus `createCookieJar()` and `bffFetch()`
  │
  ├── lib/browser.mjs            ──▶ `playwright-core` + headless Chromium (`1440x900` default)
  │                                  Pre-M6: `apps/web/` static server + same-origin BFF reverse proxy
  │                                  Post-M6: auto-detects `/dashboard` or `/app` on BFF
  │
  ├── lib/fixtures.mjs           ──▶ Deterministic Banxico CLABEs, >=12B JPEG/PNG/HEIC/AVIF magic bytes,
  │                                  ES256 APNs keys, Standard Webhooks signer, RFC-4180 CSV builder
  │
  ├── lib/env.mjs                ──▶ `acquireSharedEnv()` & `createE2EContext()` lifecycle + control bridge
  └── lib/infra-smoke.test.mjs   ──▶ 5-part infrastructure smoke suite (`--smoke` only)
```

### 1.2 Opaque-Box SUT Boundary & Anti-Stub Rules

| Layer | Treatment | Rule |
|---|---|---|
| `volcano/functions/*.js`, `_shared/**`, `migrations/*.sql` | **Real SUT (never mocked/stubbed)** | Executed unmodified inside isolated `worker_threads` against real PostgreSQL 16 + RLS. Missing functions MUST fail naturally with HTTP `404`. |
| `apps/landing/` (Next.js BFF, `/api/*`, `/auth/*`, `/email-change`) | **Real SUT (never mocked/stubbed)** | Executed as a real `next start` process over loopback HTTP with `HttpOnly` cookies and CSRF origin checks. Missing routes fail naturally with `404`. |
| `apps/web/` (Desktop merchant dashboard) | **Real SUT (never mocked/stubbed)** | Loaded in real headless Chromium via Playwright with console/page error capture. |
| Volcano Platform (`/auth/*`, `/databases/*`, `/storage/*`, `/functions/*`) | **Platform Emulator (`volcano-emulator.mjs`)** | Faithful wire-protocol implementation backed by real PostgreSQL 16 (`app_user` RLS + `postgres` service role). |
| Pey API, Apple APNs HTTP/2, Google OAuth & Sheets v4 | **External 3rd-Party Test Doubles (`external-emulators.mjs`)** | Only external third-party services outside CoBo-app are emulated locally; `function-worker.cjs` rewrites upstream `fetch` and `http2.connect` targets inside the worker isolate so CoBo code runs untouched. |

### 1.3 Host & Shared Stack Isolation

- **Never touches `volcano-postgres` (`5432`) or `volcano-server` (`8000`, `8002`, `8080`):**
  - `db.mjs` names every container `cobo-e2e-pg-${pid}-${hex}` and binds `-p 127.0.0.1::5432` (random ephemeral host port resolved via `docker port`).
  - `assertSafePgUrl()` throws immediately if a local `:5432` URL is passed without explicit `COBO_ALLOW_EXTERNAL_PG=1`.
- **Host env var stripping:** `run.mjs` strips host `VOLCANO_*`, `PEY_*`, `APNS_*`, `GOOGLE_*`, `PG*`, `DATABASE_URL`, and non-E2E `COBO_*` variables before booting or spawning test workers.
- **Guaranteed teardown:** `run.mjs` and `env.mjs` clean up Docker containers (`docker rm -f`), HTTP/HTTP2 servers, worker threads, Next.js child processes, and Playwright browsers in `finally` blocks and on `SIGINT`/`SIGTERM`.

---

## 2. Harness Modules & `env.mjs` API

### 2.1 Module Responsibilities (`tests/e2e/lib/`)

| File | Responsibility |
|---|---|
| `db.mjs` | Throwaway `postgres:16-alpine` lifecycle (`startE2EDb` / `startTestDb`), dynamic sorted `volcano/migrations/*.sql` + `auth-shim.sql`, `app_user` table/view/sequence grants, `information_schema.columns` type cache, `withUserRole`, `grantPilot`, `resetAll`, `clearUser`. |
| `volcano-emulator.mjs` | Local HTTP/1.1 Volcano emulator (`startVolcanoEmulator`): `/databases/app/query/{select,insert,update,delete}`, `/storage/product-photos/*`, `/auth/*` (all 19 routes + HS256 JWTs with `project_id` & `session_id`), `/functions/:name/invoke`, `/http-functions/:name`, and env-profile-keyed `worker_threads` pool. |
| `function-worker.cjs` | Worker script executed per env profile (`sha256(canonicalEnv)`), rewriting `fetch` (`api[.dev].pey.mx`, `oauth2/accounts/www/sheets.googleapis.com`) and `http2.connect` (`api[.sandbox].push.apple.com`) before requiring `volcano/functions/<name>.js`. |
| `external-emulators.mjs` | `startPeyEmulator`, `startApnsEmulator` (dual sandbox + prod TLS HTTP/2 servers verifying ES256 `ieee-p1363` JWTs), `startGoogleEmulator` (OAuth2 + Sheets v4), and `startExternalEmulators`. |
| `bff-server.mjs` | `isLandingBuildStale`, `ensureLandingBuilt` (cross-process `os.tmpdir()` build lock + stale re-check), `startBffServer` (`next start -H 0.0.0.0 -p <ephemeral>`, client URL `http://127.0.0.1:<port>` matching `apps/landing/lib/bff-http.mjs` `Host`-header origin resolution), `createCookieJar`, `bffFetch` (automatic `Origin`/`Sec-Fetch-Site` + cookie jar). |
| `browser.mjs` | `resolvePlaywrightCorePath`, `resolveChromiumExecutable` (reading `browsers.json` + `ms-playwright` cache + system Chrome), `startWebProxyServer`, `resolveDashboardUrl`, `launchBrowser`. |
| `fixtures.mjs` | `computeClabeCheckDigit`, `generateClabe`, `invalidClabe`, `makeJpegBytes`, `makePngBytes`, `makeHeicBytes`, `makeAvifBytes`, `makeSpoofedTextBytes`, `generateApnsKeyPair`, `generateWebhookSecret`, `signPeyWebhook`, `makeCsv`, `makeMerchantProfile`, `makePassword`, `makeEmail`. |
| `env.mjs` | `bootE2EStack`, `startControlServer`, `acquireSharedEnv`, `createE2EContext` supporting both `COBO_E2E_SHARED_MANAGED=1` (via `run.mjs`) and standalone `node --test <file>`. |
| `infra-smoke.test.mjs` | 5-test infrastructure smoke verification (`--smoke`). Never counted in Tiers 1–4. |

### 2.2 `createE2EContext(opts)` Surface

```js
import { createE2EContext } from '../lib/env.mjs';

const ctx = await createE2EContext();
try {
  const user = await ctx.createAuthUser();
  const me = await ctx.invokeFunction('merchant-me', {}, { accessToken: user.accessToken });
  const res = await ctx.bff.signIn(user.email, user.password);
  const page = await ctx.openDashboardPage();
  page.assertNoRuntimeErrors();
} finally {
  await ctx.cleanup();
}
```

Available helpers on `ctx`:
- **Database:** `dbQuery(sql, params)`, `withUserRole(userId, fn)`, `grantPilot(userId, clabe, amountCents)`
- **Auth & Functions:** `createAuthUser(opts)`, `signInAuthUser(email, password)`, `invokeFunction(name, payload, opts)`, `invokeWebhook(rawBody, headers, opts)`, `sendSignedPeyWebhook(eventPayload, opts)`, `invokeCron(name, opts)`
- **Env Profiles:** `liveSandboxEnv(extra)`, `liveProdEnv(extra)`, `unconfiguredEnv(extra)`
- **Storage:** `storage.upload(path, bytes, opts)`, `storage.download(path, opts)`, `storage.list(prefix, opts)`, `storage.remove(path, opts)`
- **BFF Client:** `bff.jar`, `bff.fetch(path, init)`, `bff.signUp(...)`, `bff.signIn(...)`, `bff.logout()`, `bff.session()`, `bff.rpc(fn, payload, init)`, `bff.uploadPhoto(path, bytes, opts)`, `bff.downloadPhoto(path, init)` (also `ctx.bffFetch`, `ctx.createCookieJar`)
- **Browser:** `openDashboardPage(opts)`, `openLandingPage(path, opts)` (lazy Chromium launch)
- **Emulator Controls (async, work in both standalone and `run.mjs` managed mode):** `pey.*`, `apns.*`, `google.*`, `authAdmin.*`, `storageAdmin.*`
- **Fixtures & Lifecycle:** `fixtures`, `urls`, `keys`, `cleanup()`

#### Seeding Aged Storage Objects (`ctx.storageAdmin.seedObject`) for `F4` / `T4-04`

```js
await ctx.storageAdmin.seedObject({
  bucket: 'product-photos',
  name: `${user.userId}/products/${productId}/${uploadId}.jpg`,
  ownerId: user.userId,
  isPublic: false,
  mimeType: 'image/jpeg',
  bytes: ctx.fixtures.makeJpegBytes(),
  createdAt: '2025-01-01T00:00:00.000Z', // optional ISO-8601 / Date / epoch ms
  updatedAt: '2025-01-01T00:00:00.000Z', // defaults to createdAt when omitted
});
```

- `createdAt` and `updatedAt` allow `F4` (`sweepAbandonedPhotos` inside `reconcile-payments`) and `T4-04` to seed stale unreferenced objects past the minimum grace period without sleeping.
- `bytes` accepts `Buffer`, `Uint8Array`, `ArrayBuffer`, byte arrays, or base64 strings consistently in both standalone and `run.mjs` managed mode; `ctx.storageAdmin.getObject(name, bucket)` always returns `bytes` as a `Buffer`.

#### Non-Demo Full-Stack BFF + UI Stacks (`bootE2EStack({ defaultEnv })`, e.g. `T4-11`)

`createE2EContext({ defaultEnv })` injects `x-volcano-e2e-env` on `ctx.invokeFunction()` and `ctx.invokeWebhook()`, **not** on `ctx.bff.*` or Playwright browser requests (because `apps/landing/` runs unmodified SUT code and does not forward test-only env override headers).

For full-stack BFF + UI tests requiring `sandbox`, `production`, or `unconfigured` mode (such as `T4-11`), boot an isolated stack with `bootE2EStack({ peyApiKey?, defaultEnv })` (or `createE2EContext({ forceStandalone: true, defaultEnv })`):

```js
import { bffFetch, createCookieJar } from '../lib/bff-server.mjs';
import { launchBrowser, resolveDashboardUrl } from '../lib/browser.mjs';
import { bootE2EStack } from '../lib/env.mjs';

const peyApiKey = 'pey_e2e_sandbox_key';
const stack = await bootE2EStack({
  peyApiKey,
  defaultEnv: {
    PEY_MODE: 'live',
    PEY_ENVIRONMENT: 'sandbox',
    PEY_BASE_URL: 'https://api.dev.pey.mx',
    PEY_API_KEY: peyApiKey,
  },
});
const browser = await launchBrowser();
try {
  const jar = createCookieJar();
  // Use bffFetch(stack.urls.bff, ..., { jar }), stack.bridges.*, and
  // browser.openPage(await resolveDashboardUrl(stack.urls.bff, stack.urls.web))
} finally {
  await browser.close();
  await stack.stop();
}
```

Presets for `defaultEnv`:
- **`unconfigured`**: `{ PEY_MODE: '', PEY_ENVIRONMENT: '', PEY_BASE_URL: '', PEY_API_KEY: '' }`
- **`sandbox`**: `{ PEY_MODE: 'live', PEY_ENVIRONMENT: 'sandbox', PEY_BASE_URL: 'https://api.dev.pey.mx', PEY_API_KEY: peyApiKey }`
- **`production`**: `{ PEY_MODE: 'live', PEY_ENVIRONMENT: 'production', PEY_BASE_URL: 'https://api.pey.mx', PEY_API_KEY: peyApiKey }`

---

## 3. Feature Inventory & Coverage Matrix (`F1`–`F22`, `N = 22`)

Every feature from `PROJECT.md` must have at least 5 Tier 1 tests and 5 Tier 2 tests:

| # | Feature | Issue | Milestone | Primary Entry Points | Tier 1 IDs | Tier 2 IDs |
|---|---|---|---|---|---|---|
| `F1` | `sales-report` Period, Tip & Category Reporting | #18, PR #28 | M1 | `sales-report.js`, `sales.js`, `periods.js`, `tips.js`, `categories-*.js`, `merchant-settings-update.js` | `T1-F01-01`..`05+` | `T2-F01-01`..`05+` |
| `F2` | Server-Side Stock Summary (`lowStockCount`, `outOfStockCount`) | #18, #25 | M1 | `sales-report.js`, `product_stock_counts` view | `T1-F02-01`..`05+` | `T2-F02-01`..`05+` |
| `F3` | Bulk CSV Product Import Backend (`products-import`) | #26 | M1 | `products-import.js`, `catalog.js`, `product_imports` | `T1-F03-01`..`05+` | `T2-F03-01`..`05+` |
| `F4` | Abandoned Product-Photo Upload Sweeper | #19 | M2 | `storage.js`, `photos.js`, `jobs.js`, `reconcile-payments.js` | `T1-F04-01`..`05+` | `T2-F04-01`..`05+` |
| `F5` | APNs HTTP/2 Push Notification Sender | #20 | M2 | `apns.js`, `jobs.js`, `notifications-dispatch.js`, `devices-register.js` | `T1-F05-01`..`05+` | `T2-F05-01`..`05+` |
| `F6` | Portal-Registered Pey Bank Account Import | #21 | M3 | `merchant.js` (`importExistingBankAccount`), `jobs.js` | `T1-F06-01`..`05+` | `T2-F06-01`..`05+` |
| `F7` | Email-Change Verification Flow & Email Sync | #22 | M3 | `apps/landing/app/email-change/**`, `merchant.js` (`getMe`/`upsertProfile`) | `T1-F07-01`..`05+` | `T2-F07-01`..`05+` |
| `F8` | Self-Service Account Deletion & Anonymization | #22 | M3 | `account-delete.js`, `merchant.js`, `storage.js` | `T1-F08-01`..`05+` | `T2-F08-01`..`05+` |
| `F9` | Orphan Payment `saleId` Tracking & Settlement Diagnostics | #23 | M3 | `pey/schemas.js`, `payments.js`, `sales.js`, `jobs.js` | `T1-F09-01`..`05+` | `T2-F09-01`..`05+` |
| `F10` | Diacritic-Insensitive Holder-Name Norm & Multi-Merchant Terms Hook | #21, #23 | M3 | `sales.js`, `jobs.js`, `merchant.js`, `merchant-eligibility.js` | `T1-F10-01`..`05+` | `T2-F10-01`..`05+` |
| `F11` | Web BFF Auth Session Layer | #24 | M4 | `POST /api/auth/{signin,signup,logout}`, `GET /api/auth/session`, `session.mjs` | `T1-F11-01`..`05+` | `T2-F11-01`..`05+` |
| `F12` | Web Google OAuth Callback | #24 | M4 | `GET /auth/oauth/google/authorize`, `GET /api/auth/oauth/google`, `GET /auth/web-callback` | `T1-F12-01`..`05+` | `T2-F12-01`..`05+` |
| `F13` | Authenticated Function RPC Proxy | #24–#27 | M4 | `POST /api/rpc/[functionName]` | `T1-F13-01`..`05+` | `T2-F13-01`..`05+` |
| `F14` | Private Product-Photo Proxy (Download & Upload) | #24, #25 | M4 | `GET /api/photos/[...path]`, `POST /api/photos/upload` | `T1-F14-01`..`05+` | `T2-F14-01`..`05+` |
| `F15` | Google Sheets Schema, Incremental OAuth & Sync Backend | #27 | M5 | `sheets-connect.js`, `sheets-sync.js`, `sheets-disconnect.js`, `merchant_integrations` | `T1-F15-01`..`05+` | `T2-F15-01`..`05+` |
| `F16` | Desktop Auth/Onboarding Gate & Environment Banners | #25 | M6 | `apps/web/` + BFF auth/profile gate, `/demo` isolation | `T1-F16-01`..`05+` | `T2-F16-01`..`05+` |
| `F17` | Desktop Caja (Summary, Cart, Quick Charge & CoDi QR Modal) | #25, #18 | M6 | `apps/web/` Caja view -> `sales-create`, `sales-get`, `demo-controls` | `T1-F17-01`..`05+` | `T2-F17-01`..`05+` |
| `F18` | Desktop Productos (CRUD, Stock & Photo Upload) | #25 | M6 | `apps/web/` Productos view -> `products-*`, `product-photo-*`, `/api/photos/*` | `T1-F18-01`..`05+` | `T2-F18-01`..`05+` |
| `F19` | Desktop Ventas (Period/Status Filters & Detail) | #25, #18 | M6 | `apps/web/` Ventas view -> `sales-report`, `sales-list`, `sales-get` | `T1-F19-01`..`05+` | `T2-F19-01`..`05+` |
| `F20` | Desktop Ajustes (Email, Profile, CLABE Bank & Demo Controls) | #25 | M6 | `apps/web/` Ajustes view -> `merchant-*`, `bank-account-submit`, `demo-controls` | `T1-F20-01`..`05+` | `T2-F20-01`..`05+` |
| `F21` | Desktop Bulk CSV Import UI | #26 | M6 | `apps/web/` Productos `"Importar CSV"` modal -> `products-import` | `T1-F21-01`..`05+` | `T2-F21-01`..`05+` |
| `F22` | Desktop Google Sheets Sync UI | #27 | M6 | `apps/web/` Ajustes & Productos Sheets sync card -> `sheets-*` | `T1-F22-01`..`05+` | `T2-F22-01`..`05+` |

---

## 4. 4-Tier Methodology, Thresholds & Naming Conventions

### 4.1 Minimum Thresholds

| Tier | Directory | Scope | Minimum Count |
|---|---|---|---|
| Tier 1 | `tests/e2e/tier1/*.test.mjs` | Feature coverage (`>= 5` tests per `F1`–`F22`) | **`>= 110`** |
| Tier 2 | `tests/e2e/tier2/*.test.mjs` | Boundary, validation, security & corner cases (`>= 5` tests per `F1`–`F22`) | **`>= 110`** |
| Tier 3 | `tests/e2e/tier3/*.test.mjs` | Cross-feature pairwise combinations (`F<x>+F<y>`) | **`>= 22`** |
| Tier 4 | `tests/e2e/tier4/*.test.mjs` | Real-world end-to-end merchant scenarios | **`>= 11`** |
| **Total** | `tests/e2e/tier{1,2,3,4}/*.test.mjs` | **Complete opaque-box E2E suite (excludes `lib/infra-smoke.test.mjs`)** | **`>= 253`** |

### 4.2 Required Test Naming Regexes

Tests MUST include their canonical prefix in the `node:test` case name so `run.mjs --list` and `--count` audit coverage automatically:

- **Tier 1:** `T1-F<01..22>-<NN>: <description>` (regex: `/\bT1-F(0[1-9]|1[0-9]|2[0-2])-\d{2,}\b/`)
- **Tier 2:** `T2-F<01..22>-<NN>: <description>` (regex: `/\bT2-F(0[1-9]|1[0-9]|2[0-2])-\d{2,}\b/`)
- **Tier 3:** `T3-<NN> (F<x>+F<y>): <description>` (regex: `/\bT3-\d{2,}\b/`)
- **Tier 4:** `T4-<NN>: <description>` (regex: `/\bT4-\d{2,}\b/`)

### 4.3 Tier 4 Real-World Scenarios (`T4-01`..`T4-11+`)

1. **`T4-01`**: New merchant email signup → profile onboarding → demo bank submit & activate → first itemized sale → QR → simulate payment → stock decrement & Ventas detail.
2. **`T4-02`**: Google OAuth web login (`state` CSRF + `/auth/web-callback`) → reload persistence → Caja quick charge → token expiry auto-refresh → logout revocation.
3. **`T4-03`**: Bulk CSV import (`dry_run` error fix → `apply`) → product photo prepare/upload/attach/proxy view → itemized sale + `sales-report` category summary.
4. **`T4-04`**: Photo lifecycle end-to-end: upload → attach → replace/archive → abandoned unattached photo past grace period swept by `reconcile-payments` while referenced & archived photos stay intact.
5. **`T4-05`**: Google Sheets incremental OAuth connect → initial sync (`Productos` + `Ventas` `DEMO`) → concurrent edit conflict detection → merchant resolution → disconnect.
6. **`T4-06`**: Portal-registered Pey live bank import (`GET /bank-account/{id}`) with diacritic holder name → `PENDING` → `ACTIVE` webhook → APNs HTTP/2 `activation_active` push delivery.
7. **`T4-07`**: Orphan Pey `payment.succeeded` webhook with `externalMetadata.saleId` → `payment_needs_review` outbox + APNs delivery + settlement fail-closed diagnostics.
8. **`T4-08`**: Multi-state bank recovery journey (`REJECTED` different CLABE allowed vs `ERROR` same CLABE blocked vs `SUBMISSION_UNKNOWN` locked) + desktop Ajustes UI enforcement.
9. **`T4-09`**: Email-change verification (`/email-change` fragment envelope) → verified sync in `merchant-me` / Ajustes → self-service `account-delete` anonymizing PII & wiping photos/devices while retaining immutable financial ledger.
10. **`T4-10`**: Cross-tenant & security adversarial E2E: Merchant A vs Merchant B isolation across `sales-report`, `products-import`, `sheets-sync`, `/api/photos/*`, `/api/rpc/*` CSRF/allowlist rejection, and `/demo` isolation.
11. **`T4-11`**: Unconfigured / sandbox environment fail-closed E2E: `paymentMode: 'unconfigured'` blocks charging & demo controls; `providerEnvironment: 'sandbox'` enforces `SANDBOX` banner & `expectedPaymentMode: 'live'`.

---

## 5. Runner CLI (`tests/e2e/run.mjs`)

```sh
# Run full suite (Tiers 1 -> 2 -> 3 -> 4 sequentially)
node tests/e2e/run.mjs

# Run a single tier
node tests/e2e/run.mjs --tier 1
node tests/e2e/run.mjs --tier 2 --filter "T2-F03"
node tests/e2e/run.mjs --tier 4 --concurrency 1

# Run infrastructure smoke verification (does NOT count toward Tiers 1–4)
node tests/e2e/run.mjs --smoke

# Static discovery & threshold audit (no Docker, excludes lib/**)
node tests/e2e/run.mjs --list
node tests/e2e/run.mjs --count
node tests/e2e/run.mjs --count --strict
```

### Exit-Code Guarantees
- `--tier <1|2|3|4|all>`: exits `1` if any selected tier has `0` `.test.mjs` files or if any test fails; exits `0` only when all selected tiers have tests and pass.
- `--smoke`: runs ONLY `tests/e2e/lib/infra-smoke.test.mjs`; exits `0` iff all 5 smoke tests pass.
- `--list` / `--count`: exits `0` normally; with `--strict`, exits `1` unless all tier minimums (`>= 110 / >= 110 / >= 22 / >= 11`, total `>= 253`) and per-feature minimums (`>= 5` for every `F01`–`F22` in Tiers 1 and 2) are met.

---

## 6. `TEST_READY.md` Publication Gate

`/Users/carlos/code/CoBo-app/TEST_READY.md` may ONLY be published by `E2E-GATE` after:
1. All 4 tier directories (`tier1`–`tier4`) exist with `>= 110 / >= 110 / >= 22 / >= 11` (`>= 253` total) genuine, non-stubbed tests covering `F1`–`F22` (`node tests/e2e/run.mjs --count --strict` exits `0`).
2. `node tests/e2e/run.mjs --smoke` passes 100%.
3. `node tests/e2e/run.mjs --tier 1..4` executes cleanly against real SUT modules (implemented features pass; pending features fail naturally with `404` / missing route / missing UI selector rather than mocked passes).
4. E2E-GATE Reviewers, Challengers, and Forensic Auditor approve zero stub/tautology/boundary violations.
