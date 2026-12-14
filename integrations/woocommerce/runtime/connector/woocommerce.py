"""Woo v3 only: GET catalog/settings/orders and one POST /orders. No stock writes."""
import base64
import http.client
import json
import socket
import ssl
from urllib.parse import urlencode, urlsplit

from .common import Fault, UnknownOutcome, amount_minor, encoded, remote_id


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, address):
        super().__init__(host, timeout=12, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        # Connect to the vetted address, retaining original host for SNI/certificate checks.
        sock = socket.create_connection((self.address, 443), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class HttpTransport:
    def __init__(self, policy):
        self.policy = policy

    def request(self, method, url, headers=None, body=None):
        p = urlsplit(url)
        address = self.policy.address(url)
        connection = PinnedHTTPSConnection(p.hostname, address)
        try:
            connection.request(method, p.path + ('?' + p.query if p.query else ''), body, headers or {})
            response = connection.getresponse()
            raw = response.read(2_000_001)
            if len(raw) > 2_000_000:
                raise UnknownOutcome()
            # Never follow redirects, including same-host redirects: credentials stay on one request.
            if 300 <= response.status < 400:
                raise Fault('provider_redirect_refused', 502)
            if response.status in (401, 403):
                raise Fault('woocommerce_reconnect_required', 401)
            if not 200 <= response.status < 300:
                raise UnknownOutcome() if method == 'POST' or response.status >= 500 else Fault('provider_request_rejected', 502)
            return json.loads(raw), {k.lower(): v for k, v in response.getheaders()}
        except (OSError, http.client.HTTPException, ValueError):
            raise UnknownOutcome() from None
        finally:
            connection.close()


class WooCommerce:
    def __init__(self, transport, policy):
        self.transport, self.policy = transport, policy

    def request(self, store, credentials, method, path, params=None, payload=None):
        store = self.policy.store(store)
        if not path.startswith('/') or '..' in path or '?' in path:
            raise Fault('invalid_provider_path')
        token = base64.b64encode((credentials['consumer_key'] + ':' + credentials['consumer_secret']).encode()).decode()
        url = store + '/wp-json/wc/v3' + path
        if params:
            url += '?' + urlencode(params)
        return self.transport.request(method, url, {'Authorization': 'Basic ' + token, 'Content-Type': 'application/json'},
                                      encoded(payload) if payload is not None else None)

    def verify(self, store, credentials):
        currency, _ = self.request(store, credentials, 'GET', '/settings/general/woocommerce_currency')
        stock, _ = self.request(store, credentials, 'GET', '/settings/products/woocommerce_manage_stock')
        self.request(store, credentials, 'GET', '/orders', {'per_page': 1, 'context': 'edit'})
        if currency.get('value') != 'MXN':
            raise Fault('unsupported_currency')
        if stock.get('value') != 'yes':
            raise Fault('global_stock_management_required')
        return {'currency': 'MXN'}

    def page(self, store, credentials, path, page=1, extra=None):
        data, headers = self.request(store, credentials, 'GET', path,
            {'per_page': 100, 'page': page, 'orderby': 'id', 'order': 'asc', 'context': 'edit', **(extra or {})})
        if not isinstance(data, list):
            raise Fault('invalid_provider_page')
        try:
            pages = int(headers['x-wp-totalpages'])
        except (KeyError, ValueError):
            raise Fault('missing_pagination_evidence') from None
        if not 0 <= pages <= 1000 or (page > pages and data):
            raise Fault('invalid_pagination_evidence')
        return data, page < pages

    def product(self, store, credentials, product_id, variation_id=None):
        parent, _ = self.request(store, credentials, 'GET', '/products/' + str(remote_id(product_id)), {'context': 'edit'})
        if variation_id:
            child, _ = self.request(store, credentials, 'GET', f'/products/{remote_id(product_id)}/variations/{remote_id(variation_id)}', {'context': 'edit'})
            return parent, child
        return parent, None

    def create_order(self, store, credentials, payload):
        return self.request(store, credentials, 'POST', '/orders', payload=payload)[0]

    def order(self, store, credentials, order_id):
        return self.request(store, credentials, 'GET', '/orders/' + str(remote_id(order_id)), {'context': 'edit'})[0]


def catalog_item(parent, child=None, allow_variations=False):
    p = child if child is not None else parent
    reason = None
    if parent.get('type') != ('variable' if child is not None else 'simple'):
        reason = 'unsupported_product_type'
    elif child is not None and not allow_variations:
        reason = 'variation_proof_required'
    elif parent.get('status') != 'publish' or p.get('status') != 'publish':
        reason = 'unpublished'
    elif p.get('tax_status') != 'none':
        reason = 'taxable_or_inherited_tax'
    elif p.get('manage_stock') is not True:
        reason = 'stock_not_independently_managed'
    elif p.get('backorders') != 'no':
        reason = 'backorders_not_supported'
    elif type(p.get('stock_quantity')) is not int:
        reason = 'unknown_stock'
    elif p['stock_quantity'] < 0:
        reason = 'invalid_stock'
    elif p['stock_quantity'] == 0 or p.get('stock_status') != 'instock':
        reason = 'out_of_stock'
    try:
        price = amount_minor(p.get('price'))
        if not 1 <= price <= 9_999_999:
            reason = 'unsupported_price'
    except Fault:
        price, reason = 0, 'unsupported_price'
    image = (p.get('image') or {}) if child is not None else {}
    image = image or next(iter(parent.get('images') or []), {})
    return {'productId': str(remote_id(parent['id'])), 'variationId': str(remote_id(p['id'])) if child is not None else None,
        'productTitle': str(parent.get('name', ''))[:300],
        'variantTitle': ' / '.join(str(a.get('option', '')) for a in p.get('attributes', []) if 'option' in a)[:300],
        'options': [{'name': str(a.get('name', ''))[:100], 'value': str(a.get('option', ''))[:100]} for a in p.get('attributes', []) if 'option' in a],
        'photoUrl': image.get('src'), 'priceCents': price, 'stockQuantity': p.get('stock_quantity'),
        'available': reason is None, 'unavailableReason': reason, 'tracked': p.get('manage_stock') is True,
        'taxable': p.get('tax_status') != 'none', 'backorders': p.get('backorders') != 'no',
        'published': parent.get('status') == 'publish' and p.get('status') == 'publish',
        'stockOwnership': 'self' if p.get('manage_stock') is True else 'parent',
        'type': 'variation' if child is not None else parent.get('type', 'unsupported')}
