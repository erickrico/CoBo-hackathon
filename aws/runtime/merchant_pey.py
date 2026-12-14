"""Pey keys supplied by signed-in merchants for their own default CoDi receiver."""
import hashlib
import os
import re
from functools import lru_cache

import boto3

import pey
from common import ApiError, invalid, now, uid
from store import check, key, put_new, read, transact

CONNECTION = "PEY_CONNECTION"


def available():
    return (os.getenv("MERCHANT_PEY_MODE") in ("connect", "charge")
            and os.getenv("PEY_ENVIRONMENT") == "production" and bool(os.getenv("MERCHANT_PEY_KMS_KEY")))


def can_charge():
    return available() and os.getenv("MERCHANT_PEY_MODE") == "charge"


@lru_cache
def kms():
    return boto3.client("kms")


def encryption_context(user, ident):
    return {"purpose": "cobo-merchant-pey", "table": os.environ["TABLE_NAME"], "owner": user, "connection": ident}


def credential(user, ident):
    connection = read(user, CONNECTION)
    if not connection or connection["id"] != ident:
        raise ApiError(409, "PEY_CONNECTION_REQUIRED", "Conecta la cuenta de Pey de tu tienda.")
    result = kms().decrypt(KeyId=os.environ["MERCHANT_PEY_KMS_KEY"], CiphertextBlob=bytes(connection["ciphertext"]),
                           EncryptionContext=encryption_context(user, ident))
    return result["Plaintext"].decode("ascii")


def connect(account, data):
    from account_cleanup import available as account_available
    from merchants import merchant_me
    from pey_webhook import provider_key
    from demo_payments import busy

    if not available() or os.getenv("LEDGER_MODE") != "live" or data.get("expectedPaymentMode") != "live":
        raise ApiError(409, "PAYMENTS_UNAVAILABLE", "La conexión de Pey no está disponible en este entorno.")
    if data.get("ownershipConfirmed") is not True:
        raise invalid("ownershipConfirmed", "Confirma que la cuenta CoDi vinculada a la llave pertenece a tu negocio.")
    api_key = data.get("apiKey")
    if not isinstance(api_key, str) or not re.fullmatch(r"sk_live_[!-~]{4,512}", api_key):
        raise invalid("apiKey", "Ingresa la llave live de tu negocio.")
    user = account["id"]
    profile = read(user, "PROFILE")
    if not profile or not profile.get("email"):
        raise ApiError(409, "PROFILE_REQUIRED", "Completa tu perfil.")
    fingerprint = hashlib.sha256(api_key.encode("ascii")).hexdigest()
    previous = read(user, CONNECTION)
    locked = ApiError(409, "PEY_ACCOUNT_LOCKED", "Ya hay una cuenta de cobros vinculada.")
    if read(user, "BANK_CURRENT#live") or previous and previous["fingerprint"] != fingerprint:
        raise locked
    try:
        page = pey.read_json("/transaction/api-key", api_key)
    except pey.ReadDenied:
        raise ApiError(422, "PEY_KEY_REJECTED", "Pey rechazó la llave. Revisa la llave live en tu portal.") from None
    except (RuntimeError, ValueError, OSError):
        raise ApiError(503, "PROVIDER_UNAVAILABLE", "Pey no pudo validar la llave. Intenta de nuevo.", retryable=True) from None
    if not isinstance(page, dict) or not isinstance(page.get("items"), list):
        raise ApiError(503, "PROVIDER_UNAVAILABLE", "Respuesta inesperada de Pey.", retryable=True)
    if previous:
        return merchant_me(account, {})
    ident = uid()
    encrypted = kms().encrypt(KeyId=os.environ["MERCHANT_PEY_KMS_KEY"], Plaintext=api_key.encode("ascii"),
                              EncryptionContext=encryption_context(user, ident))
    connection = {**key(user, CONNECTION), "id": ident, "merchantId": profile["id"], "fingerprint": fingerprint,
                  "ciphertext": encrypted["CiphertextBlob"], "verifiedAt": now()}
    connection["registryKey"] = provider_key("MERCHANT_KEY", fingerprint)
    registry = {**connection["registryKey"], "user": user, "connection": ident}
    if not transact([account_available(user), check(user, "PROFILE", "id=:id AND email=:e", {":id": profile["id"], ":e": profile["email"]}),
                     check(user, "BANK_CURRENT#live", "attribute_not_exists(pk)", {}), put_new(registry), put_new(connection)]):
        actual = read(user, CONNECTION)
        if not actual or actual["fingerprint"] != fingerprint:
            from pey_webhook import get_record
            if get_record(provider_key("MERCHANT_KEY", fingerprint)):
                raise locked
            raise busy()
    return merchant_me(account, {})
