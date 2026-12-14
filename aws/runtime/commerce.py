"""Merchant store setup, signed callbacks and revision-checked catalog projection."""
import base64
import hashlib
import hmac
import json
import os
import re
import time
from urllib.parse import urlsplit

import auth
import catalog_store
import commerce_catalog
import store_connector as connector
from api import response
from common import ApiError, invalid, now, uid, uuid_value
from demo_payments import busy, future
from store import av, check, key, put_new, read, rows, table, transact

RECORD = "COMMERCE"
FIELDS = {"shopify": "shopDomain", "woocommerce": "storeUrl"}
MAX_REVISION = 2**53 - 1


def global_key(provider, store):
    return {"pk": "COMMERCE_STORE#" + provider + "#" + hashlib.sha256(store.encode()).hexdigest(), "sk": "OWNER"}


def canonical(provider, value):
    if not isinstance(value, str) or not 1 <= len(value) <= 512:
        raise invalid(FIELDS[provider], "invalid store")
    value = value.strip()
    if provider == "shopify":
        value = value.lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*\.myshopify\.com", value):
            raise invalid("shopDomain", "invalid Shopify domain")
        return value
    if "://" not in value:
        value = "https://" + value
    parsed = urlsplit(value)
    if (parsed.scheme != "https" or not parsed.hostname or not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", parsed.hostname)
            or parsed.netloc.lower() != parsed.hostname or parsed.query or parsed.fragment
            or not re.fullmatch(r"(?:/[A-Za-z0-9_-]+)*/?", parsed.path) or re.search(r"[\s\\\x00-\x1f]", value)):
        raise invalid("storeUrl", "invalid WooCommerce URL")
    return "https://" + parsed.hostname + parsed.path.rstrip("/")


def changed(row, previous):
    row["revision"] = uid()
    write = put_new(row)
    if previous:
        write["Put"].update(ConditionExpression="revision=:v", ExpressionAttributeValues=av({":v": previous}))
    return write


def disconnect_blocker(user):
    if any(order.get("state") != "synced" for order in rows(user, "STORE_SALE#")):
        return "pending_sales_sync"
    stamp = now()
    for record in rows(user, "SALE#"):
        sale = record["sale"]
        if sale["status"] in ("creating", "creation_unknown", "awaiting_payment", "cancelling"):
            return "pending_checkout"
        # Expired/cancelled provider QRs may still settle during their reconciliation window.
        imported = any(line.get("external") for line in sale.get("items", []))
        if imported and sale["status"] != "paid" and record.get("watchUntil", "") > stamp:
            return "pending_checkout"
    return None


def authority(user, row):
    active = row.get("provider") if row and not row.get("released") and (
        row.get("verified") or row.get("disconnecting") or row.get("expiresAt", "") > now()) else None
    reason = disconnect_blocker(user) if active else None
    return {"activeProvider": active, "canSwitchProvider": active is None,
            "disconnectBlockedReason": reason}


def status(user, provider):
    row = read(user, RECORD) or {}
    commerce = authority(user, row)
    if row.get("provider") != provider:
        row = {}
    binding = row.get("store") if row.get("verified") else None
    pending = row.get("store") if not binding and not row.get("disconnected") and row.get("expiresAt", "") > now() else None
    data = row.get("connection") or {}
    _, catalog = catalog_store.load(user)
    products = [p for p in catalog["products"].values() if not p["archived"] and (p.get("external") or {}).get("source") == provider]
    configured = connector.active()
    view = {"configured": configured, "verifiedBinding": bool(binding), "state": "unconfigured" if not configured else
            row.get("state", "disconnected") if binding or pending else "disconnected", "currency": "MXN" if data.get("currency") == "MXN" else None,
            "lastSyncedAt": row.get("lastSyncedAt"), "errorCode": data.get("errorCode"), "productCount": len(products),
            "pendingSalesCount": sum(item["state"] != "synced" for item in rows(user, "STORE_SALE#" + provider + "#"))}
    if provider == "shopify":
        location = data.get("defaultLocation") or {}
        view.update(shopDomain=binding, pendingShopDomain=pending, shopName=data.get("shopName"),
                    location={k: location.get(k) for k in ("id", "name")} if location else None)
    else:
        ready = sum(bool(p["external"].get("available") and p["stockQuantity"] > 0) for p in products)
        view.update(storeUrl=binding, pendingStoreUrl=pending, storeName=data.get("storeName"), importedCount=data.get("importedCount"),
                    productCount=sum(bool(p["external"].get("eligible")) for p in products), readyCount=ready, unavailableCount=len(products)-ready)
    view["commerce"] = commerce
    return {provider: view}


def start(user, provider, data):
    if not connector.active():
        raise connector.unavailable(provider.upper() + "_UNCONFIGURED")
    if not read(user, "PROFILE"):
        raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.")
    store = canonical(provider, data.get(FIELDS[provider]))
    for _ in range(4):
        row = read(user, RECORD) or {}
        if row.get("disconnecting"):
            raise busy()
        if row.get("verified") and row["provider"] != provider:
            raise connector.unavailable("COMMERCE_PROVIDER_ALREADY_BOUND")
        bound = table().get_item(Key=global_key(provider, store), ConsistentRead=True).get("Item")
        if row.get("verified") and row["store"] != store or bound and bound["user"] != user:
            raise connector.unavailable("SHOPIFY_SHOP_ALREADY_BOUND" if provider == "shopify" else "WOOCOMMERCE_STORE_ALREADY_BOUND")
        revision = row.get("revision")
        if not row.get("verified"):
            row = {**key(user, RECORD), "connectionVersion": 0, "connectionRevision": 0, "catalogRevision": 0}
        row.update(provider=provider, store=store, state="connecting", disconnected=False, attempt=uid(),
                   expiresAt=future(600), accepted=False, released=False)
        if transact([changed(row, revision)]):
            break
    else:
        raise busy()
    result = connector.request("/v1/oauth/start" if provider == "shopify" else "/v1/auth/start",
                               {"merchantId": user, FIELDS[provider]: store, "attemptId": row["attempt"], "attemptExpiresAt": row["expiresAt"]})
    for field in ("authorizeUrl", "callbackUrl"):
        connector.https_url(result.get(field))
    return {k: result[k] for k in ("authorizeUrl", "callbackUrl")}


def apply_event(provider, event, digest):
    field = FIELDS[provider]
    user, ident = uuid_value(event.get("merchantId"), "merchantId"), uuid_value(event.get("eventId"), "eventId")
    store = canonical(provider, event.get(field))
    ver = event.get("connectionVersion")
    if store != event[field] or not commerce_catalog.is_int(ver, 1, MAX_REVISION):
        raise invalid("connection", "invalid provider binding")
    receipt_key = {"pk": "COMMERCE_EVENT#" + provider + "#" + ident, "sk": "RECEIPT"}
    for _ in range(4):
        receipt = table().get_item(Key=receipt_key, ConsistentRead=True).get("Item")
        if receipt:
            if digest != receipt["digest"] or user != receipt["user"]:
                raise connector.unavailable(provider.upper() + "_REPLAY_MISMATCH")
            if (event.get("connection") or {}).get("pendingFinalization"):
                current = read(user, RECORD) or {}
                return bool(receipt["accepted"] and current.get("verified") and not current.get("disconnected") and not current.get("disconnecting")
                            and current.get("provider") == provider and current.get("store") == store
                            and current.get("attempt") == (event.get("attemptId") or event["connection"].get("attemptId")))
            return receipt["accepted"]
        row = read(user, RECORD)
        if not row or row["provider"] != provider or row["store"] != store:
            return False
        if event.get("type") == "sale_result":
            return update_sale_result(provider, event, row, put_new({**receipt_key, "digest": digest, "user": user, "accepted": True}))
        conn = event.get("connection")
        if (event.get("type") not in ("catalog", "connection") or not isinstance(conn, dict) or conn.get(field) != store
                or conn.get("connectionVersion") != ver or conn.get("state") not in ("connecting", "connected", "disconnected", "needs_attention")
                or not commerce_catalog.is_int(conn.get("connectionRevision"), 1, MAX_REVISION)):
            raise invalid("connection", "invalid connector state")
        attempt = event.get("attemptId") or conn.get("attemptId")
        if row.get("disconnected") or row.get("disconnecting") or row.get("attempt") != attempt:
            return False
        if not row.get("verified") or conn.get("pendingFinalization"):
            if row.get("attempt") != attempt or row["expiresAt"] <= now() and not row.get("accepted"):
                return False
        revision = row["revision"]
        receipt = put_new({**receipt_key, "digest": digest, "user": user, "accepted": True})
        ops = [receipt]
        complete = event["type"] == "catalog" and event.get("complete") is True
        if complete and not commerce_catalog.is_int(event.get("catalogRevision"), 1, MAX_REVISION):
            raise invalid("catalogRevision", "invalid revision")
        if (ver < row["connectionVersion"] or conn["connectionRevision"] < row["connectionRevision"]
                or complete and ver == row["connectionVersion"] and event["catalogRevision"] <= row["catalogRevision"]):
            if transact(ops):
                return True
            continue
        conn = {k: conn.get(k) for k in ("shopName", "storeName", "currency", "defaultLocation", "importedCount", "lastSyncedAt", "errorCode", "state")}
        location = conn.get("defaultLocation") or {}
        prev_location = (row.get("connection") or {}).get("defaultLocation") or {}
        if conn["state"] == "connected" and conn.get("currency") != "MXN":
            conn.update(state="needs_attention", errorCode="unsupported_currency" if provider == "shopify" else "currency_not_mxn")
        if provider == "shopify" and conn["state"] == "connected":
            if not location.get("id") or location.get("eligible") is not True:
                conn.update(state="needs_attention", errorCode="default_location_ineligible")
            if prev_location.get("id") and location.get("id") != prev_location["id"] or row.get("locationChanged"):
                conn.update(state="needs_attention", errorCode="default_location_changed")
                row["locationChanged"] = True
        if not row.get("verified") and conn["state"] == "connected":
            owner_key = global_key(provider, store)
            owner = table().get_item(Key=owner_key, ConsistentRead=True).get("Item")
            if owner and owner["user"] != user:
                return False
            if not owner:
                ops.append(put_new({**owner_key, "user": user}))
            row.update(verified=True, accepted=True)
        row.update(connection=conn, state=conn["state"], connectionVersion=ver, connectionRevision=event["connection"]["connectionRevision"])
        if complete and row.get("verified") and row["state"] == "connected":
            head, catalog = catalog_store.load(user)
            count = commerce_catalog.apply(catalog, user, provider, event, conn)
            row.update(lastSyncedAt=conn.get("lastSyncedAt") or now(), catalogRevision=event["catalogRevision"])
            if provider == "woocommerce":
                row["connection"]["importedCount"] = count
            saved = catalog_store.publish(user, head, catalog, additional=[*ops, changed(row, revision)])
        else:
            saved = transact([*ops, changed(row, revision)])
        if saved:
            return True
    raise busy()


def update_sale_result(provider, event, connection, receipt):
    states = {"queued", "submitting", "unknown", "order_recorded", "synced", "needs_attention"}
    if provider == "shopify":
        states.add("inventory_applied")
    ident = uuid_value(event.get("saleId"), "saleId")
    if provider == "shopify" and event.get("catalogRevision") is None:
        event["catalogRevision"] = 0
    if (event.get("state") not in states or not commerce_catalog.is_int(event.get("saleRevision"), 1, MAX_REVISION)
            or not commerce_catalog.is_int(event.get("catalogRevision"), 0, MAX_REVISION) or event["state"] == "synced" and not event.get("orderId")):
        raise invalid("result", "invalid sale result")
    row = read(event["merchantId"], "STORE_SALE#" + provider + "#" + ident)
    if not row or row["payload"][FIELDS[provider]] != event[FIELDS[provider]] or row["payload"]["connectionVersion"] != event["connectionVersion"]:
        return False
    ops = [receipt]
    if row["state"] != "synced" and row.get("resultRevision", 0) < event["saleRevision"]:
        previous = row["revision"]
        row.update(state=event["state"], resultRevision=event["saleRevision"], updatedAt=now(),
                   projectionRevision=max(row.get("projectionRevision", 0), connection["catalogRevision"], event["catalogRevision"]),
                   orderId=event.get("orderId") or row.get("orderId"), errorCode=event.get("errorCode"))
        if row["state"] == "synced":
            row.pop("dueAt", None)
            row.pop("dueGroup", None)
        ops.append(changed(row, previous))
    if not transact(ops):
        raise busy()
    return True


def checkout_sequence_check(user, profile):
    sequence = profile.get("saleSeq")
    return check(user, "PROFILE", "saleSeq=:seq" if sequence is not None else "attribute_not_exists(saleSeq)",
                 {":seq": sequence} if sequence is not None else {})


def stop(user, provider):
    lease = uid()
    # Fence checkout and callbacks before the remote call. A failed remote disconnect leaves
    # the binding/catalog intact and retryable; it must never report a successful release.
    for _ in range(4):
        row = read(user, RECORD)
        if not row or row["provider"] != provider or row.get("released"):
            return status(user, provider)
        profile = read(user, "PROFILE") or {}
        reason = disconnect_blocker(user)
        if reason:
            raise ApiError(409, "COMMERCE_DISCONNECT_BLOCKED", "Resuelve los cobros y ventas pendientes antes de desconectar.",
                           details={"reason": reason})
        if not connector.active():
            raise connector.unavailable(provider.upper() + "_UNCONFIGURED")
        if row.get("disconnectLeaseUntil", "") > now():
            raise busy()
        previous = row["revision"]
        row.update(state="disconnecting", disconnecting=True, disconnectLease=lease, disconnectLeaseUntil=future(300))
        if transact([changed(row, previous), checkout_sequence_check(user, profile)]):
            break
    else:
        raise busy()
    try:
        connector.request("/v1/disconnect", {"merchantId": user})
    except Exception:
        current = read(user, RECORD)
        if current and current.get("disconnectLease") == lease:
            old = current["revision"]
            current["disconnectLeaseUntil"] = now()
            transact([changed(current, old)])
        raise
    for _ in range(4):
        row = read(user, RECORD)
        if row.get("released"):
            return status(user, provider)
        if row.get("provider") != provider or row.get("disconnectLease") != lease or not row.get("disconnecting"):
            raise busy()
        # Read the sequence BEFORE scanning sales; the transaction rejects a checkout
        # created between this scan and catalog publication, including local products.
        profile = read(user, "PROFILE") or {}
        reason = disconnect_blocker(user)
        if reason:
            raise ApiError(409, "COMMERCE_DISCONNECT_BLOCKED", "Resuelve los cobros y ventas pendientes antes de desconectar.",
                           details={"reason": reason})
        head, catalog = catalog_store.load(user)
        stamp, revision = now(), row["revision"]
        for domain in catalog.values():
            for item in domain.values():
                item.update(archived=True, updatedAt=stamp)
        # Keep a tombstone to reject in-flight callbacks, but release merchant selection.
        row.update(state="disconnected", disconnected=True, disconnecting=False, verified=False,
                   released=True, accepted=False, attempt=uid(), expiresAt=stamp, connection={}, lastSyncedAt=None,
                   disconnectLeaseUntil=stamp)
        sequence_check = checkout_sequence_check(user, profile)
        # The provider's global owner record remains: connectors retain that historical
        # ownership too. Switching providers is allowed, ownership is never transferred.
        if catalog_store.publish(user, head, catalog, additional=[changed(row, revision), sequence_check]):
            return status(user, provider)
    raise busy()


def merchant(event, context):
    try:
        provider = connector.provider()
        account = auth.authenticate(event.get("headers") or {})
        user = account["id"]
        operation = event["resource"].split("/")[-2].removeprefix(provider + "-")
        body = event.get("body") or ""
        if event.get("isBase64Encoded"):
            body = base64.b64decode(body, validate=True)
        data = json.loads(body)["payload"]
        if not isinstance(data, dict):
            raise invalid("payload", "invalid payload")
        if operation == "connect":
            result = start(user, provider, data)
        elif operation == "disconnect":
            result = stop(user, provider)
        elif operation == "refresh":
            row = read(user, RECORD)
            if not connector.active():
                raise connector.unavailable(provider.upper() + "_UNCONFIGURED")
            if row and row["provider"] == provider and row.get("verified") and not row["disconnected"]:
                remote = connector.request("/v1/import", {"merchantId": user})
                connection = remote["connection"]
                observed = {**remote, "type": "catalog", "eventId": uid(), "merchantId": user,
                            FIELDS[provider]: connection[FIELDS[provider]], "connectionVersion": connection["connectionVersion"]}
                apply_event(provider, observed, hashlib.sha256(json.dumps(observed, sort_keys=True).encode()).hexdigest())
            result = status(user, provider)
        elif operation == "status":
            result = status(user, provider)
        else:
            raise invalid("function", "unknown operation")
        return response(200, result)
    except ApiError as error:
        return response(error.status, error.body)
    except (ValueError, TypeError, KeyError):
        return response(400, invalid("payload", "invalid request").body)
    except Exception:
        return response(503, connector.unavailable().body)


def callback(event, context):
    try:
        if not connector.active():
            return response(503, {"error": "connector_unconfigured"})
        headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
        ts, ident = headers.get("x-cobo-timestamp", ""), headers.get("x-cobo-request-id", "")
        if not re.fullmatch("[0-9]{1,12}", ts) or abs(int(time.time()) - int(ts)) > 300:
            return response(401, {"error": "unauthorized"})
        raw = event.get("body") or ""
        raw = base64.b64decode(raw, validate=True) if event.get("isBase64Encoded") else raw.encode()
        signature = connector.signature(connector.secret("CALLBACK"), ts, ident, os.environ["CALLBACK_PATH"], raw)
        if not hmac.compare_digest(signature, headers.get("x-cobo-signature", "")):
            return response(401, {"error": "unauthorized"})
        payload = json.loads(raw)
        if not isinstance(payload, dict) or payload.get("eventId") != ident:
            raise invalid("eventId", "invalid event")
        return response(200, {"accepted": apply_event(connector.provider(), payload, hashlib.sha256(raw).hexdigest())})
    except ApiError as error:
        return response(error.status, error.body)
    except (TypeError, ValueError, KeyError):
        return response(400, {"error": "invalid_payload"})
    except Exception:
        return response(503, {"error": "temporarily_unavailable"})
