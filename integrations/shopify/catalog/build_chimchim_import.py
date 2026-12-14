"""Build bounded Shopify CSV from the authorized native fixture; never writes remotely.

Stable handles and SKUs are the import identity. Initial import must leave overwrite
disabled. Updates require checking catalog-mapping.json IDs against the target first.
"""
import csv
import hashlib
import json
import re
import sys
from pathlib import Path

source = Path(sys.argv[1])
text = source.read_text()
section = text.split('let catalog: [(String, Int)] = [', 1)[1].split(']', 1)[0]
products = re.findall(r'\("([^"\n]+)", (\d+)\)', section)
assert len(products) == 24
target = Path(__file__).parent
manifest_path = target / 'catalog-mapping.json'
if manifest_path.exists():
    raise SystemExit('Mapping already exists; refusing to discard observed Shopify IDs')
fields = ['Handle', 'Title', 'Body (HTML)', 'Vendor', 'Type', 'Tags', 'Published',
          'Option1 Name', 'Option1 Value', 'Variant SKU', 'Variant Inventory Tracker',
          'Variant Inventory Qty', 'Variant Inventory Policy', 'Variant Fulfillment Service',
          'Variant Price', 'Variant Requires Shipping', 'Variant Taxable', 'Status']
rows, mapping = [], []
for i, (title, base) in enumerate(products):
    handle = f'cobo-demo-chimchim-{i + 1:02d}'
    options = ['S', 'M', 'L', 'XL'] if i < 5 else ['Solo café', 'Café + taza'] if i == 5 else ['Default Title']
    group = {'fixtureIndex': i, 'handle': handle, 'title': title, 'productId': None, 'variants': []}
    for j, option in enumerate(options):
        cents = int(base) + (15000 if i == 5 and j == 1 else 0)
        stock = 4 + 3 * j
        sku = f'COBO-CHIM-{i + 1:02d}-{j + 1:02d}'
        rows.append(dict(zip(fields, [handle, title if j == 0 else '',
            ('<p>Catálogo de prueba CoBo inspirado en ChimChim. No es una tienda oficial ni una oferta de venta.</p>'
             '<p>Nombres y precios conservados del fixture DemoService.swift; tallas/opciones pueden ser ilustrativas. '
             'Existencias sintéticas para pruebas, sin impuestos.</p>') if j == 0 else '',
            'CoBo demo — ChimChim reference' if j == 0 else '', 'CoBo test catalog' if j == 0 else '',
            'cobo-acceptance, cobo-demo' if j == 0 else '', 'FALSE' if j == 0 else '',
            'Talla' if i < 5 else 'Presentación' if i == 5 else 'Title', option, sku,
            'shopify', stock, 'deny', 'manual', f'{cents / 100:.2f}', 'FALSE', 'FALSE', 'active' if j == 0 else ''])))
        group['variants'].append({'option': option, 'sku': sku, 'priceMinor': cents,
                                  'initialSyntheticStock': stock, 'variantId': None, 'inventoryItemId': None})
    mapping.append(group)
assert len(rows) == 40 and sum(r['Variant Inventory Qty'] for r in rows) == 253
with (target / 'chimchim-products.csv').open('w', newline='', encoding='utf-8') as file:
    writer = csv.DictWriter(file, fieldnames=fields)
    writer.writeheader()
    writer.writerows(rows)
manifest = {'shopDomain': 'ebuppe-mi.myshopify.com', 'currency': 'MXN', 'taxable': False,
            'tracked': True, 'publishedOnOnlineStore': False, 'source': str(source),
            'sourceSha256': hashlib.sha256(source.read_bytes()).hexdigest(),
            'publicReference': 'https://chimchim.club/', 'syntheticStockTotal': 253,
            'status': 'prepared_not_imported', 'products': mapping}
manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
print('Prepared 24 products, 40 variants, 253 synthetic units; no remote writes')
