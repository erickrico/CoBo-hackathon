# CoBo WooCommerce demo store

The reproducible test-store setup lives in this directory. It is already part of
the repository: pinned Docker images, WordPress/WooCommerce setup, synthetic
fixtures, ChimChim catalog seeding, and HTTPS configuration helpers.

The running store's database, uploads, administrator password, API credentials,
and orders are local runtime data, not a database backup in Git. A fresh checkout
creates its own credentials and fixtures; it does not clone another merchant's
account or payment history.

## Start locally

Requirements: Docker with Compose and Python 3. Run from the repository root:

```sh
python3 integrations/woocommerce/dev-store/store.py start
python3 integrations/woocommerce/dev-store/store.py status
python3 integrations/woocommerce/dev-store/verify.py
```

- Store: <http://127.0.0.1:18888/shop/>
- Admin: <http://127.0.0.1:18888/wp-admin/>
- Compose project: `cobo-woo-pipefish-test`
- Private generated credentials: `.local/woocommerce-test-store/`

Read the administrator login locally from `admin.json`; do not commit or share
that file. The scripts generate private files with restricted permissions.
Docker volumes retain the database and WordPress files. `start` preserves an
existing installation. Do not start a second checkout against the same Compose
project with a different set of generated credentials.

Stop without deleting store data:

```sh
python3 integrations/woocommerce/dev-store/store.py stop
```

## Catalog

Initial setup creates four synthetic sellable fixtures, uses MXN, and disables
payment gateways and taxes. The separate `seed_chimchim.py` script adds the
24-product / 40-variant demo catalog from the native app fixture. It requires an
explicit `--apply` flag to create missing catalog rows.

For a new local store, write its mapping and report into ignored local storage:

```sh
python3 integrations/woocommerce/dev-store/seed_chimchim.py \
  --credentials .local/woocommerce-test-store/credentials.json \
  --source apps/ios/CoBo/Services/DemoService.swift \
  --mapping .local/woocommerce-test-store/chimchim-mapping.json \
  --report .local/woocommerce-test-store/chimchim-seed-report.json \
  --apply
```

The committed mappings and `*_PROOF.json` / `CHIMCHIM_*.json` files record previous
test runs; their product IDs and results are not proof of a newly created store.
Photo and reduced-price scripts validate those mapped identities before changes.
See [small-payment prices](../../../docs/setup/chimchim-small-payment-prices.md)
before using them. The beers created separately in Shopify are not included in
this WooCommerce seed.

## Import into CoBo

CoBo's cloud connector needs a reachable **public HTTPS store URL**. Do not enter
`127.0.0.1` on an iPhone or iPad: that address refers to the device itself.

For the local demo store, expose port 18888 through a controlled HTTPS tunnel,
then use `https_store.py` to configure the store's canonical URLs. Consult its
`--help` and the setup guide before activation; keep its rollback state under
`.local/`. Quick-tunnel URLs change and are only valid while their process runs.
Do not reuse the historical tunnel URL without checking it.

The deployed CoBo API must also enable WooCommerce and accept the store URL.
Committing these files or starting Docker does **not** enable that backend
configuration. If CoBo says WooCommerce is unavailable, resolve that configuration
before attempting authorization or import.

Local REST checks assume the loopback canonical URL; after activating HTTPS, use
`verify_https.py` as described in its `--help` instead.

## Details

- [Store setup, fixture IDs, credentials and lifecycle](../../../docs/setup/woocommerce-test-store.md)
- [WooCommerce connector](../README.md)
- [Connection and sale contract](../../../docs/contracts/woocommerce-connected-pos.md)
