"""Pinned Admin GraphQL transport. Never retry mutations in the transport layer."""
import json
import urllib.error
import urllib.request
from decimal import Decimal

from .common import Fault, UnknownOutcome, encoded, shop_domain

API_VERSION = '2026-10'
SCOPES = 'read_products,read_inventory,read_locations,read_orders,write_orders,write_inventory'

IDENTITY = '''query Identity {
  shop { id name currencyCode }
  location { id name isActive fulfillsOnlineOrders isFulfillmentService }
}'''
CATALOG = '''query Catalog($after: String, $location: ID!) {
  productVariants(first: 50, after: $after) {
    nodes { id title sku barcode price taxable selectedOptions { name value }
      image { url } product { id title status featuredImage { url } }
      inventoryItem { id tracked inventoryLevel(locationId: $location) {
        quantities(names: ["available"]) { name quantity }
      } }
    }
    pageInfo { hasNextPage endCursor }
  }
}'''
VARIANT = '''query Variants($ids: [ID!]!, $location: ID!) {
  nodes(ids: $ids) { ... on ProductVariant { id price taxable product { status }
    inventoryItem { id tracked inventoryLevel(locationId: $location) {
      quantities(names: ["available"]) { name quantity }
    } }
  } }
}'''
ORDER_FIELDS = '''id test sourceIdentifier displayFinancialStatus
  totalPriceSet { shopMoney { amount currencyCode } }
  customAttributes { key value }
  lineItems(first: 100) { nodes { quantity variant { id }
    originalUnitPriceSet { shopMoney { amount currencyCode } }
  } pageInfo { hasNextPage } }
  transactions { kind status gateway amountSet { shopMoney { amount currencyCode } } }
'''
CREATE_ORDER = '''mutation CreateOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput!) {
  orderCreate(order: $order, options: $options) {
    userErrors { field message } order { ''' + ORDER_FIELDS + ''' }
  }
}'''
FIND_ORDERS = '''query FindOrders($query: String!, $after: String) {
  orders(first: 50, query: $query, after: $after) {
    nodes { ''' + ORDER_FIELDS + ''' } pageInfo { hasNextPage endCursor }
  }
}'''
ADJUST = '''mutation Adjust($input: InventoryAdjustQuantitiesInput!, $key: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
    userErrors { field message code }
    inventoryAdjustmentGroup { createdAt referenceDocumentUri changes { name delta } }
  }
}'''
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class HttpTransport:
    def __init__(self):
        self.opener = urllib.request.build_opener(NoRedirect())

    def post(self, url, payload, headers=None):
        body = payload if isinstance(payload, bytes) else encoded(payload)
        request = urllib.request.Request(url, data=body, method='POST',
                                         headers={'Content-Type': 'application/json', **(headers or {})})
        try:
            with self.opener.open(request, timeout=10) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise Fault('shopify_reconnect_required', 401) from None
            # Includes 429/5xx: callers choose conservative mutation recovery.
            raise UnknownOutcome() from None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            raise UnknownOutcome() from None


class Shopify:
    def __init__(self, transport, client_id, client_secret):
        self.transport, self.client_id, self.client_secret = transport, client_id, client_secret

    def exchange(self, shop, **grant):
        return self.transport.post(f'https://{shop_domain(shop)}/admin/oauth/access_token',
                                   {'client_id': self.client_id, 'client_secret': self.client_secret, **grant})

    def gql(self, shop, token, query, variables=None):
        response = self.transport.post(f'https://{shop_domain(shop)}/admin/api/{API_VERSION}/graphql.json',
                                       {'query': query, 'variables': variables or {}},
                                       {'X-Shopify-Access-Token': token})
        if response.get('errors') or not response.get('data'):
            # Don't log remote messages or infer mutation non-execution from partial data.
            raise UnknownOutcome()
        return response['data']


def amount_minor(value):
    amount = Decimal(str(value)) * 100
    if not amount.is_finite() or amount != amount.to_integral_value() or amount < 0:
        raise Fault('unsupported_price')
    return int(amount)


def eligible_location(data, expected=None):
    location = data.get('location')
    if data['shop']['currencyCode'] != 'MXN':
        raise Fault('unsupported_currency')
    if not location or not location['isActive'] or not location['fulfillsOnlineOrders'] or location['isFulfillmentService']:
        raise Fault('invalid_default_location')
    if expected and location['id'] != expected:
        raise Fault('default_location_changed')
    return location


def available(variant):
    item = variant['inventoryItem']
    level = item.get('inventoryLevel')
    if not item['tracked'] or not level:
        return None
    values = {x['name']: x['quantity'] for x in level['quantities']}
    return values.get('available')
