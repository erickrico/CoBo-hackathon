import base64
import copy
import hashlib
import hmac
import json
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest

from connector.common import Fault, UnknownOutcome, digest, encoded
from connector.handler import Application
from connector.security import bridge_headers, verify_bridge, verify_oauth
from connector.service import Service
from connector.shopify import SCOPES, Shopify
from connector.store import MemoryStore, lease, save

MERCHANT = '11111111-1111-4111-8111-111111111111'
LOCATION = 'gid://shopify/Location/1'
VARIANT = 'gid://shopify/ProductVariant/2'
ITEM = 'gid://shopify/InventoryItem/3'


class TestCipher:
    __test__ = False

    def encrypt(self, value, merchant, shop):
        return base64.b64encode(encoded([merchant, shop, value])).decode()

    def decrypt(self, value, merchant, shop):
        m, s, tokens = json.loads(base64.b64decode(value))
        assert (m, s) == (merchant, shop)
        return tokens


class ScriptedTransport:
    def __init__(self):
        self.script, self.calls = [], []

    def add(self, operation, response):
        self.script.append((operation, response))
        return self

    def post(self, url, payload, headers=None):
        self.calls.append((url, copy.deepcopy(payload), headers))
        assert self.script, 'Unexpected provider request'
        operation, result = self.script.pop(0)
        assert operation in (payload.get('query', url) if isinstance(payload, dict) else url)
        if isinstance(result, Exception):
            raise result
        return result(payload) if callable(result) else copy.deepcopy(result)


def identity(location=LOCATION, active=True):
    return {'data': {'shop': {'id': 'gid://shopify/Shop/10', 'name': 'Fixture shop', 'currencyCode': 'MXN'},
                     'location': {'id': location, 'name': 'Primary', 'isActive': active,
                                  'fulfillsOnlineOrders': True, 'isFulfillmentService': False}}}


def variant(stock=10, tracked=True, taxable=False):
    return {'id': VARIANT, 'title': 'Default Title', 'sku': 'SKU-1', 'barcode': None,
            'price': '12.50', 'taxable': taxable, 'selectedOptions': [], 'image': None,
            'product': {'id': 'gid://shopify/Product/4', 'title': 'Tea', 'status': 'ACTIVE',
                        'featuredImage': {'url': 'https://cdn.shopify.com/tea.png'}},
            'inventoryItem': {'id': ITEM, 'tracked': tracked,
                              'inventoryLevel': {'quantities': [{'name': 'available', 'quantity': stock}]}}}


def stock_result(**kwargs):
    return {'data': {'nodes': [variant(**kwargs)]}}


def order_from_input(request):
    order = request['variables']['order']
    return {'id': 'gid://shopify/Order/5', 'test': order['test'], 'sourceIdentifier': order['sourceIdentifier'],
            'customAttributes': order['customAttributes'], 'displayFinancialStatus': 'PAID',
            'totalPriceSet': order['transactions'][0]['amountSet'], 'transactions': order['transactions'],
            'lineItems': {'pageInfo': {'hasNextPage': False}, 'nodes': [
                {'variant': {'id': x['variantId']}, 'quantity': x['quantity'], 'originalUnitPriceSet': x['priceSet']}
                for x in order['lineItems']]}}


def created(request):
    return {'data': {'orderCreate': {'order': order_from_input(request), 'userErrors': []}}}


ADJUSTED = {'data': {'inventoryAdjustQuantities': {'userErrors': [], 'inventoryAdjustmentGroup': {
    'createdAt': '2026-12-02T00:00:00Z', 'referenceDocumentUri': 'cobo://fixture',
    'changes': [{'name': 'available', 'delta': -2}]}}}}


@pytest.fixture
def setup():
    store, transport, queued = MemoryStore(), ScriptedTransport(), []
    config = dict(client_id='public-client-id', client_secret='fixture-app-secret', bridge_secret='fixture-request-secret',
                  callback_secret='fixture-callback-secret', public_url='https://connector.example',
                  return_url='https://frontend.example/shopify/callback', callback_url='https://backend.example/shopify-bridge', allow_demo=True)
    clock = [1000]
    service = Service(store, Shopify(transport, config['client_id'], config['client_secret']), TestCipher(),
                      config, queued.append, now=lambda: clock[0])
    conn = dict(merchantId=MERCHANT, shopDomain='fixture.myshopify.com', shopName='Fixture', state='connected',
                currency='MXN', connectionVersion=1, connectionRevision=1,
                defaultLocation={'id': LOCATION, 'name': 'Primary', 'eligible': True},
                encryptedTokens=service.cipher.encrypt({'access_token': 'fixture-token', 'refresh_token': 'fixture-refresh'},
                                                        MERCHANT, 'fixture.myshopify.com'),
                accessExpiresAt=10**9, refreshExpiresAt=10**9, refreshState='ready')
    store.put('connection#' + MERCHANT, conn)
    store.put('shop#fixture.myshopify.com', {'merchantId': MERCHANT})
    return service, transport, clock, queued


def payload(**overrides):
    return dict(merchantId=MERCHANT, shopDomain='fixture.myshopify.com', connectionVersion=1,
        saleId='22222222-2222-4222-8222-222222222222', paymentId='33333333-3333-4333-8333-333333333333',
        currency='MXN', paidTotalMinor=2500, subtotalMinor=2500, tipMinor=0, taxMinor=0,
        paidAt='2026-12-02T00:00:00Z', locationId=LOCATION, isDemo=True,
        lines=[{'productId': 'gid://shopify/Product/4', 'variantId': VARIANT, 'inventoryItemId': ITEM,
                'quantity': 2, 'unitPriceMinor': 1250, 'title': 'Tea'}]) | overrides


def sale_key(p):
    return 'sale#' + p['merchantId'] + '#' + p['saleId']


def happy_script(transport, adjustment=ADJUSTED):
    transport.add('query Identity', identity()).add('query Variant', stock_result())
    transport.add('mutation CreateOrder', created).add('query Variant', stock_result())
    transport.add('mutation Adjust', adjustment)


@pytest.mark.parametrize('is_demo', [True, False])
def test_paid_happy_path_bypass_one_location_one_effect_and_duplicate(setup, is_demo):
    service, transport, _, _ = setup
    p = payload()
    p['isDemo'] = is_demo
    service.config['allow_demo'] = is_demo
    happy_script(transport)
    service.submit(p)
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'synced'
    order = transport.calls[2][1]['variables']
    assert order['options']['inventoryBehaviour'] == 'BYPASS'
    assert order['order']['test'] is is_demo
    assert 'fulfillment' not in order['order']
    assert order['order']['transactions'][0]['gateway'] == 'Pey (external)'
    assert order['order']['transactions'][0]['test'] is is_demo
    change = transport.calls[4][1]['variables']['input']['changes']
    assert change == [{'inventoryItemId': ITEM, 'locationId': LOCATION, 'delta': -2, 'changeFromQuantity': 10}]
    service.submit(p)
    service.process_sale(sale_key(p))
    assert len(transport.calls) == 5
    assert not transport.script


def test_unknown_order_empty_search_never_recreates(setup):
    service, transport, _, _ = setup
    p = payload()
    transport.add('query Identity', identity()).add('query Variant', stock_result()).add('mutation CreateOrder', UnknownOutcome())
    service.submit(p)
    service.process_sale(sale_key(p))
    transport.add('query Identity', identity()).add('query FindOrders', {'data': {'orders': {'nodes': [], 'pageInfo': {'hasNextPage': False}}}})
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'unknown'
    assert sum('mutation CreateOrder' in c[1]['query'] for c in transport.calls) == 1


def test_unknown_order_adopts_exact_existing_order(setup):
    service, transport, _, _ = setup
    p = payload()
    transport.add('query Identity', identity()).add('query Variant', stock_result()).add('mutation CreateOrder', UnknownOutcome())
    service.submit(p)
    service.process_sale(sale_key(p))
    order = order_from_input(transport.calls[2][1])
    transport.add('query Identity', identity()).add('query FindOrders', {'data': {'orders': {'nodes': [order], 'pageInfo': {'hasNextPage': False}}}})
    transport.add('query Variant', stock_result()).add('mutation Adjust', ADJUSTED)
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'synced'


def test_unknown_inventory_retries_identical_variables_and_key(setup):
    service, transport, _, _ = setup
    p = payload()
    happy_script(transport, UnknownOutcome())
    service.submit(p)
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'inventory_submitting'
    transport.add('query Identity', identity()).add('mutation Adjust', ADJUSTED)
    service.process_sale(sale_key(p))
    assert transport.calls[4][1]['variables'] == transport.calls[6][1]['variables']
    assert service.store.get(sale_key(p))['state'] == 'synced'


def test_unknown_inventory_retention_cutoff_prevents_duplicate(setup):
    service, transport, clock, _ = setup
    p = payload()
    happy_script(transport, UnknownOutcome())
    service.submit(p)
    service.process_sale(sale_key(p))
    clock[0] += 23 * 3600
    transport.add('query Identity', identity())
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['state'] == 'needs_attention'
    assert row['errorCode'] == 'inventory_idempotency_window_expired'
    assert len(transport.calls) == 6


@pytest.mark.parametrize('change,code', [
    ({'tipMinor': 100, 'paidTotalMinor': 2600}, 'unsupported_tip_representation'),
    ({'taxMinor': None}, 'tax_details_required'),
    ({'taxMinor': 100}, 'unsupported_tax_representation'),
    ({'paidTotalMinor': 2499}, 'paid_total_mismatch'),
    ({'locationId': 'gid://shopify/Location/999'}, 'location_binding_mismatch'),
    ({'connectionVersion': 2}, 'connection_binding_mismatch'),
    ({'shopDomain': 'other.myshopify.com'}, 'connection_binding_mismatch'),
])
def test_paid_failures_preserve_intent_without_mutation(setup, change, code):
    service, transport, _, _ = setup
    p = payload(**change)
    service.submit(p)
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['state'] == 'needs_attention' and row['errorCode'] == code
    assert row['payload'] == p
    assert not transport.calls


def test_changed_default_location_never_retargets(setup):
    service, transport, _, _ = setup
    p = payload()
    service.submit(p)
    transport.add('query Identity', identity(location='gid://shopify/Location/999'))
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['errorCode'] == 'default_location_changed'
    assert len(transport.calls) == 1


def test_paid_stock_race_leaves_order_recorded_needs_attention(setup):
    service, transport, _, _ = setup
    p = payload()
    transport.add('query Identity', identity()).add('query Variant', stock_result())
    transport.add('mutation CreateOrder', created).add('query Variant', stock_result(stock=0))
    service.submit(p)
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['orderId'] == 'gid://shopify/Order/5'
    assert row['errorCode'] == 'paid_stock_conflict'
    assert not any('mutation Adjust' in c[1]['query'] for c in transport.calls)


def test_inventory_cas_rejection_stops_without_new_key(setup):
    service, transport, _, _ = setup
    p = payload()
    happy_script(transport, {'data': {'inventoryAdjustQuantities': {'inventoryAdjustmentGroup': None,
                                'userErrors': [{'code': 'CHANGE_FROM_QUANTITY_STALE'}]}}})
    service.submit(p)
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['errorCode'] == 'inventory_adjustment_rejected'
    service.submit(p, retry=True)
    service.process_sale(sale_key(p))
    assert len(transport.calls) == 5


def test_sale_payload_immutable_and_lease_prevents_parallel_mutation(setup):
    service, _, _, _ = setup
    p = payload()
    service.submit(p)
    with pytest.raises(Fault, match='immutable_sale_conflict'):
        service.submit(payload(paidTotalMinor=999))
    with lease(service.store, sale_key(p), service.now):
        with pytest.raises(Fault, match='operation_in_progress'):
            service.process_sale(sale_key(p))


def test_catalog_pages_images_primary_stock_and_complete_callback(setup):
    service, transport, _, _ = setup
    for index in range(2):
        node = variant(tracked=index == 0)
        node['id'] = 'gid://shopify/ProductVariant/' + str(index + 2)
        transport.add('query Identity', identity()).add('query Catalog', {'data': {'productVariants': {
            'nodes': [node], 'pageInfo': {'hasNextPage': index == 0, 'endCursor': 'cursor-1' if index == 0 else None}}}})
    result = service.start_import(MERCHANT)
    assert result['complete'] is False
    service.import_page('import#' + MERCHANT)
    assert not list(service.store.scan('callback#'))
    service.import_page('import#' + MERCHANT)
    event = list(service.store.scan('callback#'))[0][1]['event']
    assert event['complete'] is True and event['catalogRevision'] == 1
    assert event['variants'][0]['photoUrl'] == 'https://cdn.shopify.com/tea.png'
    assert event['variants'][0]['priceCents'] == 1250
    assert event['variants'][0]['stockQuantity'] == 10
    assert event['variants'][0]['taxable'] is False
    assert event['variants'][1]['available'] is False
    assert transport.calls[3][1]['variables'] == {'after': 'cursor-1', 'location': LOCATION}


def signed_event(service, path='/v1/status', data=None, rid='44444444-4444-4444-8444-444444444444'):
    body = encoded(data or {'merchantId': MERCHANT})
    return {'requestContext': {'http': {'method': 'POST'}}, 'rawPath': path, 'body': body.decode(),
            'headers': bridge_headers(service.config['bridge_secret'], rid, 'POST', path, body, service.now())}


def test_bridge_route_tenant_replay_and_stale_timestamp(setup):
    service, _, clock, _ = setup
    app = Application(service)
    event = signed_event(service)
    assert app.http(event)['statusCode'] == 200
    assert app.http(event)['statusCode'] == 200
    forged = copy.deepcopy(event)
    forged['rawPath'] = '/v1/disconnect'
    assert app.http(forged)['statusCode'] == 401
    changed = signed_event(service, data={'merchantId': 'other-merchant'})
    assert app.http(changed)['statusCode'] == 409
    clock[0] += 301
    assert app.http(event)['statusCode'] == 401
    assert service.connection(MERCHANT)['state'] == 'connected'


def test_unconfigured_health_and_start_are_honest(setup):
    service, _, _, _ = setup
    service.config['client_secret'] = ''
    app = Application(service)
    health = app.http({'requestContext': {'http': {'method': 'GET'}}, 'rawPath': '/health'})
    assert json.loads(health['body'])['state'] == 'unconfigured'
    assert app.http(signed_event(service, '/v1/oauth/start'))['statusCode'] == 503


def test_webhook_hmac_dedupe_and_refresh_only(setup):
    service, transport, _, queued = setup
    body = b'{"inventory_item_id":3,"available":999999}'
    headers = {'X-Shopify-Shop-Domain': 'fixture.myshopify.com', 'X-Shopify-Webhook-Id': 'webhook-1',
               'X-Shopify-Hmac-Sha256': base64.b64encode(hmac.new(service.config['client_secret'].encode(), body, hashlib.sha256).digest()).decode()}
    app = Application(service)
    app.webhook(headers, body)
    app.webhook(headers, body)
    assert len(list(service.store.scan('webhook#'))) == 1
    app.work('webhook#webhook-1')
    assert 'import#' + MERCHANT in queued
    assert not transport.calls  # Incoming stock was never used as an authoritative value.
    with pytest.raises(Fault, match='invalid_webhook_auth'):
        app.webhook(headers, body + b' ')


def oauth_query(service, state, shop='fixture.myshopify.com'):
    params = {'shop': shop, 'state': state, 'code': 'fixture-code', 'timestamp': str(service.now())}
    message = '&'.join(f'{k}={v}' for k, v in sorted(params.items()))
    params['hmac'] = hmac.new(service.config['client_secret'].encode(), message.encode(), hashlib.sha256).hexdigest()
    return urlencode(params)


def token_response():
    return {'access_token': 'fixture-new-token', 'refresh_token': 'fixture-new-refresh',
            'expires_in': 3600, 'refresh_token_expires_in': 7776000, 'scope': SCOPES}


def test_oauth_accepts_write_scopes_that_imply_read_scopes(setup):
    service, transport, _, _ = setup
    start = service.connect({'merchantId': MERCHANT, 'shopDomain': 'fixture.myshopify.com'})
    state = parse_qs(urlsplit(start['authorizeUrl']).query)['state'][0]
    response = token_response() | {'scope': 'read_products,read_locations,write_orders,write_inventory'}
    transport.add('/admin/oauth/access_token', response).add('query Identity', identity())
    service.oauth_callback(oauth_query(service, state))
    assert service.connection(MERCHANT)['pendingFinalization'] is True


def test_read_scope_does_not_imply_write_scope(setup):
    service, _, _, _ = setup
    with pytest.raises(Fault, match='missing_scopes'):
        service.token_record(token_response() | {'scope': 'read_products,read_locations,read_orders,read_inventory'},
                             MERCHANT, 'fixture.myshopify.com')


def test_live_order_cannot_be_adopted_for_demo_sale(setup):
    service, transport, _, _ = setup
    p = payload()
    def wrong_test_order(request):
        result = created(request)
        result['data']['orderCreate']['order']['test'] = False
        return result
    transport.add('query Identity', identity()).add('query Variant', stock_result())
    transport.add('mutation CreateOrder', wrong_test_order)
    service.submit(p)
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['state'] == 'needs_attention'
    assert row['errorCode'] == 'order_total_or_lines_mismatch'
    assert row['orderId'] == 'gid://shopify/Order/5'
    assert len(transport.calls) == 3  # No inventory mutation after a mismatched order.


def test_taxable_catalog_variant_is_visible_but_not_sellable(setup):
    service, transport, _, _ = setup
    transport.add('query Identity', identity()).add('query Catalog', {'data': {'productVariants': {
        'nodes': [variant(taxable=True)], 'pageInfo': {'hasNextPage': False, 'endCursor': None}}}})
    service.start_import(MERCHANT)
    service.import_page('import#' + MERCHANT)
    event = next(r['event'] for _, r in service.store.scan('callback#') if r['event']['type'] == 'catalog')
    assert event['variants'][0]['taxable'] is True
    assert event['variants'][0]['available'] is False


def test_oauth_rechecks_consumed_state_under_lease(setup, monkeypatch):
    service, transport, _, _ = setup
    start = service.connect({'merchantId': MERCHANT, 'shopDomain': 'fixture.myshopify.com'})
    state = parse_qs(urlsplit(start['authorizeUrl']).query)['state'][0]
    original_get = service.store.get
    reads = []
    def raced_get(key):
        row = original_get(key)
        if key.startswith('oauth#'):
            reads.append(key)
            if len(reads) == 2:
                row['used'] = True
        return row
    monkeypatch.setattr(service.store, 'get', raced_get)
    with pytest.raises(Fault, match='invalid_oauth_state'):
        service.oauth_callback(oauth_query(service, state))
    assert not transport.calls


def test_oauth_bound_state_expiring_exchange_and_system_browser_return(setup):
    service, transport, _, _ = setup
    start = service.connect({'merchantId': MERCHANT, 'shopDomain': 'fixture.myshopify.com'})
    params = parse_qs(urlsplit(start['authorizeUrl']).query)
    assert params['redirect_uri'] == ['https://connector.example/oauth/callback']
    assert start['callbackUrl'] == 'https://frontend.example/shopify/callback'
    state = params['state'][0]
    transport.add('/admin/oauth/access_token', token_response()).add('query Identity', identity())
    target = service.oauth_callback(oauth_query(service, state))
    assert target == start['callbackUrl'] + '?shopify=pending'
    assert service.connection(MERCHANT)['state'] == 'connecting'
    pending = [k for k, r in service.store.scan('callback#') if r['event'].get('connection', {}).get('pendingFinalization')][0]
    transport.add('/shopify-bridge', {'accepted': True})
    service.deliver_callback(pending)
    assert service.connection(MERCHANT)['state'] == 'connected'
    assert transport.calls[0][1]['expiring'] == 1
    assert service.connection(MERCHANT)['accessExpiresAt'] == 4600
    assert 'access_token' not in service.public_connection(MERCHANT)
    with pytest.raises(Fault, match='invalid_oauth_state'):
        service.oauth_callback(oauth_query(service, state))


def test_oauth_cross_shop_and_expired_state_rejected(setup):
    service, transport, clock, _ = setup
    start = service.connect({'merchantId': MERCHANT, 'shopDomain': 'fixture.myshopify.com'})
    state = parse_qs(urlsplit(start['authorizeUrl']).query)['state'][0]
    with pytest.raises(Fault, match='invalid_oauth_state'):
        service.oauth_callback(oauth_query(service, state, shop='other.myshopify.com'))
    clock[0] += 601
    with pytest.raises(Fault, match='invalid_oauth_state'):
        service.oauth_callback(oauth_query(service, state))
    assert not transport.calls


def test_disconnect_releases_merchant_but_preserves_global_shop_owner(setup):
    service, _, _, _ = setup
    service.disconnect(MERCHANT)
    assert service.connection(MERCHANT)['connectionVersion'] == 2
    service.disconnect(MERCHANT)
    assert service.connection(MERCHANT)['connectionVersion'] == 2
    service.connect({'merchantId': MERCHANT, 'shopDomain': 'other.myshopify.com'})
    assert service.connection(MERCHANT)['shopDomain'] == 'other.myshopify.com'
    assert not service.connection(MERCHANT)['verifiedBinding']
    assert 'defaultLocation' not in service.connection(MERCHANT)
    with pytest.raises(Fault, match='shop_already_bound'):
        service.connect({'merchantId': 'other', 'shopDomain': 'fixture.myshopify.com'})


def test_disconnect_invalidates_import_cursor_before_same_store_reconnect(setup):
    service, transport, _, _ = setup
    service.start_import(MERCHANT)
    key = 'import#' + MERCHANT
    job = service.store.get(key)
    save(service.store, key, {**job, 'cursor': 'stale-cursor', 'pages': 3})
    service.disconnect(MERCHANT)
    service.import_page(key)
    assert not transport.calls
    assert service.store.get(key)['state'] == 'needs_attention'
    service.connect({'merchantId': MERCHANT, 'shopDomain': 'fixture.myshopify.com'})
    conn = service.connection(MERCHANT)
    save(service.store, 'connection#' + MERCHANT, {**conn, 'state': 'connected', 'verifiedBinding': True})
    service.start_import(MERCHANT)
    fresh = service.store.get(key)
    assert fresh['generation'] != job['generation']
    assert fresh['cursor'] is None and fresh['pages'] == 0


def test_disconnect_waits_for_provider_activity_and_blocks_queued_sale(setup):
    service, transport, _, _ = setup
    p = payload()
    service.submit(p)
    with lease(service.store, 'activity#' + MERCHANT, service.now):
        with pytest.raises(Fault, match='operation_in_progress'):
            service.disconnect(MERCHANT)
        assert service.connection(MERCHANT)['state'] == 'connected'
        assert service.connection(MERCHANT)['encryptedTokens']
    assert service.disconnect(MERCHANT)['state'] == 'disconnected'
    assert 'encryptedTokens' not in service.connection(MERCHANT)
    service.process_sale(sale_key(p))
    row = service.store.get(sale_key(p))
    assert row['payload'] == p
    assert row['resumeState'] == 'queued'
    assert row['errorCode'] == 'shopify_reconnect_required'
    assert not transport.calls


def test_unverified_shopify_attempt_can_change_store_and_stale_callback_cannot_bind(setup):
    service, transport, _, _ = setup
    first = service.connect({'merchantId': 'new-merchant', 'shopDomain': 'first.myshopify.com', 'attemptId': 'attempt-1'})
    first_state = parse_qs(urlsplit(first['authorizeUrl']).query)['state'][0]
    service.connect({'merchantId': 'new-merchant', 'shopDomain': 'second.myshopify.com', 'attemptId': 'attempt-2'})
    assert not service.connection('new-merchant')['verifiedBinding']
    assert service.store.get('shop#first.myshopify.com') is None
    with pytest.raises(Fault, match='invalid_oauth_state'):
        service.oauth_callback(oauth_query(service, first_state, shop='first.myshopify.com'))
    assert not transport.calls


def test_rejected_provisional_shopify_callback_does_not_bind_or_import(setup):
    service, transport, _, _ = setup
    start = service.connect({'merchantId': 'new-merchant', 'shopDomain': 'new.myshopify.com', 'attemptId': 'attempt-1'})
    state = parse_qs(urlsplit(start['authorizeUrl']).query)['state'][0]
    transport.add('/admin/oauth/access_token', token_response()).add('query Identity', identity())
    service.oauth_callback(oauth_query(service, state, shop='new.myshopify.com'))
    key = [key for key, row in service.store.scan('callback#') if row['event']['merchantId'] == 'new-merchant'][0]
    transport.add('/shopify-bridge', {'accepted': False})
    service.deliver_callback(key)
    conn = service.connection('new-merchant')
    assert not conn['verifiedBinding'] and conn['state'] == 'disconnected'
    assert 'encryptedTokens' not in conn
    assert service.store.get('shop#new.myshopify.com') is None
    assert service.store.get('import#new-merchant') is None


def test_refresh_rotation_and_unknown_refresh_require_reconnect(setup):
    service, transport, _, _ = setup
    conn = service.connection(MERCHANT)
    conn['accessExpiresAt'] = 1000
    save(service.store, 'connection#' + MERCHANT, conn)
    transport.add('/admin/oauth/access_token', token_response())
    _, token = service.access(MERCHANT)
    assert token == 'fixture-new-token'
    assert transport.calls[0][1]['grant_type'] == 'refresh_token'
    conn = service.connection(MERCHANT)
    conn['accessExpiresAt'] = 1000
    save(service.store, 'connection#' + MERCHANT, conn)
    transport.add('/admin/oauth/access_token', UnknownOutcome())
    with pytest.raises(Fault, match='shopify_reconnect_required'):
        service.access(MERCHANT)
    with pytest.raises(Fault, match='shopify_reconnect_required'):
        service.access(MERCHANT)
    assert len(transport.calls) == 2


def test_callback_directional_signature_and_stable_replay_id(setup):
    service, transport, clock, _ = setup
    service.emit(MERCHANT, 'connection', connection=service.public_connection(MERCHANT))
    key, row = list(service.store.scan('callback#'))[0]
    transport.add('/shopify-bridge', UnknownOutcome())
    service.deliver_callback(key)
    clock[0] += 60
    transport.add('/shopify-bridge', {'ok': True})
    service.deliver_callback(key)
    first, second = transport.calls
    assert first[2]['X-CoBo-Request-Id'] == second[2]['X-CoBo-Request-Id'] == row['event']['eventId']
    assert first[1] == second[1]
    verify_bridge(service.config['callback_secret'], second[2], 'POST', '/shopify-bridge', second[1], service.now())
    with pytest.raises(Fault):
        verify_bridge(service.config['bridge_secret'], second[2], 'POST', '/shopify-bridge', second[1], service.now())


def test_recovery_sweep_requeues_durable_intent_after_enqueue_loss(setup):
    service, _, _, queued = setup
    service.submit(payload())
    queued.clear()
    service.sweep()
    assert sale_key(payload()) in queued


def test_terminal_sale_callback_gap_is_repairable(setup):
    service, transport, _, _ = setup
    p = payload()
    happy_script(transport)
    service.submit(p)
    original = service.emit
    service.emit = lambda *a, **kw: (_ for _ in ()).throw(RuntimeError('simulated outbox write crash'))
    with pytest.raises(RuntimeError):
        service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'synced'
    assert service.store.get(sale_key(p))['callbackPending'] is True
    service.emit = original
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['callbackPending'] is False
    assert len(transport.calls) == 5


def test_catalog_spanning_inventory_change_restarts_and_result_has_revision_floor(setup):
    service, transport, _, _ = setup
    conn = service.connection(MERCHANT)
    conn['catalogRevision'] = 7
    save(service.store, 'connection#' + MERCHANT, conn)
    transport.add('query Identity', identity()).add('query Catalog', {'data': {'productVariants': {
        'nodes': [variant()], 'pageInfo': {'hasNextPage': True, 'endCursor': 'old-cursor'}}}})
    service.start_import(MERCHANT)
    service.import_page('import#' + MERCHANT)
    happy_script(transport)
    service.submit(payload())
    service.process_sale(sale_key(payload()))
    assert service.store.get(sale_key(payload()))['catalogRevision'] == 7
    transport.add('query Identity', identity()).add('query Catalog', {'data': {'productVariants': {
        'nodes': [variant(stock=8)], 'pageInfo': {'hasNextPage': False, 'endCursor': None}}}})
    service.import_page('import#' + MERCHANT)
    assert transport.calls[-1][1]['variables']['after'] is None
    catalog = [row['event'] for _, row in service.store.scan('callback#') if row['event']['type'] == 'catalog'][0]
    assert catalog['catalogRevision'] == 8
    assert catalog['variants'][0]['stockQuantity'] == 8


def test_retry_after_definite_stock_conflict_resumes_existing_order(setup):
    service, transport, _, _ = setup
    p = payload()
    transport.add('query Identity', identity()).add('query Variant', stock_result())
    transport.add('mutation CreateOrder', created).add('query Variant', stock_result(stock=0))
    service.submit(p)
    service.process_sale(sale_key(p))
    transport.add('query Identity', identity()).add('query Variant', stock_result()).add('mutation Adjust', ADJUSTED)
    result = service.submit(p, retry=True)
    assert result['state'] == 'order_recorded'
    service.process_sale(sale_key(p))
    assert service.store.get(sale_key(p))['state'] == 'synced'
    assert sum('mutation CreateOrder' in call[1]['query'] for call in transport.calls) == 1


def test_invalid_default_location_fails_import_without_selecting_another(setup):
    service, transport, _, _ = setup
    transport.add('query Identity', identity(active=False))
    service.start_import(MERCHANT)
    service.import_page('import#' + MERCHANT)
    assert service.connection(MERCHANT)['errorCode'] == 'invalid_default_location'
    assert len(transport.calls) == 1


def test_actual_node_bridge_verifies_python_callback(setup):
    import subprocess
    from pathlib import Path
    service, _, _, _ = setup
    service.emit(MERCHANT, 'connection', connection=service.public_connection(MERCHANT))
    event = list(service.store.scan('callback#'))[0][1]['event']
    body = encoded(event)
    headers = bridge_headers(service.config['callback_secret'], event['eventId'], 'POST', '/shopify-bridge', body, service.now())
    module = Path(__file__).resolve().parents[3] / 'volcano/functions/_shared/backend/shopify-transport.js'
    script = '''const t=require(process.argv[1]);const f=JSON.parse(require('fs').readFileSync(0,'utf8'));
      const valid=t.verifyCallback({secrets:{shopifyCallback:f.secret,shopifyCallbackPath:'/shopify-bridge'},
      now:()=>new Date(f.now*1000)},f.body,f.headers);if(!valid)process.exit(1);'''
    subprocess.run(['node', '-e', script, str(module)], input=json.dumps({'secret': service.config['callback_secret'],
        'body': body.decode(), 'headers': {k.lower(): v for k, v in headers.items()}, 'now': service.now()}),
        text=True, check=True, capture_output=True)
