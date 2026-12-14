from decimal import Decimal
from uuid import uuid4

import boto3
import pytest
from botocore.exceptions import ClientError

import live_reconcile
import merchant_pey
import pey
import pey_webhook
import store
from test_merchant_api import deployment, rpc, USER, OTHER


def test_two_merchants_connect_and_settle_with_their_own_keys(deployment, monkeypatch):
    first, second = deployment
    for token in deployment:
        rpc("merchant-profile-upsert", token, {"businessName": "Tienda", "fullName": "Comerciante"})
    keys = ["sk_live_fixtureAlpha", "sk_live_fixtureBeta"]
    payload = lambda k: {"apiKey": k, "expectedPaymentMode": "live", "ownershipConfirmed": True}
    assert rpc("pey-account-connect", first, payload(keys[0]))[0] == 409
    monkeypatch.setenv("LEDGER_MODE", "live")
    monkeypatch.setenv("PEY_ENVIRONMENT", "production")
    monkeypatch.setenv("MERCHANT_PEY_MODE", "connect")
    merchant_pey.kms.cache_clear()
    kms = boto3.client("kms")
    arn = kms.create_key()["KeyMetadata"]["Arn"]
    monkeypatch.setenv("MERCHANT_PEY_KMS_KEY", arn)
    monkeypatch.setattr(pey_webhook, "secret", lambda *args: pytest.fail("unexpected shared credential"))
    paid = False
    issued = {}

    def read(path, key):
        if key not in keys:
            raise pey.ReadDenied()
        if path == "/transaction/api-key":
            return {"items": []}
        qr = issued[key]
        tx = {"id": "T" + qr, "amount": Decimal("1.25"), "status": "PAID", "datePaid": 1800000000,
              "amountBreakdown": {"base": Decimal("1.25")}, "currency": "MXN", "paymentMethod": "CODI"}
        if path == "/transaction/codi/qr/" + qr:
            return {"items": [tx] if paid else []}
        assert path == "/transaction/T" + qr
        return {**tx, "payableId": qr, "payableType": "API_CODI_QR"}

    def post(path, data, key):
        assert path == "/codi/qr" and "bankAccountId" not in data and data["amount"] == 1.25
        assert key not in issued
        issued[key] = "QR" + str(keys.index(key))
        return {"id": issued[key], "qrString": "fixture-" + issued[key]}

    monkeypatch.setattr(pey, "read_json", read)
    monkeypatch.setattr(pey, "post", post)
    assert rpc("pey-account-connect", first, payload("sk_live_rejected"))[0] == 422
    assert rpc("pey-account-connect", first, {**payload(keys[0]), "ownershipConfirmed": False})[0] == 400
    args = {"kind": "quick", "amountCents": 125, "expectedPaymentMode": "live", "idempotencyKey": str(uuid4())}
    for token, key in zip(deployment, keys):
        code, me = rpc("pey-account-connect", token, payload(key))
        assert code == 200, me
        assert me["capabilities"]["merchantPeyConnected"] and not me["activation"]["paymentsEnabled"]
        assert key not in str(me) and key not in str(store.table().scan()["Items"])
        assert rpc("pey-account-connect", token, payload(key))[0] == 200
        assert rpc("sales-create", token, args)[0] == 409
        if token == first:
            assert rpc("pey-account-connect", second, payload(key))[0] == 409
    a = store.read(USER, merchant_pey.CONNECTION)
    with pytest.raises(ClientError):
        kms.decrypt(KeyId=arn, CiphertextBlob=bytes(a["ciphertext"]), EncryptionContext=merchant_pey.encryption_context(OTHER, a["id"]))
    monkeypatch.setenv("MERCHANT_PEY_MODE", "charge")
    sales = []
    for token, key in zip(deployment, keys):
        assert rpc("merchant-me", token)[1]["activation"]["paymentsEnabled"]
        code, data = rpc("sales-create", token, args)
        assert code == 200, data
        assert data["sale"]["charge"]["qrString"] == "fixture-" + issued[key]
        assert rpc("sales-create", token, args)[1] == data
        sales.append(data["sale"]["id"])
    assert rpc("sales-get", second, {"saleId": sales[0]})[0] == 404
    assert rpc("sales-get", first, {"saleId": sales[0]})[1]["sale"]["status"] == "awaiting_payment"
    paid = True
    for user, token, sale_id in zip((USER, OTHER), deployment, sales):
        sk = store.read(user, "SALE_ID#" + sale_id)["target"]
        row = store.read(user, sk)
        assert live_reconcile.refresh_sale(user, row, live_reconcile.reader_key(user, row))
        assert rpc("sales-get", token, {"saleId": sale_id})[1]["sale"]["status"] == "paid"
        assert len(list(store.rows(user, "OUTBOX#payment_received#"))) == 1
    merchant_pey.kms.cache_clear()
