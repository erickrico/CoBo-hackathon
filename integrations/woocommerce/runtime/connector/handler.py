"""API Gateway, SQS and scheduled recovery adapters. Never log inbound bodies."""
import base64
import hashlib
import json
import os
from urllib.parse import urlsplit

from .common import Fault, encoded, identifier
from .security import DestinationPolicy, KmsCipher, verify_bridge
from .service import Service
from .store import DynamoStore, lease, save
from .woocommerce import HttpTransport, WooCommerce

ROUTES = {'/v1/auth/start', '/v1/status', '/v1/import', '/v1/disconnect', '/v1/validate', '/v1/sales', '/v1/sales/retry'}


def response(status, body, headers=None):
    return {'statusCode': status, 'headers': {'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', **(headers or {})}, 'body': encoded(body).decode()}


class Application:
    def __init__(self, service):
        self.service = service

    def http(self, event):
        service = self.service
        try:
            path, method = event.get('rawPath', ''), event['requestContext']['http']['method']
            body = base64.b64decode(event.get('body', ''), validate=True) if event.get('isBase64Encoded') else event.get('body', '').encode()
            if len(body) > 300_000:
                raise Fault('body_too_large', 413)
            if method == 'GET' and path == '/health':
                return response(200, {'service': 'cobo-woocommerce', 'configured': service.configured()})
            if not service.configured():
                raise Fault('connector_unconfigured', 503)
            if method == 'POST' and path == '/auth/keys':
                return response(200, service.accept_keys(json.loads(body)))
            if method == 'GET' and path == '/auth/return':
                # Never forward provider query/nonce/credentials or treat success=1 as authorization.
                return response(302, {}, {'Location': service.config['return_url']})
            if method != 'POST' or path not in ROUTES:
                raise Fault('not_found', 404)
            rid = verify_bridge(service.config['bridge_secret'], event.get('headers', {}), method, path, body, service.now())
            payload = json.loads(body)
            merchant = identifier(payload['merchantId'])
            fingerprint = hashlib.sha256(method.encode() + b'\n' + path.encode() + b'\n' + body).hexdigest()
            key = 'request#' + rid
            with lease(service.store, key, service.now):
                row = service.store.get(key)
                if row and (row['digest'] != fingerprint or row['merchantId'] != merchant):
                    raise Fault('request_replay_conflict')
                if row and 'result' in row:
                    return response(200, row['result'])
                if not row:
                    row = service.store.put(key, {'digest': fingerprint, 'merchantId': merchant})
                if path == '/v1/auth/start':
                    result = service.connect(payload)
                elif path == '/v1/status':
                    result = service.public_connection(merchant)
                elif path == '/v1/import':
                    result = service.start_import(merchant)
                elif path == '/v1/disconnect':
                    result = service.disconnect(merchant)
                elif path == '/v1/validate':
                    result = service.validate(payload)
                else:
                    result = service.submit(payload, path.endswith('/retry'))
                save(service.store, key, {**row, 'result': result})
                return response(200, result)
        except Fault as exc:
            return response(exc.status, {'errorCode': exc.code})
        except (KeyError, ValueError, TypeError, UnicodeError):
            return response(400, {'errorCode': 'invalid_request'})
        except Exception:
            return response(503, {'errorCode': 'connector_unavailable'})

    def work(self, key):
        row = self.service.store.get(key)
        if not row or row.get('nextAttemptAt', 0) > self.service.now():
            return
        if key.startswith('auth#'):
            self.service.verify_attempt(key)
        elif key.startswith('import#'):
            self.service.import_page(key)
        elif key.startswith('sale#'):
            self.service.process_sale(key)
        elif key.startswith('callback#'):
            self.service.deliver_callback(key)

    def handle(self, event):
        if event.get('source') == 'aws.events':
            self.service.sweep()
            return {'ok': True}
        if 'Records' in event:
            failures = []
            for record in event['Records']:
                try:
                    self.work(json.loads(record['body'])['key'])
                except Exception:
                    failures.append({'itemIdentifier': record['messageId']})
            return {'batchItemFailures': failures}
        return self.http(event)


def from_environment():
    import boto3
    secret = json.loads(boto3.client('secretsmanager').get_secret_value(SecretId=os.environ['CONFIG_SECRET_ARN'])['SecretString'])
    callback_url = os.getenv('COBO_WOOCOMMERCE_CALLBACK_URL', '')
    if os.getenv('MERCHANT_CALLBACK_PARAMETER'):
        callback_url = boto3.client('ssm').get_parameter(Name=os.environ['MERCHANT_CALLBACK_PARAMETER'])['Parameter']['Value']
        manager = boto3.client('secretsmanager')
        secret['requestSecret'] = manager.get_secret_value(SecretId=os.environ['REQUEST_KEY_ARN'])['SecretString']
        secret['callbackSecret'] = manager.get_secret_value(SecretId=os.environ['CALLBACK_KEY_ARN'])['SecretString']
    config = dict(bridge_secret=secret.get('requestSecret', ''), callback_secret=secret.get('callbackSecret', ''),
        public_url=os.getenv('PUBLIC_URL', '').rstrip('/'), return_url=os.getenv('RETURN_URL', ''),
        callback_url=callback_url, allow_demo=os.getenv('ALLOW_DEMO_SALES') == 'true',
        allow_variations=os.getenv('ALLOW_OWN_STOCK_VARIATIONS') == 'true')
    for field in ('public_url', 'return_url', 'callback_url'):
        if config[field]:
            p = urlsplit(config[field])
            if p.scheme != 'https' or not p.hostname or p.username or p.password or p.query or p.fragment or p.port not in (None, 443):
                raise Fault('invalid_configured_url', 503)
    store = DynamoStore(boto3.resource('dynamodb').Table(os.environ['TABLE_NAME']))
    sqs = boto3.client('sqs')

    def enqueue(key):
        sqs.send_message(QueueUrl=os.environ['QUEUE_URL'], MessageBody=encoded({'key': key}).decode())

    policy = DestinationPolicy([s.strip() for s in os.getenv('ALLOWED_STORE_URLS', '').split(',') if s.strip()],
                               allow_public_stores=os.getenv('ALLOW_PUBLIC_STORES') == 'true')
    provider = WooCommerce(HttpTransport(policy), policy)
    cipher = KmsCipher(boto3.client('kms'), os.environ['TOKEN_KEY_ID'])
    return Application(Service(store, provider, cipher, config, enqueue))


_application = None


def handler(event, context):
    global _application
    try:
        if _application is None:
            _application = from_environment()
        return _application.handle(event)
    except Exception:
        if event.get('requestContext'):
            return response(503, {'errorCode': 'connector_unconfigured'})
        raise RuntimeError('connector_initialization_failed') from None
