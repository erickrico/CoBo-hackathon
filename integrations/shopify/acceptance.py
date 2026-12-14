#!/usr/bin/env python3
"""Real isolated-store acceptance: observer reads Shopify; writes go through the connector.

No payment gateway is invoked. Supply an immutable isDemo paid intent exported by
the trusted demo backend. Keep the evidence file to resume safely after interruption.
"""
import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).parent / 'runtime'))
from connector.common import Fault, digest, encoded, shop_domain
from connector.security import bridge_headers
from connector.service import Service
from connector.shopify import (API_VERSION, CATALOG, FIND_ORDERS, HttpTransport,
                               Shopify, eligible_location)

IDENTITY = '''query AcceptanceIdentity {
  shop { id name myshopifyDomain currencyCode plan { partnerDevelopment publicDisplayName } }
  location { id name isActive fulfillsOnlineOrders isFulfillmentService }
}'''
STOCK = '''query AcceptanceStock($ids: [ID!]!) {
  nodes(ids: $ids) { ... on ProductVariant {
    id taxable product { id tags status }
    inventoryItem { id tracked inventoryLevels(first: 250) {
      nodes { location { id } quantities(names: ["available"]) { name quantity } }
      pageInfo { hasNextPage }
    } }
  } }
}'''


TRIAL_SHOP = 'ebuppe-mi.myshopify.com'
TRIAL_LOCATION = 'gid://shopify/Location/87644045406'
TRIAL_CATALOG = Path(__file__).parent / 'catalog' / 'catalog-mapping.json'


class TrialAuthorization:
    """Local operator approval, never a substitute for authenticated shop identity."""
    def __init__(self, approval, shop):
        self.approval = approval
        require(shop == TRIAL_SHOP == approval.get('shopDomain'), 'trial_shop_not_allowed')
        require(re.fullmatch(r'gid://shopify/Shop/[1-9][0-9]*', approval.get('shopId', '')),
                'verified_trial_shop_gid_required')
        require(approval.get('locationId') == TRIAL_LOCATION, 'trial_location_not_allowed')
        require(approval.get('isolatedPasswordProtectedTrialVerified') is True,
                'fresh_isolated_trial_verification_required')
        require(re.fullmatch(r'[0-9a-f]{64}', approval.get('payloadHash', '')),
                'trial_exact_intent_hash_required')
        mapping = json.loads(TRIAL_CATALOG.read_text())
        self.variants = {v['variantId']: (p['productId'], v['priceMinor'])
                         for p in mapping['products'] for v in p['variants']}
        require(len(self.variants) == 40 and len(approval.get('variantIds', [])) == 40
                and set(approval['variantIds']) == set(self.variants), 'trial_exact_allowlist_required')
        self.check_time()

    def check_time(self):
        issued, expires = self.approval.get('issuedAt'), self.approval.get('expiresAt')
        require(type(issued) is int and type(expires) is int
                and issued <= time.time() < expires and 0 < expires - issued <= 3600,
                'trial_authorization_expired_or_invalid')

    def identity(self, identity):
        self.check_time()
        shop = identity['shop']
        require(shop['myshopifyDomain'] == TRIAL_SHOP and shop['id'] == self.approval['shopId'],
                'trial_shop_identity_mismatch')
        require(shop['plan']['partnerDevelopment'] is False
                and shop['plan'].get('publicDisplayName') == 'Trial', 'verified_trial_plan_required')
        require(shop['currencyCode'] == 'MXN' and identity['location']['id'] == TRIAL_LOCATION,
                'trial_currency_or_location_mismatch')

    def payload(self, payload):
        self.check_time()
        require(payload.get('isDemo') is True and payload.get('currency') == 'MXN'
                and payload.get('taxMinor') == 0 and payload.get('tipMinor') == 0,
                'trial_demo_mxn_zero_tax_tip_required')
        require(payload.get('shopDomain') == TRIAL_SHOP and payload.get('locationId') == TRIAL_LOCATION,
                'trial_payload_identity_mismatch')
        lines = payload.get('lines', [])
        require(2 <= len(lines) <= 4 and len({x['variantId'] for x in lines}) == len(lines),
                'trial_bounded_lines_required')
        for line in lines:
            require(line['variantId'] in self.variants, 'trial_variant_not_allowed')
            require(type(line['quantity']) is int and 1 <= line['quantity'] <= 2,
                    'trial_quantity_limit')
            require(line['unitPriceMinor'] == self.variants[line['variantId']][1], 'trial_fixture_price_mismatch')
        require(sum(x['quantity'] for x in lines) <= 4, 'trial_total_quantity_limit')
        require(digest(payload) == self.approval['payloadHash'], 'trial_intent_not_authorized')


def require(condition, code):
    if not condition:
        raise Fault(code)


def write_evidence(path, value):
    # Contains IDs/counts and the immutable demo intent hash, never credentials/customer fields.
    temp = path.with_suffix(path.suffix + '.tmp')
    with temp.open('w', encoding='utf-8') as file:
        os.chmod(temp, 0o600)
        json.dump(value, file, indent=2)
        file.flush()
        os.fsync(file.fileno())
    temp.replace(path)


class Acceptance:
    def __init__(self, base, secret, shop, token, transport=None, trial_authorization=None):
        parsed = urlsplit(base)
        require(parsed.scheme == 'https' and parsed.netloc and not parsed.username
                and parsed.path in ('', '/') and not parsed.query and not parsed.fragment,
                'connector_https_origin_required')
        require(bool(secret and token), 'request_secret_and_observer_token_required')
        self.base, self.secret, self.shop, self.token = base.rstrip('/'), secret, shop_domain(shop), token
        self.trial = TrialAuthorization(trial_authorization, self.shop) if trial_authorization is not None else None
        self.transport = transport or HttpTransport()
        self.provider = Shopify(self.transport, '', '')

    def gql(self, query, variables=None):
        return self.provider.gql(self.shop, self.token, query, variables)

    def bridge(self, operation, payload):
        if operation == 'sales' and self.trial:
            self.trial.payload(payload)
            self.trial.identity(self.gql(IDENTITY))
        path, body = '/v1/' + operation, encoded(payload)
        headers = bridge_headers(self.secret, str(uuid4()), 'POST', path, body, time.time())
        return self.transport.post(self.base + path, body, headers)

    def preflight(self, merchant):
        identity = self.gql(IDENTITY)
        require(identity['shop']['myshopifyDomain'] == self.shop, 'observer_shop_mismatch')
        if self.trial:
            self.trial.identity(identity)
        else:
            require(identity['shop']['plan']['partnerDevelopment'] is True, 'development_store_required')
        location = eligible_location(identity)
        conn = self.bridge('status', {'merchantId': merchant})
        require(conn.get('state') == 'connected' and conn.get('verifiedBinding') is True
                and not conn.get('pendingFinalization'), 'complete_merchant_oauth_first')
        require(conn.get('shopDomain') == self.shop and conn.get('currency') == 'MXN'
                and conn.get('defaultLocation', {}).get('id') == location['id'], 'connection_identity_mismatch')
        variants, cursor = [], None
        for _ in range(20):
            page = self.gql(CATALOG, {'after': cursor, 'location': location['id']})['productVariants']
            variants.extend(page['nodes'])
            if not page['pageInfo']['hasNextPage']:
                break
            cursor = page['pageInfo']['endCursor']
            require(bool(cursor), 'catalog_cursor_missing')
        else:
            raise Fault('catalog_demo_limit')
        require(len({v['id'] for v in variants}) == len(variants), 'catalog_changed_during_read')
        return conn, variants

    def stock(self, payload):
        nodes = self.gql(STOCK, {'ids': [x['variantId'] for x in payload['lines']]})['nodes']
        require(len(nodes) == len(payload['lines']) and all(nodes), 'variants_missing')
        values, products = {}, []
        for node, line in zip(nodes, payload['lines']):
            item = node['inventoryItem']
            if self.trial:
                require(node['id'] in self.trial.variants
                        and node['product']['id'] == self.trial.variants[node['id']][0]
                        and 'cobo-demo' in node['product']['tags'], 'trial_product_binding_mismatch')
            require(node['id'] == line['variantId'] and item['id'] == line['inventoryItemId'], 'variant_binding_mismatch')
            require('cobo-acceptance' in node['product']['tags'], 'acceptance_product_tag_required')
            require(item['tracked'] and not node['taxable'] and node['product']['status'] == 'ACTIVE', 'unsupported_test_variant')
            levels = item['inventoryLevels']
            require(not levels['pageInfo']['hasNextPage'], 'inventory_location_limit')
            values[node['id']] = {level['location']['id']: next(
                q['quantity'] for q in level['quantities'] if q['name'] == 'available') for level in levels['nodes']}
            products.append(node['product']['id'])
        require(len(products) >= 2 and len(set(products)) < len(products), 'two_variants_of_one_product_required')
        return values

    def orders(self, payload):
        result = self.gql(FIND_ORDERS, {'query': 'source_identifier:cobo-' + digest(payload), 'after': None})['orders']
        require(not result['pageInfo']['hasNextPage'], 'ambiguous_order_matches')
        return result['nodes']

    def run(self, payload, evidence_path, timeout=180, settle=15):
        require(payload.get('isDemo') is True, 'only_demo_paid_intents_allowed')
        if self.trial:
            self.trial.payload(payload)
        # Reuse production validation; no credentials or local persistence are needed for it.
        validator = Service(None, None, None, {'allow_demo': True})
        conn, catalog = self.preflight(payload['merchantId'])
        validator.validate_sale(payload, conn)
        require(set(x['variantId'] for x in payload['lines']).issubset({v['id'] for v in catalog}), 'catalog_variant_missing')
        observed = self.stock(payload)
        scope = {'mode': 'isolated-trial', 'shopId': self.trial.approval['shopId']} if self.trial else {'mode': 'development'}
        if evidence_path.exists():
            report = json.loads(evidence_path.read_text())
            require(report['payloadHash'] == digest(payload) and report['connectorOrigin'] == self.base,
                    'evidence_payload_or_connector_mismatch')
            require(report.get('authorizationScope', {'mode': 'development'}) == scope, 'evidence_authorization_scope_mismatch')
        else:
            require(not self.orders(payload), 'existing_order_requires_original_evidence')
            for line in payload['lines']:
                require(observed[line['variantId']].get(payload['locationId'], -1) >= line['quantity'], 'insufficient_test_stock')
            report = dict(apiVersion=API_VERSION, connectorOrigin=self.base, shopDomain=self.shop,
                          payloadHash=digest(payload), saleId=payload['saleId'], before=observed, authorizationScope=scope,
                          catalogVariantCount=len(catalog), phase='prepared', startedAt=int(time.time()))
            # Persist baseline BEFORE the first potentially mutating call. Never reset on resume.
            write_evidence(evidence_path, report)
        deadline = time.monotonic() + timeout
        while True:
            result = self.bridge('sales', payload)
            report.update(phase='submitted', saleResult=result)
            write_evidence(evidence_path, report)
            if result.get('state') == 'synced':
                break
            require(result.get('state') != 'needs_attention', 'sale_needs_attention_see_evidence')
            require(time.monotonic() < deadline, 'acceptance_pending_resume_same_payload_and_evidence')
            time.sleep(3)
        # Independent Shopify reads verify accounting, then an explicit duplicate replay.
        self.verify(payload, report, validator)
        replay = self.bridge('sales', payload)
        require(replay.get('state') == 'synced' and replay.get('orderId') == result.get('orderId'), 'replay_changed_sale')
        time.sleep(settle)
        self.verify(payload, report, validator)
        report.update(phase='passed', replay=replay, completedAt=int(time.time()))
        write_evidence(evidence_path, report)
        return report

    def verify(self, payload, report, validator):
        orders = self.orders(payload)
        require(len(orders) == 1, 'expected_exactly_one_shopify_order')
        require(validator.order_matches(orders[0], {'payload': payload, 'payloadHash': digest(payload)}), 'shopify_paid_test_order_mismatch')
        require(orders[0]['id'] == report['saleResult']['orderId'], 'connector_order_id_mismatch')
        after = self.stock(payload)
        expected = json.loads(json.dumps(report['before']))
        for line in payload['lines']:
            expected[line['variantId']][payload['locationId']] -= line['quantity']
        require(after == expected, 'inventory_not_exactly_one_deduction_or_other_location_changed')
        report.update(orderId=orders[0]['id'], after=after)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['preflight', 'run'])
    parser.add_argument('--shop', required=True)
    parser.add_argument('--merchant-id')
    parser.add_argument('--payload-file', type=Path)
    parser.add_argument('--evidence', type=Path)
    parser.add_argument('--confirm-dev-shop', help='For run, repeat the exact shop domain to authorize demo writes')
    parser.add_argument('--trial-authorization', type=Path, help='Expiring isolated trial operator approval JSON')
    parser.add_argument('--confirm-trial-shop', help='Repeat exact authorized trial domain for run')
    parser.add_argument('--timeout', type=int, default=180)
    parser.add_argument('--settle', type=int, default=15)
    args = parser.parse_args()
    try:
        runner = Acceptance(os.environ.get('COBO_SHOPIFY_CONNECTOR_URL', ''),
                            os.environ.get('COBO_SHOPIFY_REQUEST_SECRET', ''), args.shop,
                            os.environ.get('SHOPIFY_OBSERVER_ACCESS_TOKEN', ''),
                            trial_authorization=json.loads(args.trial_authorization.read_text()) if args.trial_authorization else None)
        if args.operation == 'preflight':
            require(bool(args.merchant_id), 'merchant_id_required')
            conn, catalog = runner.preflight(args.merchant_id)
            print(json.dumps({'state': conn['state'], 'shopDomain': args.shop,
                              'locationId': conn['defaultLocation']['id'], 'catalogVariantCount': len(catalog)}))
        else:
            if runner.trial:
                require(args.confirm_trial_shop == args.shop and args.confirm_dev_shop is None, 'confirm_exact_trial_shop_required')
            else:
                require(args.confirm_dev_shop == args.shop and args.confirm_trial_shop is None, 'confirm_exact_development_shop_required')
            require(args.payload_file is not None and args.evidence is not None, 'payload_and_evidence_paths_required')
            require(args.timeout > 0 and args.settle >= 5, 'positive_timeout_and_settle_at_least_five_required')
            payload = json.loads(args.payload_file.read_text())
            require(payload.get('shopDomain') == args.shop, 'payload_shop_mismatch')
            report = runner.run(payload, args.evidence, args.timeout, args.settle)
            print(json.dumps({'phase': report['phase'], 'orderId': report['orderId'], 'evidence': str(args.evidence)}))
        return 0
    except Fault as exc:
        print(json.dumps({'errorCode': exc.code}), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, StopIteration):
        print(json.dumps({'errorCode': 'invalid_acceptance_input_or_response'}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
