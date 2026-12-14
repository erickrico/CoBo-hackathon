#!/usr/bin/env python3
"""Explicit operator entrypoint; reads secrets from environment, never prints them.

This script performs a signed request only when explicitly run. For sales/retry,
use the original immutable trusted-backend intent file; never manufacture a paid claim.
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).parent / 'runtime'))
from connector.common import Fault, encoded
from connector.security import bridge_headers
from connector.shopify import HttpTransport


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['status', 'import', 'sales/retry'])
    parser.add_argument('--merchant-id')
    parser.add_argument('--payload-file', type=Path)
    args = parser.parse_args()
    base = os.environ.get('COBO_SHOPIFY_CONNECTOR_URL', '').rstrip('/')
    secret = os.environ.get('COBO_SHOPIFY_REQUEST_SECRET', '')
    parsed = urlsplit(base)
    if parsed.scheme != 'https' or not parsed.netloc or parsed.username or parsed.query or parsed.fragment or not secret:
        parser.error('HTTPS COBO_SHOPIFY_CONNECTOR_URL and COBO_SHOPIFY_REQUEST_SECRET are required')
    if args.operation == 'sales/retry':
        if not args.payload_file:
            parser.error('sales/retry requires original immutable --payload-file')
        body = args.payload_file.read_bytes()
        json.loads(body)
    else:
        if not args.merchant_id:
            parser.error('--merchant-id is required')
        body = encoded({'merchantId': args.merchant_id})
    path = '/v1/' + args.operation
    headers = bridge_headers(secret, str(uuid4()), 'POST', path, body, time.time())
    try:
        result = HttpTransport().post(base + path, body, headers)
    except Fault as exc:
        print(json.dumps({'errorCode': exc.code}), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
