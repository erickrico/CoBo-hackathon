#!/usr/bin/env python3
"""Set the isolated ChimChim catalog to 1% of its original fixture prices.

Uses immutable source prices, never the current price. Does not reset inventory.
Also prepares a Shopify price-only update CSV; does not write to Shopify.
"""
import argparse
import base64
import csv
import json
from pathlib import Path
from store import ROOT, wp


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    catalog_dir = ROOT / 'integrations/shopify/catalog'
    original = json.loads((catalog_dir / 'catalog-mapping.json').read_text())
    woo = json.loads((Path(__file__).parent / 'chimchim-mapping.json').read_text())
    woo_ids = {v['sku']: v['variationId'] or v['productId']
               for p in woo['products'] for v in p['variants']}
    expected, rows = [], []
    for product in original['products']:
        for variant in product['variants']:
            cents = variant['priceMinor']
            assert cents % 100 == 0, 'Non-integer peso original needs explicit rounding'
            price = f'{cents // 100 / 100:.2f}'
            expected.append(dict(id=woo_ids[variant['sku']], sku=variant['sku'],
                                 original=f'{cents / 100:.2f}', price=price))
            rows.append({'Handle': product['handle'], 'Title': product['title'],
                         'Option1 Name': 'Talla' if product['fixtureIndex'] < 5 else
                            'Presentación' if product['fixtureIndex'] == 5 else 'Title',
                         'Option1 Value': variant['option'],
                         'Variant SKU': variant['sku'], 'Variant Price': price})
    assert len(expected) == 40 and len(set(v['sku'] for v in expected)) == 40
    output = catalog_dir / 'chimchim-test-prices.csv'
    with output.open('w', newline='') as file:
        writer = csv.DictWriter(file, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    payload = base64.b64encode(json.dumps(expected).encode()).decode()
    php = r'''<?php
if (wp_get_environment_type() !== 'local' || get_option('woocommerce_currency') !== 'MXN') {
  throw new Exception('Not the isolated MXN test store');
}
$rows = json_decode(base64_decode('PAYLOAD'), true);
$apply = APPLY;
$before = []; $parents = []; $changed = 0;
// Validate every identity and price before making any change.
foreach ($rows as $row) {
  $p = wc_get_product($row['id']);
  if (!$p || $p->get_sku() !== $row['sku'] ||
      !$p->meta_exists('cobo_chimchim_fixture') || $p->get_sale_price() !== '' ||
      !in_array((float)$p->get_regular_price(), [(float)$row['original'], (float)$row['price']], true)) {
    throw new Exception('Fixture identity or price changed: '.$row['sku']);
  }
  $before[$row['id']] = $p->get_stock_quantity();
}
foreach ($rows as $row) {
  $p = wc_get_product($row['id']);
  if ($apply && (float)$p->get_regular_price() !== (float)$row['price']) {
    $p->set_regular_price($row['price']);
    $p->set_price($row['price']);
    $p->save();
    $changed++;
  }
  if ($p->get_parent_id()) $parents[$p->get_parent_id()] = true;
}
if ($apply) foreach ($parents as $id => $_) {
  WC_Product_Variable::sync($id);
  wc_delete_product_transients($id);
}
foreach ($rows as $row) {
  $p = wc_get_product($row['id']);
  if ($p->get_stock_quantity() !== $before[$row['id']] ||
      ($apply && (float)$p->get_price() !== (float)$row['price'])) {
    throw new Exception('Verification failed: '.$row['sku']);
  }
}
echo json_encode(['applied'=>$apply,'variants'=>count($rows),'changed'=>$changed,
                 'stockPreserved'=>true,'priceMin'=>min(array_column($rows,'price')),
                 'priceMax'=>max(array_column($rows,'price'))]);
'''.replace('PAYLOAD', payload).replace('APPLY', 'true' if args.apply else 'false')
    result = wp('eval', php.removeprefix('<?php'), check=False)
    if result.returncode:
        raise RuntimeError(result.stderr)
    print(result.stdout)
    print('Shopify CSV prepared: ' + str(output))


if __name__ == '__main__':
    main()
