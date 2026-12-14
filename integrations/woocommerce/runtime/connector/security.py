"""Internal bridge authentication is deliberately separate from wc-auth callbacks."""
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import socket
from urllib.parse import urlsplit

from .common import Fault, encoded, identifier


def bridge_signature(secret, timestamp, request_id, method, path, body):
    return hmac.new(secret.encode(), f'{timestamp}\n{request_id}\n{method}\n{path}\n'.encode() + body,
                    hashlib.sha256).hexdigest()


def bridge_headers(secret, request_id, method, path, body, now):
    timestamp = str(int(now))
    return {'X-CoBo-Timestamp': timestamp, 'X-CoBo-Request-Id': request_id,
            'X-CoBo-Signature': bridge_signature(secret, timestamp, request_id, method, path, body),
            'Content-Type': 'application/json'}


def verify_bridge(secret, headers, method, path, body, now):
    headers = {k.lower(): v for k, v in headers.items()}
    stamp, rid = headers.get('x-cobo-timestamp', ''), headers.get('x-cobo-request-id', '')
    try:
        valid_time = abs(now - int(stamp)) <= 300
        identifier(rid)
    except (ValueError, Fault):
        raise Fault('invalid_bridge_auth', 401) from None
    expected = bridge_signature(secret, stamp, rid, method, path, body)
    if not secret or not valid_time or not hmac.compare_digest(expected, headers.get('x-cobo-signature', '')):
        raise Fault('invalid_bridge_auth', 401)
    return rid


def canonical_store(value):
    if not isinstance(value, str) or len(value) > 512 or any(ord(c) <= 32 for c in value):
        raise Fault('invalid_store_url', 400)
    if '://' not in value:
        value = 'https://' + value
    try:
        p = urlsplit(value)
        if (p.scheme != 'https' or not p.hostname or p.username or p.password or p.query or p.fragment
                or p.port not in (None, 443) or '%' in p.netloc or '\\' in value):
            raise ValueError()
        host = p.hostname.encode('idna').decode().lower()
        if not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', host) or '.' not in host:
            raise ValueError()
        # Conservative path syntax: no encoded separators, traversal, or ambiguous normalization.
        if not re.fullmatch(r'(?:/[A-Za-z0-9_-]+)*/?', p.path):
            raise ValueError()
        return 'https://' + host + p.path.rstrip('/')
    except (ValueError, UnicodeError):
        raise Fault('invalid_store_url', 400) from None


class DestinationPolicy:
    def __init__(self, allowed_stores, resolver=socket.getaddrinfo):
        self.allowed = {canonical_store(s) for s in allowed_stores}
        self.resolver = resolver

    def store(self, value):
        value = canonical_store(value)
        if value not in self.allowed:
            raise Fault('store_not_allowlisted', 400)
        return value

    def address(self, url):
        p = urlsplit(url)
        if p.scheme != 'https' or p.username or p.password or p.port not in (None, 443):
            raise Fault('unsafe_destination', 400)
        try:
            addresses = {r[4][0] for r in self.resolver(p.hostname, 443, type=socket.SOCK_STREAM)}
            if not addresses or any(not ipaddress.ip_address(a).is_global for a in addresses):
                raise Fault('unsafe_destination', 400)
        except (OSError, ValueError):
            raise Fault('unsafe_destination', 400) from None
        return sorted(addresses)[0]


class KmsCipher:
    def __init__(self, client, key_id):
        self.client, self.key_id = client, key_id

    def encrypt(self, value, merchant, store):
        response = self.client.encrypt(KeyId=self.key_id, Plaintext=encoded(value),
            EncryptionContext={'merchant': merchant, 'store': store, 'provider': 'woocommerce'})
        return base64.b64encode(response['CiphertextBlob']).decode()

    def decrypt(self, value, merchant, store):
        response = self.client.decrypt(KeyId=self.key_id, CiphertextBlob=base64.b64decode(value),
            EncryptionContext={'merchant': merchant, 'store': store, 'provider': 'woocommerce'})
        return json.loads(response['Plaintext'])
