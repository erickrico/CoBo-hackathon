"""Map Volcano integration, provider and delivery state without sending outbound work."""
import hashlib
import json
import os
import re

import boto3
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from import_live_ledger import instant, require, unique
import commerce
import devices
import sheets
from import_catalog import source_uuid
from pey_webhook import get_record, provider_key
from store import key, put_new, read, transact

TABLES = {"devices", "outbox", "deliveries", "sheets", "bindings", "attempts", "requests", "shopify", "woocommerce",
          "shopify_outbox", "woocommerce_outbox", "shopify_events", "woocommerce_events", "webhooks", "budget"}


def records(aux, catalog, ledger, demo=False):
    require(set(aux) == TABLES, "incomplete auxiliary export")
    sales = unique(ledger["sales"])
    banks = unique(ledger["banks"])
    inbox = unique(aux["outbox"])
    device_map = unique(aux["devices"])
    output = {}
    def add(target, values):
        k = target["pk"], target["sk"]
        require(k not in output, "duplicate auxiliary binding")
        output[k] = {**target, **values}

    for ident, device in device_map.items():
        user, token = source_uuid(device["user_id"]), device["apns_token"]
        require(re.fullmatch("[0-9a-f]{32,200}", token), "invalid device token")
        revision = instant(device["updated_at"])
        add(key(user, "DEVICE#" + ident), {"id": ident, "apnsToken": token, "environment": device["environment"],
            "enabled": device["enabled"], "updatedAt": revision, "revision": revision, "invalidatedAt": instant(device.get("invalidated_at"))})
        add(devices.token_key(token), {"user": user, "id": ident, "revision": revision})

    transferred = set()
    for ident, event in inbox.items():
        user = source_uuid(event["user_id"])
        payload = event["payload"]
        sale, bank = payload.get("saleId"), payload.get("bankAccountId")
        if sale and sale not in sales or bank and bank not in banks:
            continue
        if sale:
            require(sales[sale]["user_id"] == user, "notification sale owner mismatch")
        if bank:
            require(banks[bank]["user_id"] == user, "notification bank owner mismatch")
        # An unbound legacy review alert has no demo flag. Keep it on the pilot unless explicitly marked.
        if not sale and not bank and bool(payload.get("isDemo", payload.get("demo", False))) != demo:
            continue
        transferred.add(ident)
        sk = event["dedupe_key"].replace(":", "#", 1)
        row = {"id": ident, "kind": event["kind"], "saleId": sale, "state": event["status"], "sourceKey": event["dedupe_key"],
               "attempts": event["attempts"], "demo": demo, "createdAt": instant(event["created_at"])}
        if row["state"] in ("pending", "sending"):
            row.update(state="pending", dueGroup="push", dueAt=max(instant(event["next_attempt_at"]), instant(event.get("claimed_until")) or ""))
        add(key(user, "OUTBOX#" + sk), row)
    for receipt in aux["deliveries"]:
        ident = receipt["outbox_id"]
        require(ident in inbox and receipt["device_id"] in device_map, "invalid notification delivery")
        if ident in transferred:
            add(key(inbox[ident]["user_id"], "DELIVERY#" + ident + "#" + receipt["device_id"]),
                {"state": receipt["status"], "at": instant(receipt["created_at"]), "environment": receipt["environment"],
                 "sourceApnsId": receipt.get("apns_id")})

    binding = unique(aux["bindings"], "user_id")
    attempts = unique(aux["attempts"], "user_id")
    for r in aux["requests"]:
        add(key(source_uuid(r["user_id"]), "STORE_REQUEST#" + r["id"]), r)
    for user, attempt in attempts.items():
        add(key(source_uuid(user), "STORE_ATTEMPT#" + attempt["id"]), attempt)
    connections = {}
    for provider, field in (("shopify", "shop_domain"), ("woocommerce", "store_url")):
        for r in aux[provider]:
            user = source_uuid(r["user_id"])
            store = commerce.canonical(provider, r[field])
            require(store == r[field], "noncanonical source store")
            b = binding.get(user)
            a = attempts.get(user)
            owns = bool(b and b["provider"] == provider and b["store"] == store)
            trying = bool(a and a["provider"] == provider and a["store"] == store)
            add(key(user, "STORE_HISTORY#" + provider), r)
            if not owns and (b or not trying):
                continue
            require(user not in connections, "conflicting active store bindings")
            connections[user] = store
            data = r["data"] or {}
            record = {"provider": provider, "store": store, "verified": owns, "disconnected": r["locally_disconnected"],
                      "state": r["state"], "connection": data, "connectionVersion": r["connection_version"],
                      "connectionRevision": r["connection_revision"], "catalogRevision": r["catalog_revision"],
                      "lastSyncedAt": instant(r.get("last_synced_at")), "revision": instant(r["updated_at"]), "accepted": owns}
            if trying:
                record.update(attempt=a["id"], expiresAt=instant(a["expires_at"]), accepted=bool(a.get("accepted_at")) or owns)
            else:
                record.update(attempt=None, expiresAt="1970-01-01T00:00:00.000Z")
            add(key(user, commerce.RECORD), record)
            if owns:
                add(commerce.global_key(provider, store), {"user": user})
        for e in aux[provider + "_events"]:
            require(re.fullmatch("[0-9a-f]{64}", e["digest"]), "invalid store event digest")
            add({"pk": "COMMERCE_EVENT#" + provider + "#" + e["id"], "sk": "RECEIPT"},
                {"digest": e["digest"], "user": source_uuid(e["user_id"]), "accepted": True})
        lines = {}
        for line in ledger["items"]:
            if line.get("external"):
                lines.setdefault(line["sale_id"], {})[line["product_id"]] = line["quantity"]
        for r in aux[provider + "_outbox"]:
            sid, user = r["sale_id"], source_uuid(r["user_id"])
            if sid not in sales:
                continue
            payload = r["payload"]
            require(user == sales[sid]["user_id"] == payload["merchantId"] and payload["saleId"] == sid and
                    payload["paidTotalMinor"] == sales[sid]["total_cents"] and payload["isDemo"] is demo, "store order binding mismatch")
            stamp = instant(r["updated_at"])
            value = {"revision": stamp, "payload": payload, "quantities": lines.get(sid, {}), "resultRevision": r["result_revision"],
                     "projectionRevision": r["projection_revision"], "state": r["state"], "attempts": r["attempts"],
                     "updatedAt": stamp, "orderId": r["order_id"], "errorCode": r["error_code"]}
            if r["state"] != "synced":
                value.update(dueGroup=provider, dueAt=max(stamp, instant(r.get("lease_until")) or ""))
                # A submitted order can only resume through the connector retry/status path.
                if r["state"] != "queued":
                    value["attempts"] = max(value["attempts"], 1)
            add(key(user, "STORE_SALE#" + provider + "#" + sid), value)
    require(all(connections.get(u) == b["store"] for u, b in binding.items()), "missing verified store connection")

    for e in aux["webhooks"]:
        if e["provider"] == ("pey" if demo else "pey-live"):
            add({"pk": "MIGRATION", "sk": "WEBHOOK#" + e["event_id"]}, e)
            if not demo and e["status"] in ("processed", "ignored"):
                kind = {"codi.qr.payment_received": "payment", "bank.account.updated": "activation"}.get(e["event_type"], "ignored")
                identity = {**e["identity"], "kind": kind}
                if kind == "payment":
                    require(identity.get("qr") and identity.get("transactionId"), "missing terminal webhook identity")
                if kind == "activation":
                    require(identity.get("recipient"), "missing terminal activation identity")
                add(provider_key("EVENT", e["event_id"]), {"legacyIdentity": identity, "state": e["status"],
                                                          "processedAt": instant(e.get("processed_at"))})
    if not demo:
        for b in aux["budget"]:
            add(provider_key("BUDGET", "share"), {"minute": b["window_start"], "used": b["used"]})
    for s in aux["sheets"]:
        require(source_uuid(s["user_id"]) and re.fullmatch(r"[0-9a-f]{24}\.[0-9a-f]{32}\.([0-9a-f]{2})+", s["refresh_token_encrypted"]),
                "invalid encrypted Sheets connection")
    return output


def migrate_sheets(connections, catalog):
    if not connections:
        return
    raw_key = boto3.client("secretsmanager").get_secret_value(SecretId=os.environ["SOURCE_SHEETS_KEY_ARN"])["SecretString"]
    cipher = AESGCM(hashlib.sha256(raw_key.encode()).digest())
    kms = boto3.client("kms")
    for s in connections:
        user = source_uuid(s["user_id"])
        iv, tag, body = (bytes.fromhex(v) for v in s["refresh_token_encrypted"].split("."))
        source = cipher.decrypt(iv, body + tag, None)
        fingerprint = hashlib.sha256(json.dumps(s, sort_keys=True).encode()).hexdigest()
        context = {"owner": user, "use": "google-sheets"}
        current = read(user, sheets.RECORD)
        if not current:
            encrypted = kms.encrypt(KeyId=os.environ["SHEETS_KEY"], Plaintext=source, EncryptionContext=context)["CiphertextBlob"]
            stamp = instant(s.get("last_synced_at"))
            # The old schema only recorded the last synchronization timestamp. Uncertain local edits
            # intentionally compare unequal until the merchant resolves the first two-sided conflict.
            baselines = {p["id"]: sheets.signature(p) if instant(p["updatedAt"]) <= stamp else "legacy-local-edit"
                         for p in catalog.get(user, {}).get("products", {}).values() if not p["archived"]} if stamp else {}
            if len(baselines) > 500:
                ordered = sorted((p for p in catalog[user]["products"].values() if p["id"] in baselines),
                                 key=lambda p: (p["sortOrder"], p["name"], p["id"]))
                baselines = {p["id"]: baselines[p["id"]] for p in ordered[:500]}
            record = {**key(user, sheets.RECORD), "sourceId": s["id"], "sourceFingerprint": fingerprint,
                      "spreadsheetId": s["spreadsheet_id"], "spreadsheetUrl": s["spreadsheet_url"],
                      "spreadsheetTitle": s["spreadsheet_title"], "scope": s["scope"], "lastSyncedAt": stamp,
                      "baselines": baselines, "encryptedToken": encrypted}
            transact([put_new(record)])
            current = read(user, sheets.RECORD)
        require(current and current.get("sourceFingerprint") == fingerprint, "destination Sheets connection differs")
        plaintext = kms.decrypt(KeyId=os.environ["SHEETS_KEY"], CiphertextBlob=bytes(current["encryptedToken"]), EncryptionContext=context)["Plaintext"]
        require(plaintext == source, "Sheets rewrap verification failed")
