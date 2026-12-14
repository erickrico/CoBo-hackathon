"""Reserve projected provider stock, queue verified orders and dispatch them idempotently."""
from datetime import datetime, timezone
import os

from boto3.dynamodb.conditions import Key

import store_connector as connector
from common import ApiError, now, uid
from store import check, key, put_new, read, rows, table, transact

FIELDS = {"shopify": "shopDomain", "woocommerce": "storeUrl"}


def config(provider):
    return os.getenv(provider.upper() + "_ENABLED") == "true"


def validate(user, lines, catalog, tip_mode):
    conn = read(user, "COMMERCE")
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
    if not conn or not conn.get("verified") or conn.get("disconnected") or conn["state"] != "connected" or conn["provider"] != provider:
        raise unavailable
    if not conn.get("lastSyncedAt") or not 0 <= (datetime.now(timezone.utc) - datetime.fromisoformat(conn["lastSyncedAt"])).total_seconds() <= 300:
        raise unavailable
    outbox = list(rows(user, "STORE_SALE#" + provider + "#"))
    for line in external:
        ext = line["external"]
        if (ext.get("source") != provider or ext.get(FIELDS[provider]) != conn["store"] or not ext.get("available")
                or ext["connectionVersion"] != conn["connectionVersion"]):
            raise unavailable
        reserved = sum(int(order["quantities"].get(line["productId"], 0)) for order in outbox
                       if order["state"] != "synced" or ext["catalogRevision"] <= order.get("projectionRevision", 0))
        if int(catalog["products"][line["productId"]]["stockQuantity"]) - reserved < line["quantity"]:
            raise unavailable
    if provider == "woocommerce":
        body = {"merchantId": user, "storeUrl": conn["store"], "connectionVersion": conn["connectionVersion"],
                "lines": [{"productId": line["external"]["productId"], "variationId": line["external"].get("variationId"),
                           "quantity": line["quantity"], "unitPriceMinor": line["unitPriceCents"]} for line in external]}
        result = connector.request("/v1/validate", body, target=provider)
        try:
            checked = datetime.fromisoformat(result["checkedAt"])
            fresh = abs((datetime.now(timezone.utc) - checked).total_seconds()) <= 60
        except (KeyError, ValueError, TypeError):
            fresh = False
        if result.get("valid") is not True or not fresh:
            raise unavailable
    return check(user, "COMMERCE", "revision=:r", {":r": conn["revision"]})


def intent(user, sale, payment_id):
    external = [i["external"] for i in sale["items"] if i.get("external")]
    if not external:
        return []
    first = external[0]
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
    payload = {"merchantId": user, FIELDS[provider]: first[FIELDS[provider]], "connectionVersion": first["connectionVersion"],
               "saleId": sale["id"], "paymentId": payment_id, "currency": "MXN", "paidTotalMinor": sale["totalCents"],
               "subtotalMinor": sale["subtotalCents"], "tipMinor": sale["tipCents"], "isDemo": sale["demo"], "paidAt": sale["paidAt"],
               "taxMinor": 0 if all((line.get("external") or {}).get("taxable") is False for line in sale["items"]) else None, "lines": lines}
    if provider == "shopify":
        payload["locationId"] = first["locationId"]
    stamp = now()
    return [put_new({**key(user, "STORE_SALE#" + provider + "#" + sale["id"]), "revision": uid(), "payload": payload,
                "quantities": {line["productId"]: line["quantity"] for line in sale["items"] if line.get("external")},
                "resultRevision": 0, "projectionRevision": 0, "state": "queued", "attempts": 0, "updatedAt": stamp,
                "dueGroup": provider, "dueAt": stamp})]


def dispatch_one(user, provider, sk):
    from commerce import changed
    from demo_payments import future
    row = read(user, sk)
    conn = read(user, "COMMERCE")
    if not row or not row.get("dueAt") or row["dueAt"] > now():
        return False
    old = row["revision"]
    payload = row["payload"]
    if (not conn or not conn.get("verified") or conn.get("disconnected") or conn["state"] != "connected"
            or conn["provider"] != provider or conn["store"] != payload[FIELDS[provider]] or conn["connectionVersion"] != payload["connectionVersion"]):
        row["dueAt"] = future(300)
        transact([changed(row, old)])
        return False
    retry = row["attempts"] > 0
    row.update(state="submitting", attempts=row["attempts"] + 1, dueAt=future(70))
    if not transact([changed(row, old), check(user, "COMMERCE", "revision=:r", {":r": conn["revision"]})]):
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
