from collections import Counter
import hashlib
import json
import re
import unicodedata

import catalog_store
from common import ApiError, boolean, integer, invalid, not_found, now, text_value, uid, uuid_value
from store import key, read


def active_category(catalog, ident):
    if ident and (ident not in catalog["categories"] or catalog["categories"][ident]["archived"]):
        raise invalid("categoryId", "must be an active category owned by you")


def page(rows, data, default):
    limit = integer(data, "limit", 1, 500, default)
    offset = integer(data, "offset", 0, 10000000, 0)
    query = text_value(data, "query", 80).casefold() if data.get("query") else ""
    selected = [row for row in rows if query in row["name"].casefold()]
    more = len(selected) > offset + limit
    return selected[offset:offset + limit], {"categoryPagingVersion": 1, "hasMore": more,
                                            "nextOffset": offset + limit if more else None}


def categories(catalog, data):
    archived = boolean(data, "includeArchived", False)
    rows = [r for r in catalog["categories"].values() if archived or not r["archived"]]
    rows.sort(key=lambda r: (r["sortOrder"], r["name"], r["id"]))
    counts = Counter(p.get("categoryId") for p in catalog["products"].values() if not p["archived"])
    items, meta = page(rows, data, 100)
    return {"categories": [{**r, "productCount": counts[r["id"]]} for r in items],
            "uncategorizedCount": counts[None], **meta}


def products(catalog, data):
    archived = boolean(data, "includeArchived", False)
    uncategorized = boolean(data, "uncategorized", False)
    category = uuid_value(data["categoryId"], "categoryId") if data.get("categoryId") else None
    if uncategorized and category:
        raise invalid("categoryId", "cannot combine with uncategorized")
    active_category(catalog, category)
    quick = boolean(data, "quickAccess")
    hidden = boolean(data, "hidden")
    ids = data.get("ids")
    if ids is not None:
        if not isinstance(ids, list) or not 1 <= len(ids) <= 50:
            raise invalid("ids", "1 to 50 UUIDs")
        ids = {uuid_value(v, "ids") for v in ids}
    rows = [r for r in catalog["products"].values() if (archived or not r["archived"])
            and (not category or r["categoryId"] == category) and (not uncategorized or r["categoryId"] is None)
            and (quick is None or r["quickAccess"] == quick) and (hidden is None or r["hidden"] == hidden)
            and (ids is None or r["id"] in ids)]
    rows.sort(key=lambda r: (not r["quickAccess"], r["sortOrder"], r["name"], r["id"]))
    items, meta = page(rows, data, 500)
    return {"products": items, **meta}


def managed(row):
    if row and row.get("external"):
        source = row["external"]["source"]
        raise ApiError(409, source.upper() + "_MANAGED_PRODUCT", f"Edita este producto en {source}.")


def icon(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9_-]{1,40}", value):
        raise invalid("icon", "invalid icon key")
    return value


def save_product(catalog, data):
    previous = {}
    if data.get("id") is not None:
        previous = catalog["products"].get(uuid_value(data["id"]))
        if previous is None:
            raise not_found()
    managed(previous)
    if data.get("photoPath") and data["photoPath"] != previous.get("photoPath"):
        raise invalid("photoPath", "use product-photo-attach")
    name = text_value(data, "name", 80)
    price = integer(data, "priceCents", 1, 9999999)
    if price is None:
        raise invalid("priceCents", "required")
    category = data.get("categoryId", previous.get("categoryId"))
    if category is not None:
        category = uuid_value(category, "categoryId")
        active_category(catalog, category)
    track = boolean(data, "trackStock", False)
    stock = integer(data, "stockQuantity", -999999, 999999)
    if track and stock is None:
        raise invalid("stockQuantity", "required when trackStock is true")
    timestamp = now()
    row = {"id": previous.get("id") or uid(), "createdAt": previous.get("createdAt", timestamp), "updatedAt": timestamp,
           "name": name, "priceCents": price, "icon": icon(data.get("icon") or "bag"), "categoryId": category,
           "trackStock": track, "stockQuantity": stock if track else None, "photoPath": previous.get("photoPath"),
           "external": None, "hidden": boolean(data, "hidden", previous.get("hidden", False)),
           "archived": previous.get("archived", False), "quickAccess": boolean(data, "quickAccess", False),
           "sortOrder": integer(data, "sortOrder", -100000, 100000, 0)}
    for field in ("size", "color"):
        raw = data.get(field, previous.get(field))
        if raw is None or isinstance(raw, str) and not raw.strip():
            row[field] = None
        elif not isinstance(raw, str) or re.search(r"[\x00-\x1f\x7f]", raw):
            raise invalid(field, "invalid attribute")
        else:
            row[field] = text_value({field: raw}, field, 40)
    catalog["products"][row["id"]] = row
    return {"product": row}


def edit_category(operation, catalog, data):
    cats = catalog["categories"]
    active = {i for i, c in cats.items() if not c["archived"]}
    if operation == "categories-reorder":
        ids = data.get("ids")
        if not isinstance(ids, list) or not 1 <= len(ids) <= 500:
            raise invalid("ids", "1 to 500 UUIDs")
        ids = [uuid_value(i, "ids") for i in ids]
        if len(ids) != len(set(ids)):
            raise invalid("ids", "must not repeat")
        if set(ids) != active:
            raise ApiError(409, "CATEGORY_ORDER_STALE", "Actualiza la lista de categorías.")
        for index, ident in enumerate(ids):
            cats[ident].update(sortOrder=index, updatedAt=now())
        return categories(catalog, {"limit": 500})
    existing = {}
    if "id" in data or operation.endswith("archive"):
        existing = cats.get(uuid_value(data.get("id")))
        if existing is None or (operation.endswith("upsert") and existing["archived"]):
            raise not_found()
    count = sum(p["categoryId"] == existing.get("id") and not p["archived"]
                for p in catalog["products"].values()) if existing else 0
    if operation.endswith("archive"):
        archived = boolean(data, "archived", True)
        if archived and count:
            raise ApiError(409, "CATEGORY_IN_USE", "Reasigna los productos activos.")
        row = {**existing, "archived": archived, "updatedAt": now()}
    else:
        timestamp = now()
        row = {"id": existing.get("id") or uid(), "name": text_value(data, "name", 80),
               "icon": icon(data["icon"]) if data.get("icon") is not None else existing.get("icon", "bag"),
               "archived": False, "createdAt": existing.get("createdAt", timestamp), "updatedAt": timestamp,
               "sortOrder": existing.get("sortOrder", max((cats[i]["sortOrder"] for i in active), default=-1) + 1)}
    if not row["archived"] and any(cats[i]["name"].lower() == row["name"].lower() for i in active - {row["id"]}):
        raise invalid("name", "an active category already has this name")
    cats[row["id"]] = row
    return {"category": {**row, "productCount": count}}


def normalized(name):
    return "".join(c for c in unicodedata.normalize("NFKD", " ".join(name.split()).lower())
                   if not unicodedata.category(c).startswith("M"))


def import_products(user_id, catalog, data):
    mode, items = data.get("mode"), data.get("items")
    if mode not in ("apply", "dry_run"):
        raise invalid("mode", "one of dry_run, apply")
    ident = uuid_value(data.get("idempotencyKey"), "idempotencyKey")
    if not isinstance(items, list) or not 1 <= len(items) <= 200:
        raise invalid("items", "1 to 200 items")
    digest = hashlib.sha256(json.dumps({"items": items}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    receipt_key = "IMPORT#" + ident
    prior = read(user_id, receipt_key) if mode == "apply" else None
    if prior:
        if prior["digest"] != digest:
            raise ApiError(409, "IDEMPOTENCY_CONFLICT", "Esta operación ya se envió con otros datos.")
        # A concurrent commit can be newer than the catalog snapshot taken at entry.
        _, latest = catalog_store.load(user_id)
        return {"toCreate": prior["toCreate"], "toUpdate": prior["toUpdate"], "errors": [],
                "products": [latest["products"][i] for i in prior["ids"]]}, None, False
    active = {i: p for i, p in catalog["products"].items() if not p["archived"] and not p["external"]}
    by_name = {}
    for row in active.values():
        by_name.setdefault(normalized(row["name"]), []).append(row["id"])
    results, errors, seen_names, targets = [], [], set(), set()
    updated = 0
    for index, raw in enumerate(items):
        try:
            if not isinstance(raw, dict):
                raise invalid("item", "must be an object")
            for field in ("photoPath", "photo_path"):
                if raw.get(field) is not None:
                    raise invalid(field, "use product-photo-attach")
            name = normalized(text_value(raw, "name", 80))
            if name in seen_names:
                raise invalid("name", "duplicate product name in batch")
            seen_names.add(name)
            target = None
            if raw.get("id") is not None:
                target = uuid_value(raw["id"])
                if target not in active:
                    raise invalid("id", "must be an active product owned by you")
            else:
                matches = by_name.get(name, [])
                if len(matches) > 1:
                    raise invalid("name", "matches multiple existing products; specify id")
                if matches:
                    target = matches[0]
            if target is not None and target in targets:
                raise invalid("id", "duplicate target product in batch")
            payload = {k: v for k, v in raw.items() if k != "hidden"}
            row = save_product(catalog, {**payload, "id": target})["product"]
            results.append(row)
            targets.add(row["id"])
            updated += int(target is not None)
        except ApiError as error:
            fields = error.body["error"]["details"]["fields"]
            errors.extend({"row": index, "field": f, "message": m} for f, m in fields.items())
    result = {"toCreate": len(results) - updated, "toUpdate": updated, "errors": errors}
    if mode == "dry_run":
        return result, None, False
    if errors:
        fields = {f"items[{e['row']}].{e['field']}": e["message"] for e in errors}
        fields["items"] = f"{len(errors)} row(s) failed validation"
        raise ApiError(400, "VALIDATION_FAILED", "Revisa los datos marcados.", details={"fields": fields, "errors": errors})
    receipt = {**key(user_id, receipt_key), "digest": digest, "ids": [r["id"] for r in results],
               "toCreate": result["toCreate"], "toUpdate": updated}
    return {**result, "products": results}, receipt, True


def invoke(operation, account, data):
    user_id = account["id"]
    for attempt in range(4):
        head, catalog = catalog_store.load(user_id)
        receipt = None
        if operation == "categories-list":
            return categories(catalog, data)
        if operation == "products-list":
            return products(catalog, data)
        if operation == "products-import":
            result, receipt, changed = import_products(user_id, catalog, data)
            if not changed:
                return result
        elif operation == "products-upsert":
            result = save_product(catalog, data)
        elif operation == "products-archive":
            row = catalog["products"].get(uuid_value(data.get("id")))
            if row is None:
                raise not_found()
            managed(row)
            row.update(archived=boolean(data, "archived", True), updatedAt=now())
            if not row["archived"]:
                active_category(catalog, row["categoryId"])
            result = {"product": row}
        else:
            result = edit_category(operation, catalog, data)
        if catalog_store.publish(user_id, head, catalog, receipt):
            return result
    raise ApiError(409, "OPERATION_IN_PROGRESS", "Vuelve a intentar.", retryable=True, details={"retryAfterMs": 500})
