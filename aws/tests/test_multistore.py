"""A merchant can use several connector identities, but only one payment ledger."""
import json
from uuid import uuid4

import pytest

import commerce
import commerce_sales
import commerce_stores as stores
import store
import store_connector
from common import ApiError, now
from test_merchant_api import deployment, USER, OTHER, rpc


@pytest.fixture
def mall(deployment, monkeypatch):
    owner, other = deployment
    for flag in ("CONNECTOR_ENABLED", "SHOPIFY_ENABLED", "WOOCOMMERCE_ENABLED"):
        monkeypatch.setenv(flag, "true")
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    for bearer in deployment:
        assert rpc("merchant-profile-upsert", bearer, {"fullName": "Ana Vega", "businessName": "CoBo"})[0] == 200
    rpc("bank-account-submit", owner, {"holderName": "Ana Vega", "clabe": "012180015826225713", "entity": "PERSON",
        "ownershipConfirmed": True, "idempotencyKey": str(uuid4()), "expectedPaymentMode": "demo"})
    rpc("demo-controls", owner, {"action": "activate_account"})
    requests = []

    def remote(path, data, **kwargs):
        requests.append((path, data))
        if path.endswith("/start"):
            return {"authorizeUrl": "https://fixture.example/auth", "callbackUrl": "https://merchant.example/callback"}
        if path == "/v1/validate":
            return {"valid": True, "checkedAt": now()}
        if path.startswith("/v1/sales"):
            return {"saleId": data["saleId"], "state": "synced", "orderId": "order-" + data["merchantId"],
                    "saleRevision": 2, "catalogRevision": 1}
        return {}

    monkeypatch.setattr(store_connector, "request", remote)
    origins = [("shopify", "uno.myshopify.com"), ("woocommerce", "https://dos.example"), ("woocommerce", "https://tres.example/tienda"),
               ("shopify", "cuatro.myshopify.com")]
    events = []
    for n, (provider, address) in enumerate(origins, 1):
        field = stores.FIELDS[provider]
        commerce.start(USER, provider, {field: address, "multiStore": True})
        req = requests[-1][1]
        # Deliberately identical product IDs, variant IDs and names across stores.
        variant = {"productId": "48", "variantId": "V42", "inventoryItemId": "INV42", "productTitle": "Café", "options": [],
                   "type": "simple", "variationId": None, "tracked": True, "taxable": False, "published": True, "available": True,
                   "stockOwnership": "self", "backorders": False, "stockQuantity": 3, "priceCents": 100 * n}
        conn = {field: address, "connectionVersion": 1, "connectionRevision": 1, "state": "connected", "currency": "MXN",
                "defaultLocation": {"id": "L" + str(n), "eligible": True, "name": "Tienda"}, "lastSyncedAt": now()}
        event = {"type": "catalog", "merchantId": req["merchantId"], field: address, "connectionVersion": 1, "eventId": str(uuid4()),
                 "connection": conn, "attemptId": req["attemptId"], "complete": True, "catalogRevision": 1, "variants": [variant]}
        assert commerce.apply_event(provider, event, "catalog-" + str(n))
        events.append(event)
    products = rpc("products-list", owner)[1]["products"]
    assert len(products) == len({p["id"] for p in products}) == 4
    cart = {"kind": "itemized", "expectedPaymentMode": "demo", "idempotencyKey": str(uuid4()),
            "items": [{"productId": product["id"], "quantity": 2} for product in products]}
    return owner, other, requests, events, cart


def settle(owner, cart):
    code, result = rpc("sales-create", owner, cart)
    assert code == 200, result
    sale = result["sale"]
    assert rpc("sales-create", owner, cart)[1]["sale"]["id"] == sale["id"]
    assert len(list(store.rows(USER, "SALE#"))) == 1
    assert not list(store.rows(USER, "STORE_SALE#"))
    assert sale["charge"]["qrString"].startswith("DEMO-NOT-PAYABLE:")
    rpc("demo-controls", owner, {"action": "simulate_payment", "saleId": sale["id"]})
    result = rpc("sales-get", owner, {"saleId": sale["id"]})[1]["sale"]
    assert result["status"] == "paid"
    return result


def test_four_stores_one_qr_four_balanced_orders_and_independent_dispatch(mall):
    owner, _, requests, events, cart = mall
    sale = settle(owner, cart)
    assert sale["totalCents"] == 2000
    assert len(sale["storeOrders"]) == 4
    validations = [body for path, body in requests if path == "/v1/validate"]
    assert {v["storeUrl"] for v in validations} == {"https://dos.example", "https://tres.example/tienda"}
    assert all(len(v["lines"]) == 1 for v in validations)
    orders = list(store.rows(USER, "STORE_SALE#"))
    payloads = [o["payload"] for o in orders]
    assert len(orders) == len({p["merchantId"] for p in payloads}) == 4
    assert len({p["paymentId"] for p in payloads}) == 1
    assert {p["saleId"] for p in payloads} == {sale["id"]}
    assert sum(p["paidTotalMinor"] for p in payloads) == sale["totalCents"]
    for entry in orders:
        provider, payload = entry["dueGroup"], entry["payload"]
        index = next(i for i, event in enumerate(events) if event["merchantId"] == payload["merchantId"])
        assert payload[stores.FIELDS[provider]] == events[index][stores.FIELDS[provider]]
        assert len(payload["lines"]) == 1
        assert payload["lines"][0]["unitPriceMinor"] == (index + 1) * 100
        assert payload["paidTotalMinor"] == (index + 1) * 200
        assert commerce_sales.dispatch_one(USER, provider, entry["sk"])
        assert not commerce_sales.dispatch_one(USER, provider, entry["sk"])
    result = rpc("sales-get", owner, {"saleId": sale["id"]})[1]["sale"]
    assert all(o["state"] == "synced" for o in result["storeOrders"])
    assert len([p for path, p in requests if path == "/v1/sales"]) == 4
    assert rpc("sales-create", owner, {**cart, "idempotencyKey": str(uuid4())})[0] == 409


def test_scope_cannot_cross_merchants_or_replace_a_sibling(mall, monkeypatch):
    owner, other, requests, events, cart = mall
    ids = [e["merchantId"] for e in events]
    assert ids[0] == USER and len(set(ids)) == 4
    state = commerce.status(USER, "woocommerce", True)["woocommerce"]
    assert state["multiStore"] and {s["storeId"] for s in state["stores"]} == set(ids[1:3])
    assert all(s["productCount"] == 1 for s in state["stores"])
    assert commerce.status(OTHER, "woocommerce", True)["woocommerce"]["stores"] == []
    assert not rpc("products-list", other)[1]["products"]
    with pytest.raises(ApiError):
        commerce.start(OTHER, "woocommerce", {"multiStore": True, "storeUrl": events[1]["storeUrl"]})
    with pytest.raises(ApiError):
        commerce.apply_event("woocommerce", {**events[1], "merchantId": ids[2], "eventId": str(uuid4())}, "misroute")
    monkeypatch.setenv("STORE_PROVIDER", "woocommerce")
    for op in ("status", "refresh", "disconnect"):
        result = commerce.merchant({"resource": "/functions/woocommerce-" + op + "/invoke",
            "headers": {"Authorization": "Bearer " + other}, "body": json.dumps({"payload": {"storeId": ids[1], "multiStore": True}})}, None)
        assert result["statusCode"] == 400
    commerce.stop(USER, "woocommerce", ids[1])
    assert requests[-1] == ("/v1/disconnect", {"merchantId": ids[1]})
    assert not commerce.apply_event("woocommerce", {**events[1], "eventId": str(uuid4())}, "after-stop")
    assert len([p for p in rpc("products-list", owner)[1]["products"] if not p["archived"]]) == 3
    assert rpc("sales-create", owner, cart)[0] == 409
    assert not list(store.rows(USER, "SALE#"))
    assert len(commerce.status(USER, "woocommerce", True)["woocommerce"]["stores"]) == 1


def test_one_failure_does_not_duplicate_other_orders_and_callback_is_scoped(mall, monkeypatch):
    owner, _, requests, events, cart = mall
    sale = settle(owner, cart)
    original = store_connector.request
    target = events[1]["merchantId"]
    def interrupted(path, body, **kwargs):
        if path == "/v1/sales" and body["merchantId"] == target:
            raise store_connector.unavailable()
        return original(path, body, **kwargs)
    monkeypatch.setattr(store_connector, "request", interrupted)
    for entry in list(store.rows(USER, "STORE_SALE#")):
        assert commerce_sales.dispatch_one(USER, entry["dueGroup"], entry["sk"])
    sk = stores.order_key("woocommerce", sale["id"], target)
    failed = store.read(USER, sk)
    assert failed["state"] == "unknown"
    assert len([o for o in store.rows(USER, "STORE_SALE#") if o["state"] == "synced"]) == 3
    failed["dueAt"] = now()
    store.table().put_item(Item=failed)
    assert commerce_sales.dispatch_one(USER, "woocommerce", sk)
    assert requests[-1] == ("/v1/sales/retry", failed["payload"])
    assert not commerce_sales.dispatch_one(USER, "woocommerce", sk)
    event = {**events[2], "eventId": str(uuid4()), "type": "sale_result", "saleId": sale["id"],
             "state": "synced", "orderId": "order-" + events[2]["merchantId"], "saleRevision": 3}
    assert commerce.apply_event("woocommerce", event, "order-ack")
    assert commerce.apply_event("woocommerce", event, "order-ack")
    assert len(list(store.rows(USER, "STORE_SALE#"))) == 4
    assert len(list(store.rows(USER, "SALE#"))) == 1


def test_one_rejected_validation_blocks_the_entire_charge(mall, monkeypatch):
    owner, _, requests, events, cart = mall
    original = store_connector.request
    def invalid(path, data, **kwargs):
        if data.get("merchantId") == events[2]["merchantId"]:
            return {"valid": False, "checkedAt": now()}
        return original(path, data, **kwargs)
    monkeypatch.setattr(store_connector, "request", invalid)
    assert rpc("sales-create", owner, cart)[0] == 409
    assert not list(store.rows(USER, "SALE#"))
    assert not list(store.rows(USER, "STORE_SALE#"))



def test_pending_cart_reserves_stock_and_catalog_total_must_match(mall):
    owner, _, _, _, cart = mall
    assert rpc("sales-create", owner, {**cart, "expectedTotalCents": 1999})[0] == 409
    assert not list(store.rows(USER, "SALE#"))
    first = {**cart, "expectedTotalCents": 2000}
    code, sale = rpc("sales-create", owner, first)
    assert code == 200 and sale["sale"]["totalCents"] == 2000
    assert rpc("sales-create", owner, first)[1]["sale"]["id"] == sale["sale"]["id"]
    assert rpc("sales-create", owner, {**first, "idempotencyKey": str(uuid4())})[0] == 409
    assert len(list(store.rows(USER, "SALE#"))) == 1
    assert not list(store.rows(USER, "STORE_SALE#"))
