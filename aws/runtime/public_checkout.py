"""Public CoDi checkout pinned to one merchant and explicitly approved stores."""
import base64
from datetime import datetime, timezone
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import time
from uuid import uuid5, NAMESPACE_URL

import boto3
from boto3.dynamodb.conditions import Key

import catalog_store
import commerce_stores
import demo_payments
import live_reconcile
import merchant_pey
from api import response
from common import ApiError, invalid, not_found, uuid_value
from store import av, key, owner_key, put_new, read, table, transact

MAX_CENTS = 3000
BUSINESS = "Tienda de Erick"
SHOP = "ebuppe-mi.myshopify.com"
LOG = logging.getLogger(__name__)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def unavailable():
    return ApiError(409, "PAYMENTS_DISABLED", "La caja de la tienda no está disponible. Intenta más tarde.")


def check_binding(profile, connection, commerce):
    if (not merchant_pey.can_charge() or demo_payments.ledger_mode() != "live"
            or not profile or profile.get("businessName") != BUSINESS
            or not connection or connection.get("id") != os.environ["CHECKOUT_CONNECTION"]
            or not connection.get("verifiedAt") or connection.get("merchantId") != profile.get("id")
            or not commerce or commerce.get("store") != SHOP or commerce.get("provider") != "shopify"
            or commerce.get("state") != "connected" or commerce.get("verified") is not True
            or commerce.get("disconnected") or commerce.get("disconnecting") or commerce.get("released")
            or (commerce.get("connection") or {}).get("currency") != "MXN"
            or str(commerce.get("connectionVersion")) != os.environ["CHECKOUT_SHOP_VERSION"]):
        raise unavailable()


def age(commerce):
    stamp = commerce.get("lastSyncedAt")
    if not stamp:
        return float("inf")
    seconds = (datetime.now(timezone.utc) - datetime.fromisoformat(stamp)).total_seconds()
    return seconds if seconds >= 0 else float("inf")


def woo_scope():
    return commerce_stores.store_id(os.environ["CHECKOUT_OWNER"], "woocommerce", os.environ["CHECKOUT_WOO_SITE"])


def woo_binding(user):
    if os.getenv("WOOCOMMERCE_ENABLED") != "true" or not os.getenv("CHECKOUT_WOO_SITE"):
        return None
    scope = woo_scope()
    row = read(user, commerce_stores.record_key(scope)) or {}
    if (row.get("storeId") == scope and row.get("provider") == "woocommerce"
            and row.get("store") == os.environ["CHECKOUT_WOO_SITE"] and row.get("state") == "connected"
            and row.get("verified") is True and not any(row.get(k) for k in ("released", "disconnected", "disconnecting"))
            and str(row.get("connectionVersion")) == os.environ.get("CHECKOUT_WOO_VERSION")
            and (row.get("connection") or {}).get("currency") == "MXN"):
        return row
    return None


def refresh_if_needed(user, commerce):
    # The normal Shopify sweep runs every 15 minutes, but checkout requires a
    # snapshot under five minutes old. Coalesce import requests across browsers.
    if age(commerce) < 210:
        return
    stamp = int(time.time())
    woo = commerce.get("provider") == "woocommerce"
    lease = {"Update": {"TableName": table().name, "Key": av(key(user, "CHECKOUT_REFRESH#WOO" if woo else "CHECKOUT_REFRESH")),
                        "ConditionExpression": "attribute_not_exists(nextAt) OR nextAt<=:now",
                        "UpdateExpression": "SET nextAt=:next",
                        "ExpressionAttributeValues": av({":now": stamp, ":next": stamp + 30})}}
    if transact([lease]):
        boto3.client("lambda").invoke(FunctionName=os.environ["REFRESH_FUNCTION"],
                                      InvocationType="Event", Payload=b'{"operation":"refresh-woo"}' if woo else b"{}")


def refresh_handler(event, context):
    # Only this private function can sign connector requests. It has no Pey access.
    import store_connector
    try:
        if event == {"operation": "refresh-woo"}:
            store_connector.request("/v1/import", {"merchantId": woo_scope()}, target="woocommerce")
            return True
        if isinstance(event, dict) and set(event) == {"validateLines"}:
            body = {"merchantId": woo_scope(), "storeUrl": os.environ["CHECKOUT_WOO_SITE"],
                    "connectionVersion": int(os.environ["CHECKOUT_WOO_VERSION"]), "lines": event["validateLines"]}
            answer = store_connector.request("/v1/validate", body, target="woocommerce")
            return {"valid": answer.get("valid") is True, "checkedAt": answer.get("checkedAt")}
        if event != {}:
            return False
        store_connector.request("/v1/import", {"merchantId": os.environ["CHECKOUT_OWNER"]})
    except Exception as error:
        LOG.warning("Store request deferred (%s)", type(error).__name__)
        return False
    return True


def validate_woo(body):
    if (body["storeUrl"] != os.getenv("CHECKOUT_WOO_SITE") or body["merchantId"] != woo_scope()
            or str(body["connectionVersion"]) != os.getenv("CHECKOUT_WOO_VERSION")):
        raise unavailable()
    result = boto3.client("lambda").invoke(FunctionName=os.environ["REFRESH_FUNCTION"],
        InvocationType="RequestResponse", Payload=json.dumps({"validateLines": body["lines"]}).encode())
    answer = json.loads(result["Payload"].read())
    if result.get("FunctionError") or not isinstance(answer, dict):
        raise ApiError(409, "PRODUCT_UNAVAILABLE", "Revisa el precio y la existencia en WooCommerce.")
    return answer


def available(p, woo=None):
    external = p.get("external") or {}
    if (p.get("hidden") or p.get("archived") or external.get("available") is not True
            or not 0 < p["priceCents"] <= MAX_CENTS or (p.get("stockQuantity") or 0) <= 0):
        return False
    if external.get("source") == "woocommerce":
        return bool(woo and external.get("storeUrl") == woo["store"] and external.get("storeId") == woo["storeId"]
                    and external.get("connectionVersion") == woo["connectionVersion"] and external.get("eligible") is True)
    return (external.get("source") == "shopify" and external.get("shopDomain") == SHOP
            and not external.get("storeId") and str(external.get("connectionVersion")) == os.environ["CHECKOUT_SHOP_VERSION"])


def catalog(user, commerce, woo=None):
    _, snapshot = catalog_store.load(user)
    products = []
    for p in snapshot["products"].values():
        if not available(p, woo):
            continue
        ext = p["external"]
        photo = ext.get("photoUrl") or ""
        from_woo = ext["source"] == "woocommerce"
        photo_prefix = woo["store"] + "/wp-content/uploads/" if from_woo else "https://cdn.shopify.com/"
        group = ("woo/" if from_woo else "") + ext["productId"]
        products.append({"id": p["id"], "name": p["name"], "priceCents": p["priceCents"],
                         "group": digest(group)[:16], "title": ext["productTitle"],
                         "variant": ext.get("variantTitle") if ext.get("variantTitle") != "Default Title" else None,
                         "photoUrl": photo if photo.startswith(photo_prefix) else None,
                         "stockQuantity": min(p["stockQuantity"], 999, MAX_CENTS // p["priceCents"])})
    return {"businessName": BUSINESS, "currency": "MXN", "maxCents": MAX_CENTS, "mode": "production",
            "refreshing": age(commerce) >= 270, "syncedAt": commerce.get("lastSyncedAt"),
            "products": sorted(products, key=lambda p: (p["priceCents"], p["name"]))}


def public_sale(sale, show_qr=False):
    fields = ("id", "kind", "status", "totalCents", "createdAt", "paidAt", "demo")
    result = {field: sale[field] for field in fields}
    result["items"] = [{k: item[k] for k in ("productId", "name", "quantity", "unitPriceCents", "lineTotalCents")}
                       for item in sale["items"]]
    charge = sale.get("charge") or {}
    result["charge"] = {"expiresAt": charge.get("expiresAt")}
    if show_qr and sale["status"] == "awaiting_payment":
        result["charge"]["qrString"] = charge.get("qrString")
    return result


def check_total(cents):
    if type(cents) is not int or not 1 <= cents <= MAX_CENTS:
        raise ApiError(400, "AMOUNT_LIMIT", "El cobro debe ser de $0.01 a $30 MXN.")


class Checkout:
    validate_woo = staticmethod(validate_woo)

    def __init__(self, user, visitor, ip):
        if not isinstance(visitor, str) or not re.fullmatch("[0-9a-f]{64}", visitor):
            raise invalid("visitor", "invalid session")
        self.user = user
        self.session = digest(visitor)
        self.prefix = "CHECKOUT_HISTORY#" + self.session + "#"
        self.ip = digest(ip)

    def authorize(self, row):
        if (not hmac.compare_digest(row.get("checkoutSession", ""), self.session)
                or not row.get("merchantKey") or row.get("bankId") != os.environ["CHECKOUT_CONNECTION"]
                or row["sale"]["demo"] is not False or row["pk"] != owner_key(self.user)):
            raise not_found()

    def validate(self, connection, profile, request, snapshot, total):
        commerce = read(self.user, "COMMERCE")
        check_binding(profile, connection, commerce)
        check_total(total)
        if total != self.expected or request.get("tip") or request.get("concept"):
            raise ApiError(409, "PRICE_CHANGED", "El precio cambió. Revisa el carrito actualizado.")
        products = [snapshot["products"][item["productId"]] for item in request["items"] or []]
        needs_woo = any((p.get("external") or {}).get("source") == "woocommerce" for p in products)
        woo = woo_binding(self.user) if needs_woo else None
        if woo and age(woo) >= 270:
            refresh_if_needed(self.user, woo)
            raise ApiError(409, "SYNC_PENDING", "Actualizando existencias de WooCommerce. Reintenta en unos segundos.")
        for product in products:
            if not available(product, woo):
                raise ApiError(409, "PRODUCT_UNAVAILABLE", "Este producto ya no está disponible.")

    def reserve(self, row):
        # A session index, rate counters and the sale commit together. Replays
        # return the original sale before taking a slot or calling Pey again.
        stamp = int(time.time())
        row["checkoutSession"] = self.session
        index = self.prefix + row["sale"]["createdAt"] + "#" + row["sale"]["id"]
        ops = [put_new({**key(self.user, index), "target": row["sk"], "expires": stamp + 8 * 86400})]
        for scope, limit in (("visitor#" + self.session, 5), ("network#" + self.ip, 25), ("all", 60)):
            sk = "CHECKOUT_RATE#" + str(stamp // 60) + "#" + scope
            if (read(self.user, sk) or {}).get("attempts", 0) >= limit:
                raise ApiError(429, "CHECKOUT_LIMIT", "Espera un minuto antes de generar otro código.")
            ops.append({"Update": {"TableName": table().name, "Key": av(key(self.user, sk)),
                        "ConditionExpression": "attribute_not_exists(attempts) OR attempts<:limit",
                        "UpdateExpression": "SET #ttl=:ttl ADD attempts :one",
                        "ExpressionAttributeNames": {"#ttl": "expires"},
                        "ExpressionAttributeValues": av({":one": 1, ":limit": limit, ":ttl": stamp + 3600})}})
        return ops

    def create(self, data, commerce):
        kind = data.get("kind")
        fields = {"kind", "expectedTotalCents", "idempotencyKey", "expectedPaymentMode"}
        fields.add("items" if kind == "itemized" else "amountCents")
        if set(data) != fields or data.get("expectedPaymentMode") != "live":
            raise invalid("request", "invalid live checkout")
        self.expected = data["expectedTotalCents"]
        check_total(self.expected)
        if kind == "quick":
            check_total(data["amountCents"])
        elif kind == "itemized":
            if not isinstance(data["items"], list) or any(
                    not isinstance(item, dict) or set(item) != {"productId", "quantity"} for item in data["items"]):
                raise invalid("items", "invalid lines")
        else:
            raise invalid("kind", "invalid kind")
        idem = uuid_value(data["idempotencyKey"])
        scoped = str(uuid5(NAMESPACE_URL, "cobo.run/checkout/" + self.session + "/" + idem))
        request = {**data, "idempotencyKey": scoped}
        demo_payments.create_input(request)
        if kind == "itemized" and age(commerce) >= 270 and not read(self.user, "SALE_REQUEST#" + scoped):
            refresh_if_needed(self.user, commerce)
            raise ApiError(409, "SYNC_PENDING", "Actualizando existencias de Shopify. Reintenta en unos segundos.")
        sale = demo_payments.create({"id": self.user}, request, checkout=self)["sale"]
        return {"sale": public_sale(sale, True)}

    def history(self):
        page = table().query(KeyConditionExpression=Key("pk").eq(owner_key(self.user)) & Key("sk").begins_with(self.prefix),
                             ConsistentRead=True, ScanIndexForward=False, Limit=50)
        keys = [key(self.user, item["target"]) for item in page["Items"] if item["expires"] > time.time()]
        if not keys:
            return {"sales": []}
        name = table().name
        reply = table().meta.client.batch_get_item(RequestItems={name: {"Keys": keys, "ConsistentRead": True}})
        if reply.get("UnprocessedKeys"):
            raise demo_payments.busy()
        rows = reply["Responses"][name]
        for row in rows:
            self.authorize(row)
        return {"sales": [public_sale(row["sale"]) for row in sorted(rows, key=lambda r: r["sk"], reverse=True)]}

    def status(self, ident):
        row = demo_payments.sale(self.user, uuid_value(ident), "live")
        self.authorize(row)
        row, _ = live_reconcile.merchant_poll(self.user, row, time.monotonic() + 8)
        self.authorize(row)
        return {"sale": public_sale(row["sale"], True)}


def dispatch(body, ip):
    if not isinstance(body, dict):
        raise invalid("request", "invalid request")
    user = os.environ["CHECKOUT_OWNER"]
    commerce = read(user, "COMMERCE")
    check_binding(read(user, "PROFILE"), read(user, merchant_pey.CONNECTION), commerce)
    if body == {"action": "catalog"}:
        refresh_if_needed(user, commerce)
        woo = woo_binding(user)
        if woo:
            refresh_if_needed(user, woo)
        return catalog(user, commerce, woo)
    checkout = Checkout(user, body.get("visitor"), ip)
    if body.get("action") == "create" and set(body) == {"action", "visitor", "request"} and isinstance(body["request"], dict):
        return checkout.create(body["request"], commerce)
    if body.get("action") == "status" and set(body) == {"action", "visitor", "saleId"}:
        return checkout.status(body["saleId"])
    if body.get("action") == "history" and set(body) == {"action", "visitor"}:
        return checkout.history()
    raise invalid("action", "unsupported operation")


TYPES = {"html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css",
         "svg": "image/svg+xml", "png": "image/png", "ttf": "font/ttf", "webmanifest": "application/manifest+json"}


def static_file(path):
    if path in ("/app", "/app/"):
        return {"statusCode": 302, "headers": {"location": "/app/index.html", "cache-control": "no-store"}}
    match = re.fullmatch(r"/app/((?:assets/)?[\w-]+\.([a-z]+))", path)
    if not match or match[2] not in TYPES:
        raise not_found()
    asset = Path(__file__).parent / "app" / match[1]
    if not asset.is_file():
        raise not_found()
    cache = "public,max-age=31536000,immutable" if "-" in asset.stem and match[2] != "png" else "no-cache"
    return {"statusCode": 200, "isBase64Encoded": True, "body": base64.b64encode(asset.read_bytes()).decode(),
            "headers": {"content-type": TYPES[match[2]], "cache-control": cache, "x-content-type-options": "nosniff",
                        "referrer-policy": "strict-origin-when-cross-origin", "x-robots-tag": "noindex", "x-frame-options": "DENY"}}


def handler(event, context):
    try:
        request = event["requestContext"]
        if request["http"]["method"] == "GET":
            return static_file(event["rawPath"])
        headers = event.get("headers") or {}
        if (event.get("routeKey") != "POST /api/checkout"
                or headers.get("content-type", "").split(";")[0].strip().lower() != "application/json"
                or headers.get("origin") not in ("https://www.cobo.run", "https://" + request["domainName"])):
            raise not_found()
        raw = event.get("body") or ""
        if event.get("isBase64Encoded") or len(raw) > 16384:
            raise invalid("body", "invalid request size")
        try:
            body = json.loads(raw)
        except (TypeError, ValueError, RecursionError):
            raise invalid("body", "invalid JSON") from None
        return response(200, dispatch(body, request["http"]["sourceIp"]))
    except ApiError as error:
        detail = error.body["error"]
        return response(error.status, {"error": {"code": detail["code"], "message": detail["message"]}})
    except Exception as error:
        LOG.error("Checkout deferred (%s)", type(error).__name__)
        return response(503, {"error": {"code": "UNAVAILABLE", "message": "No se pudo conectar con la tienda."}})
