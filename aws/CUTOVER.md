# Move CoBo application traffic to AWS

Volcano owns merchant identity throughout the migration. Both clients use the same Volcano project, access token, refresh token and owner ID across the switch. Shopify merchant installation and WooCommerce store authorization are linked to that owner. The AWS application never accepts a store session as a merchant sign-in.

## Prepare the demo

The release operator selects the AWS account and a region that supports ECS Express Mode. Obtain the demo Volcano project ID and its public anonymous client key from the existing app configuration. Assume the deployment role, run `aws sts get-caller-identity`, and record the account, region and release commit in #39. Run CDK from `aws/` with the project requirements installed, Docker running and the account bootstrapped. Use the chosen account and region for all four stacks. The web and connector stacks have compute and storage costs.

For an empty, isolated hackathon demo, deploy all four stacks with the application active using the following command. The shared client key below is an environment variable supplied for the target Volcano project.

```sh
npx --yes --package aws-cdk@2.1149.0 cdk deploy --all -c stage=demo \
  --parameters "CoBo-demo:VolcanoProjectId=$VOLCANO_PROJECT_ID" \
  --parameters "CoBo-web-demo:VolcanoAnonKey=$VOLCANO_ANON_KEY" \
  --outputs-file /secure/cobo/demo-outputs.json
```

For a migration with existing data, add the following stack parameters on the initial deployment. This sets business Lambda concurrency to zero, disables application schedules and pauses connector queue consumers. Keep the endpoint off public routing. CloudFormation and the offline migration role can still provision and verify resources.

```sh
--parameters CoBo-demo:ApplicationActive=false \
--parameters CoBo-shopify-demo:ApplicationActive=false \
--parameters CoBo-woocommerce-demo:ApplicationActive=false
```

Read `ApplicationOrigin`, `ApplicationTable`, `PrivatePhotoBucket`, `SheetTokenKeyArn` and `WebEndpoint` from the stack outputs. The iOS application origin includes the API Gateway stage. The associated domain, callback registration and email capabilities must match the selected environment. Run a signed-out check, sign in to a designated merchant in both clients, refresh its Volcano session, and attempt access to a second merchant's product. Verify revocation against Volcano using a disposable session. Record the app build identifiers and redacted results.

## Take a consistent copy

The database operator uses a read-only libpq service or a protected `.pgpass`. Store these files on an encrypted operator volume. The snapshot contains merchant data, device tokens and encrypted provider credentials. For a pilot, select the Pey environment that originally issued the QRs. Each mode loads its own sales and recipient ledger.

```sh
python migration/snapshot.py /secure/cobo/initial
python migration/rehearse.py /secure/cobo/initial --mode demo --environment sandbox \
  --photo-dir /secure/cobo/photos
```

The exporter takes one PostgreSQL repeatable-read snapshot across catalog, live and demo ledgers, store bindings, notification state and Sheets connections. The manifest records source snapshot identity, record counts and a SHA-256 digest for each export. Copy every referenced private photo into the photo directory at its original object key. The importer validates file signatures and hashes destination bytes. Snapshot verification, key binding checks and integer totals run before promotion.

Use `TABLE_NAME`, `PHOTOS_BUCKET` and `SHEETS_KEY` from the target stack. For existing Sheets connections, place the exact original application token-encryption passphrase in an access-controlled Secrets Manager secret and set `SOURCE_SHEETS_KEY_ARN` for the offline migration role. The importer authenticates the source ciphertext, re-encrypts it under the stage KMS key with the original merchant ID, then verifies decryption. Provider tokens and passwords for Volcano Auth stay at Volcano.

Add `--apply` to the rehearsal command for a fenced, empty destination. Repeating the same import checks existing records and refuses conflicting values. Save the aggregate output with the release evidence. It includes an inventory and per-merchant paid-total checksum. Retain the protected original files for historical and provider details.

For existing Shopify and WooCommerce installations, fence the old connector workers first. Reuse the original ledger and token key by supplying both `-c retained-shopify-table=NAME` and `-c retained-shopify-token-key-arn=ARN`, or the corresponding `retained-woocommerce-*` context. Preserve store app registrations, OAuth secrets, directional signing secrets, webhook subscriptions and callback paths during the overlap. Disable sending on the old queue, finish or reconcile in-flight jobs and account for its visible, delayed, in-flight and dead-letter messages. New schedules and consumers can start after the original outcomes and bindings have been verified. Reusing the ledger preserves order and event IDs. A cross-account move also requires access to the original KMS key or a separately verified key migration.

## Hand off the writer

1. **Release operator** installs the compatibility functions on the existing Volcano application with `COBO_LEGACY_APPLICATION_MODE=local`. Leave Volcano Auth on its original URL. Verify the currently released iOS version, the new build and web client against the isolated target. Older clients that pin Volcano for photo reads or reject an AWS upload URL require a compatible app update before the source photo service retires.
2. **Payments and integrations operator** records pending bank registrations and QRs, original recipients, latest confirmed payments, unresolved webhooks, outstanding orders, push leases and provider callbacks. Set the legacy application mode to `maintenance`, disable its application schedules and wait for in-flight invocations and leases. A signed ingress request receives a retryable response during the handoff. Verify the provider retry policy and preserve or drain unresolved deliveries that have no retry guarantee.
3. **Database operator** takes `/secure/cobo/final` while the source is quiescent and copies changes to referenced photos. Compare the initial and final imports. The comparison includes additions, updates and removals. Replay the complete final snapshot into a clean destination so removed source rows cannot survive. Use a second isolated table with the same keys, DuePayments index, TTL and PITR as the CDK table when the initial copy was already applied. Select it on the application stack with `-c restored-application-table=NAME`. Keep every serving stack fenced during the copy.
4. **Release operator** verifies the final record counts, owner IDs, paid centavos, stock checksum, photo bytes, outstanding QR-to-recipient bindings, share hashes, device receipts, store versions and queued jobs. Save an exact destination checkpoint. Check all tables' PITR status, both connector queues and private S3 object versions. Rehearse a restore to a separate table using DynamoDB point-in-time recovery. Verify restored data against the fenced capture. Record elapsed time and restore point.
5. **Release operator** sets `ApplicationActive=true` on the target stacks and routes web and supported iOS builds to `ApplicationOrigin`. For older merchant calls, configure the original Volcano functions with `COBO_AWS_APPLICATION_ORIGIN` equal to the precise AWS execute-api stage URL and `COBO_LEGACY_APPLICATION_MODE=aws`. That bridge passes the original access token for independent Volcano verification. It forwards the original signed callback bytes and disables legacy scheduled writes. A downstream timeout remains retryable. Retire the bridge after eligible client and provider traffic has moved.
6. **Payments and integrations operator** verifies one authoritative callback path per provider. On the pilot, enable `PeyWriterEnabled` only after the ledger handoff, direct the payment website to the correct resolver and enable `SharingEnabled` once existing links pass. Check one already-issued charge and one cancelled charge against provider readback. Check a verified store order and APNs receipt. New real charges require the separate stage flag and a matching operator grant. The demo checkout uses its non-payable provider.
7. **Release operator** runs the two clients through upload, CSV import, two pending sales, cancel one, late settlement, duplicate replay, stock and reporting. Check the public link in the isolated pilot fixture. Watch API 5xx, Lambda errors/throttles, age of due work, connector queues and DLQs, webhook redeliveries, unconfirmed receipts and stock/payment mismatches. Stop promotion on unexplained ownership, money, stock or delivery differences.

```sh
python migration/compare.py /secure/cobo/initial /secure/cobo/final --mode demo --environment sandbox
python migration/checkpoint.py capture "$TABLE_NAME" /secure/cobo/pre-open
```

## Roll back after AWS accepts a write

First freeze the legacy bridge and new entry points, disable workers on both platforms and allow in-flight attempts to settle. Preserve queue state and capture each application and connector ledger and the S3 versions. Keep the same Volcano Auth issuer and domain throughout. Keep unpublished or timed-out provider outcomes in review until provider reads resolve them.

```sh
python migration/checkpoint.py capture "$TABLE_NAME" /secure/cobo/post-switch
python migration/checkpoint.py compare /secure/cobo/pre-open /secure/cobo/post-switch
python migration/checkpoint.py restore /secure/cobo/post-switch "$ISOLATED_RESTORE_TABLE" /secure/cobo/verified-restore
```

The checkpoint uses exact DynamoDB wire types and verifies the bytes and keys. The restore command writes an isolated, compatible table and refuses to replace a differing item. Confirm zero added, modified and removed items between the frozen source and the verified restore. Verify PITR/TTL/index configuration, Sheets and connector KMS access, and the retained photos separately.

### Verify a native DynamoDB point-in-time restore

Use the demo AWS profile and region and choose a fresh scratch table name. Freeze the source writers and capture a checkpoint after their final write. Record a UTC restore time immediately after the capture. Wait until the source's latest restorable time covers that timestamp.

```sh
aws dynamodb describe-continuous-backups --table-name "$TABLE_NAME" \
  --query ContinuousBackupsDescription.PointInTimeRecoveryDescription
aws dynamodb restore-table-to-point-in-time --source-table-name "$TABLE_NAME" \
  --target-table-name "$ISOLATED_RESTORE_TABLE" --restore-date-time "$RESTORE_TIME_UTC"
aws dynamodb wait table-exists --table-name "$ISOLATED_RESTORE_TABLE"
python migration/checkpoint.py capture "$ISOLATED_RESTORE_TABLE" /secure/cobo/native-restore
python migration/checkpoint.py compare /secure/cobo/post-switch /secure/cobo/native-restore
```

The December 7 rehearsal recovered 42 fixture rows, including the AWS-accepted catalog change. Comparison found zero added, modified or removed rows. The restored table included the `DuePayments` index. Both TTL and PITR were disabled on the restored table. Before promoting a restored copy, verify the index is active, enable TTL on `expires`, enable PITR with the source recovery period and verify both settings. Recheck IAM, alarms and worker configuration against the restored table. Keep the original writer fenced until those checks pass. [DynamoDB restore behavior](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.Tutorial.html)

For an application-release rollback, redeploy the last compatible AWS application release against the latest verified AWS ledger, or its verified clone. Revert the frontend route or build and keep its backend calls on that writer. Recheck a sale accepted after the switch, its provider transaction, stock, push receipts and store order. Resume workers only after this comparison. The stored checkpoint also covers records removed after opening.

For a rollback to the **PostgreSQL writer**, the product-only reverse importer covers locally managed product additions and edits, including inventory. It compares both complete application checkpoints and the original Postgres export. It refuses to emit SQL when another domain changed, a photo needs copying or a provider-managed product is involved. Run the resulting SQL on a restored copy of the source first. The transaction locks the product table, compares the source row before updating it and supports an exact replay. The automated Postgres 16 rehearsal verifies an AWS-accepted product remains available after switching back.

```sh
python migration/reverse_catalog.py /secure/cobo/final /secure/cobo/pre-open /secure/cobo/post-switch /secure/cobo/reverse.sql
psql -X -v ON_ERROR_STOP=1 -f /secure/cobo/reverse.sql
```

Compare the re-exported source with the AWS checkpoint and separately verify unchanged connector ledgers and photo versions before reopening the writer. If a payment or another unsupported domain changed, keep the latest AWS ledger as the recovery writer until those changes and provider-side effects have been reconciled. Capture the operator, release, snapshot IDs, elapsed time, unmatched items and final routing in #39. A hosted restore and production rollback remain pending.

## Repeat the hosted demo checkout

On a dedicated demo tenant, provide sessions for two designated Volcano test merchants through the environment variables `COBO_DEMO_ACCESS_TOKEN` and `COBO_SECOND_DEMO_ACCESS_TOKEN`. The first merchant must be new or already named `CoBo AWS acceptance`. Use a stable run UUID. The following command drives the actual API Gateway origin, creates two non-payable test sales, cancels one, simulates both settlements and verifies cross-merchant isolation, inventory and the sales report. Rerunning the same UUID resumes the rehearsal.

```sh
python tests/hosted_demo.py "$COBO_APPLICATION_BASE_URL" "$DEMO_RUN_UUID"
```

Record the aggregate result in #39. Verify native and web login, refresh, revocation, private photo bytes and provider callbacks separately on the target environment.
