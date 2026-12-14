import hashlib
import json
import secrets
import time
from datetime import datetime, timezone
from urllib.parse import urlencode, urlsplit
from uuid import NAMESPACE_URL, uuid4, uuid5

from .common import Fault, UnknownOutcome, digest, encoded, gid, identifier, minor, money, shop_domain
from .security import bridge_headers, verify_oauth
from .shopify import (ADJUST, CATALOG, CREATE_ORDER, FIND_ORDERS, IDENTITY, SCOPES, VARIANT,
                      amount_minor, available, eligible_location)
from .store import lease, save


def iso(now):
    return datetime.fromtimestamp(now, timezone.utc).isoformat().replace('+00:00', 'Z')


class Service:
    def __init__(self, store, provider, cipher, config, enqueue=lambda key: None, now=time.time):
        self.store, self.provider, self.cipher, self.config = store, provider, cipher, config
        self.enqueue, self.now = enqueue, now

    def configured(self):
        return all(self.config.get(k) for k in ('client_id', 'client_secret', 'bridge_secret',
                                               'callback_secret', 'public_url', 'return_url', 'callback_url'))

    def connection(self, merchant):
        return self.store.get('connection#' + identifier(merchant))

    @staticmethod
    def verified_binding(conn):
        # Preserve pre-protocol verified installations; an old connecting reservation is not proof.
        return bool(conn and conn.get('verifiedBinding', conn.get('currency') == 'MXN' and conn.get('defaultLocation')))

    def public_connection(self, merchant):
        row = self.connection(merchant) or {}
        return {k: row.get(k) for k in ('shopDomain', 'shopName', 'currency', 'connectionVersion', 'defaultLocation',
                                       'errorCode', 'lastSyncedAt', 'catalogRevision', 'connectionRevision',
                                       'attemptId', 'attemptExpiresAt', 'pendingFinalization')} | {
            'state': row.get('state', 'disconnected') if self.configured() else 'unconfigured',
            'configured': self.configured(), 'verifiedBinding': self.verified_binding(row)}

    def emit(self, merchant, event_type, **payload):
        connection = self.connection(merchant)
        if not connection:
            return
        event = dict(type=event_type, merchantId=merchant,
                     shopDomain=connection['shopDomain'], connectionVersion=connection['connectionVersion'], **payload)
        if connection.get('attemptId'):
            event['attemptId'] = connection['attemptId']
        event['eventId'] = str(uuid5(NAMESPACE_URL, digest(event)))
        key = 'callback#' + event['eventId']
        if not self.store.get(key):
            self.store.put(key, {'event': event, 'state': 'pending', 'nextAttemptAt': 0})
        self.enqueue(key)

    def connect(self, body):
        if not self.configured():
            raise Fault('connector_unconfigured', 503)
        merchant, shop = identifier(body['merchantId']), shop_domain(body['shopDomain'])
        with lease(self.store, 'merchant#' + merchant, self.now):
            conn = self.connection(merchant)
            verified = self.verified_binding(conn)
            if verified and conn['shopDomain'] != shop:
                raise Fault('merchant_already_bound')
            owner = self.store.get('shop#' + shop)
            if owner and owner['merchantId'] != merchant:
                raise Fault('shop_already_bound')
            expires = min(datetime.fromisoformat(body['attemptExpiresAt'].replace('Z', '+00:00')).timestamp(), self.now() + 600) if body.get('attemptExpiresAt') else self.now() + 600
            if expires <= self.now():
                raise Fault('expired_auth_attempt', 400)
            attempt_id = identifier(body.get('attemptId') or str(uuid4()))
            state = secrets.token_urlsafe(32)
            state_key = 'oauth#' + hashlib.sha256(state.encode()).hexdigest()
            self.store.put(state_key, dict(merchantId=merchant, shopDomain=shop, expiresAt=int(expires), used=False,
                                          attemptId=attempt_id))
            conn = {**(conn or {}), 'merchantId': merchant, 'shopDomain': shop,
                'connectionVersion': (conn or {}).get('connectionVersion', 1),
                'connectionRevision': (conn or {}).get('connectionRevision', 0) + 1, 'state': 'connecting',
                'errorCode': None, 'verifiedBinding': verified, 'explicitlyReleased': False, 'attemptId': attempt_id,
                'attemptExpiresAt': iso(expires), 'activeAttempt': state_key, 'pendingFinalization': False}
            conn.pop('encryptedTokens', None)
            save(self.store, 'connection#' + merchant, conn)
            params = dict(client_id=self.config['client_id'], scope=SCOPES,
                          redirect_uri=self.config['public_url'] + '/oauth/callback', state=state)
            return {'authorizeUrl': f'https://{shop}/admin/oauth/authorize?' + urlencode(params),
                    'callbackUrl': self.config['return_url']}

    def token_record(self, response, merchant, shop):
        if not response.get('access_token') or not response.get('refresh_token') or not response.get('expires_in') or not response.get('refresh_token_expires_in'):
            raise Fault('expiring_offline_token_required')
        granted = set(response.get('scope', '').split(','))
        # Shopify can omit read_* when its matching write_* grant implies it.
        granted |= {'read_' + s[6:] for s in granted if s.startswith('write_')}
        if not set(SCOPES.split(',')).issubset(granted):
            raise Fault('missing_scopes')
        return {'encryptedTokens': self.cipher.encrypt({'access_token': response['access_token'],
                 'refresh_token': response['refresh_token']}, merchant, shop),
                'accessExpiresAt': int(self.now()) + int(response['expires_in']),
                'refreshExpiresAt': int(self.now()) + int(response['refresh_token_expires_in']),
                'scopes': response['scope'], 'refreshState': 'ready'}

    def oauth_callback(self, query):
        params = verify_oauth(self.config['client_secret'], query, self.now())
        shop = shop_domain(params.get('shop'))
        state_key = 'oauth#' + hashlib.sha256(params.get('state', '').encode()).hexdigest()
        state = self.store.get(state_key)
        if not state or state['used'] or state['expiresAt'] < self.now() or state['shopDomain'] != shop:
            raise Fault('invalid_oauth_state', 401)
        merchant = state['merchantId']
        with lease(self.store, 'merchant#' + merchant, self.now):
            with lease(self.store, 'shop#' + shop, self.now):
                # Another callback may have consumed this state while we acquired the leases.
                state = self.store.get(state_key)
                if not state or state['used'] or state['expiresAt'] <= self.now():
                    raise Fault('invalid_oauth_state', 401)
                owner = self.store.get('shop#' + shop)
                if owner and owner['merchantId'] != merchant:
                    raise Fault('shop_already_bound')
                conn = self.connection(merchant)
                if not conn or conn.get('activeAttempt') != state_key or conn.get('attemptId') != state.get('attemptId') or conn['state'] != 'connecting':
                    raise Fault('invalid_oauth_state', 401)
                save(self.store, state_key, {**state, 'used': True})
                try:
                    response = self.provider.exchange(shop, code=params['code'], expiring=1)
                    tokens = self.token_record(response, merchant, shop)
                    identity = self.provider.gql(shop, response['access_token'], IDENTITY)
                    location = eligible_location(identity, (conn.get('defaultLocation') or {}).get('id'))
                except Fault as exc:
                    conn.update(state='needs_attention', errorCode=exc.code,
                                connectionRevision=conn.get('connectionRevision', 0) + 1)
                    save(self.store, 'connection#' + merchant, conn)
                    self.emit(merchant, 'connection', connection=self.public_connection(merchant))
                    raise
                conn.update(tokens)
                conn.update(shopName=identity['shop']['name'], shopId=identity['shop']['id'], currency='MXN',
                            defaultLocation={'id': location['id'], 'name': location['name'], 'eligible': True},
                            state='connecting', pendingFinalization=True, errorCode=None, connectionRevision=conn.get('connectionRevision', 0) + 1)
                save(self.store, 'connection#' + merchant, conn)
                self.emit(merchant, 'connection', connection={**self.public_connection(merchant), 'state': 'connected'})
        return self.config['return_url'] + ('&' if '?' in self.config['return_url'] else '?') + 'shopify=pending'

    def access(self, merchant):
        with lease(self.store, 'token#' + merchant, self.now):
            conn = self.connection(merchant)
            if not conn or conn['state'] != 'connected' or not conn.get('encryptedTokens'):
                raise Fault('shopify_reconnect_required')
            if conn.get('refreshState') == 'submitting' or conn['refreshExpiresAt'] <= self.now():
                conn.update(state='needs_attention', errorCode='shopify_reconnect_required',
                            connectionRevision=conn.get('connectionRevision', 0) + 1)
                save(self.store, 'connection#' + merchant, conn)
                raise Fault('shopify_reconnect_required')
            tokens = self.cipher.decrypt(conn['encryptedTokens'], merchant, conn['shopDomain'])
            if conn['accessExpiresAt'] > self.now() + 120:
                return conn, tokens['access_token']
            conn['refreshState'] = 'submitting'
            conn = save(self.store, 'connection#' + merchant, conn)
            try:
                response = self.provider.exchange(conn['shopDomain'], grant_type='refresh_token', refresh_token=tokens['refresh_token'])
                conn.update(self.token_record(response, merchant, conn['shopDomain']))
            except Fault:
                conn.update(state='needs_attention', errorCode='shopify_reconnect_required',
                            connectionRevision=conn.get('connectionRevision', 0) + 1)
                save(self.store, 'connection#' + merchant, conn)
                raise Fault('shopify_reconnect_required') from None
            save(self.store, 'connection#' + merchant, conn)
            return conn, response['access_token']

    def disconnect(self, merchant):
        # Drain in-flight import/order work before acknowledging credential removal.
        # Keep activity before merchant, matching the worker lock order.
        with lease(self.store, 'activity#' + merchant, self.now):
            with lease(self.store, 'merchant#' + merchant, self.now):
                conn = self.connection(merchant)
                if conn:
                    if not conn.get('explicitlyReleased'):
                        conn['connectionVersion'] = conn.get('connectionVersion', 1) + 1
                    conn.update(verifiedBinding=False, explicitlyReleased=True)
                    for field in ('defaultLocation', 'shopName', 'shopId', 'currency', 'lastSyncedAt',
                                  'accessExpiresAt', 'refreshExpiresAt', 'refreshState', 'scopes'):
                        conn.pop(field, None)
                    conn['catalogRevision'] = 0
                    conn.update(state='disconnected', errorCode=None, connectionRevision=conn.get('connectionRevision', 0) + 1)
                    conn.pop('encryptedTokens', None)
                    conn.pop('activeAttempt', None)
                    conn['pendingFinalization'] = False
                    save(self.store, 'connection#' + merchant, conn)
                    self.emit(merchant, 'connection', connection=self.public_connection(merchant))
                job = self.store.get('import#' + merchant)
                if job:
                    save(self.store, 'import#' + merchant, {**job, 'state': 'needs_attention',
                         'errorCode': 'store_disconnected', 'cursor': None, 'pages': 0, 'generation': str(uuid4())})
        return self.public_connection(merchant)

    def start_import(self, merchant):
        conn = self.connection(merchant)
        if not conn or conn['state'] != 'connected':
            return {'connection': self.public_connection(merchant), 'variants': [], 'complete': False,
                    'catalogRevision': (conn or {}).get('catalogRevision', 0)}
        key = 'import#' + merchant
        row = self.store.get(key)
        if not row or row['state'] in ('complete', 'needs_attention'):
            row = self.store.put(key, dict(merchantId=merchant, state='pending', cursor=None, pages=0,
                generation=str(uuid4()), nextAttemptAt=0), (row or {}).get('_rev'))
        self.enqueue(key)
        return {'connection': self.public_connection(merchant), 'variants': [], 'complete': False,
                'catalogRevision': conn.get('catalogRevision', 0)}

    def import_page(self, key):
        row = self.store.get(key)
        with lease(self.store, 'activity#' + row['merchantId'], self.now):
            return self._import_page(key)

    def _import_page(self, key):
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row['state'] in ('complete', 'needs_attention'):
                return
            merchant = row['merchantId']
            try:
                conn, token = self.access(merchant)
                epoch = conn.get('inventoryEpoch', 0)
                if row.get('inventoryEpoch', epoch) != epoch:
                    row.update(cursor=None, pages=0, generation=str(uuid4()))
                row['inventoryEpoch'] = epoch
                eligible_location(self.provider.gql(conn['shopDomain'], token, IDENTITY), conn['defaultLocation']['id'])
                result = self.provider.gql(conn['shopDomain'], token, CATALOG,
                    {'after': row['cursor'], 'location': conn['defaultLocation']['id']})['productVariants']
                variants = []
                for variant in result['nodes']:
                    stock = available(variant)
                    product, item = variant['product'], variant['inventoryItem']
                    price = amount_minor(variant['price'])
                    if not 1 <= price <= 9_999_999:
                        raise Fault('unsupported_catalog_price')
                    variants.append(dict(productId=product['id'], variantId=variant['id'], inventoryItemId=item['id'],
                        productTitle=product['title'], variantTitle=variant['title'], options=variant['selectedOptions'],
                        photoUrl=(variant.get('image') or product.get('featuredImage') or {}).get('url'),
                        priceCents=price, stockQuantity=stock if stock is not None else 0,
                        available=stock is not None and stock > 0 and product['status'] == 'ACTIVE' and not variant['taxable'],
                        tracked=item['tracked'], taxable=variant['taxable']))
                # Bound pages before persistence too, including exceptionally long remote strings.
                if len(encoded(variants)) > 280_000:
                    raise Fault('catalog_demo_limit')
                # Do not accumulate the whole catalog in an import-progress item.
                page_key = 'page#' + row['generation'] + '#' + str(row['pages'])
                prior = self.store.get(page_key)
                self.store.put(page_key, {'variants': variants}, (prior or {}).get('_rev'))
                row['pages'] += 1
                row['cursor'] = result['pageInfo']['endCursor']
                if result['pageInfo']['hasNextPage']:
                    if not row['cursor'] or row['pages'] >= 20:
                        raise Fault('catalog_demo_limit')
                    row = save(self.store, key, row)
                    self.enqueue(key)
                    return
                all_variants = []
                for page in range(row['pages']):
                    all_variants.extend(self.store.get('page#' + row['generation'] + '#' + str(page))['variants'])
                if len({v['variantId'] for v in all_variants}) != len(all_variants):
                    raise Fault('catalog_changed_during_import')
                # Callback record must also fit DynamoDB; bounded demo fails honestly, never truncates.
                if len(encoded(all_variants)) > 280_000:
                    raise Fault('catalog_demo_limit')
                conn = self.connection(merchant)
                if conn['state'] != 'connected':
                    raise Fault('shopify_reconnect_required')
                conn['lastSyncedAt'] = iso(self.now())
                conn['catalogRevision'] = conn.get('catalogRevision', 0) + 1
                save(self.store, 'connection#' + merchant, conn)
                self.emit(merchant, 'catalog', connection=self.public_connection(merchant), variants=all_variants,
                          catalogRevision=conn['catalogRevision'], complete=True)
                row['state'] = 'complete'
                row['completedAt'] = int(self.now())
                save(self.store, key, row)
            except UnknownOutcome:
                row['nextAttemptAt'] = int(self.now()) + 60
                save(self.store, key, row)
            except Fault as exc:
                row.update(state='needs_attention', errorCode=exc.code)
                save(self.store, key, row)
                conn = self.connection(merchant)
                if conn:
                    conn.update(state='needs_attention', errorCode=exc.code,
                                connectionRevision=conn.get('connectionRevision', 0) + 1)
                    save(self.store, 'connection#' + merchant, conn)
                    self.emit(merchant, 'connection', connection=self.public_connection(merchant))

    def submit(self, payload, retry=False):
        merchant, sale_id = identifier(payload['merchantId']), identifier(payload['saleId'])
        key = 'sale#' + merchant + '#' + sale_id
        fingerprint = digest(payload)
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row:
                if row['payloadHash'] != fingerprint:
                    raise Fault('immutable_sale_conflict')
                if retry and row['state'] == 'needs_attention' and row['errorCode'] in (
                        'shopify_reconnect_required', 'paid_stock_conflict', 'default_location_changed', 'invalid_default_location'):
                    row.update(state=row.get('resumeState', 'queued'), errorCode=None, nextAttemptAt=0)
                    row['saleRevision'] = row.get('saleRevision', 0) + 1
                    row['updatedAt'] = iso(self.now())
                    row = save(self.store, key, row)
            else:
                # Persist even unsupported paid accounting before validation.
                row = self.store.put(key, dict(payload=payload, payloadHash=fingerprint, merchantId=merchant,
                    state='queued', orderId=None, errorCode=None, nextAttemptAt=0, saleRevision=1, updatedAt=iso(self.now())))
        self.enqueue(key)
        return self.sale_result(row)

    @staticmethod
    def sale_result(row):
        state = 'order_recorded' if row['state'] == 'inventory_submitting' else row['state']
        return {k: row.get(k) for k in ('orderId', 'errorCode', 'updatedAt', 'saleRevision', 'catalogRevision')} | {'saleId': row['payload']['saleId'], 'state': state}

    def validate_sale(self, payload, conn):
        if payload['shopDomain'] != conn['shopDomain'] or payload['connectionVersion'] != conn['connectionVersion']:
            raise Fault('connection_binding_mismatch')
        if payload['locationId'] != conn['defaultLocation']['id']:
            raise Fault('location_binding_mismatch')
        if payload['currency'] != 'MXN':
            raise Fault('unsupported_currency')
        identifier(payload['paymentId'])
        if type(payload.get('isDemo')) is not bool:
            raise Fault('demo_flag_required')
        if payload['isDemo'] and not self.config.get('allow_demo'):
            raise Fault('demo_sales_disabled')
        if minor(payload['tipMinor']) != 0:
            raise Fault('unsupported_tip_representation')
        if payload.get('taxMinor') is None:
            raise Fault('tax_details_required')
        if minor(payload['taxMinor']) != 0:
            raise Fault('unsupported_tax_representation')
        lines = payload['lines']
        if not isinstance(lines, list) or not 1 <= len(lines) <= 50:
            raise Fault('unsupported_line_count')
        seen = set()
        total = 0
        for line in lines:
            if line.get('variantId') is None or line.get('inventoryItemId') is None:
                raise Fault('unsupported_mixed_local_lines')
            gid(line.get('variantId'), 'ProductVariant')
            gid(line.get('inventoryItemId'), 'InventoryItem')
            if line['inventoryItemId'] in seen:
                raise Fault('duplicate_inventory_item')
            seen.add(line['inventoryItemId'])
            if type(line['quantity']) is not int or not 1 <= line['quantity'] <= 1000:
                raise Fault('invalid_quantity')
            total += minor(line['unitPriceMinor']) * line['quantity']
        if total != minor(payload['subtotalMinor']) or total != minor(payload['paidTotalMinor']) or total <= 0:
            raise Fault('paid_total_mismatch')

    def build_order(self, payload, fingerprint):
        return {'order': {'currency': 'MXN', 'test': payload['isDemo'], 'sourceIdentifier': 'cobo-' + fingerprint,
            'processedAt': payload['paidAt'], 'financialStatus': 'PAID', 'taxesIncluded': False,
            'customAttributes': [{'key': 'cobo_payload_sha256', 'value': fingerprint},
                                 {'key': 'cobo_sale_id', 'value': payload['saleId']}],
            'lineItems': [{'variantId': line['variantId'], 'quantity': line['quantity'],
                           'priceSet': money(line['unitPriceMinor']), 'taxable': False, 'requiresShipping': False}
                          for line in payload['lines']],
            'transactions': [{'kind': 'SALE', 'status': 'SUCCESS', 'gateway': 'Pey (external)',
                              'amountSet': money(payload['paidTotalMinor']), 'test': payload['isDemo'],
                              'processedAt': payload['paidAt']}]},
            'options': {'inventoryBehaviour': 'BYPASS', 'sendReceipt': False, 'sendFulfillmentReceipt': False}}

    def order_matches(self, order, row):
        payload = row['payload']
        attributes = {x['key']: x['value'] for x in order.get('customAttributes', [])}
        total = order.get('totalPriceSet', {}).get('shopMoney', {})
        lines = order.get('lineItems', {})
        expected = sorted((x['variantId'], x['quantity'], x['unitPriceMinor']) for x in payload['lines'])
        actual = sorted(((x.get('variant') or {}).get('id', ''), x['quantity'],
                         amount_minor(x['originalUnitPriceSet']['shopMoney']['amount'])) for x in lines.get('nodes', []))
        paid = sum(amount_minor(x['amountSet']['shopMoney']['amount']) for x in order.get('transactions', [])
                   if x['kind'] == 'SALE' and x['status'] == 'SUCCESS' and x['gateway'] == 'Pey (external)'
                   and x['amountSet']['shopMoney']['currencyCode'] == 'MXN')
        return (order.get('sourceIdentifier') == 'cobo-' + row['payloadHash']
                and order.get('test') is payload['isDemo']
                and attributes.get('cobo_payload_sha256') == row['payloadHash']
                and total.get('currencyCode') == 'MXN' and amount_minor(total.get('amount', '-1')) == payload['paidTotalMinor']
                and order.get('displayFinancialStatus') == 'PAID' and paid == payload['paidTotalMinor']
                and not lines.get('pageInfo', {}).get('hasNextPage') and expected == actual)

    def finish_sale(self, key, row):
        row['updatedAt'] = iso(self.now())
        row['saleRevision'] = row.get('saleRevision', 0) + 1
        row['catalogRevision'] = (self.connection(row['merchantId']) or {}).get('catalogRevision', 0)
        row['callbackPending'] = True
        row = save(self.store, key, row)
        return self.publish_sale(key, row)

    def publish_sale(self, key, row):
        self.emit(row['merchantId'], 'sale_result', **self.sale_result(row))
        row['callbackPending'] = False
        return save(self.store, key, row)

    def process_sale(self, key):
        row = self.store.get(key)
        with lease(self.store, 'activity#' + row['merchantId'], self.now):
            return self._process_sale(key)

    def _process_sale(self, key):
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row['state'] in ('synced', 'needs_attention'):
                if row.get('callbackPending'):
                    self.publish_sale(key, row)
                return
            payload, merchant = row['payload'], row['merchantId']
            try:
                conn, token = self.access(merchant)
                self.validate_sale(payload, conn)
                eligible_location(self.provider.gql(conn['shopDomain'], token, IDENTITY), payload['locationId'])
                if row['state'] in ('submitting', 'unknown'):
                    result = self.provider.gql(conn['shopDomain'], token, FIND_ORDERS,
                        {'query': 'source_identifier:cobo-' + row['payloadHash'], 'after': None})['orders']
                    orders = result['nodes']
                    if result['pageInfo']['hasNextPage'] or len(orders) > 1:
                        raise Fault('ambiguous_order_matches')
                    if not orders:
                        row.update(state='unknown', errorCode='order_creation_unknown', nextAttemptAt=int(self.now()) + 300)
                        self.finish_sale(key, row)
                        return
                    if not self.order_matches(orders[0], row):
                        raise Fault('order_reconciliation_mismatch')
                    row.update(state='order_recorded', orderId=orders[0]['id'], errorCode=None)
                    row = save(self.store, key, row)
                if row['state'] == 'queued':
                    # Validate the variant/item relation and current stock BEFORE creating the order.
                    self.inventory_changes(payload, conn, token)
                    row.update(state='submitting', orderSubmittedAt=int(self.now()))
                    row = save(self.store, key, row)
                    response = self.provider.gql(conn['shopDomain'], token, CREATE_ORDER,
                                                 self.build_order(payload, row['payloadHash']))['orderCreate']
                    if response.get('userErrors'):
                        raise Fault('shopify_order_rejected')
                    order = response.get('order')
                    if not order:
                        raise UnknownOutcome()
                    row['orderId'] = order['id']
                    if not self.order_matches(order, row):
                        raise Fault('order_total_or_lines_mismatch')
                    row.update(state='order_recorded', errorCode=None)
                    row = save(self.store, key, row)
                if row['state'] == 'order_recorded':
                    changes = self.inventory_changes(payload, conn, token)
                    row.update(state='inventory_submitting', inventoryStartedAt=int(self.now()),
                               inventoryVariables={'key': str(uuid4()), 'input': {
                                   'name': 'available', 'reason': 'correction',
                                   'referenceDocumentUri': 'cobo://sales/' + row['payloadHash'], 'changes': changes}})
                    row = save(self.store, key, row)
                if row['state'] == 'inventory_submitting':
                    # Conservative cutoff inside documented 24h retention, including network uncertainty.
                    if self.now() - row['inventoryStartedAt'] >= 23 * 3600:
                        raise Fault('inventory_idempotency_window_expired')
                    # Invalidate any partially read catalog before every possibly stock-changing call.
                    # The activity lease serializes this marker with catalog page reads/completion.
                    conn = self.connection(merchant)
                    conn['inventoryEpoch'] = conn.get('inventoryEpoch', 0) + 1
                    save(self.store, 'connection#' + merchant, conn)
                    response = self.provider.gql(conn['shopDomain'], token, ADJUST,
                                                 row['inventoryVariables'])['inventoryAdjustQuantities']
                    if response.get('userErrors'):
                        raise Fault('inventory_adjustment_rejected')
                    if not response.get('inventoryAdjustmentGroup'):
                        raise UnknownOutcome()
                    row.update(state='inventory_applied', inventoryEvidence=response['inventoryAdjustmentGroup'])
                    row = save(self.store, key, row)
                if row['state'] == 'inventory_applied':
                    row.update(state='synced', errorCode=None)
                    self.finish_sale(key, row)
                    self.start_import(merchant)
            except UnknownOutcome:
                if row['state'] == 'submitting':
                    row['state'] = 'unknown'
                row.update(errorCode='provider_outcome_unknown', nextAttemptAt=int(self.now()) + 60)
                self.finish_sale(key, row)
            except Fault as exc:
                row.update(resumeState=row['state'], state='needs_attention', errorCode=exc.code)
                self.finish_sale(key, row)
            except (KeyError, TypeError, ValueError):
                row.update(resumeState=row['state'], state='needs_attention', errorCode='invalid_paid_intent')
                self.finish_sale(key, row)

    def inventory_changes(self, payload, conn, token):
        changes = []
        nodes = self.provider.gql(conn['shopDomain'], token, VARIANT,
            {'ids': [line['variantId'] for line in payload['lines']], 'location': payload['locationId']})['nodes']
        variants = {node['id']: node for node in nodes if node}
        for line in payload['lines']:
            variant = variants.get(line['variantId'])
            if not variant or variant['inventoryItem']['id'] != line['inventoryItemId']:
                raise Fault('variant_inventory_binding_mismatch')
            stock = available(variant)
            if variant['product']['status'] != 'ACTIVE' or stock is None or stock < line['quantity']:
                raise Fault('paid_stock_conflict')
            if variant.get('taxable'):
                raise Fault('tax_details_required')
            changes.append({'inventoryItemId': line['inventoryItemId'], 'locationId': payload['locationId'],
                            'delta': -line['quantity'], 'changeFromQuantity': stock})
        return changes

    def deliver_callback(self, key):
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row['state'] == 'delivered':
                return
            url = self.config['callback_url']
            body = encoded(row['event'])
            headers = bridge_headers(self.config['callback_secret'], row['event']['eventId'], 'POST',
                                     urlsplit(url).path or '/', body, self.now())
            try:
                result = self.provider.transport.post(url, body, headers)
                if row['event'].get('connection', {}).get('pendingFinalization'):
                    if type(result.get('accepted')) is not bool:
                        raise Fault('invalid_binding_acknowledgement', 503)
                    merchant = row['event']['merchantId']
                    with lease(self.store, 'merchant#' + merchant, self.now):
                        conn = self.connection(merchant)
                        if conn.get('attemptId') == row['event'].get('attemptId') and conn.get('pendingFinalization'):
                            if result['accepted']:
                                with lease(self.store, 'shop#' + conn['shopDomain'], self.now):
                                    owner = self.store.get('shop#' + conn['shopDomain'])
                                    if owner and owner['merchantId'] != merchant:
                                        raise Fault('shop_already_bound')
                                    if not owner:
                                        self.store.put('shop#' + conn['shopDomain'], {'merchantId': merchant})
                                conn.update(state='connected', verifiedBinding=True, pendingFinalization=False,
                                            connectionRevision=conn['connectionRevision'] + 1)
                            else:
                                conn.pop('encryptedTokens', None)
                                conn.update(state='disconnected', pendingFinalization=False, errorCode='auth_attempt_rejected',
                                            connectionRevision=conn['connectionRevision'] + 1)
                            save(self.store, 'connection#' + merchant, conn)
                            self.emit(merchant, 'connection', connection=self.public_connection(merchant))
                        if conn.get('attemptId') == row['event'].get('attemptId') and conn['state'] == 'connected':
                            self.start_import(merchant)
                row['state'] = 'delivered'
            except Fault:
                row['nextAttemptAt'] = int(self.now()) + 60
            save(self.store, key, row)

    def sweep(self):
        for prefix in ('sale#', 'import#', 'callback#', 'webhook#'):
            for key, row in self.store.scan(prefix):
                if row.get('callbackPending') or (row.get('state') not in ('synced', 'needs_attention', 'complete', 'delivered') and row.get('nextAttemptAt', 0) <= self.now()):
                    self.enqueue(key)
        # Full catalog/location/stock reconciliation recovers missed/out-of-order webhooks.
        for _, conn in self.store.scan('connection#'):
            if conn.get('notifiedConnectionRevision') != conn.get('connectionRevision'):
                public = self.public_connection(conn['merchantId'])
                if conn.get('pendingFinalization'):
                    public['state'] = 'connected'
                self.emit(conn['merchantId'], 'connection', connection=public)
                conn['notifiedConnectionRevision'] = conn.get('connectionRevision')
                conn = save(self.store, 'connection#' + conn['merchantId'], conn)
            if conn['state'] == 'connected':
                job = self.store.get('import#' + conn['merchantId'])
                if not job or (job['state'] == 'complete' and job.get('completedAt', 0) < self.now() - 900):
                    self.start_import(conn['merchantId'])
