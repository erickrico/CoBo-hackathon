import re
import os

import devices
import demo_payments
from botocore.exceptions import ClientError

from common import ApiError, boolean, invalid, now, text_value, uid
from store import av, key, read, table, transact


def merchant_me(account, data):
    row = read(account["id"], "PROFILE")
    profile = None
    if row:
        profile = {k: row.get(k) for k in ("id", "fullName", "businessName", "phoneE164", "email", "createdAt", "updatedAt")}
        profile.update(phoneVerified=bool(row.get("phoneVerified")),
                       emailVerified=bool(account.get("email_confirmed") is True and
                                          profile["email"] == (account.get("email") or "").lower()),
                       settings={"tipsEnabled": row.get("tipsEnabled", False), "tipPercents": [10, 15, 20]})
    # This stack only exposes capabilities that its deployed routes implement.
    delivery = os.environ.get("EMAIL_DELIVERY") == "true"
    caps = {"paymentMode": "unconfigured", "providerEnvironment": "unconfigured", "demoControls": False,
            "phoneOtp": False, "emailPasswordAuth": True, "emailDelivery": delivery, "emailVerification": delivery,
            "passwordReset": delivery and os.environ.get("PASSWORD_RESET") == "true", "emailChange": delivery and os.environ.get("EMAIL_CHANGE") == "true", "accountDeletion": True, "webhooks": False,
            "pushDelivery": bool(devices.environments()), "cancelCharge": False}
    bank = read(account["id"], "BANK#demo") if row and demo_payments.enabled() else None
    if bank:
        bank = demo_payments.refresh_demo_bank(account["id"], bank)
    if demo_payments.ledger_mode() == "live":
        from live_payments import activation as live_activation, current_bank
        bank_view, activation = live_activation(account["id"], row, current_bank(account["id"]), caps)
    else:
        bank_view, activation = demo_payments.activation(row, bank, caps)
    return {"merchant": profile, "bankAccount": bank_view, "activation": activation, "capabilities": caps}


def upsert(account, data):
    full_name = text_value(data, "fullName", 120, 2)
    business_name = text_value(data, "businessName", 60, 2)
    email = (account.get("email") or "").lower()
    if not email or (data.get("email") and str(data["email"]).strip().lower() != email):
        raise invalid("email", "must match the signed-in account email")
    values = {":id": uid(), ":name": full_name, ":business": business_name, ":email": email, ":now": now()}
    expression = ("SET id=if_not_exists(id,:id), fullName=:name, businessName=:business, email=:email, "
                  "createdAt=if_not_exists(createdAt,:now), updatedAt=:now")
    if "phoneE164" in data:
        phone = data["phoneE164"]
        if phone not in (None, "") and (not isinstance(phone, str) or not re.fullmatch(r"\+52[0-9]{10}", phone)):
            raise invalid("phoneE164", "must be +52 followed by 10 digits")
        values[":phone"] = phone or None
        # Only a changed phone clears verification. Condition the update on
        # the value we checked so a concurrent write cannot retain it incorrectly.
        prior = read(account["id"], "PROFILE") or {}
        values[":verified"] = bool(prior.get("phoneVerified") and prior.get("phoneE164") == values[":phone"])
        expression += ", phoneE164=:phone, phoneVerified=:verified"
        condition = "attribute_not_exists(phoneE164)"
        if "phoneE164" in prior:
            values[":old"] = prior["phoneE164"]
            condition = "phoneE164=:old"
    from account_cleanup import available
    write = {"TableName": table().name, "Key": av(key(account["id"], "PROFILE")),
             "UpdateExpression": expression, "ExpressionAttributeValues": av(values)}
    if "phoneE164" in data:
        write["ConditionExpression"] = condition
    if not transact([available(account["id"]), {"Update": write}]):
        raise ApiError(409, "OPERATION_IN_PROGRESS", "Vuelve a intentar.", retryable=True)
    return merchant_me(account, {})


def settings(account, data):
    enabled = boolean(data, "tipsEnabled")
    if enabled is None:
        raise invalid("tipsEnabled", "must be a boolean")
    try:
        table().update_item(Key=key(account["id"], "PROFILE"), ConditionExpression="attribute_exists(pk)",
                            UpdateExpression="SET tipsEnabled=:v, updatedAt=:now",
                            ExpressionAttributeValues={":v": enabled, ":now": now()})
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.") from error
        raise
    return merchant_me(account, {})
