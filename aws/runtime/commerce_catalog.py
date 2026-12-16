"""Apply complete provider inventory snapshots without changing local product IDs."""
from uuid import uuid5, NAMESPACE_URL

from common import invalid, now
from store_connector import https_url


def is_int(value, low, high):
    return type(value) is int and low <= value <= high


def variant(provider, value):
    if not isinstance(value, dict) or not isinstance(value.get("productTitle"), str) or not value["productTitle"].strip():
        raise invalid("variants", "missing product title")
    options = value.get("options")
    if not isinstance(options, list):
        raise invalid("variants", "invalid options")
    product_id = value.get("productId")
    if not isinstance(product_id, str) or not 1 <= len(product_id) <= 256:
        raise invalid("variants", "invalid product identifier")
    qty, price = value.get("stockQuantity"), value.get("priceCents")
    price_ok = is_int(price, 1, 9_999_999)
    if provider == "shopify":
        if (not isinstance(value.get("variantId"), str) or not value["variantId"] or not isinstance(value.get("inventoryItemId"), str)
                or not value["inventoryItemId"] or not price_ok or qty is not None and not is_int(qty, -2**31, 2**31-1)
                or type(value.get("tracked")) is not bool or type(value.get("available")) is not bool):
            raise invalid("variants", "invalid Shopify variant")
        identity, eligible = value["variantId"], value["tracked"]
    else:
        variation = value.get("variationId")
        if not product_id.isascii() or not product_id.isdigit() or product_id.startswith("0"):
            raise invalid("variants", "invalid WooCommerce product")
        if variation is not None and (not isinstance(variation, str) or not variation.isascii() or not variation.isdigit() or variation.startswith("0")):
            raise invalid("variants", "invalid WooCommerce variation")
        identity = product_id + ":" + (variation or "")
        eligible = (price_ok and is_int(qty, 0, 2**31-1) and value.get("published") is True and value.get("tracked") is True
                    and value.get("taxable") is False and value.get("backorders") is False and value.get("stockOwnership") == "self"
                    and value.get("unavailableReason") in (None, "", "out_of_stock")
                    and (value.get("type"), variation is None) in (("simple", True), ("variation", False)))
        if not is_int(qty, 0, 2**31-1):
            qty = 0
    qty = qty or 0
    external = {k: value.get(k) for k in ("productId", "productTitle", "variantTitle", "taxable", "options")}
    if not isinstance(external["variantTitle"], (str, type(None))):
        raise invalid("variants", "invalid variant title")
    photo = value.get("photoUrl")
    try:
        external["photoUrl"] = photo if photo and https_url(photo) else None
    except Exception:
        external["photoUrl"] = None
    if provider == "shopify":
        external.update(variantId=value["variantId"], inventoryItemId=value["inventoryItemId"])
    else:
        external.update(variationId=value.get("variationId"), eligible=eligible)
    external.update(source=provider, inventorySource=provider,
                    available=eligible and value.get("available") is True and (provider == "shopify" or qty > 0))
    return identity, price if price_ok else 1, qty, external


def apply(catalog, user, provider, event, connection, store_id=None):
    field = "shopDomain" if provider == "shopify" else "storeUrl"
    store = event[field]
    values = event.get("variants")
    if not isinstance(values, list) or len(values) > 10000:
        raise invalid("variants", "invalid catalog")
    timestamp = now()
    existing = {}
    for ident, product in catalog["products"].items():
        e = product.get("external") or {}
        if e.get("source") == provider and e.get(field) == store:
            external_id = e["variantId"] if provider == "shopify" else e["productId"] + ":" + (e.get("variationId") or "")
            existing[external_id] = ident
            product["archived"] = True
    seen = set()
    imported = 0
    for raw in values:
        external_id, price, qty, ext = variant(provider, raw)
        if external_id in seen:
            raise invalid("variants", "duplicate provider identifier")
        seen.add(external_id)
        ident = existing.get(external_id) or str(uuid5(NAMESPACE_URL, "\n".join((user, provider, store, external_id))))
        if provider == "shopify":
            ext["locationId"] = connection["defaultLocation"]["id"]
        if store_id:
            ext["storeId"] = store_id
        ext.update({field: store, "connectionVersion": event["connectionVersion"], "catalogRevision": event["catalogRevision"],
                    "lastSyncedAt": connection.get("lastSyncedAt") or timestamp})
        name = ext["productTitle"]
        if ext["variantTitle"] and (provider != "shopify" or ext["variantTitle"] != "Default Title"):
            name += " · " + ext["variantTitle"]
        current = catalog["products"].setdefault(ident, {"id": ident, "createdAt": timestamp, "categoryId": None,
            "icon": "bag", "photoPath": None, "hidden": False, "quickAccess": False, "size": None, "color": None, "sortOrder": 0})
        current.update(name=name[:80], priceCents=price, stockQuantity=qty, external=ext, archived=False, trackStock=True, updatedAt=timestamp)
        imported += ext.get("eligible", True)
    return imported
