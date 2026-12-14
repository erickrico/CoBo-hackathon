"""Scheduled delivery with per-event leases and terminal per-device receipts."""
import hashlib
import json
import os
import re
import time
from datetime import datetime
from functools import lru_cache

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
import httpx
import jwt

from common import now, uid
from devices import environments
from store import av, key, put_new, read, rows, table, transact

ORIGINS = {"sandbox": "https://api.sandbox.push.apple.com", "production": "https://api.push.apple.com"}
CONFIG_ERRORS = {"ExpiredProviderToken", "InvalidProviderToken", "MissingProviderToken", "BadCertificate",
                 "BadCertificateEnvironment", "Forbidden", "BadTopic", "MissingTopic", "TopicDisallowed", "TooManyProviderTokenUpdates"}
TERMINAL = {"sent", "invalid_token", "failed"}


@lru_cache
def http():
    return httpx.Client(http2=True, http1=False, follow_redirects=False, timeout=4, trust_env=False)


_token = None


def credentials():
    global _token
    timestamp = int(time.time())
    if _token and 0 <= timestamp - _token[0] < 2400:
        return _token[1:]
    config = json.loads(boto3.client("secretsmanager").get_secret_value(SecretId=os.environ["APNS_SECRET_ARN"])["SecretString"])
    if not (re.fullmatch("[A-Z0-9]{10}", config["teamId"]) and re.fullmatch("[A-Z0-9]{10}", config["keyId"])
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,154}", config["topic"])):
        raise ValueError("invalid APNs configuration")
    token = jwt.encode({"iss": config["teamId"], "iat": timestamp}, config["privateKey"].replace("\\n", "\n"),
                       algorithm="ES256", headers={"kid": config["keyId"]})
    _token = (timestamp, config["topic"], token)
    return _token[1:]


def send(dev, record, payload, expires):
    global _token
    topic, token = credentials()
    headers = {"authorization": "bearer " + token, "apns-topic": topic, "apns-push-type": "alert", "apns-priority": "10",
               "apns-id": record["id"], "apns-expiration": str(expires), "apns-collapse-id": hashlib.sha256(record["sk"].encode()).hexdigest()[:32]}
    url = ORIGINS[dev["environment"]] + "/3/device/" + dev["apnsToken"]
    try:
        reply = http().post(url, headers=headers, json=payload)
    except httpx.HTTPError:
        return "retry"
    if reply.status_code == 200:
        return "sent"
    try:
        reason = reply.json().get("reason")
    except (ValueError, AttributeError):
        reason = None
    if reply.status_code == 410 or reason in {"BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"}:
        return "invalid_token"
    if reason in CONFIG_ERRORS or reply.status_code == 403:
        if reason in {"ExpiredProviderToken", "InvalidProviderToken"}:
            _token = None
        return "configuration"
    return "retry" if reply.status_code == 429 or reply.status_code >= 500 else "failed"


def notification(user, record):
    kind = record["kind"]
    ident = record.get("saleId")
    route = "sale" if ident else "account"
    if ident:
        ref = read(user, "SALE_ID#" + ident)
        row = read(user, ref["target"]) if ref else None
        if not row or row["sale"]["id"] != ident or row["sale"]["demo"] != record["demo"]:
            return None
        sale = row["sale"]
        label = "Venta #" + str(sale["number"])
        if kind == "payment_received" and sale["status"] == "paid":
            title = "Pago de prueba recibido" if sale["demo"] else "Pago recibido"
            body = f'{label} · ${sale["totalCents"]/100:,.2f}' + (" · cobro cancelado" if sale.get("cancelledAt") else "")
        elif kind == "duplicate_payment":
            title, body = "Pago adicional recibido", label + " recibió otro pago"
        elif kind == "payment_needs_review":
            title, body = "Revisa un cobro", label + " necesita revisión"
        else:
            return None
    elif kind == "activation_active":
        title, body = "Cuenta activada", "Ya puedes cobrar con CoBo"
    elif kind == "activation_error":
        title, body = "Revisa tu cuenta", "No pudimos activar tu cuenta bancaria"
    elif kind == "payment_needs_review":
        title, body, route = "Revisa un cobro", "Recibimos un pago que necesita revisión", "ventas"
    else:
        return None
    return {"aps": {"alert": {"title": title, "body": body}, "sound": "default", "thread-id": "cobo-sales"},
            "cobo": {"v": 1, "kind": kind, "route": route, **({"saleId": ident} if ident else {})}}


def process(user, sk, context):
    from demo_payments import future
    record = read(user, sk)
    if not record or not record.get("dueAt") or record["dueAt"] > now():
        return
    lease = uid()
    try:
        table().update_item(Key=key(user, sk), UpdateExpression="SET leaseId=:l, dueAt=:until",
            ConditionExpression="dueAt=:old", ExpressionAttributeValues={":old": record["dueAt"], ":l": lease, ":until": future(65)})
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return
        raise
    expires = int(datetime.fromisoformat(record["createdAt"]).timestamp()) + 21600
    payload = notification(user, record) if expires > time.time() else None
    outcome = "skipped"
    retries = False
    config_problem = False
    if payload:
        devices = sorted((d for d in rows(user, "DEVICE#") if d["enabled"] and d["environment"] in environments()),
                         key=lambda d: d["updatedAt"], reverse=True)[:10]
        for dev in devices:
            receipt = "DELIVERY#" + record["id"] + "#" + dev["id"]
            prior = read(user, receipt)
            if prior:
                result = prior["state"]
            else:
                if context.get_remaining_time_in_millis() < 7000:
                    retries = True
                    break
                current_device = read(user, dev["sk"])
                if not current_device or current_device["revision"] != dev["revision"] or not current_device["enabled"]:
                    continue
                result = send(dev, record, payload, expires)
                if result in TERMINAL:
                    ops = [put_new({**key(user, receipt), "state": result, "at": now(), "environment": dev["environment"]})]
                    if result == "invalid_token":
                        ops.append({"Update": {"TableName": table().name, "Key": av(key(user, dev["sk"])),
                                    "UpdateExpression": "SET enabled=:off, invalidatedAt=:at", "ConditionExpression": "revision=:v",
                                    "ExpressionAttributeValues": av({":off": False, ":at": now(), ":v": dev["revision"]})}})
                    if not transact(ops):
                        retries = True
            if result == "configuration":
                config_problem = retries = True
                break
            if result == "retry":
                retries = True
            if result == "sent" or result == "failed" and outcome != "sent":
                outcome = result
    record["attempts"] = int(record.get("attempts", 0)) + (0 if config_problem else 1)
    if retries and (config_problem or record["attempts"] < 8):
        record.update(state="pending", dueAt=future(900 if config_problem else min(3600, 15 * 2 ** record["attempts"])))
    else:
        record.update(state="failed" if retries else outcome)
        record.pop("dueAt", None)
        record.pop("dueGroup", None)
    table().put_item(Item=record, ConditionExpression="leaseId=:l", ExpressionAttributeValues={":l": lease})


def handler(event, context):
    if not environments():
        return {"processed": 0}
    # Check configuration before claiming work so missing credentials consume no attempts.
    credentials()
    due = table().query(IndexName="DuePayments", KeyConditionExpression=Key("dueGroup").eq("push") & Key("dueAt").lte(now()), Limit=50)
    processed = 0
    for candidate in due["Items"]:
        if context.get_remaining_time_in_millis() < 8000:
            break
        process(candidate["pk"].removeprefix("USER#"), candidate["sk"], context)
        processed += 1
    return {"processed": processed}
