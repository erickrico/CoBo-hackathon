"""Reconcile previously attempted pilot operations using authenticated provider reads."""
import hashlib
import logging
import os
import time
from urllib.parse import urlencode
from uuid import NAMESPACE_URL, uuid5

from boto3.dynamodb.conditions import Key

import merchant_pey
import devices
import pey
import pey_webhook as hook
from common import now
from demo_payments import future
from live_payments import claimed
from store import put_new, read, table, transact

logger = logging.getLogger(__name__)


def due_off(row):
    row.pop("dueAt", None)
    row.pop("dueGroup", None)


def refresh_bank(user, bank, api_key):
    previous = bank["version"]
    active = read(user, "BANK_CURRENT#live")
    ops = []
    if not active or active["bankId"] != bank["id"] or not bank["isCurrent"]:
        due_off(bank)
    elif bank["status"] == "SUBMITTING" and not bank.get("recipient"):
        bank["status"] = "SUBMISSION_UNKNOWN"
        due_off(bank)
    elif bank["status"] in ("PENDING", "PROCESSING") and bank.get("recipient"):
        recipient = pey.identifier(bank["recipient"])
        remote = pey.read_json("/bank-account/" + recipient, api_key)
        binding = hook.get_record(hook.provider_key("BANK", recipient))
        clabe = remote.get("clabe")
        if (not binding or binding["user"] != user or binding["bankId"] != bank["id"] or remote.get("id") != recipient
                or not isinstance(clabe, str) or hashlib.sha256(clabe.encode()).hexdigest() != bank["clabeDigest"]
                or remote.get("entity") != bank["entity"] or hook.normalized_name(remote.get("alias")) != hook.normalized_name(bank["alias"])
                or hook.normalized_name(remote.get("name")) != hook.normalized_name(bank["holderName"])):
            raise ValueError("bank confirmation mismatch")
        status = remote.get("codiStatus")
        if status not in ("PENDING", "PROCESSING", "ACTIVE", "ERROR"):
            raise ValueError("invalid bank status")
        bank.update(status=status, lastCheckedAt=now(), dueAt=future(60))
        if status in ("ACTIVE", "ERROR"):
            due_off(bank)
            kind = "activation_" + status.lower()
            ops.append(put_new(devices.outbox(user, kind + "#" + bank["id"], kind, False)))
    else:
        due_off(bank)
    return transact([claimed(bank, previous), *ops])


def poll_event(qr, tx):
    ident = hashlib.sha256((qr + "/" + tx).encode()).hexdigest()
    event = {"kind": "payment", "qr": qr, "transactionId": tx}
    record = {**hook.provider_key("POLL", ident), "event": event, "state": "pending", "receivedAt": now()}
    return record if transact([put_new(record)]) else hook.get_record({k: record[k] for k in ("pk", "sk")})


def reconcile_qr(row, api_key, webhook=None):
    qr = row["qr"]
    binding = hook.get_record(hook.provider_key("QR", qr))
    if not binding or binding["user"] != row["pk"].removeprefix("USER#") or binding["target"] != row["sk"] or binding["recipient"] != row["recipient"]:
        raise ValueError("unverified QR binding")
    verified, complete, had_payments = pey.confirmations(binding, api_key)
    event_applied = False
    for verdict, proof in verified:
        tx_id = proof["id"]
        matching = webhook and tx_id == webhook["event"]["transactionId"]
        record = webhook if matching else poll_event(qr, tx_id)
        if not record or record["state"] != "processed" and not hook.settle(record, binding, verdict, proof):
            raise RuntimeError("confirmation pending")
        event_applied = event_applied or bool(matching)
    return complete and not had_payments, event_applied


def scan_orphans(row, api_key):
    recipient = pey.identifier(row["recipient"])
    path = "/transaction/bank-account/" + recipient
    cursor = row.get("pollCursor")
    page = pey.read_json(path + ("?" + urlencode({"nextToken": cursor}) if cursor else ""), api_key)
    if not isinstance(page.get("items"), list):
        raise ValueError("invalid provider ledger")
    token = page.get("nextToken")
    if token and (not isinstance(token, str) or len(token) > 4096 or token == cursor):
        raise ValueError("invalid provider pagination")
    user = row["pk"].removeprefix("USER#")
    bank = hook.get_record(hook.provider_key("BANK", recipient))
    if not bank or bank["user"] != user or bank["bankId"] != row["bankId"]:
        raise ValueError("unverified bank binding")
    for tx in page["items"]:
        if not isinstance(tx, dict) or tx.get("status") != "PAID":
            continue
        tx_id = pey.identifier(tx["id"])
        tx_key = hook.provider_key("TRANSACTION", tx_id)
        if hook.get_record(tx_key):
            continue
        payable = tx.get("payableId")
        if payable and hook.get_record(hook.provider_key("QR", pey.identifier(payable))):
            continue
        # An unattributed payment can never settle a sale from the amount or metadata alone.
        amount = pey.cents(tx["amount"])
        orphan = {**tx_key, "user": user, "saleId": None, "qr": payable, "id": tx_id,
                  "sourceId": str(uuid5(NAMESPACE_URL, tx_key["pk"])), "amount": amount, "bankId": bank["bankId"],
                  "disposition": "orphan", "observedAt": now()}
        alert = devices.outbox(user, "payment_needs_review#" + tx_id, "payment_needs_review", False)
        if not transact([put_new(orphan), put_new(alert)]) and not hook.get_record(tx_key):
            raise RuntimeError("payment evidence changed")
    return token


def refresh_sale(user, row, api_key):
    sale = row["sale"]
    ident = row["sk"]
    cursor = None
    stamp = now()
    checked_version = row["version"]
    empty_complete = False
    final_check = row.get("qr") and sale["status"] == "awaiting_payment"
    if final_check or row.get("watchUntil", "") > stamp and (row.get("qr") or sale["status"] == "creation_unknown"):
        if row.get("qr"):
            empty_complete, _ = reconcile_qr(row, api_key)
        elif not row.get("merchantKey"):
            cursor = scan_orphans(row, api_key)
        # A concurrent signature or poll may just have settled this sale.
        row = read(user, ident)
        sale = row["sale"]
    previous = row["version"]
    if sale["status"] == "creating":
        sale.update(status="creation_unknown", updatedAt=stamp)
        sale["charge"].update(status="unknown", failureReason="unknown_outcome", expiresAt=None)
    if empty_complete and sale["status"] in ("awaiting_payment", "cancelled") and sale["charge"].get("expiresAt") and sale["charge"]["expiresAt"] <= future(-60):
        if sale["status"] == "awaiting_payment":
            sale.update(status="expired", updatedAt=stamp)
        sale["charge"]["status"] = "expired"
    if sale["status"] in ("expired", "cancelled") and row.get("qr") and previous == checked_version:
        if empty_complete and sale["charge"].get("status") == "expired":
            row["unpaidCheckedAt"] = stamp
        else:
            row.pop("unpaidCheckedAt", None)
    if cursor:
        row["pollCursor"] = cursor
    else:
        row.pop("pollCursor", None)
    row["dueAt"] = future(10 if cursor else 60)
    if row.get("watchUntil", "") <= stamp:
        due_off(row)
    return transact([claimed(row, previous)])


def reader_enabled(row):
    return merchant_pey.available() if row.get("merchantKey") else os.getenv("PEY_WRITER_ENABLED") == "true"


def reader_key(user, row):
    if row.get("merchantKey"):
        return merchant_pey.credential(user, row["bankId"])
    return hook.secret("PEY_API_SECRET_ARN")["apiKey"]


def merchant_poll(user, row, deadline):
    stamp = now()
    if (not reader_enabled(row) or not row.get("qr") or row.get("watchUntil", "") <= stamp
            or row["sale"]["status"] not in ("awaiting_payment", "expired", "cancelled") or time.monotonic() >= deadline
            or row.get("nextMerchantPoll", "") > stamp):
        return row, False
    row["nextMerchantPoll"] = future(3)
    if not transact([claimed(row, row["version"])]):
        return read(user, row["sk"]), False
    try:
        with pey.read_deadline(deadline):
            refresh_sale(user, row, reader_key(user, row))
    except Exception as error:
        logger.info("Merchant refresh deferred (%s)", type(error).__name__)
    return read(user, row["sk"]), True


def handler(event, context):
    result = {"checked": 0, "deferred": 0}
    if os.environ.get("PEY_WRITER_ENABLED") != "true" and not merchant_pey.available():
        return result
    for group, fn in (("live-bank", refresh_bank), ("live", refresh_sale)):
        page = table().query(IndexName="DuePayments", KeyConditionExpression=Key("dueGroup").eq(group) & Key("dueAt").lte(now()), Limit=25)
        for entry in page["Items"]:
            if context.get_remaining_time_in_millis() < 15000:
                return result
            user = entry["pk"].removeprefix("USER#")
            row = read(user, entry["sk"])
            if not row or not reader_enabled(row) or row.get("dueGroup") != group or row["dueAt"] > now():
                continue
            try:
                if fn(user, row, reader_key(user, row)):
                    result["checked"] += 1
            except Exception as error:
                logger.warning("Reconciliation deferred (%s)", type(error).__name__)
                row = read(user, entry["sk"])
                if row and row.get("dueGroup") == group and row["dueAt"] <= now():
                    row["dueAt"] = future(60)
                    transact([claimed(row, row["version"])])
                result["deferred"] += 1
    return result
