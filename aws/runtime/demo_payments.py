"""Durable demo ledger. Every record and simulated provider transaction is merchant-bound."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import time

import catalog_store
import commerce_sales
import devices
from common import ApiError, boolean, integer, invalid, not_found, now, text_value, uid, uuid_value
from store import av, check, key, put_new, read, rows, table, transact


def enabled():
    return os.environ.get("PAYMENT_MODE") == "demo"


def ledger_mode():
    if enabled():
        return "demo"
    if os.environ.get("LEDGER_MODE") == "live":
        return "live"
    return None


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def future(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def busy():
    return ApiError(409, "OPERATION_IN_PROGRESS", "Seguimos procesando tu solicitud.", retryable=True, details={"retryAfterMs": 500})


def conflict():
    return ApiError(409, "IDEMPOTENCY_CONFLICT", "Esta operación ya se envió con otros datos.")


def disabled(reason):
    return ApiError(409, "PAYMENTS_DISABLED", "Los cobros no están disponibles.", details={"activationState": reason})


def require_mode(data):
    if not enabled():
        raise ApiError(503, "PROVIDER_UNAVAILABLE", "El servicio de pagos no está disponible.", retryable=True)
    if "expectedPaymentMode" in data and data["expectedPaymentMode"] != "demo":
        raise disabled("payment_mode_mismatch")


def bank_submit(account, data):
    from merchants import merchant_me
    require_mode(data)
    user = account["id"]
    holder = text_value(data, "holderName", 255, 2)
    clabe = text_value(data, "clabe", 18, 18)
    if not re.fullmatch("[0-9]{18}", clabe) or sum(int(d) * (3, 7, 1)[i % 3] for i, d in enumerate(clabe[:17])) % 10 != -int(clabe[17]) % 10:
        raise invalid("clabe", "invalid CLABE")
    entity = data.get("entity")
    if entity not in ("PERSON", "BUSINESS") or boolean(data, "ownershipConfirmed") is not True:
        raise invalid("entity" if entity not in ("PERSON", "BUSINESS") else "ownershipConfirmed", "invalid account details")
    idem = uuid_value(data.get("idempotencyKey"), "idempotencyKey")
    fingerprint = digest({"clabe": clabe, "entity": entity, "holderName": holder})
    receipt = "BANK_REQUEST#" + idem
    clabe_key = "DEMO_CLABE#" + digest(clabe)
    for _ in range(4):
        profile = read(user, "PROFILE")
        if not profile or not profile.get("email"):
            raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.")
        prior = read(user, receipt)
        if prior:
            if fingerprint != prior["digest"]:
                raise conflict()
            return merchant_me(account, data)
        bank = read(user, "BANK#demo")
        if bank and bank["status"] != "ERROR":
            raise ApiError(409, "BANK_ACCOUNT_LOCKED", "Cuenta en revisión o activa.", details={"reason": bank["status"].lower()})
        if read(user, clabe_key):
            raise ApiError(409, "BANK_ACCOUNT_LOCKED", "Cuenta registrada.", details={"reason": "clabe_already_registered"})
        record = {**key(user, "BANK#demo"), "id": uid(), "merchantId": profile["id"], "holderName": holder,
                  "entity": entity, "clabeMasked": "•••• •••• •••• " + clabe[-4:], "alias": profile["businessName"],
                  "status": "PENDING", "errorMessage": None, "demo": True, "submittedAt": now(), "lastCheckedAt": now()}
        delay = float(os.getenv("DEMO_AUTO_ACTIVATE_SECONDS", "0"))
        if delay > 0:
            record.update(dueGroup="demo-bank", dueAt=future(delay))
        write = put_new(record)
        if bank:
            write["Put"].update(ConditionExpression="id=:old AND #s=:s", ExpressionAttributeNames={"#s": "status"},
                                ExpressionAttributeValues=av({":old": bank["id"], ":s": "ERROR"}))
        from account_cleanup import available
        if transact([available(user), check(user, "PROFILE", "id=:i AND email=:e", {":i": profile["id"], ":e": profile["email"]}),
                     write, put_new({**key(user, receipt), "digest": fingerprint}),
                     put_new({**key(user, clabe_key), "bankId": record["id"]})]):
            return merchant_me(account, data)
    raise busy()


def activation(profile, bank, caps):
    ready = enabled()
    caps.update(paymentMode="demo" if ready else "unconfigured", providerEnvironment="demo" if ready else "unconfigured",
                demoControls=ready)
    state = ("needs_profile" if not profile else "needs_bank_account" if not bank else bank["status"].lower())
    can_submit = bool(profile and state in ("needs_bank_account", "error"))
    active = bool(ready and bank and state == "active" and bank["merchantId"] == profile["id"])
    reason = {"needs_profile": "no_profile", "needs_bank_account": "no_account", "pending": "in_review",
              "processing": "in_review", "error": "provider_error"}.get(state, state)
    watching = state in ("pending", "processing")
    view = {k: bank[k] for k in ("id", "holderName", "entity", "clabeMasked", "alias", "status", "errorMessage",
                                  "demo", "submittedAt", "lastCheckedAt")} if bank else None
    return view, {"state": state, "paymentsEnabled": active, "errorMessage": bank["errorMessage"] if state == "error" else None,
                  "catalogEnabled": True, "bankAccountOptional": True,
                  "bankSubmission": "allowed" if can_submit else "not_applicable" if not profile else "locked",
                  "refreshAfterSeconds": 30 if watching else None,
                  "recovery": {"canResubmit": can_submit, "sameClabeAllowed": state == "needs_bank_account",
                               "canCorrect": state == "error", "autoResolution": "polling" if watching else "none",
                               "manualReconciliation": state == "error", "reason": reason},
                  "access": {"paymentsEligible": active, "reason": "eligible" if active else state,
                             "registrationEnabled": ready and can_submit, "paymentsEnabled": active,
                             "publicProductionEnabled": False,
                             "operationReason": "provider_unavailable" if not ready else "eligible" if active else state}}


def create_input(data):
    kind = data.get("kind")
    items = None
    amount = None
    if kind == "quick":
        amount = integer(data, "amountCents", 1, 9999999)
        if amount is None:
            raise invalid("amountCents", "required")
    elif kind == "itemized":
        raw = data.get("items")
        if not isinstance(raw, list) or not 1 <= len(raw) <= 50:
            raise invalid("items", "1 to 50 lines")
        quantities = {}
        for item in raw:
            if not isinstance(item, dict):
                raise invalid("items", "invalid item")
            ident = uuid_value(item.get("productId"), "productId")
            qty = integer(item, "quantity", 1, 999)
            if qty is None or quantities.get(ident, 0) + qty > 999:
                raise invalid("quantity", "1 to 999 units per product")
            quantities[ident] = quantities.get(ident, 0) + qty
        items = [{"productId": ident, "quantity": qty} for ident, qty in quantities.items()]
    else:
        raise invalid("kind", "one of quick, itemized")
    concept = text_value(data, "concept", 40) if data.get("concept") else None
    normalized = {"kind": kind, "items": items, "amountCents": amount, "concept": concept}
    tip = data.get("tip") if data.get("tip") is not None else {"mode": "none"}
    if not isinstance(tip, dict):
        raise invalid("tip", "must be an object")
    mode = tip.get("mode")
    if mode == "none" and len(tip) == 1:
        return normalized
    field = {"percent": "basisPoints", "amount": "amountCents"}.get(mode) if isinstance(mode, str) else None
    if not field or set(tip) != {"mode", field} or integer(tip, field, 1, 2147483647 if mode == "percent" else 9999999) is None:
        raise invalid("tip", "invalid tip")
    return {**normalized, "tip": tip}


def sale_view(row, include_store_sync=False):
    result = dict(row["sale"])
    if result["charge"] and result["status"] not in ("awaiting_payment", "expired"):
        result["charge"] = {**result["charge"], "qrString": None}
    if include_store_sync:
        from commerce_stores import order_key
        result.update(shopifySync=None, woocommerceSync=None, storeOrders=[])
        user = row["pk"].removeprefix("USER#")
        for provider, address, scope in commerce_sales.groups(result["items"]):
            order = read(user, order_key(provider, result["id"], scope))
            if order:
                progress = {k: order.get(k) for k in ("state", "orderId", "errorCode", "updatedAt")}
                result["storeOrders"].append({**progress, "provider": provider, "address": address,
                                              "totalCents": order["payload"]["paidTotalMinor"]})
                if not scope:
                    result[provider + "Sync"] = progress
    return result


def sale(user, ident, mode="demo"):
    ref = read(user, "SALE_ID#" + ident)
    row = read(user, ref["target"]) if ref else None
    if not row or row["sale"]["demo"] != (mode == "demo") or not ref["target"].startswith("SALE#" + mode + "#"):
        raise not_found()
    return row


def sold_lines(catalog, items):
    result = []
    for item in items or []:
        row = catalog["products"].get(item["productId"])
        if not row or row["archived"]:
            raise ApiError(409, "PRODUCT_UNAVAILABLE", "Producto no disponible.", details={"productIds": [item["productId"]]})
        category = catalog["categories"].get(row["categoryId"]) or {}
        result.append({**item, "name": row["name"], "icon": row["icon"], "size": row["size"], "color": row["color"],
                       "unitPriceCents": row["priceCents"], "lineTotalCents": row["priceCents"] * item["quantity"],
                       "external": row.get("external"), "categorySnapshotVersion": 1, "categoryId": row["categoryId"],
                       "categoryName": category.get("name"), "categoryIcon": category.get("icon")})
    return result


def create(account, data, *, checkout=None):
    from live_payments import claim_slot, current_bank, require_mode as require_live, submit_qr
    from pey_webhook import secret
    import merchant_pey
    user = account["id"]
    connection = read(user, merchant_pey.CONNECTION) if ledger_mode() == "live" else None
    demo = enabled()
    if connection:
        if not merchant_pey.can_charge() or data.get("expectedPaymentMode") != "live":
            raise disabled("payments_unavailable")
    elif ledger_mode() == "live":
        require_live(data)
    else:
        require_mode(data)
    request = create_input(data)
    if not checkout and "expectedTotalCents" in data:
        request["expectedTotalCents"] = integer(data, "expectedTotalCents", 1, 9999999)
    fingerprint = digest(request)
    idem = uuid_value(data.get("idempotencyKey"), "idempotencyKey")
    for _ in range(4):
        prior = read(user, "SALE_REQUEST#" + idem)
        if prior:
            if prior["digest"] != fingerprint:
                raise conflict()
            original = sale(user, prior["saleId"], ledger_mode())
            if checkout:
                checkout.authorize(original)
            return {"sale": sale_view(original)}
        profile = read(user, "PROFILE")
        bank = read(user, "BANK#demo") if demo else current_bank(user)
        if not profile or not profile.get("email"):
            raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.")
        if connection and connection["merchantId"] != profile["id"]:
            raise disabled("recipient_unverified")
        if not connection and (not bank or bank["status"] != "ACTIVE" or bank["merchantId"] != profile["id"]):
            raise disabled(bank["status"].lower() if bank else "needs_bank_account")
        tip = request.get("tip", {"mode": "none"})
        if tip["mode"] != "none" and not profile.get("tipsEnabled"):
            raise ApiError(409, "TIPS_DISABLED", "Activa las propinas en Ajustes.")
        catalog_head, catalog = catalog_store.load(user) if request["items"] else ({}, {})
        lines = sold_lines(catalog, request["items"])
        subtotal = request["amountCents"] or sum(line["lineTotalCents"] for line in lines)
        tip_cents = tip.get("amountCents", (subtotal * tip.get("basisPoints", 0) + 5000) // 10000)
        if "expectedTotalCents" in request and request["expectedTotalCents"] != subtotal + tip_cents:
            raise ApiError(409, "PRICE_CHANGED", "El total cambió. Revisa tu carrito antes de cobrar.")
        # Only the dedicated public handler can pass this server-side policy.
        # Apply it to the exact catalog snapshot used by each transaction attempt.
        if checkout:
            checkout.validate(connection, profile, request, catalog, subtotal + tip_cents)
        connection_checks = commerce_sales.checkout_checks(
            user, lines, catalog, tip["mode"], woo_validator=checkout.validate_woo if checkout else None)
        if subtotal + tip_cents > 9999999:
            raise invalid("tip" if tip_cents else "items", "total exceeds 9999999 cents")
        ident, timestamp = uid(), now()
        number = int(profile.get("saleSeq", 0)) + 1
        qr = "DEMOQR" + uid().replace("-", "").upper() if demo else None
        target = "SALE#" + ledger_mode() + "#" + timestamp + "#" + ident
        obj = {"id": ident, "number": number, "kind": request["kind"], "status": "awaiting_payment" if demo else "creating", "demo": demo,
               "subtotalCents": subtotal, "tipCents": tip_cents, "totalCents": subtotal + tip_cents,
               "tip": {"mode": tip["mode"], "basisPoints": tip.get("basisPoints")},
               "concept": request["concept"] or profile["businessName"][:40], "items": lines,
               "charge": {"qrString": "DEMO-NOT-PAYABLE:" + qr if demo else None, "status": "active" if demo else "requesting", "expiresAt": future(600), "failureReason": None},
               "createdAt": timestamp, "updatedAt": timestamp, "paidAt": None, "cancelledAt": None, "paymentIssues": []}
        row = {**key(user, target), "sale": obj, "qr": qr, "bankId": (connection or bank)["id"], "version": uid(),
               "dueGroup": ledger_mode(), "dueAt": future(60 if demo else 120), "watchUntil": future(87000)}
        live_checks = []
        checkout_checks = checkout.reserve(row) if checkout else []
        if connection:
            ident_key = connection["id"]
            api_key = merchant_pey.credential(user, ident_key)
            row.update(merchantKey=True, recipient=ident_key, chargeId=uid(), merchantId=profile["id"], recipientDisputed=False)
            live_checks = [check(user, merchant_pey.CONNECTION, "id=:id", {":id": ident_key})]
        elif not demo:
            pilot_id, live_checks = claim_slot(user, bank, obj)
            api_key = secret("PEY_API_SECRET_ARN")["apiKey"]
            if not api_key:
                raise disabled("provider_unavailable")
            row.update(pilotId=pilot_id, recipient=bank["recipient"], chargeId=uid(), merchantId=profile["id"], recipientDisputed=False)
        profile_condition = "(attribute_not_exists(saleSeq) OR saleSeq=:prev) AND id=:merchant AND email=:email"
        if tip["mode"] != "none":
            profile_condition += " AND tipsEnabled=:on"
        values = {":prev": number - 1, ":next": number, ":merchant": profile["id"], ":email": profile["email"]}
        if tip["mode"] != "none":
            values[":on"] = True
        from account_cleanup import available
        operations = [available(user), put_new(row), put_new({**key(user, "SALE_ID#" + ident), "target": target}),
                      put_new({**key(user, "SALE_REQUEST#" + idem), "digest": fingerprint, "saleId": ident}),
                      {"Update": {"TableName": table().name, "Key": av(key(user, "PROFILE")), "ConditionExpression": profile_condition,
                                  "UpdateExpression": "SET saleSeq=:next", "ExpressionAttributeValues": av(values)}},
                      *live_checks, *checkout_checks]
        if demo:
            operations.append({"ConditionCheck": {"TableName": table().name, "Key": av(key(user, "BANK#demo")),
                "ConditionExpression": "id=:bank AND #s=:active", "ExpressionAttributeNames": {"#s": "status"},
                "ExpressionAttributeValues": av({":bank": bank["id"], ":active": "ACTIVE"})}})
        operations.extend(connection_checks)
        if lines:
            operations.append(check(user, "CATALOG", "version=:v", {":v": catalog_head["version"]}))
        if transact(operations):
            return {"sale": obj} if demo else submit_qr(user, row, api_key)
    raise busy()


def write_sale(row, old_version):
    row["version"] = uid()
    return {"Put": {"TableName": table().name, "Item": av(row), "ConditionExpression": "version=:v",
                    "ExpressionAttributeValues": av({":v": old_version})}}


def reconcile(user, ident):
    for _ in range(6):
        row = sale(user, ident)
        item = row["sale"]
        prefix = "DEMO_TX#" + ident + "#"
        pending = min((tx for tx in rows(user, prefix) if not tx.get("disposition")),
                      key=lambda tx: (tx["paidAt"], tx["id"]), default=None)
        timestamp = now()
        if not pending:
            expired = item["status"] == "awaiting_payment" and item["charge"]["expiresAt"] < future(-60)
            if expired:
                item.update(status="expired", updatedAt=timestamp)
                item["charge"]["status"] = "expired"
            if row.get("dueAt", timestamp) > timestamp and not expired or "dueGroup" not in row:
                return row
            if row["watchUntil"] < timestamp:
                row.pop("dueGroup", None)
                row.pop("dueAt", None)
            else:
                row["dueAt"] = future(60)
            if transact([write_sale(row, row["version"])]):
                return row
            continue
        if pending["qr"] != row["qr"] or pending["bankId"] != row["bankId"]:
            raise RuntimeError("demo provider binding mismatch")
        mismatch = pending["amount"] != item["totalCents"]
        disposition = "amount_mismatch" if mismatch else "duplicate_payment" if item["status"] == "paid" else "applied"
        if disposition == "applied":
            if item["cancelledAt"]:
                item["paymentIssues"].append("paid_after_cancel")
            item.update(status="paid", paidAt=pending["paidAt"])
            item["charge"]["status"] = "paid"
        elif disposition not in item["paymentIssues"]:
            item["paymentIssues"].append(disposition)
        item["updatedAt"] = timestamp
        kind = {"applied": "payment_received", "amount_mismatch": "payment_needs_review",
                "duplicate_payment": "duplicate_payment"}[disposition]
        pending["disposition"] = disposition
        ops = [write_sale(row, row["version"]), {"Put": {"TableName": table().name, "Item": av(pending),
                "ConditionExpression": "attribute_not_exists(disposition)"}},
               put_new(devices.outbox(user, pending["id"], kind, True, ident, timestamp))]
        if disposition == "applied" and item["items"]:
            ops.extend(commerce_sales.intent(user, item, pending["id"]))
            head, catalog = catalog_store.load(user)
            for line in item["items"]:
                product = catalog["products"].get(line["productId"])
                if product and product["trackStock"] and not line.get("external"):
                    product["stockQuantity"] -= int(line["quantity"])
                    product["updatedAt"] = timestamp
            saved = catalog_store.publish(user, head, catalog, additional=ops)
        else:
            saved = transact(ops)
        if saved:
            continue  # drain additional provider transactions from the same QR
    return sale(user, ident)


def control(account, data):
    from merchants import merchant_me
    if not enabled():
        raise ApiError(501, "NOT_AVAILABLE", "Los controles de demostración no están disponibles.")
    user = account["id"]
    action = data.get("action")
    if action == "simulate_payment":
        ident = uuid_value(data.get("saleId"), "saleId")
        row = sale(user, ident)
        amount = integer(data, "amountCents", 1, 9999999, row["sale"]["totalCents"])
        tx_id = uid()
        table().put_item(Item={**key(user, "DEMO_TX#" + ident + "#" + tx_id), "id": tx_id,
                               "qr": row["qr"], "bankId": row["bankId"], "amount": amount, "paidAt": now()})
        return {"demo": True, "simulated": True, "amountCents": amount, "sale": sale_view(row)}
    states = {"activate_account": "ACTIVE", "process_account": "PROCESSING", "fail_account": "ERROR"}
    if not isinstance(action, str) or action not in states:
        raise invalid("action", "unknown action")
    bank = read(user, "BANK#demo")
    if not bank:
        raise not_found()
    error = text_value(data, "errorMessage", 200) if action == "fail_account" and data.get("errorMessage") else None
    if not set_demo_bank(user, bank, states[action], error):
        raise busy()
    return {"demo": True, **merchant_me(account, {})}


def refresh_demo_bank(user, bank):
    if bank and bank.get("dueGroup") == "demo-bank" and bank["dueAt"] <= now() and bank["status"] in ("PENDING", "PROCESSING"):
        set_demo_bank(user, bank, "ACTIVE", None)
        return read(user, "BANK#demo")
    return bank


def set_demo_bank(user, bank, status, error):
    old_status = bank["status"]
    bank.update(status=status, lastCheckedAt=now(), errorMessage=error)
    if status in ("ACTIVE", "ERROR"):
        bank.pop("dueAt", None)
        bank.pop("dueGroup", None)
    ops = [{"Put": {"TableName": table().name, "Item": av(bank), "ConditionExpression": "id=:id AND #s=:s",
                               "ExpressionAttributeNames": {"#s": "status"}, "ExpressionAttributeValues": av({":id": bank["id"], ":s": old_status})}}]
    if bank["status"] != old_status and bank["status"] in ("ACTIVE", "ERROR"):
        kind = "activation_active" if bank["status"] == "ACTIVE" else "activation_error"
        event = devices.outbox(user, kind + "#" + bank["id"], kind, True)
        if not read(user, event["sk"]):
            ops.append(put_new(event))
    return transact(ops)


def cancel(user, ident):
    for _ in range(4):
        row = reconcile(user, ident)
        item = row["sale"]
        already = item["status"] == "cancelled"
        if not already:
            if item["status"] != "awaiting_payment" or item["charge"]["expiresAt"] <= now():
                reason = "expired" if item["status"] == "awaiting_payment" else item["status"]
                raise ApiError(409, "SALE_NOT_CANCELLABLE", "Este cobro no se puede cancelar.",
                               details={"reason": reason, "status": item["status"]})
            item.update(status="cancelled", cancelledAt=now(), updatedAt=now())
            if not transact([write_sale(row, row["version"])]):
                continue
        return {"sale": sale_view(row), "cancellation": {"cancelledAt": item["cancelledAt"], "alreadyCancelled": already,
                "linkRevoked": True, "providerQrRevoked": False, "payableUntil": item["charge"]["expiresAt"]}}
    raise busy()


def invoke(operation, account, data):
    if operation == "pey-account-connect":
        from merchant_pey import connect
        return connect(account, data)
    if operation == "bank-account-submit":
        if ledger_mode() == "live":
            from live_payments import bank_submit as submit_live
            return submit_live(account, data)
        return bank_submit(account, data)
    if operation == "demo-controls":
        return control(account, data)
    if operation == "sales-create":
        return create(account, data)
    user = account["id"]
    if operation in ("sales-get", "sales-cancel"):
        ident = uuid_value(data.get("saleId"), "saleId")
        if ledger_mode() == "live":
            from live_payments import cancel as cancel_live
            from live_reconcile import merchant_poll
            row, _ = merchant_poll(user, sale(user, ident, "live"), time.monotonic() + 8)
            if operation == "sales-get":
                return {"sale": sale_view(row, True)}
            if os.getenv("PEY_WRITER_ENABLED") != "true" and not row.get("merchantKey"):
                raise disabled("provider_unavailable")
            return cancel_live(user, ident)
        if not enabled():
            raise not_found()
        return cancel(user, ident) if operation == "sales-cancel" else {"sale": sale_view(reconcile(user, ident), True)}
    if operation == "sales-list":
        limit = integer(data, "limit", 1, 50, 30)
        status, before = data.get("status"), data.get("before")
        if status is not None and status not in ("paid", "awaiting_payment", "expired", "cancelled"):
            raise invalid("status", "invalid sale status")
        if before is not None:
            try:
                before = datetime.fromisoformat(before).astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            except (TypeError, ValueError):
                raise invalid("before", "must be an ISO timestamp")
        result = []
        if ledger_mode():
            for row in rows(user, "SALE#" + ledger_mode() + "#", descending=True):
                item = row["sale"]
                if (not status or item["status"] == status) and (not before or item["createdAt"] < before):
                    result.append(sale_view(row))
                    if len(result) == limit:
                        break
        return {"sales": result, "nextCursor": result[-1]["createdAt"] if len(result) == limit else None}
    hours = integer(data, "recentHours", 0, 24, 0)
    refresh = boolean(data, "refresh", False)
    open_sales, recent, refreshed = [], [], 0
    cutoff = future(-hours * 3600)
    deadline = time.monotonic() + 8
    if ledger_mode():
        for row in rows(user, "SALE#" + ledger_mode() + "#", descending=True):
            item = row["sale"]
            candidate = item["status"] == "awaiting_payment" or hours and item["status"] == "expired" and item["createdAt"] >= cutoff
            if refresh and refreshed < 5 and candidate and row.get("watchUntil", "") > now():
                if enabled():
                    row = reconcile(user, item["id"])
                    refreshed += 1
                else:
                    from live_reconcile import merchant_poll
                    row, polled = merchant_poll(user, row, deadline)
                    refreshed += int(polled)
                item = row["sale"]
            expiry = (item.get("charge") or {}).get("expiresAt")
            if len(open_sales) < 50 and (item["status"] in ("creating", "creation_unknown") or
                    item["status"] == "awaiting_payment" and (not expiry or expiry > now())):
                open_sales.append(sale_view(row))
            if hours and item["status"] in ("paid", "expired") and item["createdAt"] >= cutoff and len(recent) < 50:
                recent.append(sale_view(row))
    return {"open": open_sales, "recent": recent, "refreshed": refreshed, "serverTime": now()}
