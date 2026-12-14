#!/usr/bin/env python3
"""Read-only local REST checks; OAuth secrets stay in memory and headers."""
import base64
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import time
from urllib.parse import quote
from urllib.request import Request, build_opener, HTTPRedirectHandler


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main():
    path = Path(__file__).resolve().parents[3] / '.local/woocommerce-test-store/credentials.json'
    assert path.stat().st_mode & 0o077 == 0, 'Credential permissions must be 0600'
    credentials = json.loads(path.read_text())
    assert credentials['store_url'] == 'http://127.0.0.1:18888', 'Local test URL required'
    opener = build_opener(NoRedirect())

    def get(endpoint):
        url = credentials['store_url'] + '/wp-json/wc/v3' + endpoint
        oauth = {'oauth_consumer_key': credentials['consumer_key'], 'oauth_nonce': secrets.token_hex(16),
                 'oauth_timestamp': str(int(time.time())), 'oauth_signature_method': 'HMAC-SHA256'}
        esc = lambda value: quote(str(value), safe='~')
        normalized = '&'.join(esc(k) + '=' + esc(v) for k, v in sorted(oauth.items()))
        base = 'GET&' + esc(url) + '&' + esc(normalized)
        oauth['oauth_signature'] = base64.b64encode(hmac.new((esc(credentials['consumer_secret']) + '&').encode(), base.encode(), hashlib.sha256).digest()).decode()
        header = 'OAuth ' + ', '.join(esc(k) + '="' + esc(v) + '"' for k, v in oauth.items())
        with opener.open(Request(url, headers={'Authorization': header}), timeout=15) as response:
            return json.load(response)

    assert get('/settings/general/woocommerce_currency')['value'] == 'MXN'
    assert get('/settings/products/woocommerce_manage_stock')['value'] == 'yes'
    products = get('/products')
    rows = []
    for p in products:
        sellable = get('/products/' + str(p['id']) + '/variations') if p['type'] == 'variable' else [p]
        for item in sellable:
            assert item['tax_status'] == 'none' and item['manage_stock'] is True
            assert item['backorders'] == 'no' and item['status'] == 'publish'
            rows.append({key: item[key] for key in ('id', 'sku', 'stock_quantity', 'price')})
    assert len(rows) == 4
    get('/orders')
    print(json.dumps({'result': 'passed', 'currency': 'MXN', 'global_stock': True, 'fixtures': rows}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Never print URLs, headers, response bodies or exception representations.
        print('Local REST verification failed: ' + type(error).__name__)
        raise SystemExit(1)
