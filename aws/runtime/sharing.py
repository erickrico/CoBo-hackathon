"""Private issuance and read-only public resolution of an existing live CoDi charge."""
import base64
import hashlib
import hmac
import json
import os
import re
import time

from boto3.dynamodb.types import TypeDeserializer
from botocore.exceptions import ClientError

import auth
from api import response
from common import ApiError, not_found, now, uuid_value
from pey_webhook import get_record, provider_key, secret
from store import av, check, client, key, put_new, read, table, transact

ORIGIN = "https://www.cobo.run"
PRIVATE_HEADERS = {"cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow, noarchive"}


def unavailable():
    return ApiError(503, "SHARING_NOT_CONFIGURED", "Compartir enlaces no está disponible.")


def not_payable():
    return ApiError(409, "SHARE_NOT_PAYABLE", "Este cobro ya no se puede compartir.")


def rate_budget():
    minute = int(time.time() // 60)
    for start_window in (False, True, False):
        try:
            params = {"Key": provider_key("BUDGET", "share"), "ExpressionAttributeNames": {"#w": "minute", "#u": "used"}}
            if start_window:
                params.update(UpdateExpression="SET #w=:m,#u=:one", ConditionExpression="attribute_not_exists(#w) OR #w<:m",
                              ExpressionAttributeValues={":m": minute, ":one": 1})
            else:
                params.update(UpdateExpression="ADD #u :one", ConditionExpression="#w>=:m AND #u<:max",
                              ExpressionAttributeValues={":m": minute, ":one": 1, ":max": 600})
            table().update_item(**params)
            return
        except ClientError as exc:
            if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    raise ApiError(429, "RATE_LIMITED", "Intenta de nuevo en un minuto.", retryable=True)


def snapshot(keys):
    gets = [{"Get": {"TableName": table().name, "Key": av(k)}} for k in keys]
    result = client().transact_get_items(TransactItems=gets)
    decoder = TypeDeserializer()
    return [{name: decoder.deserialize(v) for name, v in row.get("Item", {}).items()} for row in result["Responses"]]


def payment(token_hash):
    share_key = provider_key("SHARE", token_hash)
    ref = get_record(share_key)
    if not ref or ref.get("revokedAt"):
        raise not_found()
    user = ref["user"]
    index = read(user, "SALE_ID#" + ref["saleId"])
    row = read(user, index["target"]) if index and index["target"].startswith("SALE#live#") else None
    if not row or not row.get("bankId"):
        raise not_found()
    # One serializable view prevents combining a previously payable QR with a cancelled sale.
    binding, sale_row, bank, profile = snapshot([share_key, key(user, index["target"]), key(user, "BANK#live#" + row["bankId"]), key(user, "PROFILE")])
    sale = sale_row.get("sale") or {}
    charge = sale.get("charge") or {}
    qr = charge.get("qrString")
    if (not binding or binding.get("revokedAt") or binding["user"] != user or sale.get("id") != binding["saleId"]
            or sale.get("demo") is not False or bank.get("demo") is not False or bank.get("id") != sale_row.get("bankId")
            or not profile or binding["merchantId"] != profile["id"] or binding["merchantId"] != sale_row.get("merchantId")
            or bank["merchantId"] != binding["merchantId"] or binding["recipient"] != bank.get("recipient")
            or binding["recipient"] != sale_row.get("recipient") or binding["chargeId"] != sale_row.get("chargeId")
            or not qr or hashlib.sha256(qr.encode()).hexdigest() != binding["qrHash"] or binding["totalCents"] != sale["totalCents"]
            or charge.get("expiresAt") != binding["expiresAt"] or sale.get("cancelledAt") or sale["status"] == "cancelled"):
        raise not_found()
    status = "unavailable"
    if not sale_row.get("recipientDisputed"):
        if sale["status"] == "paid" and sale.get("paidAt") and sale_row.get("winningTransaction"):
            status = "paid"
        elif charge["expiresAt"] <= now() or "expired" in (sale["status"], charge["status"]):
            status = "expired"
        elif sale["status"] == "awaiting_payment" and charge["status"] == "active" and bank["status"] == "ACTIVE":
            status = "pending"
    return {"merchantDisplayName": profile["businessName"], "totalCents": binding["totalCents"], "currency": "MXN",
            "expiresAt": binding["expiresAt"], "status": status, "qrString": qr if status == "pending" else None}


def issue(account, data):
    user = account["id"]
    ident = uuid_value(data.get("saleId"), "saleId")
    ref = read(user, "SALE_ID#" + ident)
    if not ref:
        raise not_found()
    row = read(user, ref["target"])
    if os.getenv("SHARE_DEMO_ONLY") == "true" or not row or not ref["target"].startswith("SALE#live#") or row["sale"].get("demo") is not False:
        raise not_payable()
    charge = row["sale"].get("charge") or {}
    if (row["sale"]["status"] != "awaiting_payment" or row.get("recipientDisputed") or charge.get("status") != "active"
            or not charge.get("qrString") or not charge.get("expiresAt") or charge["expiresAt"] <= now() or not row.get("chargeId")):
        raise not_payable()
    signing_key = secret("SHARE_SECRET_ARN")["sharingKey"]
    if not isinstance(signing_key, str) or not re.fullmatch("[a-f0-9]{64}", signing_key):
        raise unavailable()
    material = ("cobo-payment-share-v1\n" + ident + "\n" + row["chargeId"]).encode()
    token = base64.urlsafe_b64encode(hmac.digest(bytes.fromhex(signing_key), material, "sha256")).decode().rstrip("=")
    digest = hashlib.sha256(token.encode()).hexdigest()
    marker = "SHARE#" + ident
    if not read(user, marker):
        binding = {**provider_key("SHARE", digest), "user": user, "saleId": ident, "chargeId": row["chargeId"],
                   "merchantId": row["merchantId"], "totalCents": row["sale"]["totalCents"], "recipient": row["recipient"],
                   "qrHash": hashlib.sha256(charge["qrString"].encode()).hexdigest(), "expiresAt": charge["expiresAt"], "revokedAt": None}
        transact([check(user, ref["target"], "version=:v", {":v": row["version"]}),
                  put_new({**key(user, marker), "tokenHash": digest}), put_new(binding)])
    prior = read(user, marker)
    if not prior or prior["tokenHash"] != digest:
        raise unavailable()
    dto = payment(digest)
    if dto["status"] != "pending":
        raise not_payable()
    return {"share": {"url": ORIGIN + "/p/" + token, "expiresAt": dto["expiresAt"], "status": "pending"}}


def serve(event, issuing):
    try:
        if event.get("httpMethod") != "POST":
            raise ApiError(405, "METHOD_NOT_ALLOWED", "Método no permitido.")
        account = auth.authenticate(event.get("headers") or {}) if issuing else None
        if os.environ.get("SHARING_ENABLED") != "true":
            raise unavailable()
        if not issuing:
            rate_budget()
        encoded = event.get("body") or ""
        if not isinstance(encoded, str) or len(encoded) > 1400:
            raise not_found()
        try:
            body = base64.b64decode(encoded, validate=True) if event.get("isBase64Encoded") else encoded.encode()
            if len(body) > 1024:
                raise not_found()
            data = json.loads(body)
        except (ValueError, RecursionError) as error:
            raise not_found() from error
        if not isinstance(data, dict):
            raise not_found()
        if issuing:
            if not isinstance(data.get("payload"), dict):
                raise not_found()
            result = issue(account, data["payload"])
        else:
            token = data.get("token")
            if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", token):
                raise not_found()
            result = {"payment": payment(hashlib.sha256(token.encode()).hexdigest())}
        reply = response(200, result)
    except ApiError as error:
        reply = response(error.status, error.body)
    except Exception:
        error = ApiError(503, "UNAVAILABLE", "Vuelve a intentar.", retryable=True)
        reply = response(error.status, error.body)
    reply["headers"].update(PRIVATE_HEADERS)
    if reply["statusCode"] == 429:
        reply["headers"]["retry-after"] = "60"
    return reply


def resolve_handler(event, context):
    return serve(event, False)


def issue_handler(event, context):
    return serve(event, True)
