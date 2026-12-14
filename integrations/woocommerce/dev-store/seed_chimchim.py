#!/usr/bin/env python3
"""Seed ONLY tagged ChimChim samples on the isolated loopback Woo API.

No order/settings/delete endpoints, no redirects, no automatic POST retry.
Existing SKUs are reused and verified; stock is never reset on a repeat run.
"""
import argparse
import base64
import hashlib
import hmac
import json
from pathlib import Path
import re
import secrets
import sys
import time
from urllib.parse import parse_qsl, quote, urlencode, urlsplit
from urllib.request import Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from local_proof import LOCAL_URL, NoRedirect, LocalPolicy, FixtureCipher, require
from connector.common import encoded, amount_minor
from connector.service import Service, iso
from connector.store import MemoryStore
from connector.woocommerce import WooCommerce, catalog_item

TAG = 'cobo-demo-chimchim'
MARKER = 'cobo_chimchim_fixture'


class CatalogTransport:
    def __init__(self, credentials, apply):
        self.credentials, self.apply = credentials, apply
        self.opener = build_opener(NoRedirect())
        self.created = {'products': 0, 'variations': 0, 'tags': 0}

    def request(self, method, url, headers=None, body=None):
        p = urlsplit(url)
        require(p.scheme == 'http' and p.netloc == '127.0.0.1:18888'
                and p.path.startswith('/wp-json/wc/v3/') and not p.fragment, 'local_only')
        path = p.path.removeprefix('/wp-json/wc/v3')
        require(method == 'GET' or (self.apply and method == 'POST' and
                re.fullmatch(r'/products(?:/tags|/[0-9]+/variations)?', path)), 'catalog_only')
        if method == 'POST':
            payload = json.loads(body)
            if path == '/products/tags':
                require(payload.get('slug') == TAG, 'demo_tag_required')
            else:
                require(payload.get('sku', '').startswith('COBO-CHIM-') and any(
                    m['key'] == MARKER for m in payload.get('meta_data', [])), 'demo_marker_required')
        esc = lambda value: quote(str(value), safe='~')
        oauth = dict(oauth_consumer_key=self.credentials['consumer_key'], oauth_nonce=secrets.token_hex(16),
                     oauth_timestamp=str(int(time.time())), oauth_signature_method='HMAC-SHA256')
        normalized = '&'.join(esc(k) + '=' + esc(v) for k, v in sorted(list(oauth.items()) + parse_qsl(p.query)))
        base = method + '&' + esc(LOCAL_URL + p.path) + '&' + esc(normalized)
        oauth['oauth_signature'] = base64.b64encode(hmac.new(
            (esc(self.credentials['consumer_secret']) + '&').encode(), base.encode(), hashlib.sha256).digest()).decode()
        auth = 'OAuth ' + ', '.join(esc(k) + '="' + esc(v) + '"' for k, v in oauth.items())
        with self.opener.open(Request(url, data=body, method=method,
                headers={'Authorization': auth, 'Content-Type': 'application/json'}), timeout=30) as response:
            data = json.load(response)
            response_headers = {k.lower(): v for k, v in response.getheaders()}
        if method == 'POST':
            self.created['tags' if path.endswith('/tags') else 'variations' if path.endswith('/variations') else 'products'] += 1
        return data, response_headers


def fixture(source):
    raw = source.read_text()
    section = raw.split('let catalog: [(String, Int)] = [', 1)[1].split(']', 1)[0]
    entries = re.findall(r'\("([^"\n]+)", (\d+)\)', section)
    require(len(entries) == 24, 'canonical_parent_count')
    products = []
    for i, (title, base) in enumerate(entries):
        options = ['S', 'M', 'L', 'XL'] if i < 5 else ['Solo café', 'Café + taza'] if i == 5 else ['']
        products.append(dict(fixtureIndex=i, title=title, type='variable' if len(options) > 1 else 'simple',
            attribute='Talla' if i < 5 else 'Presentación' if i == 5 else None,
            variants=[dict(option=option, sku=f'COBO-CHIM-{i+1:02d}-{j+1:02d}',
                priceMinor=int(base) + (15000 if i == 5 and j == 1 else 0), initialSyntheticStock=4 + 3*j,
                nativeFixtureId=f'demo-commerce-{i}-{j}') for j, option in enumerate(options)]))
    require(sum(len(p['variants']) for p in products) == 40, 'canonical_variant_count')
    return dict(source='apps/ios/CoBo/Services/DemoService.swift',
                sourceSha256=hashlib.sha256(source.read_bytes()).hexdigest(), products=products)


def run(args):
    require(args.credentials.stat().st_mode & 0o077 == 0, 'private_credentials_required')
    credentials = json.loads(args.credentials.read_text())
    require(credentials['store_url'] == LOCAL_URL, 'local_only')
    manifest = fixture(args.source)
    transport = CatalogTransport(credentials, args.apply)
    provider = WooCommerce(transport, LocalPolicy())
    provider.verify(LOCAL_URL, credentials)

    def request(method, path, payload=None, params=None):
        return provider.request(LOCAL_URL, credentials, method, path, params=params, payload=payload)[0]

    def all_rows(path):
        result = []
        for page in range(1, 1001):
            rows, more = provider.page(LOCAL_URL, credentials, path, page)
            result.extend(rows)
            if not more:
                return result
        raise ValueError('page_limit')

    def protected():
        # Retain all unrelated products, children and existing order content as a digest only.
        rows = []
        for p in all_rows('/products'):
            if any(m.get('key') == MARKER for m in p.get('meta_data', [])):
                continue
            # Woo computes randomized related-product recommendations on every GET.
            rows.append({k: v for k, v in p.items() if k != 'related_ids'})
            if p['type'] == 'variable':
                rows.extend(all_rows(f"/products/{p['id']}/variations"))
        return hashlib.sha256(encoded(rows)).hexdigest(), hashlib.sha256(encoded(all_rows('/orders'))).hexdigest()

    before = protected()
    tags = request('GET', '/products/tags', params={'slug': TAG})
    require(len(tags) <= 1, 'duplicate_tag')
    tag = tags[0] if tags else request('POST', '/products/tags', {'name': 'CoBo DEMO ChimChim', 'slug': TAG})
    products = all_rows('/products')
    total_stock = 0
    for group in manifest['products']:
        index, variants = group['fixtureIndex'], group['variants']
        variable = group['type'] == 'variable'
        sku = f'COBO-CHIM-{index+1:02d}-PARENT' if variable else variants[0]['sku']
        matches = [p for p in products if p['sku'] == sku]
        require(len(matches) <= 1, 'duplicate_parent_sku')
        base = dict(name=group['title'], type=group['type'], sku=sku, status='publish', tax_status='none',
                    virtual=True, backorders='no', manage_stock=not variable,
                    tags=[{'id': tag['id']}], meta_data=[{'key': MARKER, 'value': str(index)}],
                    description='<p>CoBo DEMO — catálogo de prueba inspirado en ChimChim; no es una tienda oficial. '
                    'Opciones ilustrativas, existencias sintéticas, sin pagos reales.</p>')
        if variable:
            base['attributes'] = [dict(name=group['attribute'], visible=True, variation=True,
                                       options=[v['option'] for v in variants])]
        else:
            base.update(regular_price=f"{variants[0]['priceMinor']/100:.2f}", stock_quantity=variants[0]['initialSyntheticStock'])
        parent = matches[0] if matches else request('POST', '/products', base)
        require(parent['name'] == group['title'] and parent['type'] == group['type'] and
                any(m.get('key') == MARKER and str(m.get('value')) == str(index) for m in parent['meta_data']) and
                any(t['id'] == tag['id'] for t in parent['tags']), 'parent_identity_mismatch')
        group.update(productId=parent['id'], url=parent['permalink'], sku=sku)
        children = all_rows(f"/products/{parent['id']}/variations") if variable else []
        if variable:
            require(parent['manage_stock'] is False and len(parent['attributes']) == 1 and
                parent['attributes'][0]['name'] == group['attribute'] and parent['attributes'][0]['variation'] and
                parent['attributes'][0]['options'] == [v['option'] for v in variants], 'parent_attributes_mismatch')
            require({c['sku'] for c in children} <= {v['sku'] for v in variants}, 'unexpected_variation')
        for v in variants:
            matches = [c for c in children if c['sku'] == v['sku']]
            require(len(matches) <= 1, 'duplicate_variant_sku')
            child = (matches[0] if matches else request('POST', f"/products/{parent['id']}/variations", dict(
                sku=v['sku'], status='publish', regular_price=f"{v['priceMinor']/100:.2f}", tax_status='none',
                virtual=True, manage_stock=True, stock_quantity=v['initialSyntheticStock'], backorders='no',
                attributes=[{'name': group['attribute'], 'option': v['option']}],
                meta_data=[{'key': MARKER, 'value': str(index)}]))) if variable else None
            actual = child or parent
            mapped = catalog_item(parent, child, allow_variations=True)
            require(mapped['available'] and mapped['priceCents'] == v['priceMinor'] and
                    type(mapped['stockQuantity']) is int and mapped['stockQuantity'] >= 0, 'sellable_mismatch')
            require(actual['stock_quantity'] == v['initialSyntheticStock'], 'synthetic_stock_changed_no_reset')
            if variable:
                require([{k: a[k] for k in ('id', 'name', 'option')} for a in actual['attributes']] ==
                        [{'id': 0, 'name': group['attribute'], 'option': v['option']}], 'variant_option_mismatch')
            total_stock += actual['stock_quantity']
            v.update(productId=parent['id'], variationId=child['id'] if child else None,
                     stockQuantity=actual['stock_quantity'], url=actual['permalink'])
    require(total_stock == 253, 'stock_total_mismatch')
    require(protected() == before, 'unrelated_products_or_orders_changed')
    # Exercise the actual staged importer, including paginated variation requests.
    store = MemoryStore()
    store.put('connection#chimchim-proof', dict(merchantId='chimchim-proof', storeUrl=LOCAL_URL,
        state='connected', currency='MXN', connectionVersion=1, connectionRevision=1,
        verifiedBinding=True, encryptedKeys='memory-only', catalogRevision=0))
    service = Service(store, provider, FixtureCipher(credentials), {'allow_variations': True})
    service.start_import('chimchim-proof')
    for _ in range(100):
        service.import_page('import#chimchim-proof')
        if store.get('import#chimchim-proof')['state'] != 'pending':
            break
    job = store.get('import#chimchim-proof')
    require(job['state'] == 'complete', 'import_incomplete')
    imported = [row['variant'] for _, row in store.scan('item#' + job['generation'] + '#')]
    require(len(imported) == 44 and all(v['available'] for v in imported), 'expected_40_demo_plus_4_acceptance')
    require(service.connection('chimchim-proof')['importedCount'] == 44, 'import_count_mismatch')
    expected = {(str(v['productId']), str(v['variationId']) if v['variationId'] else None): v
                for p in manifest['products'] for v in p['variants']}
    for item in imported:
        key = (item['productId'], item['variationId'])
        if key in expected:
            v = expected[key]
            require(item['priceCents'] == v['priceMinor'] and item['stockQuantity'] == v['stockQuantity'], 'import_mapping_mismatch')
    require(set(expected) <= {(v['productId'], v['variationId']) for v in imported}, 'import_missing_identity')
    manifest.update(storeUrl=LOCAL_URL, currency='MXN', taxable=False, tracked=True, tag=TAG,
                    imagery='WooCommerce placeholders; no external image downloads')
    args.mapping.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n')
    report = dict(result='passed', recordedAt=iso(time.time()), storeUrl=LOCAL_URL,
        createdThisRun=transport.created, demoParents=24, demoSimpleProducts=18, demoVariableParents=6,
        demoChildVariations=22, demoSellableRows=40, demoSyntheticStock=total_stock,
        existingAcceptanceParents=3, existingAcceptanceSellableRows=4, totalParents=27,
        importedCount=44, namesOptionsPricesStockVerified=True, unrelatedProductsAndOrdersUnchanged=True,
        createdOrders=0, publicAuthorizationVerified=False)
    args.report.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--credentials', type=Path, required=True)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--mapping', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    parser.add_argument('--apply', action='store_true', help='Permit creation of missing demo catalog rows only')
    args = parser.parse_args()
    try:
        run(args)
    except Exception as error:
        print('ChimChim seed failed: ' + type(error).__name__)
        raise SystemExit(1)
