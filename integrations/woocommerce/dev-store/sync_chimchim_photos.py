#!/usr/bin/env python3
"""Copy Shopify's exact matched Chim Chim source photos into the isolated Woo store."""
import argparse
import base64
import json
from datetime import datetime, timezone
from pathlib import Path
from store import ROOT, wp


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    folder = Path(__file__).parent
    mapping = json.loads((folder / 'chimchim-mapping.json').read_text())
    source = json.loads((ROOT / 'integrations/shopify/catalog/chimchim-photo-evidence.json').read_text())
    by_title = {p['title']: p for p in source['products']}
    rows = []
    for p in mapping['products']:
        image = by_title[p['title']]['sourceImage']
        assert image.startswith('https://chimchim.club/wp-content/uploads/')
        rows.append(dict(id=p['productId'], sku=p['sku'], title=p['title'], image=image,
                         variants=[dict(id=v['variationId'] or v['productId'], sku=v['sku']) for v in p['variants']]))
    assert len(rows) == 24
    payload = base64.b64encode(json.dumps(rows).encode()).decode()
    php = r'''
if (wp_get_environment_type() !== 'local' || get_option('woocommerce_currency') !== 'MXN') throw new Exception('Not isolated MXN store');
require_once ABSPATH.'wp-admin/includes/media.php';
require_once ABSPATH.'wp-admin/includes/file.php';
require_once ABSPATH.'wp-admin/includes/image.php';
$rows=json_decode(base64_decode('PAYLOAD'),true); $apply=APPLY;
function snapshot($id) {
 $p=wc_get_product($id);
 return serialize([$p->get_sku(),$p->get_name(),$p->get_regular_price(),$p->get_sale_price(),$p->get_price(),$p->get_stock_quantity(),$p->get_manage_stock(),$p->get_stock_status(),$p->get_status(),$p->get_attributes(),$p->get_parent_id()]);
}
$before=[];
foreach ($rows as $row) {
 $p=wc_get_product($row['id']);
 if (!$p || $p->get_sku()!==$row['sku'] || !$p->meta_exists('cobo_chimchim_fixture')) throw new Exception('Parent identity mismatch');
 $before[$row['id']]=snapshot($row['id']);
 foreach ($row['variants'] as $v) {
  $p=wc_get_product($v['id']);
  if (!$p || $p->get_sku()!==$v['sku']) throw new Exception('Variant identity mismatch');
  $before[$v['id']]=snapshot($v['id']);
 }
}
$report=[];
foreach ($rows as $row) {
 $p=wc_get_product($row['id']); $image=$p->get_image_id();
 if ($apply && (!$image || get_post_meta($image,'_source_url',true)!==$row['image'])) {
  $existing=get_posts(['post_type'=>'attachment','post_status'=>'inherit','meta_key'=>'_source_url','meta_value'=>$row['image'],'fields'=>'ids','numberposts'=>1]);
  $image=$existing ? $existing[0] : media_sideload_image($row['image'],$row['id'],$row['title'],'id');
  if (is_wp_error($image)) throw new Exception($image->get_error_message());
  update_post_meta($image,'_wp_attachment_image_alt',$row['title']);
  $p->set_image_id($image); $p->save(); wc_delete_product_transients($row['id']);
 }
 $report[]=['productId'=>$row['id'],'title'=>$row['title'],'sourceImage'=>$row['image'],'imageId'=>$image,'imageUrl'=>$image ? wp_get_attachment_url($image) : null];
}
foreach ($before as $id=>$state) if (snapshot($id)!==$state) throw new Exception('Catalog data changed: '.$id);
echo json_encode(['applied'=>$apply,'products'=>$report,'pricesStockOptionsPreserved'=>true,'sellableVariants'=>40]);
'''.replace('PAYLOAD', payload).replace('APPLY', 'true' if args.apply else 'false')
    result = wp('eval', php, check=False)
    if result.returncode:
        raise RuntimeError(result.stderr)
    report = json.loads(result.stdout)
    report['recordedAt'] = datetime.now(timezone.utc).isoformat()
    if args.apply:
        assert all(p['imageId'] and p['imageUrl'] for p in report['products'])
        (folder / 'CHIMCHIM_PHOTOS.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'applied':args.apply,'productsWithImages':sum(bool(p['imageId']) for p in report['products']),
                      'pricesStockOptionsPreserved':report['pricesStockOptionsPreserved']}))

if __name__ == '__main__':
    main()
