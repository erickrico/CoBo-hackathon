"""Opt-in pilot grants and single-attempt provider writes for live CoDi charges."""
import hashlib
import os
import re

import merchant_pey
import devices
import pey
from common import ApiError, boolean, invalid, now, text_value, uid, uuid_value
from demo_payments import busy, conflict, digest, disabled, future, sale_view
from pey_webhook import get_record, provider_key, secret
from store import av, check, key, put_new, read, rows, table, transact

TEST_RECIPIENT = hashlib.sha256(b"012180015826225713").hexdigest()


def writes_enabled():
    return (os.environ.get("LEDGER_MODE") == "live" and os.environ.get("PEY_WRITER_ENABLED") == "true"
            and os.environ.get("PEY_NEW_CHARGES") == "true")


def require_mode(data):
    if not writes_enabled():
        raise disabled("activation_unavailable")
    if data.get("expectedPaymentMode") != "live":
        raise disabled("payment_mode_mismatch")


def grant_for(user, clabe_digest, total=None):
    grant = read(user, "PILOT")
    if (clabe_digest == TEST_RECIPIENT or not grant or not grant["enabled"] or grant["clabeDigest"] != clabe_digest
            or not re.fullmatch("[a-f0-9]{64}", clabe_digest)):
        raise disabled("live_pilot_restricted")
    if total is not None:
        policy = grant["amountPolicy"]
        if not grant["chargeEnabled"] or not (total == grant["amountCents"] or policy == "max" and total <= grant["amountCents"]):
            raise disabled("live_pilot_restricted")
        if (policy != "exact" or grant["maxSales"] > 1 or grant["maxOpenSales"] > 1) and os.getenv("PEY_MULTI_CHARGE") != "true":
            raise disabled("live_pilot_policy_unconfirmed")
    return grant


def current_bank(user):
    pointer = read(user, "BANK_CURRENT#live")
    return read(user, "BANK#live#" + pointer["bankId"]) if pointer else None


def claimed(row, old):
    row["version"] = uid()
    return {"Put": {"TableName": table().name, "Item": av(row), "ConditionExpression": "version=:old",
                    "ExpressionAttributeValues": av({":old": old})}}


def bank_submit(account, data):
    from merchants import merchant_me
    require_mode(data)
    user = account["id"]
    holder = text_value(data, "holderName", 255, 2)
    clabe = text_value(data, "clabe", 18, 18)
    if not re.fullmatch("[0-9]{18}", clabe) or sum(int(d)*(3, 7, 1)[i % 3] for i, d in enumerate(clabe[:17])) % 10 != -int(clabe[17]) % 10:
        raise invalid("clabe", "invalid CLABE")
    entity = data.get("entity")
    if entity not in ("PERSON", "BUSINESS") or boolean(data, "ownershipConfirmed") is not True:
        raise invalid("ownershipConfirmed", "valid account details and ownership confirmation required")
    receipt = "BANK_REQUEST#" + uuid_value(data.get("idempotencyKey"), "idempotencyKey")
    fingerprint = digest({"holderName": holder, "entity": entity, "clabe": clabe})
    prior = read(user, receipt)
    if prior:
        if prior["digest"] != fingerprint:
            raise conflict()
        return merchant_me(account, {})
    profile = read(user, "PROFILE")
    if not profile or not profile.get("email"):
        raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.")
    clabe_digest = hashlib.sha256(clabe.encode()).hexdigest()
    grant = grant_for(user, clabe_digest)
    current = current_bank(user)
    if current and current["status"] not in ("REJECTED", "ERROR"):
        raise ApiError(409, "BANK_ACCOUNT_LOCKED", "Cuenta en revisión o activa.", details={"reason": current["status"].lower()})
    registry = provider_key("CLABE", clabe_digest)
    if get_record(registry):
        raise ApiError(409, "BANK_ACCOUNT_LOCKED", "Cuenta registrada.", details={"reason": "clabe_unavailable"})
    # Resolve secrets before the irreversible write attempt. Persist no raw CLABE.
    api_key = secret("PEY_API_SECRET_ARN")["apiKey"]
    if not api_key:
        raise disabled("provider_unavailable")
    ident, timestamp = uid(), now()
    bank = {**key(user, "BANK#live#" + ident), "id": ident, "merchantId": profile["id"], "holderName": holder,
            "entity": entity, "clabeMasked": "…" + clabe[-4:], "clabeDigest": clabe_digest, "alias": profile["businessName"],
            "status": "SUBMITTING", "submittedAt": timestamp, "lastCheckedAt": timestamp, "recipient": None, "errorMessage": None,
            "isCurrent": True, "demo": False, "dueGroup": "live-bank", "dueAt": future(120), "version": uid()}
    pointer = put_new({**key(user, "BANK_CURRENT#live"), "bankId": ident})
    from account_cleanup import available
    operations = [available(user), check(user, merchant_pey.CONNECTION, "attribute_not_exists(pk)", {}), check(user, "PROFILE", "id=:i AND email=:e", {":i": profile["id"], ":e": profile["email"]}),
                  check(user, "PILOT", "revision=:v", {":v": grant["revision"]}), put_new(bank), pointer,
                  put_new({**registry, "bankId": ident, "user": user}), put_new({**key(user, receipt), "digest": fingerprint, "bankId": ident})]
    if current:
        pointer["Put"].update(ConditionExpression="bankId=:b", ExpressionAttributeValues=av({":b": current["id"]}))
        current.update(isCurrent=False)
        operations.append(claimed(current, current["version"]))
    if not transact(operations):
        raise busy()
    extra = []
    try:
        remote = pey.post("/bank-account", {"name": holder, "alias": bank["alias"], "clabe": clabe, "entity": entity}, api_key)
        recipient = pey.identifier(remote["id"])
        if not re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{26}", recipient, re.I) or remote.get("codiStatus") not in ("PENDING", "PROCESSING", "ACTIVE", "ERROR"):
            raise ValueError("invalid registration reply")
        bank.update(recipient=recipient, status=remote["codiStatus"])
        extra.append(put_new({**provider_key("BANK", recipient), "user": user, "bankId": ident}))
        if bank["status"] in ("ACTIVE", "ERROR"):
            kind = "activation_active" if bank["status"] == "ACTIVE" else "activation_error"
            extra.append(put_new(devices.outbox(user, kind + "#" + ident, kind, False)))
    except pey.Refused:
        bank["status"] = "REJECTED"
    except Exception:
        bank["status"] = "SUBMISSION_UNKNOWN"
    if bank["status"] not in ("PENDING", "PROCESSING"):
        bank.pop("dueAt", None)
        bank.pop("dueGroup", None)
    else:
        bank["dueAt"] = future(60)
    if not transact([claimed(bank, bank["version"]), *extra]) and not current_bank(user):
        raise busy()
    if bank["status"] == "REJECTED":
        raise ApiError(422, "PROVIDER_REJECTED", "No se pudo registrar la cuenta.")
    return merchant_me(account, {})


def claim_slot(user, bank, sale):
    grant = grant_for(user, bank["clabeDigest"], sale["totalCents"])
    recipient = bank.get("recipient") or ""
    if not re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{26}", recipient, re.I) or not bank["isCurrent"] or bank["demo"]:
        raise disabled("recipient_unverified")
    if get_record(provider_key("BANK", recipient)) != {**provider_key("BANK", recipient), "user": user, "bankId": bank["id"]}:
        raise disabled("recipient_unverified")
    ledger = [r for r in rows(user, "SALE#live#") if r.get("pilotId") == grant["id"]]
    opened = sum(r["sale"]["status"] in ("creating", "awaiting_payment", "creation_unknown") or
        r["sale"]["status"] == "cancelled" and ((r["sale"].get("charge") or {}).get("expiresAt") or "9999") > now() for r in ledger)
    if len(ledger) >= grant["maxSales"] or opened >= grant["maxOpenSales"]:
        raise disabled("live_pilot_exhausted")
    old = grant["revision"]
    grant["revision"] = uid()
    change = {"Put": {"TableName": table().name, "Item": av(grant), "ConditionExpression": "revision=:v",
                      "ExpressionAttributeValues": av({":v": old})}}
    return grant["id"], [change, check(user, "BANK_CURRENT#live", "bankId=:b", {":b": bank["id"]}),
                         check(user, bank["sk"], "version=:v", {":v": bank["version"]})]


def submit_qr(user, row, api_key):
    sale = row["sale"]
    charge = sale["charge"]
    operations = []
    try:
        destination = {} if row.get("merchantKey") else {"bankAccountId": row["recipient"]}
        remote = pey.post("/codi/qr", {"amount": sale["totalCents"] / 100, "concept": sale["concept"], "expiration": 600,
            **destination, "generateImage": False, "numRef": str(sale["number"] % 10_000_000),
            "metadata": {"saleId": sale["id"], "chargeId": row["chargeId"]}}, api_key)
        qr = pey.identifier(remote["id"])
        if not isinstance(remote.get("qrString"), str) or not 1 <= len(remote["qrString"].encode()) <= 8192:
            raise ValueError("invalid provider QR")
        row["qr"] = qr
        charge.update(qrString=remote["qrString"], status="active")
        sale["status"] = "awaiting_payment"
        operations.append(put_new({**provider_key("QR", qr), "qr": qr, "recipient": row["recipient"], "user": user,
            "saleId": sale["id"], "target": row["sk"], "merchantKey": row.get("merchantKey", False), "totalCents": sale["totalCents"], "version": uid()}))
    except pey.Refused:
        charge.update(status="failed", failureReason="provider_rejected", expiresAt=None)
        sale["status"] = "creation_failed"
        row.pop("dueAt", None)
        row.pop("dueGroup", None)
    except Exception:
        sale["status"] = "creation_unknown"
        charge.update(status="unknown", failureReason="unknown_outcome", expiresAt=None)
    sale["updatedAt"] = now()
    if not transact([claimed(row, row["version"]), *operations]):
        raise busy()
    return {"sale": sale_view(row)}


def cancel(user, ident):
    from demo_payments import sale
    for _ in range(4):
        row = sale(user, ident, "live")
        item = row["sale"]
        charge = item.get("charge") or {}
        already = item["status"] == "cancelled"
        if not already:
            reason = "unresolved" if item["status"] in ("creating", "creation_unknown") else item["status"]
            if reason == "awaiting_payment" and charge.get("expiresAt") and charge["expiresAt"] <= now():
                reason = "expired"
            if reason != "awaiting_payment":
                raise ApiError(409, "SALE_NOT_CANCELLABLE", "Este cobro no se puede cancelar.", details={"reason": reason, "status": item["status"]})
            item.update(status="cancelled", cancelledAt=now(), updatedAt=now())
            ops = [claimed(row, row["version"])]
            share = read(user, "SHARE#" + ident)
            if share:
                ops.append({"Update": {"TableName": table().name, "Key": av(provider_key("SHARE", share["tokenHash"])),
                    "UpdateExpression": "SET revokedAt=:t", "ConditionExpression": "saleId=:id",
                    "ExpressionAttributeValues": av({":id": ident, ":t": item["cancelledAt"]})}})
            if not transact(ops):
                continue
        return {"sale": sale_view(row), "cancellation": {"alreadyCancelled": already, "cancelledAt": item["cancelledAt"],
                "linkRevoked": True, "providerQrRevoked": False, "payableUntil": charge.get("expiresAt")}}
    raise busy()


def activation(user, profile, bank, caps):
    from demo_payments import activation as base
    grant = read(user, "PILOT")
    ready = bool(writes_enabled() and grant and grant["enabled"])
    public_bank = None
    if bank:
        public_bank = dict(bank)
        if public_bank["status"] == "SUBMITTING":
            public_bank["status"] = "SUBMISSION_UNKNOWN"
        if public_bank["status"] == "REJECTED":
            public_bank["status"] = "ERROR"
    view, state = base(profile, public_bank, caps)
    if view and bank["status"] == "REJECTED":
        view["status"] = "REJECTED"
    eligible = bool(profile and bank and bank["merchantId"] == profile["id"] and bank.get("recipient") and bank["status"] == "ACTIVE")
    allowed = bool(ready and eligible and grant["clabeDigest"] == bank["clabeDigest"] and bank["clabeDigest"] != TEST_RECIPIENT and grant["chargeEnabled"])
    if allowed:
        if (grant["maxSales"] > 1 or grant["maxOpenSales"] > 1 or grant["amountPolicy"] != "exact") and os.getenv("PEY_MULTI_CHARGE") != "true":
            allowed = False
        else:
            ledger = [r["sale"] for r in rows(user, "SALE#live#") if r.get("pilotId") == grant["id"]]
            opened = sum(s["status"] in ("creating", "awaiting_payment", "creation_unknown") or s["status"] == "cancelled"
                         and ((s.get("charge") or {}).get("expiresAt") or "9999") > now() for s in ledger)
            allowed = len(ledger) < grant["maxSales"] and opened < grant["maxOpenSales"]
    caps.update(paymentMode="live" if ready else "unconfigured", providerEnvironment=os.getenv("PEY_ENVIRONMENT", "unconfigured")
                if ready else "unconfigured", webhooks=os.getenv("PEY_WRITER_ENABLED") == "true", demoControls=False)
    state["paymentsEnabled"] = allowed
    state["access"].update(paymentsEligible=eligible, paymentsEnabled=allowed, registrationEnabled=bool(ready and profile and
        (not bank or bank["status"] in ("ERROR", "REJECTED"))), operationReason="eligible" if allowed else "payments_unavailable")
    if state["state"] == "submission_unknown":
        state.update(bankSubmission="blocked_unknown_outcome", refreshAfterSeconds=30)
        state["recovery"].update(autoResolution="activation_webhook_only" if caps["webhooks"] else "none", manualReconciliation=True)
    caps["merchantPeyAvailable"] = merchant_pey.available() and not bank
    connection = read(user, merchant_pey.CONNECTION) if not bank else None
    connected = bool(connection and profile and profile.get("email") and connection["merchantId"] == profile["id"])
    caps["merchantPeyConnected"] = connected
    if caps["merchantPeyAvailable"]:
        caps.update(paymentMode="live", providerEnvironment="production")
    if connected:
        charge = merchant_pey.can_charge()
        state.update(state="active", paymentsEnabled=charge, bankSubmission="locked")
        state["access"].update(paymentsEligible=True, paymentsEnabled=charge, registrationEnabled=False,
                               reason="eligible", operationReason="eligible" if charge else "payments_unavailable")
        state["recovery"].update(canResubmit=False, canCorrect=False, reason="connected")
    return view, state
