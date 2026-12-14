"""Authenticated transport to the merchant's CDK-provisioned store connector."""
from decimal import Decimal
import hashlib
import hmac
from http.client import HTTPException, HTTPSConnection
import json
import os
import re
import time
from urllib.parse import urlsplit

import boto3

from common import ApiError, uid


def provider():
    return os.environ["STORE_PROVIDER"]


def active():
    return os.environ.get("CONNECTOR_ENABLED") == "true"


def unavailable(code=None):
    return ApiError(409, code or os.getenv("STORE_PROVIDER", "COMMERCE").upper() + "_UNAVAILABLE", "Revisa la conexión de tu tienda.", retryable=True)


def secret(direction):
    return boto3.client("secretsmanager").get_secret_value(SecretId=os.environ[direction + "_KEY_ARN"])["SecretString"].encode()


def signature(key, timestamp, ident, path, body):
    prefix = f"{timestamp}\n{ident}\nPOST\n{path}\n".encode()
    return hmac.new(key, prefix + body, hashlib.sha256).hexdigest()


def https_url(value):
    try:
        parsed = urlsplit(value)
        if (parsed.scheme == "https" and parsed.hostname and not parsed.username and not parsed.password
                and not parsed.fragment and not re.search(r"[\x00-\x20\\]", value)):
            return parsed
    except (TypeError, ValueError):
        pass
    raise unavailable()


def integer_json(value):
    if isinstance(value, Decimal) and value == value.to_integral_value():
        return int(value)
    raise ValueError("invalid connector number")


def request(path, data, target=None):
    if target and target not in ("shopify", "woocommerce"):
        raise ValueError("unknown connector")
    if not (os.getenv(target.upper() + "_ENABLED") == "true" if target else active()):
        raise unavailable((target or provider()).upper() + "_UNCONFIGURED")
    origin = https_url(os.environ[target.upper() + "_ORIGIN" if target else "CONNECTOR_ORIGIN"])
    if origin.path not in ("", "/") or origin.query:
        raise unavailable()
    body = json.dumps(data, separators=(",", ":"), ensure_ascii=False, default=integer_json).encode()
    timestamp, ident = str(int(time.time())), uid()
    headers = {"content-type": "application/json", "x-cobo-timestamp": timestamp, "x-cobo-request-id": ident,
               "x-cobo-signature": signature(secret(target.upper() + "_REQUEST" if target else "REQUEST"), timestamp, ident, path, body)}
    connection = HTTPSConnection(origin.hostname, timeout=10)
    try:
        connection.request("POST", path, body=body, headers=headers)
        remote = connection.getresponse()
        raw = remote.read(5_000_001)
        if len(raw) > 5_000_000:
            raise unavailable()
        reply = json.loads(raw)
        if not isinstance(reply, dict):
            raise unavailable()
        if remote.status != 200:
            allowed = {"store_not_allowlisted": "store_not_allowed", "unsafe_destination": "invalid_store_url",
                       "unsupported_currency": "currency_not_mxn", "provider_request_rejected": "rest_blocked",
                       "provider_redirect_refused": "rest_blocked", "stock_changed": "stock_changed", "price_changed": "price_changed",
                       "product_ineligible": "product_ineligible", "paid_stock_conflict": "paid_stock_conflict"}
            raise unavailable(allowed.get(reply.get("errorCode")))
        return reply
    except (OSError, HTTPException, ValueError) as error:
        raise unavailable() from error
    finally:
        connection.close()
