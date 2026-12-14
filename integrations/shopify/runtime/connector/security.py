import base64
import hashlib
import hmac
import json
from urllib.parse import parse_qsl

from .common import Fault, encoded, identifier


def bridge_signature(secret, timestamp, request_id, method, path, body):
    message = f'{timestamp}\n{request_id}\n{method}\n{path}\n'.encode() + body
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def bridge_headers(secret, request_id, method, path, body, now):
    timestamp = str(int(now))
    return {'X-CoBo-Timestamp': timestamp, 'X-CoBo-Request-Id': request_id,
            'X-CoBo-Signature': bridge_signature(secret, timestamp, request_id, method, path, body),
            'Content-Type': 'application/json'}


def verify_bridge(secret, headers, method, path, body, now):
    headers = {k.lower(): v for k, v in headers.items()}
    stamp = headers.get('x-cobo-timestamp', '')
    rid = headers.get('x-cobo-request-id', '')
    try:
        valid_time = abs(now - int(stamp)) <= 300
        identifier(rid)
    except (ValueError, Fault):
        raise Fault('invalid_bridge_auth', 401) from None
    expected = bridge_signature(secret, stamp, rid, method, path, body)
    if not secret or not valid_time or not hmac.compare_digest(expected, headers.get('x-cobo-signature', '')):
        raise Fault('invalid_bridge_auth', 401)
    return rid


def verify_webhook(secret, headers, body):
    headers = {k.lower(): v for k, v in headers.items()}
    signature = base64.b64encode(hmac.new(secret.encode(), body, hashlib.sha256).digest()).decode()
    if not secret or not hmac.compare_digest(signature, headers.get('x-shopify-hmac-sha256', '')):
        raise Fault('invalid_webhook_auth', 401)
    return headers


def verify_oauth(secret, raw_query, now):
    pairs = parse_qsl(raw_query, keep_blank_values=True)
    query = dict(pairs)
    if len(query) != len(pairs):
        raise Fault('duplicate_oauth_parameter', 400)
    # Shopify's standalone OAuth specification signs sorted decoded key=value pairs.
    message = '&'.join(f'{k}={v}' for k, v in sorted(pairs) if k not in ('hmac', 'signature'))
    signature = hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    try:
        fresh = abs(now - int(query.get('timestamp', ''))) <= 300
    except ValueError:
        fresh = False
    if not secret or not fresh or not hmac.compare_digest(signature, query.get('hmac', '')):
        raise Fault('invalid_oauth_hmac', 401)
    return query


class KmsCipher:
    def __init__(self, client, key_id):
        self.client, self.key_id = client, key_id

    def encrypt(self, value, merchant, shop):
        response = self.client.encrypt(KeyId=self.key_id, Plaintext=encoded(value),
                                       EncryptionContext={'merchant': merchant, 'shop': shop})
        return base64.b64encode(response['CiphertextBlob']).decode()

    def decrypt(self, value, merchant, shop):
        response = self.client.decrypt(KeyId=self.key_id, CiphertextBlob=base64.b64decode(value),
                                       EncryptionContext={'merchant': merchant, 'shop': shop})
        return json.loads(response['Plaintext'])
