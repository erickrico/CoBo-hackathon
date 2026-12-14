import base64
import binascii
import json
import re
import logging
from decimal import Decimal

import auth
import account_cleanup
import catalog
import devices
import demo_payments
import merchants
import photos
import reporting
import routes
from common import ApiError, invalid, not_found

logger = logging.getLogger(__name__)
MERCHANT_HANDLERS = dict(zip(routes.MERCHANT, (merchants.merchant_me, merchants.upsert, merchants.settings, devices.register), strict=True))


def json_default(value):
    if isinstance(value, Decimal) and value == value.to_integral_value():
        return int(value)
    raise TypeError("Unexpected value in response")


def response(status, data):
    return {"statusCode": status, "headers": {"content-type": "application/json; charset=utf-8",
                                               "cache-control": "no-store"},
            "body": json.dumps(data, default=json_default, separators=(",", ":"), ensure_ascii=False)}


def handler(event, context):
    try:
        route = event.get("routeKey") or f"{event.get('httpMethod', '')} {event.get('resource', '')}"
        match = re.fullmatch(r"POST /functions/([a-z-]+)/invoke", route)
        if not match:
            raise not_found()
        operation = match[1]
        if operation not in routes.MERCHANT + routes.CATALOG + routes.PHOTOS + routes.PAYMENTS:
            raise not_found()
        account = auth.authenticate(event.get("headers") or {})
        body = event.get("body") or ""
        try:
            if event.get("isBase64Encoded"):
                body = base64.b64decode(body, validate=True)
            envelope = json.loads(body)
        except (ValueError, binascii.Error, TypeError) as exc:
            raise invalid("payload", "must be a JSON object") from exc
        if not isinstance(envelope, dict) or not isinstance(envelope.get("payload"), dict):
            raise invalid("payload", "must be a JSON object")
        data = envelope["payload"]
        if operation in MERCHANT_HANDLERS:
            result = MERCHANT_HANDLERS[operation](account, data)
        elif operation == "account-delete":
            result = account_cleanup.delete(account, data, context)
        elif operation == "sales-report":
            result = reporting.report(account, data)
        elif operation in routes.PAYMENTS:
            result = demo_payments.invoke(operation, account, data)
        elif operation in routes.PHOTOS:
            request = event["requestContext"]
            origin = "https://" + request["domainName"] + "/" + request["stage"]
            result = photos.invoke(operation, account, data, origin)
        else:
            result = catalog.invoke(operation, account, data)
        return response(200, result)
    except ApiError as error:
        return response(error.status, error.body)
    except Exception as error:
        # Error class only. Provider exceptions and request bodies can carry credentials.
        logger.error("RPC failed: %s", type(error).__name__)
        return response(500, {"error": {"code": "INTERNAL", "message": "No se pudo completar la operación.",
                                        "retryable": False, "details": None}})
