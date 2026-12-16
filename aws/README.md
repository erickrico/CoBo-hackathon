# CoBo on AWS

Volcano Auth continues to issue and refresh merchant sessions. The AWS stack accepts access tokens for one explicit Volcano project. Each authenticated RPC checks the token with the fixed Volcano account endpoint and uses the verified user ID as the DynamoDB owner key. AWS holds application data. Native Keychain and browser session cookies continue to use the existing sign-in and recovery flows.

## Local verification

Use Python 3.12 and Node 24. From this directory run

```sh
python -m venv .venv
. .venv/bin/activate
pip install -r requirements-dev.txt
pytest -q tests
npx --yes --package aws-cdk@2.1149.0 cdk synth --quiet
```

## Deploy a demo

Select the demo AWS profile and region, inspect its account with `aws sts get-caller-identity` and bootstrap that account/region with CDK if it is new. Deploy with the existing demo Volcano project UUID.

```sh
npx --yes --package aws-cdk@2.1149.0 cdk deploy CoBo-demo --parameters VolcanoProjectId=610bb980-0404-4082-95c3-cbde63dd8147
```

Use the stack's `ApplicationOrigin` output, including its stage path, as `COBO_APPLICATION_BASE_URL` in an isolated web or iOS demo configuration. `VOLCANO_API_URL` on the web and `COBO_API_BASE_URL` on iOS still point to Volcano Auth. Leaving the application URL unset uses the existing deployment. Only switch a released client or the public web origin after its required routes and data have passed the migration rehearsal.

## Deploy the web frontend

The demo defaults to manual bank activation through its demo controls. Set `DemoAutoActivateSeconds` to a positive delay to simulate automatic bank activation.

The companion `CoBo-web-demo` stack builds the existing Next.js frontend and static dashboard into a release image. ECS Express Mode serves them at one managed HTTPS endpoint. The server-side presentation code keeps the existing same-origin session cookies, callback handlers and private photo proxy. The merchant business APIs run in Python Lambda. CDK creates a dedicated VPC with two public subnets and one to two Fargate tasks. The web stack incurs ongoing compute and load balancer costs while deployed.

From `aws/` with Docker available, deploy both stacks using the public Volcano anonymous client key for the same project.

```sh
npx --yes --package aws-cdk@2.1149.0 cdk deploy CoBo-demo CoBo-web-demo \
  --parameters CoBo-demo:VolcanoProjectId=610bb980-0404-4082-95c3-cbde63dd8147 \
  --parameters "CoBo-web-demo:VolcanoAnonKey=${COBO_AUTH_ANON_KEY}"
```

The web stack imports the application origin from the API stack. Visit the `WebEndpoint` output for the landing page and `/dashboard/index.html` for the signed-in dashboard. Register the exact hosted `/auth/web-callback` with Volcano before exercising social sign-in. The existing public domain and its ledger resolver require a separate cutover. The public payment page uses the optional `PaymentShareResolverUrl` parameter. Choose a region with ECS Express Mode support. The web smoke check builds the release container and reads the landing page, dashboard, auth callbacks and anonymous session locally.

## Migration coverage

The [route parity matrix](PARITY.md) maps the Volcano manifest to AWS handlers, records the last documented Volcano deployment coverage, and identifies hosted checks outstanding for the demo.

| Existing surface | AWS implementation |
| --- | --- |
| Merchant profile and settings | Python Lambda with conditional DynamoDB updates |
| Products, categories, ordering, archiving and CSV imports | Python Lambda with versioned catalog pages and an atomic manifest switch |
| Private product photos | Prepare, attach and remove in Python. API Gateway streams upload and download bytes directly to private S3 through an owner-authorized resource |
| Email, enabled social sign-in, verification, recovery and refresh | Volcano Auth |
| Demo bank activation, charges, sale history, pending sales, local cancellation and reporting | Python Lambda with a DynamoDB demo provider, conditional settlement and a private minute reconciliation job |
| Imported live charges and payment links | Signed Pey webhook, authoritative readback, transactional settlement, private link issuance and a public resolver in the pilot stack |
| Devices and payment notifications | APNs token registration, account switching and a private HTTP/2 delivery worker with per-device receipts |
| Merchant account data removal | Resumable archival, profile anonymization, owned photo version deletion and device removal |
| Pilot registrations, charges and independent reconciliation | Owner-scoped grants, single-attempt writes, bounded recipient-ledger reads and orphan review |
| Shopify and WooCommerce | Dedicated CDK connector stacks, Volcano-authenticated store setup, signed callbacks, catalog imports and verified paid-order dispatch |
| Google Sheets | Volcano-authenticated connection, KMS-encrypted refresh tokens, two-way product edits with conflict resolution and one-way sales export |
| Frontend | Next.js web server and the merchant dashboard in a CDK-provisioned ECS Express Mode service |
| Remaining backfill, hosted proof, domain cutover and rollback | Tracked in #34, #35 and #39 |

API Gateway uses a regional REST API so a full-size 5 MiB multipart photo avoids the synchronous Lambda binary payload limit. Uploads land in an expiring S3 staging prefix. Attachment verifies MIME, magic bytes and exact size, writes immutable private content, then consumes the upload ticket in the catalog transaction. Downloads require an active Volcano session and a matching owner and product reference.

Catalog mutations stage immutable, content-addressed pages under the merchant key. A conditional DynamoDB transaction publishes one manifest and the CSV import receipt together. A reader pins the manifest for its request. A concurrent edit retries from the latest revision. Prior or abandoned catalog pages are retained. Query cost grows with the merchant catalog size and should be measured before pilot cutover.

## Rehearse the catalog backfill

The [DynamoDB access patterns and SQL migration map](DATA-MODEL.md) describe how the application carries forward the source schema guarantees.

Export profiles, categories, products and CSV import receipts from one consistent SQL snapshot. Export private photo bytes into a separate directory using their original object keys. Store the export outside the repository. Run these commands from this directory with a designated source connection and an isolated, offline destination stack.

```sh
psql -XAt -v ON_ERROR_STOP=1 -f migration/export_catalog.sql > /secure/path/catalog.json
python migration/import_catalog.py /secure/path/catalog.json --photo-dir /secure/path/photos
TABLE_NAME=... PHOTOS_BUCKET=... python migration/import_catalog.py /secure/path/catalog.json --photo-dir /secure/path/photos --apply
```

The importer checks source ownership and photo bytes before copying. It preserves merchant and product IDs, the sale counter, category links and import receipts, verifies destination records and photo checksums, and can resume after interruption. A destination mismatch stops the copy before replacing the conflicting record. This is the initial catalog load. The next section covers live payment history. Integration credentials, delivery queues and the final write delta require a separate rehearsal.

## Rehearse outstanding live charges

Take the catalog and live ledger exports in one read-only database transaction. Both files contain private merchant data. In a designated source database run the following through psql from the repository root, writing the exports to a private directory.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\pset tuples_only on
\pset format unaligned
\o /secure/path/catalog.json
\i aws/migration/export_catalog.sql
\o /secure/path/ledger.json
\i aws/migration/export_live_ledger.sql
\o
COMMIT;
```

From `aws/`, run `python migration/import_live_ledger.py /secure/path/ledger.json /secure/path/catalog.json --environment sandbox` for validation. Use the Pey environment belonging to the source ledger. Apply the catalog and photos first, then add `--apply` to the ledger command with the offline pilot table selected in `TABLE_NAME`. The ledger importer checks owners, recipients, amounts, winning transactions, QR bindings and existing share hashes. It preserves the original bank, merchant, charge, sale, payment and link identities. A repeat import refuses divergent destination records. The source bank export includes a CLABE digest and last four digits.

The pilot stack accepts three Secrets Manager ARN parameters. `PeySigningSecretArn` references a JSON object with `signingKeys` containing the current Standard Webhooks signing secret and optionally the previous key. `PeyApiSecretArn` references an object with `apiKey`. `PaymentLinkKeyArn` references an object with `sharingKey`, the original ledger's 64-character lowercase hex link key. Keep values in the target account's Secrets Manager. The demo stack uses none of these secrets.

Pilot clients can read imported sale history. With `PeyWriterEnabled=true`, the pilot webhook checks the original bytes, five-minute timestamp window and provider signature. It persists normalized events, compares the QR ledger with the bound recipient’s ledger for the same transaction, QR, CoDi method, MXN currency and amounts, and settles the bound sale, stock, payment receipt and notification outbox together. A qualifying bank activation must also pass an authoritative account lookup. Unresolved events return HTTP 503 for redelivery. A paid item from a connected store queues its order in the settlement transaction. Enabling the pilot writer also enables a private reconciliation schedule. It checks the provider QR and recipient ledgers, watches late payments on cancelled sales and records unattributed payments for review. Keep the existing webhook and reconciliation schedule on the active writer until cutover.

New live registrations and charges additionally require `PeyNewChargesEnabled=true`, a matching owner-bound pilot grant, an approved recipient and an explicit live-mode client request. More than one sale or a variable amount requires `PeyMultiChargeEnabled=true`. A durable receipt is committed before the single provider POST. After a timeout, the same request returns its existing outcome and the reconciliation job performs reads. Use demo mode for the hackathon checkout until a pilot is separately configured.

`SharingEnabled` defaults to false. Configure the existing website's `COBO_PAYMENT_SHARE_RESOLVER_URL` with the pilot stack's `PaymentShareResolver` only after the correct ledger, restricted logging and canonical payment domain are verified. Imported links retain their token hash and original expiry. The resolver uses a transactional read and a global 600-request-per-minute budget. It returns the QR only for a payable charge.

## Connect a Shopify or WooCommerce store

The CDK app synthesizes a Shopify stack, a WooCommerce stack, the merchant API stack and the web stack for each stage. The store connectors keep external tokens in their own KMS-backed ledgers. The merchant API verifies the Volcano session and owns every store association. The primary connection keeps its existing connector ID and `COMMERCE` key. The signed-in web app requests `multiStore: true` and reads the provider's `stores` list. Each additional binding uses a stable server-derived UUID under the same CoBo owner. Only that owner can select its `storeId` for refresh. A signed callback resolves the connector identity before applying a snapshot to the owner's catalog. Setup attempts expire after ten minutes. The signed callback and a conditional DynamoDB store claim establish the binding. Store disconnect disables checkout locally. A complete snapshot replaces only products from that provider and store. Product IDs remain stable when external IDs overlap.

For a cross-store sale, all store revisions and the catalog revision participate in the sale transaction. A verified payment generates one outbox item per store under the original sale ID. Each order contains its own product lines and subtotal. The connector identity scopes retries, including two stores on the same platform. The receipt exposes per-store progress in `storeOrders`. A late payment against a replaced binding is flagged for manual review. See [multistore tests](tests/test_multistore.py).

When releasing, update the merchant API, both merchant endpoints, both callback handlers, both dispatchers, the Pey webhook and the live reconciliation worker together. Keep the existing connector stacks, signing keys, public checkout policy and merchant environment. Publish the web frontend after those handlers report successful updates.

CDK provisions separate Secrets Manager keys for requests and callbacks and publishes the callback URL through a stage-specific SSM parameter. Supply the native return URL accepted by the iOS build in each connector's `NativeReturnUrl`. Configure the Shopify app credentials and callback registration or the exact WooCommerce `AllowedStoreUrls` before enabling `ShopifyEnabled` or `WoocommerceEnabled` on the merchant API stack. Both flags default to false. See the [Shopify connector](../integrations/shopify/README.md) and [WooCommerce connector](../integrations/woocommerce/README.md) for provider registration.

The push to a store is a separate step after a verified paid sale. Each stage's connector `AllowDemoSales` flag defaults to false. Enable it only for an explicitly selected test store. For an existing installation, preserve its connector ledger, token-encryption key and store bindings before enabling its replacement. Switching to an empty connector stack requires a new store authorization.

For Google Sheets, populate the `GoogleOAuthConfiguration` secret with `clientId` and `clientSecret` from the Google OAuth application. Register the redirect URI used by the client. Refresh tokens use a per-stage KMS key and the verified merchant ID as encryption context. The sync compares each side against the last exported product values, preserves conflicting edits for the merchant to resolve and treats provider-managed inventory as read-only. Sales export is one-way.

Push scheduling defaults to disabled. Configure `ApplePushConfigurationArn` with the APNs `teamId`, `keyId`, bundle `topic` and ES256 `privateKey`, then select the permitted device environments with `PushEnvironments` and set `PushEnabled=true` for an authorized test. The worker rereads sale state, expires notifications after six hours, uses a stable APNs ID and records each terminal device result. An uncertain network response can require another delivery attempt. A successful APNs response records provider acceptance.

Account removal mirrors the existing CoBo application contract. A confirmed request anonymizes the merchant profile, archives products and categories, deletes the merchant's private S3 object versions and releases device tokens. The financial ledger is retained. Volcano manages the identity separately.

The [cutover runbook](CUTOVER.md) covers complete exports, the single-writer handoff, old mobile builds, private checkpoints and rollback.

### Cobros con la llave del comercio en el piloto de iPhone

El stack `CoBo-pilot` acepta `MerchantPeyMode=off|connect|charge`. En modo `connect` el comercio puede validar y vincular su llave. En modo `charge` puede generar un QR desde Caja. El piloto requiere `ApplicationActive=true` y `PeyEnvironment=production`. El webhook y los permisos del piloto anterior se controlan por separado.

El build usa [release-live-pilot.xcconfig](../apps/ios/Config/release-live-pilot.xcconfig). Su include local `apps/ios/build/pilot/cloud.xcconfig` contiene `COBO_API_BASE_URL` y `COBO_VOLCANO_ANON_KEY` del proyecto Volcano `2c121ef3-1579-4cec-bbc5-af6c52be9907`. La URL de la API de AWS ya está en la configuración del build.

1. Inicia sesión en el piloto y crea tu tienda. En **Ajustes → Cuenta de cobros → Conectar mi cuenta de Pey**, pega la llave live vinculada a tu propia cuenta CoDi activa y confirma la autorización.
2. CoBo valida la llave con `GET /transaction/api-key`. La conexión acredita que Pey acepta la credencial. El titular comprueba la cuenta de destino en su portal de Pey. CoBo cifra la llave con KMS y la vincula de forma exclusiva a esa tienda.
3. En **Caja → Cobro rápido**, genera un QR por el importe acordado. Pey usa la cuenta CoDi vinculada a la llave. El comprador comprueba el beneficiario y el importe en su banca antes de aprobar.
4. CoBo consulta el QR y el detalle de la transacción con la llave del comercio. Verifica el ID del QR, el estado pagado, la moneda y el importe antes de marcar la venta pagada. El comerciante comprueba el abono en su banco. Se puede probar el flujo sin crear pedidos en Shopify o WooCommerce.

Una respuesta incierta al crear un QR queda pendiente de revisión. Repetir la misma solicitud conserva la venta original. La validación de la llave y la generación del QR por sí solas no acreditan un abono.
