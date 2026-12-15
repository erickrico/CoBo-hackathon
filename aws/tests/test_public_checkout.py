import json
import secrets
from uuid import uuid4
from decimal import Decimal

import boto3
import pytest

import catalog_store
import commerce_catalog
import demo_payments
import merchant_pey
import pey
import public_checkout as checkout
import store
from common import now, uid
from test_merchant_api import deployment, rpc, USER, OTHER


@pytest.fixture
def shop(deployment, monkeypatch):
    monkeypatch.setenv("CHECKOUT_OWNER", USER)
    monkeypatch.setenv("CHECKOUT_SHOP_VERSION", "5")
    monkeypatch.setenv("LEDGER_MODE", "live")
    monkeypatch.setenv("PEY_ENVIRONMENT", "production")
    monkeypatch.setenv("SHOPIFY_ENABLED", "true")
    monkeypatch.setenv("MERCHANT_PEY_MODE", "charge")
    merchant_pey.kms.cache_clear()
    monkeypatch.setenv("MERCHANT_PEY_KMS_KEY", boto3.client("kms").create_key()["KeyMetadata"]["Arn"])
    key = "sk_live_fixtureOnly"
    monkeypatch.setattr(pey, "read_json", lambda path, k: {"items": []})
    assert rpc("merchant-profile-upsert", deployment[0], {"businessName": checkout.BUSINESS, "fullName": "Demo Local"})[0] == 200
    assert rpc("pey-account-connect", deployment[0], {"apiKey": key, "ownershipConfirmed": True, "expectedPaymentMode": "live"})[0] == 200
    monkeypatch.setenv("CHECKOUT_CONNECTION", store.read(USER, "PEY_CONNECTION")["id"])
    connection = {"defaultLocation": {"id": "123"}, "currency": "MXN", "lastSyncedAt": now()}
    store.table().put_item(Item={**store.key(USER, "COMMERCE"), "provider": "shopify", "state": "connected",
            "revision": uid(), "store": checkout.SHOP, "connectionVersion": 5, "verified": True,
            "lastSyncedAt": now(), "connection": connection})
    head, snapshot = catalog_store.load(USER)
    variant = {"productId": "10", "variantId": "20", "inventoryItemId": "99", "options": [], "productTitle": "Playera",
               "variantTitle": "L", "available": True, "tracked": True, "taxable": False, "priceCents": 1000,
               "photoUrl": "https://cdn.shopify.com/s/files/demo.png", "stockQuantity": 7}
    commerce_catalog.apply(snapshot, USER, "shopify", {"variants": [variant], "shopDomain": checkout.SHOP,
        "connectionVersion": 5, "catalogRevision": 3}, connection)
    product = next(iter(snapshot["products"]))
    snapshot["products"][OTHER] = {**snapshot["products"][product], "id": OTHER, "name": "Privado", "external": None}
    assert catalog_store.publish(USER, head, snapshot)
    issued = []
    def post(path, payload, credential):
        assert path == "/codi/qr" and credential == key
        assert "bankAccountId" not in payload and payload["concept"] == checkout.BUSINESS
        issued.append(payload)
        return {"id": "QR" + str(len(issued)), "qrString": "fixture-code"}
    monkeypatch.setattr(pey, "post", post)
    yield product, secrets.token_hex(32), issued
    merchant_pey.kms.cache_clear()


def call(body, origin="https://www.cobo.run"):
    result = checkout.handler({"routeKey": "POST /api/checkout",
        "headers": {"origin": origin, "content-type": "application/json"},
        "requestContext": {"http": {"method": "POST", "sourceIp": "192.0.2.1"}, "domainName": "example.test"},
        "body": json.dumps(body)}, None)
    return result["statusCode"], json.loads(result["body"])


def create(visitor, **changes):
    return {"action": "create", "visitor": visitor, "request": {
        "kind": "quick", "idempotencyKey": uid(), "expectedPaymentMode": "live",
        "amountCents": 3000, "expectedTotalCents": 3000, **changes}}


def basket(visitor, product, quantity=3):
    body = create(visitor, kind="itemized", items=[{"productId": product, "quantity": quantity}])
    del body["request"]["amountCents"]
    return body


def test_catalog_tenant_limits_and_binding(shop, monkeypatch):
    product, visitor, issued = shop
    code, data = call({"action": "catalog"})
    assert code == 200 and len(data["products"]) == 1
    assert data["products"][0]["id"] == product and data["products"][0]["stockQuantity"] == 3
    assert "Privado" not in str(data) and USER not in str(data) and "inventoryItemId" not in str(data)
    assert call({"action": "catalog"}, origin="https://someone.example")[0] == 404
    for amount in (3001, 0, -2, True, 20.5, "100", None):
        assert call(create(visitor, amountCents=amount))[0] == 400
    for extra in ({"expectedPaymentMode": "demo"}, {"merchantId": OTHER}, {"tip": {"mode": "amount", "amountCents": 1}},
                  {"bankAccountId": OTHER}, {"concept": "otro"}, {"user": OTHER}):
        assert call(create(visitor, **extra))[0] == 400
    assert call(basket(visitor, product, 4))[1]["error"]["code"] == "AMOUNT_LIMIT"
    assert call(basket(visitor, product, 2))[1]["error"]["code"] == "PRICE_CHANGED"
    assert call(basket(visitor, OTHER))[1]["error"]["code"] == "PRODUCT_UNAVAILABLE"
    forged = basket(visitor, product)
    forged["request"]["items"][0]["unitPriceCents"] = 1
    assert call(forged)[0] == 400
    monkeypatch.setenv("CHECKOUT_CONNECTION", OTHER)
    assert call(create(visitor))[0] == 409 and call({"action": "catalog"})[0] == 409
    assert not issued and not list(store.rows(USER, "SALE#live#"))


def test_checkout_verified_settlement_and_private_replay(shop, monkeypatch):
    product, visitor, issued = shop
    body = basket(visitor, product)
    code, result = call(body)
    assert code == 200, result
    sale = result["sale"]
    assert sale["charge"]["qrString"] == "fixture-code" and sale["demo"] is False
    assert sale["totalCents"] == 3000 and sale["status"] == "awaiting_payment"
    assert "external" not in str(result) and "merchantId" not in str(result)
    assert call(body) == (code, result)
    assert len(issued) == 1 and issued[0]["amount"] == 30
    other = secrets.token_hex(32)
    status = {"action": "status", "visitor": visitor, "saleId": sale["id"]}
    assert call({**status, "visitor": other})[0] == 404
    assert call({"action": "history", "visitor": other}) == (200, {"sales": []})
    history = call({"action": "history", "visitor": visitor})[1]["sales"]
    assert len(history) == 1 and "qrString" not in str(history)
    assert not list(store.rows(USER, "STORE_SALE#"))
    def paid(path, credential):
        tx = {"id": "Tx1", "status": "PAID", "paymentMethod": "CODI", "amount": Decimal(30),
              "currency": "MXN", "amountBreakdown": {"base": Decimal(30)}, "datePaid": 1800000000}
        if path == "/transaction/codi/qr/QR1":
            return {"items": [tx]}
        assert path == "/transaction/Tx1"
        return {**tx, "payableId": "QR1", "payableType": "API_CODI_QR"}
    monkeypatch.setattr(pey, "read_json", paid)
    updated = call(status)[1]["sale"]
    assert updated["status"] == "paid" and "qrString" not in updated["charge"]
    assert store.read(USER, "STORE_SALE#shopify#" + sale["id"])["payload"]["paidTotalMinor"] == 3000
    assert call(body)[1]["sale"]["status"] == "paid" and len(issued) == 1


def test_rate_limits_and_session_keys(shop):
    product, visitor, issued = shop
    original = create(visitor)
    assert call(original)[0] == 200
    for _ in range(4):
        assert call(create(visitor))[0] == 200
    assert call(create(visitor))[0] == 429
    assert call(original)[0] == 200 and len(issued) == 5
    assert call({**original, "visitor": secrets.token_hex(32)})[0] == 200
    assert len(issued) == 6


def test_stale_shop_requests_one_import_and_blocks_cart(shop, monkeypatch):
    product, visitor, issued = shop
    row = store.read(USER, "COMMERCE")
    row["lastSyncedAt"] = demo_payments.future(-700)
    store.table().put_item(Item=row)
    imports = []
    monkeypatch.setenv("REFRESH_FUNCTION", "privateRefresh")
    class Refresh:
        def invoke(self, **kwargs):
            imports.append(kwargs)
    monkeypatch.setattr(boto3, "client", lambda name: Refresh())
    for _ in range(2):
        assert call({"action": "catalog"})[1]["refreshing"]
    assert call(basket(visitor, product))[1]["error"]["code"] == "SYNC_PENDING"
    assert len(imports) == 1 and not issued


def test_static_serving_cannot_read_runtime():
    for path in ("/app/../public_checkout.py", "/app/%2e%2e/index.html", "/app/assets/test.py", "/app//index.html"):
        assert checkout.handler({"requestContext": {"http": {"method": "GET"}}, "rawPath": path}, None)["statusCode"] == 404
