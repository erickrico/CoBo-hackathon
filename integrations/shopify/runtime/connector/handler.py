"""API Gateway v2 + SQS + EventBridge adapters; credentials never appear in responses/logs."""
import base64
import hashlib
import json
import os
from urllib.parse import urlsplit

from .common import Fault, digest, encoded, identifier, shop_domain
from .security import KmsCipher, verify_bridge, verify_webhook
from .service import Service
from .shopify import HttpTransport, Shopify
from .store import DynamoStore, lease, save

ROUTES = {'/v1/oauth/start', '/v1/status', '/v1/import', '/v1/disconnect', '/v1/sales', '/v1/sales/retry'}


def response(status, body, headers=None):
    return {'statusCode': status, 'headers': {'Content-Type': 'application/json', 'Cache-Control': 'no-store', **(headers or {})},
            'body': encoded(body).decode()}


class Application:
    def __init__(self, service):
        self.service = service

    def http(self, event):
        service = self.service
        try:
            path = event.get('rawPath', '')
            method = event['requestContext']['http']['method']
            headers = event.get('headers', {})
            body = base64.b64decode(event.get('body', ''), validate=True) if event.get('isBase64Encoded') else event.get('body', '').encode()
            if len(body) > 320_000:
                raise Fault('body_too_large', 413)
            if method == 'GET' and path == '/health':
                return response(200, {'service': 'cobo-shopify', 'configured': service.configured(),
                                      'state': 'configured' if service.configured() else 'unconfigured'})
            if method == 'GET' and path == '/oauth/callback':
                if not service.configured():
                    raise Fault('connector_unconfigured', 503)
                target = service.oauth_callback(event.get('rawQueryString', ''))
                return response(302, {}, {'Location': target})
            if method == 'POST' and path == '/webhooks/shopify':
                return self.webhook(headers, body)
            if method != 'POST' or path not in ROUTES:
                raise Fault('not_found', 404)
            if not service.configured():
                raise Fault('connector_unconfigured', 503)
            rid = verify_bridge(service.config['bridge_secret'], headers, method, path, body, service.now())
            payload = json.loads(body)
            merchant = identifier(payload['merchantId'])
            fingerprint = hashlib.sha256(method.encode() + b'\n' + path.encode() + b'\n' + body).hexdigest()
            request_key = 'request#' + rid
            with lease(service.store, request_key, service.now):
                record = service.store.get(request_key)
                if record and (record['digest'] != fingerprint or record['merchantId'] != merchant):
                    raise Fault('request_replay_conflict')
                if record and 'result' in record:
                    return response(200, record['result'])
                if not record:
                    record = service.store.put(request_key, {'digest': fingerprint, 'merchantId': merchant})
                if path == '/v1/oauth/start':
                    result = service.connect(payload)
                elif path == '/v1/status':
                    result = service.public_connection(merchant)
                elif path == '/v1/disconnect':
                    result = service.disconnect(merchant)
                elif path == '/v1/import':
                    result = service.start_import(merchant)
                else:
                    result = service.submit(payload, retry=path.endswith('/retry'))
                save(service.store, request_key, {**record, 'result': result})
                return response(200, result)
        except Fault as exc:
            return response(exc.status, {'errorCode': exc.code})
        except (KeyError, ValueError, TypeError, UnicodeError):
            return response(400, {'errorCode': 'invalid_request'})
        except Exception:
            # API errors never echo credentials, upstream bodies, or signed request data.
            return response(503, {'errorCode': 'connector_unavailable'})

    def webhook(self, headers, body):
        service = self.service
        headers = verify_webhook(service.config['client_secret'], headers, body)
        shop = shop_domain(headers.get('x-shopify-shop-domain'))
        wid = identifier(headers.get('x-shopify-webhook-id'))
        owner = service.store.get('shop#' + shop)
        if not owner:
            return response(200, {'accepted': True})
        key = 'webhook#' + wid
        fingerprint = digest({'shop': shop, 'body': hashlib.sha256(body).hexdigest()})
        with lease(service.store, key, service.now):
            record = service.store.get(key)
            if record and record['digest'] != fingerprint:
                raise Fault('webhook_replay_conflict')
            if not record:
                # Payload is deliberately not stored: events are refresh hints, not stock or payment commands.
                service.store.put(key, {'merchantId': owner['merchantId'], 'shopDomain': shop,
                    'digest': fingerprint, 'state': 'pending', 'nextAttemptAt': 0})
        service.enqueue(key)
        return response(200, {'accepted': True})

    def work(self, key):
        service = self.service
        row = service.store.get(key)
        if not row or row.get('nextAttemptAt', 0) > service.now():
            return
        if key.startswith('sale#'):
            service.process_sale(key)
        elif key.startswith('import#'):
            service.import_page(key)
        elif key.startswith('callback#'):
            service.deliver_callback(key)
        elif key.startswith('webhook#'):
            with lease(service.store, key, service.now):
                row = service.store.get(key)
                if row['state'] != 'delivered':
                    service.start_import(row['merchantId'])
                    save(service.store, key, {**row, 'state': 'delivered'})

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
    secrets_client = boto3.client('secretsmanager')
    secret_id = os.getenv('CONFIG_SECRET_ARN', '')
    secret = json.loads(secrets_client.get_secret_value(SecretId=secret_id)['SecretString']) if secret_id else {}
    callback_url = os.getenv('COBO_SHOPIFY_CALLBACK_URL', '')
    if os.getenv('MERCHANT_CALLBACK_PARAMETER'):
        callback_url = boto3.client('ssm').get_parameter(Name=os.environ['MERCHANT_CALLBACK_PARAMETER'])['Parameter']['Value']
        manager = boto3.client('secretsmanager')
        secret['requestSecret'] = manager.get_secret_value(SecretId=os.environ['REQUEST_KEY_ARN'])['SecretString']
        secret['callbackSecret'] = manager.get_secret_value(SecretId=os.environ['CALLBACK_KEY_ARN'])['SecretString']
    config = dict(client_id=os.getenv('SHOPIFY_CLIENT_ID', ''), client_secret=secret.get('shopifyClientSecret', ''),
        bridge_secret=secret.get('requestSecret', ''), callback_secret=secret.get('callbackSecret', ''),
        public_url=os.getenv('PUBLIC_URL', '').rstrip('/'), return_url=os.getenv('RETURN_URL', ''),
        callback_url=callback_url, allow_demo=os.getenv('ALLOW_DEMO_SALES') == 'true')
    for field in ('public_url', 'return_url', 'callback_url'):
        if config[field]:
            parsed = urlsplit(config[field])
            if parsed.scheme != 'https' or not parsed.netloc or parsed.username or parsed.fragment:
                raise Fault('invalid_configured_url', 503)
    store = DynamoStore(boto3.resource('dynamodb').Table(os.environ['TABLE_NAME']))
    sqs = boto3.client('sqs')

    def enqueue(key):
        sqs.send_message(QueueUrl=os.environ['QUEUE_URL'], MessageBody=encoded({'key': key}).decode())

    provider = Shopify(HttpTransport(), config['client_id'], config['client_secret'])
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
