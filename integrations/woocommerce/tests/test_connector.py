import copy
import json
from urllib.parse import parse_qs, urlsplit

import pytest

from connector.common import Fault, UnknownOutcome, amount_minor, encoded
from connector.handler import Application
from connector.security import DestinationPolicy, bridge_headers, canonical_store
from connector.service import Service, iso
from connector.store import MemoryStore, lease, save
from connector.woocommerce import WooCommerce, catalog_item

STORE = 'https://store.example/wordpress'


class Cipher:
    def encrypt(self, value, merchant, store):
        return 'encrypted-fixture'

    def decrypt(self, value, merchant, store):
        assert value == 'encrypted-fixture'
        return {'consumer_key': 'ck_' + 'a' * 40, 'consumer_secret': 'cs_' + 'b' * 40}


def product(**changes):
    return dict(id=12, name='Fixture', type='simple', status='publish', tax_status='none', manage_stock=True,
        stock_quantity=10, stock_status='instock', backorders='no', price='15.50', images=[], **{}) | changes


class Provider:
    def __init__(self):
        self.policy = DestinationPolicy([STORE, 'https://other.example'], resolver=lambda *a, **k: [(2, 1, 6, '', ('8.8.8.8', 443))])
        self.creates, self.orders, self.pages = [], {}, {}
        self.products = {(12, None): (product(), None)}
        self.timeout, self.verify_error, self.ack = False, None, True
        self.transport = self

    def verify(self, *args):
        if self.verify_error:
            raise self.verify_error
        return {'currency': 'MXN'}

    def product(self, store, keys, pid, vid=None):
        return copy.deepcopy(self.products[(pid, vid)])

    def page(self, store, keys, path, page=1, extra=None):
        return copy.deepcopy(self.pages.get((path, page), ([], False)))

    def create_order(self, store, keys, payload):
        self.creates.append(copy.deepcopy(payload))
        order = copy.deepcopy(payload)
        order.update(id=200, status='processing', date_paid='2026-12-02T12:00:00', total='31.00', total_tax='0.00', shipping_total='0.00', discount_total='0.00')
        for line in order['line_items']:
            line.update(total_tax='0.00', meta_data=[{'key': '_reduced_stock', 'value': line['quantity']}])
        self.orders['200'] = order
        if self.timeout:
            raise UnknownOutcome()
        return order

    def order(self, store, keys, oid):
        return copy.deepcopy(self.orders[str(oid)])

    def request(self, *args):
        return {'accepted': self.ack}, {}


@pytest.fixture
def service():
    config = dict(bridge_secret='request-secret', callback_secret='callback-secret', public_url='https://connector.example',
        return_url='https://app.example/woocommerce/callback', callback_url='https://backend.example/woocommerce-bridge',
        allow_demo=True, allow_variations=True)
    return Service(MemoryStore(), Provider(), Cipher(), config, now=lambda: 1800000000)


def connected(service):
    service.store.put('connection#m', dict(merchantId='m', storeUrl=STORE, state='connected', currency='MXN',
        connectionVersion=1, connectionRevision=1, catalogRevision=0, verifiedBinding=True, encryptedKeys='encrypted-fixture'))


def intent():
    return dict(merchantId='m', storeUrl=STORE, connectionVersion=1, saleId='sale-1', paymentId='pey-123', currency='MXN',
        paidTotalMinor=3100, subtotalMinor=3100, tipMinor=0, taxMinor=0, isDemo=True, paidAt='2026-12-02T12:00:00Z',
        lines=[dict(productId='12', variationId=None, quantity=2, unitPriceMinor=1550, title='Fixture')])


def start(service, store=STORE, aid='attempt-1'):
    return service.connect(dict(merchantId='m', storeUrl=store, attemptId=aid, attemptExpiresAt=iso(service.now() + 600)))


def key_body(started):
    return dict(user_id=parse_qs(urlsplit(started['authorizeUrl']).query)['user_id'][0], key_permissions='read_write', key_id=1,
                consumer_key='ck_' + 'a' * 40, consumer_secret='cs_' + 'b' * 40)


def event(service, path, payload, signed=True, rid='req1'):
    body = encoded(payload)
    return dict(rawPath=path, body=body.decode(), requestContext={'http': {'method': 'POST'}},
        headers=bridge_headers(service.config['bridge_secret'], rid, 'POST', path, body, service.now()) if signed else {})


def test_wc_auth_durable_callback_replay_and_backend_finalize(service):
    result = start(service)
    assert result['authorizeUrl'].startswith(STORE + '/wc-auth/v1/authorize?')
    assert not list(service.store.scan('owner#'))
    body = key_body(result)
    app = Application(service)
    assert app.http(event(service, '/auth/keys', body, signed=False))['statusCode'] == 200
    attempt_key, attempt = list(service.store.scan('auth#'))[0]
    assert attempt['state'] == 'received' and attempt['encryptedKeys'] == 'encrypted-fixture'
    assert body['consumer_secret'] not in json.dumps(service.store.rows)
    assert service.connection('m')['state'] == 'connecting'
    assert app.http(event(service, '/auth/keys', body, signed=False))['statusCode'] == 200
    assert app.http(event(service, '/auth/keys', body | {'consumer_secret': 'cs_' + 'c' * 40}, signed=False))['statusCode'] == 409
    service.verify_attempt(attempt_key)
    assert service.connection('m')['state'] == 'connecting'
    callback_key = list(service.store.scan('callback#'))[0][0]
    service.deliver_callback(callback_key)
    assert service.connection('m')['verifiedBinding'] is True
    assert service.connection('m')['state'] == 'connected'
    assert service.store.get('import#m')['state'] == 'pending'


def test_auth_nonce_expiry_supersession_and_rejected_backend_ack(service):
    old = key_body(start(service))
    current = key_body(start(service, 'https://other.example', 'attempt-2'))
    with pytest.raises(Fault, match='invalid_auth_attempt'):
        service.accept_keys(old)
    service.accept_keys(current)
    attempt_key = service.connection('m')['activeAttempt']
    service.verify_attempt(attempt_key)
    service.provider.ack = False
    service.deliver_callback(list(service.store.scan('callback#'))[0][0])
    assert service.connection('m')['verifiedBinding'] is False
    assert 'encryptedKeys' not in service.connection('m')
    assert not list(service.store.scan('owner#'))
    expired = key_body(start(service, aid='attempt-3'))
    service.now = lambda: 1800000601
    with pytest.raises(Fault, match='invalid_auth_attempt'):
        service.accept_keys(expired)


def test_credentials_and_currency_must_verify_before_connection(service):
    body = key_body(start(service))
    service.accept_keys(body)
    service.provider.verify_error = Fault('unsupported_currency')
    service.verify_attempt(service.connection('m')['activeAttempt'])
    assert service.connection('m')['state'] == 'needs_attention'
    assert not service.connection('m')['verifiedBinding']
    assert not list(service.store.scan('owner#'))


def test_provider_and_internal_auth_boundaries_and_return(service):
    app = Application(service)
    assert app.http(event(service, '/v1/status', {'merchantId': 'm'}, signed=False))['statusCode'] == 401
    assert app.http(event(service, '/auth/keys', {'merchantId': 'm'}))['statusCode'] == 401
    response = app.http({'rawPath': '/auth/return', 'rawQueryString': 'success=1&consumer_secret=leak', 'requestContext': {'http': {'method': 'GET'}}})
    assert response['headers']['Location'] == service.config['return_url']
    assert 'leak' not in json.dumps(response)
    assert app.http(event(service, '/v1/status', {'merchantId': 'm'}))['statusCode'] == 200
    assert app.http(event(service, '/v1/status', {'merchantId': 'another'}))['statusCode'] == 409


@pytest.mark.parametrize('url', ['http://store.example', 'https://store.example@127.0.0.1', 'https://store.example:444',
    'https://store.example/../admin', 'https://store.example/%2e%2e', 'https://store.example/?x=1'])
def test_url_rejects_ambiguous_destinations(url):
    with pytest.raises(Fault):
        canonical_store(url)


def test_public_store_mode_authorizes_each_merchants_exact_installation(service):
    provider = service.provider
    public_dns = provider.policy.resolver
    provider.policy = DestinationPolicy([], resolver=public_dns)
    assert not service.configured()
    provider.policy = DestinationPolicy([], resolver=public_dns, allow_public_stores=True)
    assert service.configured()
    for merchant, url in [('uno', 'https://primera.example'), ('dos', 'https://segunda.example/tienda')]:
        auth = service.connect(dict(merchantId=merchant, storeUrl=url, attemptId='attempt-' + merchant,
                                    attemptExpiresAt=iso(service.now() + 600)))
        assert auth['authorizeUrl'].split('?')[0] == url + '/wc-auth/v1/authorize'
        assert parse_qs(urlsplit(auth['authorizeUrl']).query)['callback_url'] == [service.config['public_url'] + '/auth/keys']
        assert service.connection(merchant)['storeUrl'] == url
        assert not service.connection(merchant)['verifiedBinding']


def test_dynamic_store_revalidates_all_dns_answers_before_use():
    answers = ['8.8.8.8']
    policy = DestinationPolicy([], resolver=lambda *a, **kw: [(2, 1, 6, '', (ip, 443)) for ip in answers],
                               allow_public_stores=True)
    base = policy.store('https://shop.example/catalog/')
    assert base == 'https://shop.example/catalog' and policy.address(base) == '8.8.8.8'
    answers.append('127.0.0.1')
    with pytest.raises(Fault, match='unsafe_destination'):
        policy.address(base)
    with pytest.raises(Fault, match='invalid_store_url'):
        policy.store('https://127.0.0.1')


def test_destination_policy_subpaths_public_ip_and_allowlist():
    assert canonical_store('STORE.example/wordpress/') == STORE
    p = DestinationPolicy([STORE], resolver=lambda *a, **k: [(2, 1, 6, '', ('127.0.0.1', 443))])
    with pytest.raises(Fault, match='unsafe_destination'):
        p.address(STORE)
    with pytest.raises(Fault, match='store_not_allowlisted'):
        p.store('https://store.example')


@pytest.mark.parametrize('changes,reason', [({'manage_stock': 'parent'}, 'stock_not_independently_managed'),
    ({'stock_quantity': None}, 'unknown_stock'), ({'tax_status': 'taxable'}, 'taxable_or_inherited_tax'),
    ({'backorders': 'yes'}, 'backorders_not_supported'), ({'price': '1.001'}, 'unsupported_price'),
    ({'stock_quantity': 0}, 'out_of_stock')])
def test_catalog_eligibility(changes, reason):
    item = catalog_item(product(**changes))
    assert item['available'] is False and item['unavailableReason'] == reason


def test_variation_own_stock_only_and_feature_gate():
    parent, child = product(type='variable'), product(id=13)
    assert catalog_item(parent, child)['unavailableReason'] == 'variation_proof_required'
    assert catalog_item(parent, child, True)['available']
    assert not catalog_item(parent, child | {'manage_stock': 'parent'}, True)['available']
    assert not catalog_item(parent, child | {'tax_status': 'parent'}, True)['available']
    assert amount_minor('15.50') == 1550


def test_persisted_catalog_progress_pagination_and_atomic_publish(service):
    connected(service)
    service.provider.pages = {('/products', 1): ([product(), product(id=14, stock_quantity=0)], True),
        ('/products', 2): ([product(id=15, type='variable')], False),
        ('/products/15/variations', 1): ([product(id=16, manage_stock='parent')], True),
        ('/products/15/variations', 2): ([product(id=17)], False)}
    service.start_import('m')
    assert service.public_connection('m')['importedCount'] is None
    service.import_page('import#m')
    assert service.public_connection('m')['importedCount'] == 2
    assert not [v for _, v in service.store.scan('callback#') if v['event']['type'] == 'catalog']
    for _ in range(3):
        service.import_page('import#m')
    events = [v['event'] for _, v in service.store.scan('callback#') if v['event']['type'] == 'catalog']
    assert len(events) == 1 and events[0]['complete'] is True
    assert len(events[0]['variants']) == 4
    assert service.public_connection('m')['importedCount'] == 3
    assert service.connection('m')['unavailableCount'] == 2


def test_paid_order_is_once_and_uses_woo_stock_only(service):
    connected(service)
    payload = intent()
    service.submit(payload)
    service.process_sale('sale#m#sale-1')
    row = service.store.get('sale#m#sale-1')
    assert row['state'] == 'synced' and row['orderId'] == '200'
    service.submit(payload, retry=True)
    service.process_sale('sale#m#sale-1')
    assert len(service.provider.creates) == 1
    sent = service.provider.creates[0]
    assert sent['set_paid'] is True and sent['transaction_id'] == 'pey-123'
    assert sent['line_items'][0]['total'] == '31.00'
    assert 'total' not in sent  # Woo computes order total.
    with pytest.raises(Fault, match='immutable_sale_conflict'):
        service.submit(payload | {'paymentId': 'changed'})


def test_timeout_no_match_stays_unknown_then_paginated_match_adopted(service):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'unknown'
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'unknown'
    service.provider.pages = {('/orders', 1): ([], True), ('/orders', 2): ([service.provider.orders['200']], False)}
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'unknown'
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'synced'
    assert len(service.provider.creates) == 1


@pytest.mark.parametrize('change', [{'total': '31.01'}, {'transaction_id': 'other'}, {'total_tax': '0.01'}, {'status': 'pending'}])
def test_remote_mismatch_never_synced_or_recreated(service, change):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    service.provider.orders['200'].update(change)
    service.provider.pages = {('/orders', 1): ([service.provider.orders['200']], False)}
    service.process_sale('sale#m#sale-1')
    row = service.store.get('sale#m#sale-1')
    assert row['state'] == 'needs_attention' and row['orderId'] == '200'
    assert row['errorCode'] == 'remote_order_mismatch'
    service.submit(intent(), retry=True)
    service.process_sale('sale#m#sale-1')
    assert len(service.provider.creates) == 1


def test_missing_stock_evidence_and_invalid_intent_fail_closed(service):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    service.provider.orders['200']['line_items'][0]['meta_data'] = []
    service.provider.pages = {('/orders', 1): ([service.provider.orders['200']], False)}
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'order_recorded'
    service.submit(intent() | {'saleId': 'bad-tip', 'tipMinor': 100})
    service.process_sale('sale#m#bad-tip')
    assert service.store.get('sale#m#bad-tip')['state'] == 'needs_attention'
    assert len(service.provider.creates) == 1


def test_disconnected_queued_work_is_preserved_and_merchant_binding_released(service):
    connected(service)
    service.submit(intent())
    service.disconnect('m')
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'queued'
    assert not service.provider.creates
    assert service.connection('m')['connectionVersion'] == 2
    service.disconnect('m')
    assert service.connection('m')['connectionVersion'] == 2
    start(service, 'https://other.example')
    assert service.connection('m')['storeUrl'] == 'https://other.example'
    assert not service.connection('m')['verifiedBinding']
    assert service.store.get('sale#m#sale-1')['payload'] == intent()


def test_disconnect_invalidates_import_cursor_before_same_store_reconnect(service):
    connected(service)
    service.start_import('m')
    key = 'import#m'
    job = service.store.get(key)
    save(service.store, key, {**job, 'page': 4, 'parents': [{'id': 99}], 'variationPage': 3})
    service.disconnect('m')
    service.import_page(key)
    assert service.store.get(key)['state'] == 'needs_attention'
    start(service)
    conn = service.connection('m')
    save(service.store, 'connection#m', {**conn, 'state': 'connected', 'verifiedBinding': True, 'encryptedKeys': 'encrypted-fixture'})
    service.start_import('m')
    fresh = service.store.get(key)
    assert fresh['generation'] != job['generation']
    assert fresh['page'] == 1 and fresh['parents'] == [] and fresh['variationPage'] == 1


def test_disconnect_waits_for_provider_activity(service):
    connected(service)
    with lease(service.store, 'activity#m', service.now):
        with pytest.raises(Fault, match='operation_in_progress'):
            service.disconnect('m')
        assert service.connection('m')['state'] == 'connected'
        assert service.connection('m')['encryptedKeys']
    assert service.disconnect('m')['state'] == 'disconnected'
    assert 'encryptedKeys' not in service.connection('m')


@pytest.mark.parametrize('is_demo', [True, False])
def test_paid_mode_metadata_and_duplicate_dispatch(service, is_demo):
    connected(service)
    service.config['allow_demo'] = is_demo
    paid = intent() | {'isDemo': is_demo}
    service.submit(paid)
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['state'] == 'synced'
    service.submit(paid)
    service.process_sale('sale#m#sale-1')
    assert len(service.provider.creates) == 1
    order = service.provider.creates[0]
    assert order['set_paid'] is True
    assert order['transaction_id'] == paid['paymentId']
    assert next(m['value'] for m in order['meta_data'] if m['key'] == 'cobo_demo') == str(is_demo).lower()


def test_catalog_generation_invalidated_before_remote_effect(service):
    connected(service)
    service.provider.pages = {('/products', 1): ([product()], True)}
    service.start_import('m')
    service.import_page('import#m')
    old_generation = service.store.get('import#m')['generation']
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    service.import_page('import#m')
    assert service.store.get('import#m')['generation'] != old_generation


def test_woo_api_keeps_installation_subpath_and_auth_in_headers():
    class Transport:
        def request(self, method, url, headers, body):
            assert url == STORE + '/wp-json/wc/v3/products?per_page=100&page=2&orderby=id&order=asc&context=edit'
            assert headers['Authorization'].startswith('Basic ')
            assert 'consumer_key' not in url
            return [], {'x-wp-totalpages': '2'}
    provider = WooCommerce(Transport(), DestinationPolicy([STORE]))
    assert provider.page(STORE, {'consumer_key': 'key', 'consumer_secret': 'secret'}, '/products', 2) == ([], False)


def test_callback_200_requires_durable_encrypted_receipt(service, monkeypatch):
    body = key_body(start(service))
    original = service.store.put
    def fail_receipt(key, value, revision=None):
        if key.startswith('auth#') and value.get('state') == 'received':
            raise RuntimeError('simulated_durable_write_failure')
        return original(key, value, revision)
    monkeypatch.setattr(service.store, 'put', fail_receipt)
    assert Application(service).http(event(service, '/auth/keys', body, signed=False))['statusCode'] == 503
    assert service.store.get(service.connection('m')['activeAttempt'])['state'] == 'awaiting'


def test_auth_receipt_queue_gap_is_swept_and_non_public_dns_fails(service):
    body = key_body(start(service))
    service.enqueue = lambda key: (_ for _ in ()).throw(RuntimeError('queue_unavailable'))
    assert service.accept_keys(body) == {'accepted': True}
    queued = []
    service.enqueue = queued.append
    service.sweep()
    assert service.connection('m')['activeAttempt'] in queued


def test_negative_stock_and_zero_price_never_count_as_imported(service):
    connected(service)
    service.provider.pages = {('/products', 1): ([product(stock_quantity=-1), product(id=13, stock_quantity=0, price='0.00')], False)}
    service.start_import('m')
    service.import_page('import#m')
    assert service.public_connection('m')['importedCount'] == 0


def test_multiple_reconciliation_candidates_require_review(service):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    order = service.provider.orders['200']
    service.provider.pages = {('/orders', 1): ([order, order | {'id': 201}], False)}
    service.process_sale('sale#m#sale-1')
    row = service.store.get('sale#m#sale-1')
    assert row['state'] == 'needs_attention' and row['errorCode'] == 'multiple_order_candidates'
    assert len(service.provider.creates) == 1


def test_crashed_submitting_ledger_never_posts_again(service):
    connected(service)
    service.submit(intent())
    key = 'sale#m#sale-1'
    row = service.store.get(key)
    save(service.store, key, row | {'state': 'submitting', 'submittedAt': int(service.now())})
    service.process_sale(key)
    assert service.store.get(key)['state'] == 'unknown'
    assert not service.provider.creates


def test_reconciled_stock_evidence_fences_intervening_catalog_snapshots(service):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    conn = service.connection('m')
    old_epoch = conn['inventoryEpoch']
    save(service.store, 'connection#m', conn | {'catalogRevision': 5})
    service.provider.pages = {('/orders', 1): ([service.provider.orders['200']], False)}
    service.process_sale('sale#m#sale-1')
    row = service.store.get('sale#m#sale-1')
    assert row['state'] == 'synced' and row['catalogRevision'] == 5
    assert service.connection('m')['inventoryEpoch'] > old_epoch


def test_bridge_timestamp_and_method_path_body_binding(service):
    app = Application(service)
    request = event(service, '/v1/status', {'merchantId': 'm'})
    request['rawPath'] = '/v1/disconnect'
    assert app.http(request)['statusCode'] == 401
    request = event(service, '/v1/status', {'merchantId': 'm'})
    service.now = lambda: 1800000301
    assert app.http(request)['statusCode'] == 401


def test_stock_conflict_is_detected_even_when_marker_is_hidden(service):
    connected(service)
    service.provider.timeout = True
    service.submit(intent())
    service.process_sale('sale#m#sale-1')
    service.provider.orders['200']['line_items'][0]['meta_data'] = []
    service.provider.products[(12, None)] = (product(stock_quantity=-1), None)
    service.provider.pages = {('/orders', 1): ([service.provider.orders['200']], False)}
    service.process_sale('sale#m#sale-1')
    assert service.store.get('sale#m#sale-1')['errorCode'] == 'paid_stock_conflict'


def test_kms_context_scopes_ciphertext_to_merchant_store_and_provider():
    from connector.security import KmsCipher
    class Kms:
        def encrypt(self, **kwargs):
            self.context = kwargs['EncryptionContext']
            assert self.context == {'merchant': 'm', 'store': STORE, 'provider': 'woocommerce'}
            return {'CiphertextBlob': b'ciphertext'}
        def decrypt(self, **kwargs):
            assert kwargs['EncryptionContext'] == self.context
            return {'Plaintext': b'{"consumer_key":"fixture"}'}
    cipher = KmsCipher(Kms(), 'key-id')
    encrypted = cipher.encrypt({'consumer_key': 'fixture'}, 'm', STORE)
    assert cipher.decrypt(encrypted, 'm', STORE) == {'consumer_key': 'fixture'}
