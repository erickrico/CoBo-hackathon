#!/usr/bin/env python3
"""Explicit synthetic LOOPBACK-ONLY proof. Never imported or packaged by Lambda.

Creates two externally marked demo orders on the isolated development store, exercises
the actual connector mapper/ledger, and writes only sanitized evidence. No payments run.
"""
import argparse
import base64
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import sys
import time
from urllib.parse import parse_qsl, quote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent / 'runtime'))
from connector.common import UnknownOutcome, amount_minor, encoded
from connector.service import Service, iso
from connector.store import MemoryStore
from connector.woocommerce import WooCommerce, catalog_item

LOCAL_URL = 'http://127.0.0.1:18888'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class LocalPolicy:
    allow_public_stores = False
    allowed = {LOCAL_URL}

    def store(self, value):
        if value != LOCAL_URL:
            raise ValueError('loopback_fixture_required')
        return value


class LocalTransport:
    def __init__(self, credentials, allow_orders=False):
        self.credentials = credentials
        self.allow_orders = allow_orders
        self.opener = build_opener(NoRedirect())
        self.creates = 0
        self.lose_next_create_response = False

    def request(self, method, url, headers=None, body=None):
        parsed = urlsplit(url)
        if parsed.scheme != 'http' or parsed.netloc != '127.0.0.1:18888' or not parsed.path.startswith('/wp-json/wc/v3/'):
            raise ValueError('loopback_fixture_required')
        if method not in ('GET', 'POST') or (method == 'POST' and parsed.path != '/wp-json/wc/v3/orders'):
            raise ValueError('local_proof_mutation_not_allowed')
        if method == 'POST' and not self.allow_orders:
            raise ValueError('explicit_order_opt_in_required')
        oauth = {'oauth_consumer_key': self.credentials['consumer_key'], 'oauth_nonce': secrets.token_hex(16),
                 'oauth_timestamp': str(int(time.time())), 'oauth_signature_method': 'HMAC-SHA256'}
        esc = lambda v: quote(str(v), safe='~')
        parameters = sorted(list(oauth.items()) + parse_qsl(parsed.query))
        normalized = '&'.join(esc(k) + '=' + esc(v) for k, v in parameters)
        base = method + '&' + esc(LOCAL_URL + parsed.path) + '&' + esc(normalized)
        oauth['oauth_signature'] = base64.b64encode(hmac.new((esc(self.credentials['consumer_secret']) + '&').encode(),
            base.encode(), hashlib.sha256).digest()).decode()
        authorization = 'OAuth ' + ', '.join(esc(k) + '="' + esc(v) + '"' for k, v in oauth.items())
        with self.opener.open(Request(url, data=body, method=method,
            headers={'Authorization': authorization, 'Content-Type': 'application/json'}), timeout=30) as response:
            data, response_headers = json.load(response), {k.lower(): v for k, v in response.getheaders()}
        if method == 'POST':
            self.creates += 1
            if self.lose_next_create_response:
                self.lose_next_create_response = False
                raise UnknownOutcome()
        return data, response_headers


class FixtureCipher:
    def __init__(self, credentials):
        self.credentials = credentials

    def decrypt(self, value, merchant, store):
        return self.credentials


def require(condition, code):
    # Acceptance must remain enforced even when Python is run with -O.
    if not condition:
        raise ValueError(code)


def check_stock(before, after, purchased):
    expected = dict(before)
    for fixture in purchased:
        expected[str(fixture['id'])] -= 1
    require(after == expected, 'unexpected_stock_delta')


def run(credentials_path, fixtures_path, report_path, create_orders=False):
    if credentials_path.stat().st_mode & 0o077:
        raise ValueError('credential_file_permissions')
    credentials = json.loads(credentials_path.read_text())
    if credentials['store_url'] != LOCAL_URL:
        raise ValueError('loopback_fixture_required')
    fixtures = json.loads(fixtures_path.read_text())
    transport = LocalTransport(credentials, allow_orders=create_orders)
    provider = WooCommerce(transport, LocalPolicy())
    provider.verify(LOCAL_URL, credentials)
    store = MemoryStore()
    config = dict(bridge_secret='local-proof-only', callback_secret='local-proof-only', public_url=LOCAL_URL,
        return_url=LOCAL_URL, callback_url=LOCAL_URL, allow_demo=True, allow_variations=True)
    service = Service(store, provider, FixtureCipher(credentials), config)
    store.put('connection#local-proof', dict(merchantId='local-proof', storeUrl=LOCAL_URL, state='connected', currency='MXN',
        connectionVersion=1, connectionRevision=1, verifiedBinding=True, encryptedKeys='memory-only', catalogRevision=0))

    def quantities():
        result = {}
        for fixture in fixtures:
            parent, child = provider.product(LOCAL_URL, credentials, fixture.get('parent_id', fixture['id']),
                                              fixture['id'] if fixture.get('parent_id') else None)
            result[str(fixture['id'])] = (child or parent)['stock_quantity']
            if child:
                result['parent-' + str(parent['id'])] = parent['stock_quantity']
        return result

    simple = [f for f in fixtures if not f.get('parent_id')]
    children = [f for f in fixtures if f.get('parent_id')]
    require(len(simple) == 2 and len(children) == 2 and children[0]['parent_id'] == children[1]['parent_id'],
            'expected_two_simple_and_two_sibling_fixtures')
    require(len({f['id'] for f in fixtures}) == 4, 'duplicate_fixture_id')
    # Fail before any POST if fixtures have changed eligibility, stock, or price.
    for fixture in fixtures:
        parent, child = provider.product(LOCAL_URL, credentials, fixture.get('parent_id', fixture['id']),
                                        fixture['id'] if fixture.get('parent_id') else None)
        item = catalog_item(parent, child, allow_variations=True)
        require(item['available'] and item['priceCents'] == amount_minor(fixture['price']), 'fixture_not_sellable')

    service.start_import('local-proof')
    for _ in range(100):
        service.import_page('import#local-proof')
        if store.get('import#local-proof')['state'] != 'pending':
            break
    require(store.get('import#local-proof')['state'] == 'complete', 'catalog_import_incomplete')
    generation = store.get('import#local-proof')['generation']
    catalog = [row['variant'] for _, row in store.scan('item#' + generation + '#')]
    require({f['id'] for f in fixtures} <= {int(v['variationId'] or v['productId']) for v in catalog},
            'catalog_identity_mismatch')
    acceptance_items = [v for v in catalog if int(v['variationId'] or v['productId']) in {f['id'] for f in fixtures}]
    require(len(acceptance_items) == 4 and all(v['available'] for v in acceptance_items),
            'catalog_eligibility_mismatch')
    before = quantities()
    catalog_evidence = dict(complete=True, importedCount=service.connection('local-proof')['importedCount'],
                            acceptanceFixtureCount=4, identitiesMatched=True)
    if not create_orders:
        report = dict(result='passed', recordedAt=iso(time.time()), scope='read-only local preflight; no orders or public auth',
                      currency='MXN', catalog=catalog_evidence, stockBefore=before, orderCreates=0)
        report_path.write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps(report))
        return report
    proof_id = str(uuid4())

    def payload(suffix, selected):
        total = sum(amount_minor(f['price']) for f in selected)
        return dict(merchantId='local-proof', storeUrl=LOCAL_URL, connectionVersion=1, saleId=proof_id + '-' + suffix,
            paymentId='synthetic-' + proof_id + '-' + suffix, currency='MXN', paidTotalMinor=total, subtotalMinor=total,
            tipMinor=0, taxMinor=0, paidAt=iso(time.time()), isDemo=True,
            lines=[dict(productId=str(f.get('parent_id', f['id'])), variationId=str(f['id']) if f.get('parent_id') else None,
                quantity=1, unitPriceMinor=amount_minor(f['price']), title='CoBo isolated synthetic proof') for f in selected])

    normal = payload('normal', [simple[0], children[0]])
    service.submit(normal)
    normal_key = 'sale#local-proof#' + normal['saleId']
    service.process_sale(normal_key)
    service.submit(normal, retry=True)
    service.process_sale(normal_key)
    after_normal = quantities()
    require(transport.creates == 1, 'duplicate_order_create')
    check_stock(before, after_normal, [simple[0], children[0]])
    normal_row = store.get(normal_key)
    require(normal_row['orderId'] and normal_row['state'] == 'synced', 'normal_stock_evidence_pending')
    require(service.exact_order(provider.order(LOCAL_URL, credentials, normal_row['orderId']), normal_row),
            'normal_accounting_mismatch')

    timeout = payload('timeout', [simple[1]])
    transport.lose_next_create_response = True
    service.submit(timeout)
    timeout_key = 'sale#local-proof#' + timeout['saleId']
    service.process_sale(timeout_key)
    require(store.get(timeout_key)['state'] == 'unknown', 'lost_response_not_unknown')
    # Simulate process restart: recreate Service over the persisted ledger snapshot; no new POST.
    restarted = MemoryStore()
    restarted.rows = json.loads(json.dumps(store.rows))
    service = Service(restarted, provider, FixtureCipher(credentials), config)
    for _ in range(100):
        service.process_sale(timeout_key)
        if restarted.get(timeout_key)['orderId']:
            break
    timeout_row = restarted.get(timeout_key)
    require(timeout_row['orderId'] and timeout_row['state'] == 'synced', 'timeout_stock_evidence_pending')
    require(service.exact_order(provider.order(LOCAL_URL, credentials, timeout_row['orderId']), timeout_row),
            'timeout_accounting_mismatch')
    service.submit(timeout, retry=True)
    service.process_sale(timeout_key)
    require(transport.creates == 2, 'duplicate_order_create')
    after_timeout = quantities()
    check_stock(after_normal, after_timeout, [simple[1]])
    report = dict(result='passed', recordedAt=iso(time.time()), scope='isolated local synthetic orders; no Pey charge or public auth',
        currency='MXN', catalog=catalog_evidence, orderCreates=transport.creates,
        normal={'orderId': normal_row['orderId'], 'state': normal_row['state'], 'errorCode': normal_row['errorCode'],
                'exactAccounting': True, 'duplicateCreates': 0},
        lostResponse={'orderId': timeout_row['orderId'], 'state': timeout_row['state'], 'errorCode': timeout_row['errorCode'],
            'unknownBeforeReconciliation': True, 'recoveredAfterLedgerRestart': True, 'duplicateCreates': 0},
        stockBefore=before, stockAfterNormal=after_normal, stockAfterTimeout=after_timeout,
        ownStockVariation=True, siblingAndParentUnchanged=True,
        remainingProof=['Public HTTPS wc-auth callback and KMS/DynamoDB durability', 'Native associated-domain return',
            'Live verified Pey settlement', 'Production plugin and online-checkout interaction'])
    report_path.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--credentials', type=Path, required=True)
    parser.add_argument('--fixtures', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    parser.add_argument('--create-orders', action='store_true', help='Create two synthetic orders on the exact isolated loopback store')
    args = parser.parse_args()
    try:
        run(args.credentials, args.fixtures, args.report, create_orders=args.create_orders)
    except Exception as error:
        # Do not leak Authorization, URLs, provider bodies, or exception reprs.
        print('Local proof failed: ' + type(error).__name__)
        raise SystemExit(1)
