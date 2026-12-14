# CoBo DynamoDB access patterns

The demo application table uses string partition and sort keys named `pk` and `sk`. The verified Volcano user ID selects the merchant partition `USER#<uuid>`. Public sharing, provider callbacks, device routing and store claims have separate lookup records. The API and private workers access DynamoDB through their own IAM roles. [Table definition](app.py) · [Key and transaction helpers](runtime/store.py)

| Access pattern | Keys and consistency |
| --- | --- |
| Profile, settings and sale number | Read `PROFILE` with a strongly consistent GetItem. A conditional transaction advances the merchant sale counter and writes the sale, its ID lookup and its request receipt. |
| Product and category lists, stock, order and CSV import | Read the current `CATALOG` manifest, then strongly read its immutable `PAGE#<sha256>` rows. Stage pages before conditionally publishing the new manifest together with the `IMPORT#<request-id>` receipt. Readers can finish against the original manifest while a new revision is published. |
| Sales, pending sales, tips and reporting | Sale sort keys start with `SALE#<mode>#` and include the timestamp and sale ID. The report queries the merchant partition over a date range. Pending status is derived from the mode-specific sale rows. `SALE_ID#<uuid>` resolves one sale and `SALE_REQUEST#<uuid>` binds a retry to its original request. The sale stores integer centavos and snapshots of the line items. |
| Active bank, QR, recipient and provider transaction | A demo merchant's bank is `BANK#demo`. The pilot uses `BANK_CURRENT#live` to find the live bank. Exact provider lookups use `PEY#<environment>#<kind>#<id>` with sort key `RECORD`. Conditional claims and a settlement transaction bind the result to the original sale. |
| Reconciliation, orders and push | The sparse `DuePayments` global secondary index contains `dueGroup` and `dueAt` and projects keys only. Its queries are eventually consistent. Workers reread the base records and use versions, leases or delivery receipts when acting on due work. Each store connector also owns a DynamoDB ledger and SQS work and dead-letter queues. |
| Photos, Sheets, store bindings and devices | Photo tickets and catalog references are scoped to the merchant. Bytes live in versioned private S3. Sheets encrypts refresh credentials with the stage KMS key and merchant encryption context. Store claims use a provider and store digest. Device registration maintains the merchant device row and the reverse owner lookup. |

## PostgreSQL migration map

These contiguous ranges cover all 242 numbered SQL files at `cb37d7c`. The exporter reads the resulting schema in one repeatable-read transaction. Run the importer against a fenced destination and check repeated imports before opening the writer. [SQL history](../volcano/migrations) · [Snapshot exporter](migration/snapshot.py) · [Importer](migration/rehearse.py)

| SQL files | Source guarantee or data | AWS implementation |
| --- | --- | --- |
| 001–021 | Merchant, bank, catalog, sale, item, charge, payment, event, outbox and device records and their indexes | Merchant rows, sale snapshots, provider ID lookups and the due-work index |
| 022–050 | Updated timestamps, sale numbering and transitions, immutable sale items and bank status triggers | Runtime timestamps, conditional sale-counter update, versioned transitions and line snapshots |
| 051–076 | Row-level security and merchant-owned reads | Live Volcano verification and owner-scoped DynamoDB keys. Public and scheduled operations use their own verification and IAM paths |
| 077–087 | Simulated provider banks, QRs and transactions | Demo ledger, simulated bank activation and private reconciliation |
| 088–106 | Optional phone, bank and CLABE uniqueness, pilot grants, charge mode, recipient checks and winning payment | Scoped bank pointer and claims, owner-bound grant, separate ledger modes, provider readback and conditional settlement |
| 107–118 | Tips, subtotal arithmetic and mode-specific sale indexes | Server-calculated integer amounts and date-ordered sale keys |
| 119–144 | Categories, uniqueness, ordering, archive guards, category snapshots and product visibility | Versioned catalog with category validation, immutable sale lines and reporting |
| 145–160 | Share bindings and rate budget, stock counts, CSV import trigger, external sale ID and Sheets connection | Share token digest and resolver budget, inventory values, atomic import receipt, provider records and KMS-wrapped Sheets credentials |
| 161–178 | Pilot limits and sale slots, device invalidation and delivery receipts, cancellation and late settlement | Conditional pilot grant use, device and delivery records, retained sale history and reconciliation |
| 179–196 | Shopify connections, projections, snapshots, inventory guards, events and paid-order outbox | Store-bound catalog projection and settlement-linked delivery intent, plus the dedicated Shopify connector |
| 197–204 | Product and sale size and color, import handling and projection revision floor | Product attributes, sale snapshots, CSV mapping and version checks |
| 205–231 | Cross-provider binding, WooCommerce connections and events, provider snapshots, inventory verification and order delivery | Exclusive store claim, per-provider connector ledger, verified sale binding and revision-guarded delivery |
| 232–242 | Expiring setup attempts, request identity, pending store uniqueness and verified callbacks | Setup request receipts and signed, conditional callback binding |

The 50-line settlement and 200-row CSV cases are covered in the application tests. The cloud rehearsal applied the sandbox fixture twice to an isolated table and compared exact DynamoDB rows. Deployment sign-off also needs the selected source snapshot, original private photos, retained connector ledgers and queued work. [Application tests](tests) · [Cutover and rollback](CUTOVER.md)
