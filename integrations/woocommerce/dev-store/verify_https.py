#!/usr/bin/env python3
"""Read-only HTTPS checks using the unchanged production destination/REST transport."""
import argparse
import json
from pathlib import Path
import sys
from urllib.error import HTTPError
from urllib.request import build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from local_proof import NoRedirect, require
from connector.security import DestinationPolicy
from connector.service import iso
from connector.woocommerce import HttpTransport, WooCommerce, catalog_item
import time


def run(args):
    policy = DestinationPolicy([args.url])
    origin = policy.store(args.url)
    policy.address(origin)  # No loopback/private-address exception.
    require(args.credentials.stat().st_mode & 0o077 == 0, 'private_credentials_required')
    keys = json.loads(args.credentials.read_text())
    require(keys['store_url'] == 'http://127.0.0.1:18888', 'isolated_store_keys_required')
    provider = WooCommerce(HttpTransport(policy), policy)
    provider.verify(origin, keys)
    parents, more = provider.page(origin, keys, '/products')
    require(not more and len(parents) == 27, 'parent_count')
    mapped = []
    for p in parents:
        require(p['permalink'].startswith(origin + '/'), 'noncanonical_link')
        if p['type'] == 'variable':
            children, more = provider.page(origin, keys, f"/products/{p['id']}/variations")
            require(not more, 'unexpected_variation_page')
            mapped.extend(catalog_item(p, c, True) for c in children)
        else:
            mapped.append(catalog_item(p))
    require(len(mapped) == 44 and all(v['available'] for v in mapped), 'catalog_eligibility')
    require(sum(v['stockQuantity'] for v in mapped) == 323, 'stock_total')
    # Do not follow redirects or submit a wc-auth approval with invented backend state.
    opener = build_opener(NoRedirect())
    with opener.open(origin + '/', timeout=30) as response:
        require(response.status == 200, 'storefront_status')
        require(b'127.0.0.1:18888' not in response.read(), 'loopback_link')
    try:
        opener.open(origin + '/wc-auth/v1/authorize', timeout=30)
        raise ValueError('expected_missing_parameter_rejection')
    except HTTPError as error:
        require(error.code == 401 and b'Missing parameter app_name' in error.read(), 'auth_route_validation')
    orders, more = provider.page(origin, keys, '/orders')
    require(not more and {o['id'] for o in orders} == {16, 17, 18, 19}, 'orders_changed')
    evidence = dict(result='passed', recordedAt=iso(time.time()), publicUrl=origin,
        storefrontHttp=200, storefrontHasLoopbackLinks=False, wcAuthMissingParameterHttp=401,
        wcAuthRouteRecognized=True, publicApprovalVerified=False, publicNativeReturnVerified=False,
        authenticatedRest='production DNS-pinned HTTPS transport; Basic header only',
        currency='MXN', parents=27, eligibleSellableRows=44, stockTotal=323,
        existingOrderIds=sorted(o['id'] for o in orders), createdOrders=0,
        allowedStoreUrls=origin)
    args.report.write_text(json.dumps(evidence, indent=2) + '\n')
    print(json.dumps(evidence))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', required=True)
    parser.add_argument('--credentials', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    try:
        run(parser.parse_args())
    except Exception as error:
        print('HTTPS verification failed: ' + type(error).__name__)
        raise SystemExit(1)
