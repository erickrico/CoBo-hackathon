import hashlib
import re
import secrets
import time
from datetime import datetime, timezone
from urllib.parse import urlencode, urlsplit
from uuid import NAMESPACE_URL, uuid4, uuid5

from .common import Fault, UnknownOutcome, amount_minor, digest, encoded, identifier, minor, money, remote_id
from .security import bridge_headers
from .store import lease, save
from .woocommerce import catalog_item


def iso(now):
    return datetime.fromtimestamp(now, timezone.utc).isoformat().replace('+00:00', 'Z')


class Service:
    def __init__(self, store, provider, cipher, config, enqueue=lambda key: None, now=time.time):
        self.store, self.provider, self.cipher, self.config = store, provider, cipher, config
        self.enqueue, self.now = enqueue, now

    def configured(self):
        return all(self.config.get(k) for k in ('bridge_secret', 'callback_secret', 'public_url', 'return_url', 'callback_url')) and (self.provider.policy.allow_public_stores or bool(self.provider.policy.allowed))

    def connection(self, merchant):
        return self.store.get('connection#' + identifier(merchant))

    def public_connection(self, merchant):
        conn = self.connection(merchant) or {}
        return {k: conn.get(k) for k in ('storeUrl', 'storeName', 'currency', 'connectionVersion', 'connectionRevision',
            'catalogRevision', 'importedCount', 'lastSyncedAt', 'errorCode', 'attemptId', 'attemptExpiresAt', 'verifiedBinding', 'pendingFinalization')} | {
            'configured': self.configured(), 'state': conn.get('state', 'disconnected') if self.configured() else 'unconfigured'}

    def emit(self, merchant, event_type, **payload):
        conn = self.connection(merchant)
        event = dict(type=event_type, merchantId=merchant, storeUrl=conn['storeUrl'],
                     connectionVersion=conn['connectionVersion'], attemptId=conn.get('attemptId'), **payload)
        event['eventId'] = str(uuid5(NAMESPACE_URL, digest(event)))
        key = 'callback#' + event['eventId']
        if not self.store.get(key):
            self.store.put(key, {'event': event, 'state': 'pending', 'nextAttemptAt': 0})
        self.enqueue(key)

    def connect(self, body):
        merchant = identifier(body['merchantId'])
        attempt_id = identifier(body['attemptId'])
        expires_at = min(datetime.fromisoformat(body['attemptExpiresAt'].replace('Z', '+00:00')).timestamp(), self.now() + 600)
        if expires_at <= self.now():
            raise Fault('expired_auth_attempt', 400)
        store_url = self.provider.policy.store(body['storeUrl'])
        # Validate DNS now; transport will validate and pin each later connection as well.
        self.provider.policy.address(store_url)
        with lease(self.store, 'activity#' + merchant, self.now):
            with lease(self.store, 'owner#' + digest(store_url), self.now):
                conn = self.connection(merchant)
                if conn and conn.get('verifiedBinding') and conn['storeUrl'] != store_url:
                    raise Fault('merchant_already_bound')
                owner_key = 'owner#' + digest(store_url)
                owner = self.store.get(owner_key)
                if owner and owner['merchantId'] != merchant:
                    raise Fault('store_already_bound')
                nonce = secrets.token_urlsafe(32)
                attempt_key = 'auth#' + hashlib.sha256(nonce.encode()).hexdigest()
                self.store.put(attempt_key, {'merchantId': merchant, 'storeUrl': store_url,
                    'connectionVersion': (conn or {}).get('connectionVersion', 1), 'expiresAt': int(expires_at),
                    'state': 'awaiting', 'nextAttemptAt': 0})
                conn = {**(conn or {}), 'merchantId': merchant, 'storeUrl': store_url,
                    'storeName': urlsplit(store_url).hostname, 'connectionVersion': (conn or {}).get('connectionVersion', 1),
                    'connectionRevision': (conn or {}).get('connectionRevision', 0) + 1,
                    'state': 'connecting', 'errorCode': None, 'activeAttempt': attempt_key,
                    'attemptId': attempt_id, 'attemptExpiresAt': iso(expires_at), 'verifiedBinding': (conn or {}).get('verifiedBinding', False),
                    'pendingFinalization': False, 'explicitlyReleased': False}
                conn.pop('encryptedKeys', None)
                save(self.store, 'connection#' + merchant, conn)
                params = dict(app_name='CoBo POS', scope='read_write', user_id=nonce,
                    return_url=self.config['public_url'] + '/auth/return', callback_url=self.config['public_url'] + '/auth/keys')
                return {'authorizeUrl': store_url + '/wc-auth/v1/authorize?' + urlencode(params), 'callbackUrl': self.config['return_url']}

    def accept_keys(self, body):
        nonce = body.get('user_id', '')
        if not isinstance(nonce, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', nonce):
            raise Fault('invalid_auth_attempt', 401)
        key = 'auth#' + hashlib.sha256(nonce.encode()).hexdigest()
        attempt = self.store.get(key)
        if not attempt:
            raise Fault('invalid_auth_attempt', 401)
        # Woo sends permissions (plural), not the internal bridge signature.
        if body.get('key_permissions') != 'read_write':
            raise Fault('read_write_permission_required', 400)
        for field, prefix in (('consumer_key', 'ck_'), ('consumer_secret', 'cs_')):
            if not isinstance(body.get(field), str) or not re.fullmatch(prefix + r'[a-f0-9]{40}', body[field]):
                raise Fault('invalid_provider_credentials', 400)
        fingerprint = digest(body)
        with lease(self.store, 'activity#' + attempt['merchantId'], self.now):
            attempt = self.store.get(key)
            if attempt.get('fingerprint'):
                if attempt['fingerprint'] != fingerprint:
                    raise Fault('auth_callback_replay_conflict', 409)
                return {'accepted': True}
            conn = self.connection(attempt['merchantId'])
            if (attempt['expiresAt'] <= self.now() or conn.get('activeAttempt') != key or conn['state'] != 'connecting'
                    or conn['storeUrl'] != attempt['storeUrl'] or conn['connectionVersion'] != attempt['connectionVersion']):
                raise Fault('invalid_auth_attempt', 401)
            encrypted = self.cipher.encrypt({f: body[f] for f in ('consumer_key', 'consumer_secret')},
                                             attempt['merchantId'], attempt['storeUrl'])
            # Single CAS contains both one-use consumption and encrypted durable receipt.
            save(self.store, key, {**attempt, 'encryptedKeys': encrypted, 'fingerprint': fingerprint, 'state': 'received'})
        # Queue gaps are recovered by sweep; durable receipt alone is enough to answer exactly HTTP 200.
        try:
            self.enqueue(key)
        except Exception:
            pass
        return {'accepted': True}

    def verify_attempt(self, key):
        attempt = self.store.get(key)
        with lease(self.store, 'activity#' + attempt['merchantId'], self.now):
            attempt = self.store.get(key)
            if attempt['state'] != 'received':
                return
            merchant = attempt['merchantId']
            conn = self.connection(merchant)
            if conn.get('activeAttempt') != key or conn['state'] != 'connecting' or attempt['expiresAt'] <= self.now():
                attempt.pop('encryptedKeys', None)
                save(self.store, key, {**attempt, 'state': 'cancelled'})
                return
            try:
                keys = self.cipher.decrypt(attempt['encryptedKeys'], merchant, conn['storeUrl'])
                self.provider.verify(conn['storeUrl'], keys)
                conn.update(encryptedKeys=attempt['encryptedKeys'], state='connecting', currency='MXN', errorCode=None, pendingFinalization=True,
                            connectionRevision=conn['connectionRevision'] + 1)
                save(self.store, 'connection#' + merchant, conn)
                attempt.pop('encryptedKeys', None)
                save(self.store, key, {**attempt, 'state': 'complete'})
                self.emit(merchant, 'connection', connection={**self.public_connection(merchant), 'state': 'connected', 'pendingFinalization': True})
            except UnknownOutcome:
                save(self.store, key, {**attempt, 'nextAttemptAt': int(self.now()) + 60})
            except Fault as exc:
                conn.update(state='needs_attention', errorCode=exc.code, connectionRevision=conn['connectionRevision'] + 1)
                save(self.store, 'connection#' + merchant, conn)
                attempt.pop('encryptedKeys', None)
                save(self.store, key, {**attempt, 'state': 'rejected'})
                self.emit(merchant, 'connection', connection=self.public_connection(merchant))

    def access(self, merchant):
        conn = self.connection(merchant)
        if not conn or conn['state'] != 'connected' or not conn.get('verifiedBinding') or not conn.get('encryptedKeys'):
            raise Fault('woocommerce_reconnect_required', 401)
        return conn, self.cipher.decrypt(conn['encryptedKeys'], merchant, conn['storeUrl'])

    def revoke_local(self, merchant, error=None):
        conn = self.connection(merchant)
        if conn:
            conn.pop('encryptedKeys', None)
            conn.pop('activeAttempt', None)
            conn.update(state='disconnected', errorCode=error, pendingFinalization=False, connectionRevision=conn['connectionRevision'] + 1)
            save(self.store, 'connection#' + merchant, conn)
            for key, attempt in self.store.scan('auth#'):
                if attempt['merchantId'] == merchant and 'encryptedKeys' in attempt:
                    attempt.pop('encryptedKeys')
                    save(self.store, key, {**attempt, 'state': 'cancelled'})
            self.emit(merchant, 'connection', connection=self.public_connection(merchant))

    def disconnect(self, merchant):
        with lease(self.store, 'activity#' + merchant, self.now):
            conn = self.connection(merchant)
            if conn:
                if not conn.get('explicitlyReleased'):
                    conn['connectionVersion'] = conn.get('connectionVersion', 1) + 1
                conn.update(verifiedBinding=False, explicitlyReleased=True)
                for field in ('storeName', 'currency', 'lastSyncedAt', 'importedCount'):
                    conn.pop(field, None)
                conn['catalogRevision'] = 0
                save(self.store, 'connection#' + merchant, conn)
            self.revoke_local(merchant)
            job = self.store.get('import#' + merchant)
            if job:
                save(self.store, 'import#' + merchant, {**job, 'state': 'needs_attention',
                     'errorCode': 'store_disconnected', 'page': 1, 'parents': [], 'parentIndex': 0,
                     'variationPage': 1, 'generation': str(uuid4())})
        return self.public_connection(merchant)

    def start_import(self, merchant):
        with lease(self.store, 'activity#' + merchant, self.now):
            return self._start_import(merchant)

    def _start_import(self, merchant):
        conn, _ = self.access(merchant)
        key = 'import#' + merchant
        old = self.store.get(key)
        if not old or old['state'] in ('complete', 'needs_attention'):
            self.store.put(key, dict(merchantId=merchant, generation=str(uuid4()), state='pending', page=1,
                parents=[], parentIndex=0, variationPage=1, inventoryEpoch=conn.get('inventoryEpoch', 0), nextAttemptAt=0),
                (old or {}).get('_rev'))
            conn.update(importedCount=None, connectionRevision=conn['connectionRevision'] + 1)
            save(self.store, 'connection#' + merchant, conn)
        self.enqueue(key)
        return {'connection': self.public_connection(merchant), 'variants': [], 'complete': False,
                'catalogRevision': conn.get('catalogRevision', 0)}

    def import_page(self, key):
        row = self.store.get(key)
        with lease(self.store, 'activity#' + row['merchantId'], self.now):
            row = self.store.get(key)
            if row['state'] != 'pending':
                return
            merchant = row['merchantId']
            try:
                conn, keys = self.access(merchant)
                self.provider.verify(conn['storeUrl'], keys)
                epoch = conn.get('inventoryEpoch', 0)
                if row['inventoryEpoch'] != epoch:
                    row.update(generation=str(uuid4()), page=1, parents=[], parentIndex=0, variationPage=1, inventoryEpoch=epoch)
                if row['parents']:
                    parent = row['parents'][row['parentIndex']]
                    products, more = self.provider.page(conn['storeUrl'], keys,
                        '/products/' + str(parent['id']) + '/variations', row['variationPage'])
                    variants = [catalog_item(parent, p, self.config.get('allow_variations', False)) for p in products]
                    if more:
                        row['variationPage'] += 1
                    else:
                        row['parentIndex'] += 1
                        row['variationPage'] = 1
                        if row['parentIndex'] >= len(row['parents']):
                            row.update(parents=[], parentIndex=0)
                else:
                    products, more = self.provider.page(conn['storeUrl'], keys, '/products', row['page'])
                    variants = [catalog_item(p) for p in products if p.get('type') != 'variable']
                    row.update(parents=[{k: p.get(k) for k in ('id', 'type', 'name', 'status', 'images')} for p in products if p.get('type') == 'variable'],
                               parentIndex=0, productsMore=more, page=row['page'] + 1)
                for variant in variants:
                    item_key = f"item#{row['generation']}#{variant['productId']}#{variant['variationId'] or '0'}"
                    old = self.store.get(item_key)
                    if old and old['variant'] != variant:
                        raise Fault('catalog_changed_during_import')
                    if not old:
                        self.store.put(item_key, {'variant': variant})
                staged = [v['variant'] for _, v in self.store.scan('item#' + row['generation'] + '#')]
                if len(encoded(staged)) > 260_000 or row['page'] > 1000 or row['variationPage'] > 1000:
                    raise Fault('catalog_demo_limit')
                conn = self.connection(merchant)
                conn.update(importedCount=sum(v['unavailableReason'] in (None, 'out_of_stock')
                    and type(v['stockQuantity']) is int and v['stockQuantity'] >= 0
                    and type(v['priceCents']) is int and 1 <= v['priceCents'] <= 9_999_999 for v in staged),
                    connectionRevision=conn['connectionRevision'] + 1)
                done = not row['parents'] and not row.get('productsMore', True)
                if done:
                    conn.update(lastSyncedAt=iso(self.now()), catalogRevision=conn.get('catalogRevision', 0) + 1,
                                productCount=sum(v['available'] for v in staged), unavailableCount=sum(not v['available'] for v in staged))
                save(self.store, 'connection#' + merchant, conn)
                if done:
                    # Event durable before import is complete; repeats have deterministic event IDs.
                    self.emit(merchant, 'catalog', connection=self.public_connection(merchant), variants=staged,
                              catalogRevision=conn['catalogRevision'], complete=True)
                    row['state'] = 'complete'
                else:
                    self.emit(merchant, 'connection', connection=self.public_connection(merchant))
                save(self.store, key, row)
                if not done:
                    self.enqueue(key)
            except UnknownOutcome:
                save(self.store, key, {**row, 'nextAttemptAt': int(self.now()) + 60})
            except Fault as exc:
                save(self.store, key, {**row, 'state': 'needs_attention', 'errorCode': exc.code})
                if exc.code == 'woocommerce_reconnect_required':
                    self.revoke_local(merchant, exc.code)
                else:
                    conn = self.connection(merchant)
                    conn.update(state='needs_attention', errorCode=exc.code, connectionRevision=conn['connectionRevision'] + 1)
                    save(self.store, 'connection#' + merchant, conn)
                    self.emit(merchant, 'connection', connection=self.public_connection(merchant))

    def validate_lines(self, payload, conn, keys):
        if payload['storeUrl'] != conn['storeUrl'] or payload['connectionVersion'] != conn['connectionVersion']:
            raise Fault('connection_binding_mismatch')
        lines = payload['lines']
        if not isinstance(lines, list) or not 1 <= len(lines) <= 50:
            raise Fault('unsupported_line_count')
        seen = set()
        for line in lines:
            product_id = remote_id(line.get('productId'))
            variation_id = remote_id(line['variationId']) if line.get('variationId') is not None else None
            identity = (product_id, variation_id)
            if identity in seen:
                raise Fault('duplicate_line')
            seen.add(identity)
            if type(line['quantity']) is not int or not 1 <= line['quantity'] <= 1000:
                raise Fault('invalid_quantity')
            parent, child = self.provider.product(conn['storeUrl'], keys, product_id, variation_id)
            if remote_id(parent['id']) != product_id or (variation_id is not None and (not child or remote_id(child['id']) != variation_id)):
                raise Fault('product_identity_mismatch')
            item = catalog_item(parent, child, self.config.get('allow_variations', False))
            if not item['available'] or item['stockQuantity'] < line['quantity']:
                raise Fault('paid_stock_conflict')
            if item['priceCents'] != minor(line['unitPriceMinor']):
                raise Fault('price_changed')

    def validate(self, payload):
        merchant = identifier(payload['merchantId'])
        with lease(self.store, 'activity#' + merchant, self.now):
            conn, keys = self.access(merchant)
            try:
                self.provider.verify(conn['storeUrl'], keys)
                self.validate_lines(payload, conn, keys)
            except Fault as exc:
                if exc.code == 'woocommerce_reconnect_required':
                    self.revoke_local(merchant, exc.code)
                raise
        return {'valid': True, 'checkedAt': iso(self.now())}

    def submit(self, payload, retry=False):
        merchant, sale = identifier(payload['merchantId']), identifier(payload['saleId'])
        conn = self.connection(merchant)
        if not conn or payload.get('storeUrl') != conn['storeUrl'] or payload.get('connectionVersion') != conn['connectionVersion']:
            raise Fault('connection_binding_mismatch')
        key = 'sale#' + merchant + '#' + sale
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row and row['payloadHash'] != digest(payload):
                raise Fault('immutable_sale_conflict')
            if not row:
                row = self.store.put(key, dict(merchantId=merchant, payload=payload, payloadHash=digest(payload),
                    state='queued', orderId=None, errorCode=None, saleRevision=1, catalogRevision=0,
                    nextAttemptAt=0, updatedAt=iso(self.now())))
            elif retry:
                # A retry only wakes the same ledger. No state ever resets to queued after submitting.
                row = save(self.store, key, {**row, 'nextAttemptAt': 0})
        self.enqueue(key)
        return self.sale_result(row)

    @staticmethod
    def sale_result(row):
        return {k: row.get(k) for k in ('state', 'orderId', 'errorCode', 'updatedAt', 'saleRevision', 'catalogRevision')} | {'saleId': row['payload']['saleId']}

    def validate_accounting(self, payload, conn):
        if payload['storeUrl'] != conn['storeUrl'] or payload['connectionVersion'] != conn['connectionVersion']:
            raise Fault('connection_binding_mismatch')
        if payload['currency'] != 'MXN':
            raise Fault('unsupported_currency')
        identifier(payload['paymentId'])
        if type(payload.get('isDemo')) is not bool or (payload['isDemo'] and not self.config.get('allow_demo')):
            raise Fault('demo_sales_disabled')
        if minor(payload['tipMinor']) or minor(payload['taxMinor']):
            raise Fault('unsupported_paid_accounting')
        if not isinstance(payload['lines'], list) or not 1 <= len(payload['lines']) <= 50:
            raise Fault('unsupported_line_count')
        total, seen = 0, set()
        for line in payload['lines']:
            pid = remote_id(line.get('productId'))
            vid = remote_id(line['variationId']) if line.get('variationId') is not None else None
            if (pid, vid) in seen:
                raise Fault('duplicate_line')
            seen.add((pid, vid))
            if type(line['quantity']) is not int or not 1 <= line['quantity'] <= 1000:
                raise Fault('invalid_quantity')
            total += minor(line['unitPriceMinor']) * line['quantity']
        if total <= 0 or total != minor(payload['paidTotalMinor']) or total != minor(payload['subtotalMinor']):
            raise Fault('paid_total_mismatch')

    @staticmethod
    def build_order(payload, fingerprint):
        return {'currency': 'MXN', 'payment_method': 'cobo_pey', 'payment_method_title': 'Pey · CoBo (pago externo)',
            'transaction_id': payload['paymentId'], 'set_paid': True,
            'line_items': [{'product_id': remote_id(l['productId']), 'variation_id': remote_id(l['variationId']) if l.get('variationId') else 0,
                'quantity': l['quantity'], 'subtotal': money(l['quantity'] * l['unitPriceMinor']),
                'total': money(l['quantity'] * l['unitPriceMinor'])} for l in payload['lines']],
            'meta_data': [{'key': k, 'value': str(v)} for k, v in {
                'cobo_sale_id': payload['saleId'], 'cobo_merchant_id': payload['merchantId'],
                'cobo_store_url': payload['storeUrl'], 'cobo_connection_version': payload['connectionVersion'],
                'cobo_payload_digest': fingerprint, 'cobo_demo': str(payload['isDemo']).lower()}.items()]}

    def exact_order(self, order, row):
        payload = row['payload']
        expected = self.build_order(payload, row['payloadHash'])
        metadata = {m['key']: str(m['value']) for m in order.get('meta_data', [])}
        if any(metadata.get(m['key']) != m['value'] for m in expected['meta_data']):
            return False
        if order.get('currency') != 'MXN' or order.get('transaction_id') != payload['paymentId'] or order.get('payment_method') != 'cobo_pey':
            return False
        if order.get('status') not in ('processing', 'completed') or not order.get('date_paid'):
            return False
        try:
            if amount_minor(order.get('total')) != payload['paidTotalMinor']:
                return False
            if any(amount_minor(order.get(k, '')) != 0 for k in ('total_tax', 'shipping_total', 'discount_total')):
                return False
            if order.get('fee_lines') or order.get('coupon_lines') or order.get('shipping_lines') or order.get('refunds'):
                return False
            actual = sorted((remote_id(l['product_id']), int(l.get('variation_id', 0)), l['quantity'],
                amount_minor(l['subtotal']), amount_minor(l['total']), amount_minor(l['total_tax'])) for l in order['line_items'])
            wanted = sorted((l['product_id'], l['variation_id'], l['quantity'], amount_minor(l['subtotal']), amount_minor(l['total']), 0) for l in expected['line_items'])
            return actual == wanted
        except (Fault, KeyError, ValueError, TypeError):
            return False

    def reconcile_page(self, row, conn, keys):
        if row.get('orderId'):
            return self.provider.order(conn['storeUrl'], keys, row['orderId']), True
        page = row.get('reconcilePage', 1)
        orders, more = self.provider.page(conn['storeUrl'], keys, '/orders', page,
            {'after': iso(row['submittedAt'] - 3600), 'dates_are_gmt': 'true'})
        candidates = row.get('candidates', [])
        for order in orders:
            meta = {m.get('key'): str(m.get('value')) for m in order.get('meta_data', [])}
            if meta.get('cobo_sale_id') == row['payload']['saleId'] and meta.get('cobo_merchant_id') == row['merchantId']:
                oid = str(remote_id(order['id']))
                if oid not in candidates:
                    candidates.append(oid)
        row.update(candidates=candidates, reconcilePage=page + 1)
        if len(candidates) > 1:
            raise Fault('multiple_order_candidates')
        if more:
            return None, False
        row.update(reconcilePage=1, candidates=[])
        if not candidates:
            return None, True
        row['orderId'] = candidates[0]
        return self.provider.order(conn['storeUrl'], keys, candidates[0]), True

    def stock_evidence(self, order, row, conn, keys):
        # Core's per-line marker may be hidden by the installed REST controller. Missing evidence
        # remains order_recorded; never infer a sale's reduction solely from a stock delta.
        evidenced = True
        for line in order['line_items']:
            markers = [m.get('value') for m in line.get('meta_data', []) if m.get('key') == '_reduced_stock']
            if len(markers) != 1 or str(markers[0]) != str(line['quantity']):
                evidenced = False
            parent, child = self.provider.product(conn['storeUrl'], keys, line['product_id'], line.get('variation_id') or None)
            current = child if child is not None else parent
            if current.get('manage_stock') is not True or type(current.get('stock_quantity')) is not int or current['stock_quantity'] < 0:
                raise Fault('paid_stock_conflict')
        return evidenced

    def process_sale(self, key):
        row = self.store.get(key)
        with lease(self.store, 'activity#' + row['merchantId'], self.now):
            with lease(self.store, key, self.now):
                row = self.store.get(key)
                if row['state'] in ('synced', 'needs_attention'):
                    self.emit(row['merchantId'], 'sale_result', **self.sale_result(row))
                    save(self.store, key, {**row, 'notifiedSaleRevision': row['saleRevision']})
                    return
                merchant = row['merchantId']
                try:
                    conn, keys = self.access(merchant)
                    self.validate_accounting(row['payload'], conn)
                    if row['state'] == 'queued':
                        self.provider.verify(conn['storeUrl'], keys)
                        self.validate_lines(row['payload'], conn, keys)
                        # Invalidate every partial stock snapshot BEFORE a possible remote write.
                        conn['inventoryEpoch'] = conn.get('inventoryEpoch', 0) + 1
                        save(self.store, 'connection#' + merchant, conn)
                        row.update(state='submitting', submittedAt=int(self.now()), catalogRevision=conn.get('catalogRevision', 0))
                        row = save(self.store, key, row)
                        try:
                            order = self.provider.create_order(conn['storeUrl'], keys, self.build_order(row['payload'], row['payloadHash']))
                            row['orderId'] = str(remote_id(order['id']))
                            row = save(self.store, key, row)
                        except Exception as exc:
                            # Includes HTTP rejection, timeout, malformed response, or local persistence failure.
                            # Once POST may start, only reconciliation is allowed, even after 4xx/5xx.
                            row.update(state='unknown', errorCode='provider_outcome_unknown')
                            if isinstance(exc, Fault) and exc.code == 'woocommerce_reconnect_required':
                                self.revoke_local(merchant, exc.code)
                            order = None
                    else:
                        row['state'] = 'unknown' if row['state'] == 'submitting' else row['state']
                        order, _ = self.reconcile_page(row, conn, keys)
                    if order:
                        if not self.exact_order(order, row):
                            raise Fault('remote_order_mismatch')
                        row.update(state='order_recorded', errorCode='stock_evidence_pending')
                        if self.stock_evidence(order, row, conn, keys):
                            if not row.get('stockEvidenceObserved'):
                                # A timeout can outlive the remote stock commit. Snapshots taken between
                                # submission and this evidence must not clear backend pending deductions.
                                conn = self.connection(merchant)
                                conn['inventoryEpoch'] = conn.get('inventoryEpoch', 0) + 1
                                save(self.store, 'connection#' + merchant, conn)
                                row.update(catalogRevision=max(row.get('catalogRevision', 0), conn.get('catalogRevision', 0)),
                                           stockEvidenceObserved=True)
                            row.update(state='synced', errorCode=None)
                        self._start_import(merchant)
                except UnknownOutcome:
                    if row['state'] == 'submitting':
                        row['state'] = 'unknown'
                    row['errorCode'] = 'provider_outcome_unknown'
                except Fault as exc:
                    if exc.code == 'woocommerce_reconnect_required':
                        self.revoke_local(merchant, exc.code)
                        row['errorCode'] = exc.code  # Keep queued/unknown for same-store reconnect.
                    else:
                        row.update(state='needs_attention', errorCode=exc.code)
                except (KeyError, TypeError, ValueError):
                    row.update(state='needs_attention', errorCode='invalid_paid_intent')
                row.update(saleRevision=row['saleRevision'] + 1, updatedAt=iso(self.now()), nextAttemptAt=int(self.now()) + 60)
                row = save(self.store, key, row)
                self.emit(merchant, 'sale_result', **self.sale_result(row))
                save(self.store, key, {**row, 'notifiedSaleRevision': row['saleRevision']})

    def deliver_callback(self, key):
        with lease(self.store, key, self.now):
            row = self.store.get(key)
            if row['state'] == 'delivered':
                return
            body = encoded(row['event'])
            url = self.config['callback_url']
            headers = bridge_headers(self.config['callback_secret'], row['event']['eventId'], 'POST', urlsplit(url).path, body, self.now())
            result, _ = self.provider.transport.request('POST', url, headers, body)
            if row['event'].get('connection', {}).get('pendingFinalization'):
                if type(result.get('accepted')) is not bool:
                    raise Fault('invalid_binding_acknowledgement', 503)
                merchant = row['event']['merchantId']
                with lease(self.store, 'activity#' + merchant, self.now):
                    conn = self.connection(merchant)
                    if conn.get('attemptId') == row['event'].get('attemptId') and conn['state'] == 'connecting':
                        if result['accepted']:
                            with lease(self.store, 'owner#' + digest(conn['storeUrl']), self.now):
                                owner_key = 'owner#' + digest(conn['storeUrl'])
                                owner = self.store.get(owner_key)
                                if owner and owner['merchantId'] != merchant:
                                    raise Fault('store_already_bound')
                                if not owner:
                                    self.store.put(owner_key, {'merchantId': merchant})
                            conn.update(verifiedBinding=True, state='connected', pendingFinalization=False, connectionRevision=conn['connectionRevision'] + 1)
                            save(self.store, 'connection#' + merchant, conn)
                            self._start_import(merchant)
                            self.emit(merchant, 'connection', connection=self.public_connection(merchant))
                        else:
                            self.revoke_local(merchant, 'auth_attempt_rejected')
                    if conn.get('attemptId') == row['event'].get('attemptId') and conn['state'] == 'connected':
                        # Repair a crash after finalization but before the initial import was saved.
                        if not self.store.get('import#' + merchant):
                            self._start_import(merchant)
            save(self.store, key, {**row, 'state': 'delivered'})

    def sweep(self):
        for prefix, states in (('auth#', {'received'}), ('import#', {'pending'}),
                               ('sale#', {'queued', 'submitting', 'unknown', 'order_recorded'}), ('callback#', {'pending'})):
            for key, row in self.store.scan(prefix):
                callback_gap = prefix == 'sale#' and row.get('notifiedSaleRevision') != row.get('saleRevision')
                if callback_gap or (row['state'] in states and row.get('nextAttemptAt', 0) <= self.now()):
                    self.enqueue(key)
        for _, conn in self.store.scan('connection#'):
            if conn.get('pendingFinalization') and conn.get('encryptedKeys'):
                self.emit(conn['merchantId'], 'connection', connection={**self.public_connection(conn['merchantId']), 'state': 'connected'})
