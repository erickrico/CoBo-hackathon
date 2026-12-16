"""Persist signed Pey evidence and confirm it against the bound merchant charge."""
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
import unicodedata
from datetime import datetime, timezone
from decimal import Decimal

import boto3
from botocore.exceptions import ClientError

import catalog_store
import commerce_sales
import devices
from uuid import NAMESPACE_URL, uuid5
import pey
from common import now, uid
from store import av, key, put_new, read, table, transact

logger = logging.getLogger(__name__)
LIMIT = 256 * 1024


def secret(arn):
    document = boto3.client("secretsmanager").get_secret_value(SecretId=os.environ[arn])["SecretString"]
    return json.loads(document)


def signing_keys():
    values = secret("PEY_SIGNING_SECRET_ARN")["signingKeys"]
    if not isinstance(values, list) or not 1 <= len(values) <= 2:
        raise RuntimeError("invalid signing key configuration")
    keys = [base64.b64decode(v.removeprefix("whsec_"), validate=True) for v in values]
    if not all(keys):
        raise RuntimeError("missing signing key")
    return keys


def headers_for(event):
    # API Gateway emits both views. Reject ambiguous signing headers.
    result = {}
    for name, value in (event.get("multiValueHeaders") or event.get("headers") or {}).items():
        name = name.lower()
        if name in ("webhook-id", "webhook-timestamp", "webhook-signature"):
            if name in result or isinstance(value, list) and len(value) != 1:
                return {}
            result[name] = value[0] if isinstance(value, list) else value
    return result


def verified_id(headers, body, keys, clock):
    ident = headers.get("webhook-id", "")
    ts = headers.get("webhook-timestamp", "")
    signature = headers.get("webhook-signature", "")
    if (not isinstance(ident, str) or not re.fullmatch(r"[!-~]{1,200}", ident)
            or not isinstance(ts, str) or not re.fullmatch("[0-9]{1,12}", ts)
            or abs(clock - int(ts)) > 300 or not isinstance(signature, str) or len(signature) > 4096):
        return None
    message = ident.encode() + b"." + ts.encode() + b"." + body
    candidates = [entry[3:].encode("ascii") for entry in signature.split()
                  if entry.startswith("v1,") and entry.isascii()]
    for signing_key in keys:
        expected = base64.b64encode(hmac.digest(signing_key, message, "sha256"))
        if any(hmac.compare_digest(expected, candidate) for candidate in candidates):
            return ident
    return None


def normalized_name(value):
    text = " ".join(unicodedata.normalize("NFKC", value or "").upper().split())
    return hashlib.sha256(text.encode()).hexdigest()


def normalized(raw):
    data = json.loads(raw.decode("utf-8"), parse_float=Decimal)
    if not isinstance(data, dict):
        raise ValueError("invalid event")
    kind = data.get("type")
    if kind == "codi.qr.payment_received":
        bank = data.get("bankAccountId")
        return {"kind": "payment", "qr": pey.identifier(data.get("codiQrId")),
                "transactionId": pey.identifier(data.get("transactionId")), "recipient": pey.identifier(bank) if bank is not None else None,
                "amountCents": pey.cents(data.get("amount"))}
    if kind == "bank.account.updated":
        if data.get("codiStatus") != "ACTIVE":
            raise ValueError("unexpected activation")
        clabe = data.get("clabe")
        return {"kind": "activation", "recipient": pey.identifier(data.get("bankAccountId")),
                "clabeDigest": hashlib.sha256(clabe.encode()).hexdigest() if isinstance(clabe, str) and re.fullmatch("[0-9]{18}", clabe) else None,
                "entity": data.get("entity") if data.get("entity") in ("PERSON", "BUSINESS") else None,
                "nameDigest": normalized_name(data.get("name")) if isinstance(data.get("name"), str) else None,
                "apiOwned": data.get("ownerType") == "API_KEY"}
    return {"kind": "ignored"}


def provider_key(kind, ident):
    return {"pk": "PEY#" + os.environ["PEY_ENVIRONMENT"] + "#" + kind + "#" + ident, "sk": "RECORD"}


def get_record(record_key):
    return table().get_item(Key=record_key, ConsistentRead=True).get("Item")


def record_event(ident, raw, event):
    record_key = provider_key("EVENT", ident)
    record = {**record_key, "digest": hashlib.sha256(raw).hexdigest(), "event": event,
              "state": "ignored" if event["kind"] == "ignored" else "pending", "receivedAt": now()}
    try:
        table().put_item(Item=record, ConditionExpression="attribute_not_exists(pk)")
        return record, False
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        prior = get_record(record_key)
        if prior and prior.get("legacyIdentity") and prior["state"] in ("processed", "ignored"):
            if all(event.get(k) == v for k, v in prior["legacyIdentity"].items()):
                return prior, True
            raise ValueError("conflicting historical delivery")
        if prior is None or prior["digest"] != record["digest"]:
            raise ValueError("conflicting delivery")
        return prior, True


def finish(record, state):
    return {"Update": {"TableName": table().name, "Key": av({k: record[k] for k in ("pk", "sk")}),
                       "UpdateExpression": "SET #s=:s, processedAt=:at", "ConditionExpression": "#s=:pending",
                       "ExpressionAttributeNames": {"#s": "state"},
                       "ExpressionAttributeValues": av({":s": state, ":pending": "pending", ":at": now()})}}


def settle(record, binding, verdict, proof):
    event = record["event"]
    user = binding["user"]
    row = read(user, binding["target"])
    if not row or not binding["target"].startswith("SALE#live#"):
        return False
    sale = row["sale"]
    if (sale.get("demo") is not False or row.get("qr") != binding["qr"] or row.get("recipient") != binding["recipient"]
            or sale["id"] != binding["saleId"] or sale["totalCents"] != binding["totalCents"]
            or sale["status"] not in ("awaiting_payment", "paid", "expired", "cancelled")):
        return False
    binding_check = {"ConditionCheck": {"TableName": table().name, "Key": av(provider_key("QR", event["qr"])),
                        "ConditionExpression": "#v=:v", "ExpressionAttributeNames": {"#v": "version"},
                        "ExpressionAttributeValues": av({":v": binding["version"]})}}
    tx_key = provider_key("TRANSACTION", event["transactionId"])
    previous = None
    if verdict != "recipient_mismatch":
        previous = get_record(tx_key)
        if previous:
            if previous["saleId"] != sale["id"] or previous["user"] != user or previous["qr"] != row["qr"]:
                return False
            if previous["disposition"] in ("applied", "amount_mismatch", "duplicate_payment"):
                return transact([binding_check, finish(record, "processed")])
            if previous["disposition"] != "pending":
                return False
    late = sale["status"] in ("expired", "cancelled")
    old_version = row["version"]
    timestamp = now()
    paid = False
    if verdict == "recipient_mismatch":
        row["recipientDisputed"] = True
        issue = "recipient_mismatch"
    elif row.get("recipientDisputed"):
        return False
    elif verdict == "amount_mismatch":
        issue = "amount_mismatch"
    elif sale["status"] == "paid":
        issue = "duplicate_payment"
    else:
        paid = True
        issue = "paid_after_cancel" if sale.get("cancelledAt") else None
        sale.update(status="paid", paidAt=datetime.fromtimestamp(proof["paidAtEpoch"], timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
        sale["charge"]["status"] = "paid"
        row["winningTransaction"] = event["transactionId"]
    if issue and issue not in sale["paymentIssues"]:
        sale["paymentIssues"].append(issue)
    apply_stock = paid and sale["items"] and not row.get("stockAppliedAt")
    if apply_stock:
        row["stockAppliedAt"] = timestamp
    row["version"] = uid()
    sale["updatedAt"] = timestamp
    operations = [binding_check, finish(record, "processed")]
    if proof:
        payment_record = {**(previous or {}), **tx_key, **proof, "saleId": sale["id"], "user": user, "qr": row["qr"],
                          "disposition": "applied" if paid else issue}
        payment_record.setdefault("sourceId", str(uuid5(NAMESPACE_URL, tx_key["pk"])))
        if paid:
            operations.extend(commerce_sales.settlement_intent(user, sale, payment_record["sourceId"], late))
        write = put_new(payment_record)
        if previous:
            write["Put"].update(ConditionExpression="disposition=:pending", ExpressionAttributeValues=av({":pending": "pending"}))
        operations.append(write)
    operations.append({"Put": {"TableName": table().name, "Item": av(row),
                               "ConditionExpression": "version=:v", "ExpressionAttributeValues": av({":v": old_version})}})
    kind = "payment_received" if paid else "duplicate_payment" if issue == "duplicate_payment" else "payment_needs_review"
    outbox = key(user, "OUTBOX#" + kind + "#" + (sale["id"] if issue == "recipient_mismatch" else event["transactionId"]))
    if issue != "recipient_mismatch" or not get_record(outbox):
        operations.append(put_new(devices.outbox(user, outbox["sk"].removeprefix("OUTBOX#"), kind, False, sale["id"], timestamp)))
    if apply_stock:
        head, catalog = catalog_store.load(user)
        for line in sale["items"]:
            product = catalog["products"].get(line["productId"])
            if line.get("external"):
                continue
            if not product or product.get("external"):
                return False
            if product["trackStock"]:
                product["stockQuantity"] -= int(line["quantity"])
                product["updatedAt"] = timestamp
        return catalog_store.publish(user, head, catalog, additional=operations)
    return transact(operations)


def activate(record):
    event = record["event"]
    account_key = provider_key("BANK", event["recipient"])
    binding = get_record(account_key)
    adopting = binding is None
    if adopting:
        if not (event["apiOwned"] and event["clabeDigest"] and event["nameDigest"] and event["entity"]):
            return False
        binding = get_record(provider_key("CLABE", event["clabeDigest"]))
        if not binding:
            return False
    user = binding["user"]
    bank = read(user, "BANK#live#" + binding["bankId"])
    if not bank or bank.get("demo") is not False or not bank["isCurrent"]:
        return False
    if adopting and (bank["status"] not in ("SUBMITTING", "SUBMISSION_UNKNOWN") or bank.get("recipient")
                     or normalized_name(bank["holderName"]) != event["nameDigest"] or bank["entity"] != event["entity"]):
        return False
    if not adopting and bank["recipient"] != event["recipient"]:
        return False
    remote = pey.read_json("/bank-account/" + event["recipient"], secret("PEY_API_SECRET_ARN")["apiKey"])
    clabe = remote.get("clabe")
    if (remote.get("id") != event["recipient"] or remote.get("codiStatus") != "ACTIVE" or not isinstance(clabe, str)
            or not re.fullmatch("[0-9]{18}", clabe) or hashlib.sha256(clabe.encode()).hexdigest() != bank["clabeDigest"]
            or remote.get("entity") != bank["entity"] or normalized_name(remote.get("name")) != normalized_name(bank["holderName"])
            or normalized_name(remote.get("alias")) != normalized_name(bank["alias"])):
        return False
    if adopting:
        submitted = datetime.fromisoformat(bank["submittedAt"]).timestamp()
        created = remote.get("dateCreated")
        if type(created) is not int or not submitted - 600 <= created <= submitted + 3600:
            return False
    operations = [finish(record, "processed")]
    if adopting:
        operations.append(put_new({**account_key, "user": user, "bankId": bank["id"]}))
    if bank["status"] != "ACTIVE":
        operations.append(put_new(devices.outbox(user, "activation_active#" + bank["id"], "activation_active", False)))
    version = bank["version"]
    bank.pop("dueAt", None)
    bank.pop("dueGroup", None)
    bank.update(status="ACTIVE", recipient=event["recipient"], lastCheckedAt=now(), version=uid())
    operations.append({"Put": {"TableName": table().name, "Item": av(bank), "ConditionExpression": "version=:v",
                                "ExpressionAttributeValues": av({":v": version})}})
    return transact(operations)


def resolve(record):
    event = record["event"]
    if event["kind"] == "payment":
        binding = get_record(provider_key("QR", event["qr"]))
        if not binding:
            return False
        if binding.get("merchantKey"):
            return transact([finish(record, "ignored")])
        if event.get("recipient") and event["recipient"] != binding["recipient"]:
            return settle(record, binding, "recipient_mismatch", None)
        row = read(binding["user"], binding["target"])
        if not row:
            return False
        from live_reconcile import reconcile_qr
        _, matched = reconcile_qr(row, secret("PEY_API_SECRET_ARN")["apiKey"], webhook=record)
        return matched
    return activate(record)


def reply(code, **data):
    return {"statusCode": code, "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
            "body": json.dumps(data)}


def handler(event, context):
    if event.get("httpMethod") != "POST":
        return reply(405, error="method_not_allowed")
    if os.environ.get("PEY_WRITER_ENABLED") != "true":
        return reply(503, error="writer_disabled")
    try:
        body = event.get("body")
        if not isinstance(body, str) or len(body) > LIMIT * 2:
            return reply(400, error="malformed_payload")
        raw = base64.b64decode(body, validate=True) if event.get("isBase64Encoded") else body.encode()
        if len(raw) > LIMIT:
            return reply(400, error="malformed_payload")
    except ValueError:
        return reply(400, error="malformed_payload")
    try:
        ident = verified_id(headers_for(event), raw, signing_keys(), int(time.time()))
        if not ident:
            return reply(401, error="invalid_signature")
        try:
            record, duplicate = record_event(ident, raw, normalized(raw))
        except (ValueError, RecursionError):
            return reply(400, error="malformed_or_conflicting_event")
        if record["state"] in ("processed", "ignored") or resolve(record):
            return reply(200, received=True, duplicate=duplicate)
        return reply(503, error="awaiting_confirmation")
    except Exception as error:
        logger.error("Webhook unavailable: %s", type(error).__name__)
        return reply(503, error="temporarily_unavailable")
