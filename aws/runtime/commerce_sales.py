"""Reserve projected provider stock, queue verified orders and dispatch them idempotently."""
from datetime import datetime, timezone
import os

from boto3.dynamodb.conditions import Key

import store_connector as connector
import commerce_stores as stores
from common import ApiError, now, uid
from store import check, key, put_new, read, rows, table, transact

FIELDS = stores.FIELDS


def config(provider):
    return os.getenv(provider.upper() + "_ENABLED") == "true"


def groups(lines):
    # Only the server's catalog snapshots carry store identity. Never group by SKU or browser input.
    grouped = {}
    for line in lines:
        ext = line.get("external")
        if ext:
            provider = ext.get("source")
            bucket = (provider, ext.get(FIELDS.get(provider)), ext.get("storeId"))
            grouped.setdefault(bucket, []).append(line)
    return grouped


def checkout_checks(user, lines, catalog, tip_mode, *, woo_validator=None):
    buckets = groups(lines)
    # The profile sale sequence is checked atomically by the caller. A concurrently issued
    # QR therefore forces a retry of this read before we can reserve the same units.
    pending = {}
    if buckets:
        for record in rows(user, "SALE#"):
            sale = record["sale"]
            if sale["status"] not in ("creating", "creation_unknown", "awaiting_payment", "cancelling"):
                continue
            if sale["status"] == "awaiting_payment" and (sale.get("charge") or {}).get("expiresAt", "") <= now():
                continue
            for line in sale.get("items", []):
                if line.get("external"):
                    ident = line["productId"]
                    pending[ident] = pending.get(ident, 0) + line["quantity"]
    if len(buckets) <= 1:
        return [validate(user, lines, catalog, tip_mode, pending, woo_validator)]
    if tip_mode != "none" or any(not line.get("external") for line in lines):
        raise ApiError(409, "MULTISTORE_CART_UNSUPPORTED", "Combina productos de tiendas conectadas sin propina ni artículos manuales.")
    # Every binding revision participates in the same sale transaction, before requesting a QR.
    return [validate(user, items, catalog, tip_mode, pending, woo_validator) for items in buckets.values()]


def validate(user, lines, catalog, tip_mode, pending=None, woo_validator=None):
    first = next((line["external"] for line in lines if line.get("external")), {})
    scope = first.get("storeId")
    conn = stores.selected(user, first.get("source"), scope)
    if conn and conn.get("disconnecting"):
        raise ApiError(409, "COMMERCE_DISCONNECT_IN_PROGRESS", "Estamos desconectando la tienda. Vuelve a intentar al terminar.")
    external = [line for line in lines if line["external"]]
    if not external:
        # Local/quick checkout must not race a catalog reset either.
        return (check(user, "COMMERCE", "revision=:r", {":r": conn["revision"]}) if conn
                else check(user, "COMMERCE", "attribute_not_exists(pk)", {}))
    provider = external[0]["external"].get("source")
    unavailable = ApiError(409, "PRODUCT_UNAVAILABLE", "Producto no disponible.", details={"productIds": [i["productId"] for i in external]})
    if provider not in FIELDS or not config(provider):
        raise unavailable
    if provider == "woocommerce" and (len(external) != len(lines) or tip_mode != "none"):
        raise ApiError(409, "WOOCOMMERCE_CART_UNSUPPORTED", "Usa solo productos de WooCommerce y sin propina.")
    if (not conn or not conn.get("verified") or conn.get("disconnected") or conn["state"] != "connected"
            or conn["provider"] != provider or conn.get("storeId") != scope):
        raise unavailable
    if not conn.get("lastSyncedAt") or not 0 <= (datetime.now(timezone.utc) - datetime.fromisoformat(conn["lastSyncedAt"])).total_seconds() <= 300:
        raise unavailable
    outbox = [order for order in rows(user, "STORE_SALE#" + provider + "#")
              if order.get("payload", {}).get(FIELDS[provider]) == conn["store"]]
    for line in external:
        ext = line["external"]
        if (ext.get("source") != provider or ext.get(FIELDS[provider]) != conn["store"] or not ext.get("available")
                or ext["connectionVersion"] != conn["connectionVersion"]):
            raise unavailable
        reserved = sum(int(order["quantities"].get(line["productId"], 0)) for order in outbox
                       if order["state"] != "synced" or ext["catalogRevision"] <= order.get("projectionRevision", 0))
        reserved += (pending or {}).get(line["productId"], 0)
        if int(catalog["products"][line["productId"]]["stockQuantity"]) - reserved < line["quantity"]:
            raise unavailable
    if provider == "woocommerce":
        body = {"merchantId": scope or user, "storeUrl": conn["store"], "connectionVersion": conn["connectionVersion"],
                "lines": [{"productId": line["external"]["productId"], "variationId": line["external"].get("variationId"),
                           "quantity": line["quantity"], "unitPriceMinor": line["unitPriceCents"]} for line in external]}
        result = woo_validator(body) if woo_validator else connector.request("/v1/validate", body, target=provider)
        try:
            checked = datetime.fromisoformat(result["checkedAt"])
            fresh = abs((datetime.now(timezone.utc) - checked).total_seconds()) <= 60
        except (KeyError, ValueError, TypeError):
            fresh = False
        if result.get("valid") is not True or not fresh:
            raise unavailable
    return check(user, stores.record_key(scope), "revision=:r", {":r": conn["revision"]})


def intent(user, sale, payment_id):
    buckets = groups(sale["items"])
    if not buckets:
        return []
    if len(buckets) == 1:
        return [order_intent(user, sale, payment_id)]
    # Persist one outbox item per origin in the SAME transaction as the single paid sale.
    # A failed delivery retries only its own immutable order and never creates another charge.
    orders, accounted = [], 0
    for lines in buckets.values():
        subtotal = sum(line["quantity"] * line["unitPriceCents"] for line in lines)
        accounted += subtotal
        portion = {**sale, "items": lines, "subtotalCents": subtotal, "totalCents": subtotal, "tipCents": 0}
        orders.append(order_intent(user, portion, payment_id))
    if accounted != sale["totalCents"] or sale["tipCents"]:
        raise ValueError("unbalanced split sale")
    return orders


def settlement_intent(user, sale, payment_id, late):
    """A late settlement can never place an order against a replacement store."""
    buckets = groups(sale["items"])
    if not late or not buckets:
        return intent(user, sale, payment_id)
    from commerce import changed
    fences = []
    for (provider, address, scope), items in buckets.items():
        sk = stores.record_key(scope)
        conn = read(user, sk)
        if (not conn or not conn.get("verified") or conn.get("disconnecting") or conn.get("disconnected")
                or conn.get("provider") != provider or conn.get("store") != address or conn.get("storeId") != scope
                or conn.get("connectionVersion") != items[0]["external"]["connectionVersion"]):
            # Keep all parts together for manual reconciliation if even one origin was released.
            sale["paymentIssues"].append("late_payment_store_review")
            return [check(user, sk, "revision=:r", {":r": conn["revision"]}) if conn
                    else check(user, sk, "attribute_not_exists(pk)", {})]
        fences.append(changed(conn, conn["revision"]))
    # A late receipt must also fence every disconnect. Bound the atomic write to DynamoDB's
    # 100 operations, including the payment ledger, inventory, event and account checks.
    if len(fences) > 45:
        sale["paymentIssues"].append("late_payment_store_review")
        return []
    return [*fences, *intent(user, sale, payment_id)]


def order_intent(user, sale, payment_id):
    external = [i["external"] for i in sale["items"] if i.get("external")]
    first = external[0]
    scope = first.get("storeId")
    provider = first["source"]
    if provider not in FIELDS or any(e["source"] != provider or e[FIELDS[provider]] != first[FIELDS[provider]] or
            e["connectionVersion"] != first["connectionVersion"] for e in external):
        raise ValueError("inconsistent external sale snapshot")
    lines = []
    for item in sale["items"]:
        ext = item.get("external") or {}
        fields = ("variantId", "inventoryItemId") if provider == "shopify" else ("variationId",)
        lines.append({"productId": ext.get("productId"), **{f: ext.get(f) for f in fields}, "title": item["name"],
                      "quantity": item["quantity"], "unitPriceMinor": item["unitPriceCents"]})
    payload = {"merchantId": scope or user, FIELDS[provider]: first[FIELDS[provider]], "connectionVersion": first["connectionVersion"],
               "saleId": sale["id"], "paymentId": payment_id, "currency": "MXN", "paidTotalMinor": sale["totalCents"],
               "subtotalMinor": sale["subtotalCents"], "tipMinor": sale["tipCents"], "isDemo": sale["demo"], "paidAt": sale["paidAt"],
               "taxMinor": 0 if all((line.get("external") or {}).get("taxable") is False for line in sale["items"]) else None, "lines": lines}
    if provider == "shopify":
        payload["locationId"] = first["locationId"]
    stamp = now()
    return put_new({**key(user, stores.order_key(provider, sale["id"], scope)), "revision": uid(), "payload": payload, "storeId": scope,
                "quantities": {line["productId"]: line["quantity"] for line in sale["items"] if line.get("external")},
                "resultRevision": 0, "projectionRevision": 0, "state": "queued", "attempts": 0, "updatedAt": stamp,
                "dueGroup": provider, "dueAt": stamp})


def dispatch_one(user, provider, sk):
    from commerce import changed
    from demo_payments import future
    row = read(user, sk)
    if not row or not row.get("dueAt") or row["dueAt"] > now():
        return False
    scope = row.get("storeId")
    conn = stores.selected(user, provider, scope)
    old = row["revision"]
    payload = row["payload"]
    if (not conn or not conn.get("verified") or conn.get("disconnected") or conn["state"] != "connected"
            or payload["merchantId"] != (scope or user) or conn.get("storeId") != scope
            or conn["provider"] != provider or conn["store"] != payload[FIELDS[provider]] or conn["connectionVersion"] != payload["connectionVersion"]):
        row["dueAt"] = future(300)
        transact([changed(row, old)])
        return False
    retry = row["attempts"] > 0
    row.update(state="submitting", attempts=row["attempts"] + 1, dueAt=future(70))
    if not transact([changed(row, old), check(user, stores.record_key(scope), "revision=:r", {":r": conn["revision"]})]):
        return False
    claimed = row["revision"]
    try:
        result = connector.request("/v1/sales/retry" if retry else "/v1/sales", payload)
        if provider == "shopify" and result.get("catalogRevision") is None:
            result["catalogRevision"] = 0
        states = ("queued", "submitting", "unknown", "order_recorded", "inventory_applied", "synced", "needs_attention")
        if (result.get("saleId") != payload["saleId"] or result.get("state") not in states
                or type(result.get("saleRevision")) is not int or result["saleRevision"] < 1
                or type(result.get("catalogRevision")) is not int or result["catalogRevision"] < 0
                or result["state"] == "synced" and not result.get("orderId")):
            raise ValueError("invalid connector result")
        if result["saleRevision"] >= row["resultRevision"]:
            row.update(state=result["state"], orderId=result.get("orderId") or row.get("orderId"), errorCode=result.get("errorCode"),
                       resultRevision=result["saleRevision"], projectionRevision=max(row["projectionRevision"], conn["catalogRevision"], result["catalogRevision"]))
    except (ApiError, ValueError):
        row.update(state="unknown", errorCode="connector_outcome_unknown")
    row["updatedAt"] = now()
    if row["state"] == "synced":
        row.pop("dueAt", None)
        row.pop("dueGroup", None)
    else:
        row["dueAt"] = future(min(3600, 30 * 2 ** min(7, int(row["attempts"]))))
    transact([changed(row, claimed)])
    return True


def scheduled(event, context):
    provider = connector.provider()
    count = 0
    if connector.active():
        due = table().query(IndexName="DuePayments", KeyConditionExpression=Key("dueGroup").eq(provider) & Key("dueAt").lte(now()), Limit=20)
        for entry in due["Items"]:
            if context.get_remaining_time_in_millis() < 12000:
                break
            count += dispatch_one(entry["pk"].removeprefix("USER#"), provider, entry["sk"])
    return {"dispatched": count}
