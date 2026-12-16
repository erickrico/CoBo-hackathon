import base64
import json
import time
from uuid import uuid4

import pytest

import commerce
import commerce_sales
import store
import store_connector
from common import now
from test_merchant_api import deployment, USER, rpc


@pytest.mark.parametrize("provider", ["shopify", "woocommerce"])
def test_connect_catalog_checkout_and_replay(deployment, monkeypatch, provider):
    bearer = deployment[0]
    monkeypatch.setenv("STORE_PROVIDER", provider)
    monkeypatch.setenv("CONNECTOR_ENABLED", "true")
    monkeypatch.setenv(provider.upper() + "_ENABLED", "true")
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    callback_path = "/api/functions/" + provider + "-bridge/invoke"
    monkeypatch.setenv("CALLBACK_PATH", callback_path)
    monkeypatch.setattr(store_connector, "secret", lambda direction: b"test-directional-key")
    rpc("merchant-profile-upsert", bearer, {"fullName": "Ana Vega", "businessName": "Ropa"})
    field = commerce.FIELDS[provider]
    domain = "fixture.myshopify.com" if provider == "shopify" else "https://fixture.example/shop"
    observed = []
    def request(path, data, **options):
        observed.append((path, data))
        if path.endswith("start"):
            return {"authorizeUrl": "https://fixture.example/auth", "callbackUrl": "https://api.example/callback"}
        if path == "/v1/validate":
            return {"valid": True, "checkedAt": now()}
        if path == "/v1/sales":
            return {"saleId": data["saleId"], "saleRevision": 2, "catalogRevision": 1, "state": "synced", "orderId": "fixture-order"}
        return {}
    monkeypatch.setattr(store_connector, "request", request)

    def merchant(action, data, actor=bearer):
        result = commerce.merchant({"resource": "/functions/" + provider + "-" + action + "/invoke",
            "headers": {"Authorization": "Bearer " + actor}, "body": json.dumps({"payload": data})}, None)
        return result["statusCode"], json.loads(result["body"])

    def callback(event):
        stamp = str(int(time.time()))
        body = json.dumps(event).encode()
        hdr = {"x-cobo-timestamp": stamp, "x-cobo-request-id": event["eventId"], "x-cobo-signature": store_connector.signature(
            b"test-directional-key", stamp, event["eventId"], callback_path, body)}
        result = commerce.callback({"headers": hdr, "isBase64Encoded": True, "body": base64.b64encode(body).decode()}, None)
        return result["statusCode"], json.loads(result["body"])

    assert merchant("connect", {field: domain})[0] == 200
    attempt = observed[-1][1]["attemptId"]
    conn = {field: domain, "connectionVersion": 1, "connectionRevision": 1, "state": "connected", "currency": "MXN",
        "defaultLocation": {"id": "L1", "eligible": True, "name": "Almacén"}, "lastSyncedAt": now(), "pendingFinalization": True}
    event = {"type": "connection", "merchantId": USER, field: domain, "connectionVersion": 1, "eventId": str(uuid4()),
             "connection": conn, "attemptId": attempt}
    assert callback({**event, "eventId": str(uuid4()), "attemptId": str(uuid4())}) == (200, {"accepted": False})
    assert callback(event) == callback(event) == (200, {"accepted": True})
    assert callback({**event, "type": "catalog"})[0] == 409
    variant = {"productId": "48", "variantId": "V42", "inventoryItemId": "INV42", "productTitle": "Camisa", "options": [],
               "type": "simple", "variationId": None, "tracked": True, "taxable": False, "published": True, "available": True,
               "stockOwnership": "self", "backorders": False, "stockQuantity": 3, "priceCents": 100}
    complete = {**event, "type": "catalog", "eventId": str(uuid4()), "connection": {**conn, "connectionRevision": 2,
                "pendingFinalization": False}, "complete": True, "catalogRevision": 1, "variants": [variant]}
    assert callback(complete)[0] == 200
    product = rpc("products-list", bearer)[1]["products"][0]
    assert product["external"]["source"] == provider
    assert merchant("status", {})[1][provider]["verifiedBinding"]
    assert merchant("status", {}, actor=deployment[1])[1][provider]["productCount"] == 0
    assert rpc("products-archive", bearer, {"id": product["id"]})[0] == 409
    rpc("bank-account-submit", bearer, {"holderName": "Ana Vega", "clabe": "012180015826225713", "entity": "PERSON",
        "ownershipConfirmed": True, "idempotencyKey": str(uuid4()), "expectedPaymentMode": "demo"})
    rpc("demo-controls", bearer, {"action": "activate_account"})
    cart = {"kind": "itemized", "items": [{"productId": product["id"], "quantity": 2}],
            "expectedPaymentMode": "demo", "idempotencyKey": str(uuid4())}
    code, result = rpc("sales-create", bearer, cart)
    assert code == 200, result
    sale_id = result["sale"]["id"]
    assert not list(store.rows(USER, "STORE_SALE#"))
    rpc("demo-controls", bearer, {"action": "simulate_payment", "saleId": sale_id})
    assert rpc("sales-get", bearer, {"saleId": sale_id})[1]["sale"]["status"] == "paid"
    sk = "STORE_SALE#" + provider + "#" + sale_id
    order = store.read(USER, sk)
    assert order["payload"]["paidTotalMinor"] == 200 and order["payload"]["isDemo"]
    assert commerce_sales.dispatch_one(USER, provider, sk)
    assert not commerce_sales.dispatch_one(USER, provider, sk)
    assert len([r for r in observed if r[0] == "/v1/sales"]) == 1
    assert rpc("sales-create", bearer, {**cart, "idempotencyKey": str(uuid4())})[0] == 409
    assert rpc("products-list", bearer)[1]["products"][0]["stockQuantity"] == 3
    assert merchant("disconnect", {})[1][provider]["state"] == "disconnected"
    assert callback(event) == (200, {"accepted": False})
    assert callback({**complete, "eventId": str(uuid4()), "catalogRevision": 2}) == (200, {"accepted": False})


def connected_fixture(deployment, monkeypatch, provider):
    monkeypatch.setenv("STORE_PROVIDER", provider)
    monkeypatch.setenv("CONNECTOR_ENABLED", "true")
    rpc("merchant-profile-upsert", deployment[0], {"fullName": "Ana Vega", "businessName": "Ropa"})
    calls = []
    def remote(path, payload, **kwargs):
        calls.append((path, payload))
        return {"authorizeUrl": "https://store.example/auth", "callbackUrl": "https://app.example/callback"}
    monkeypatch.setattr(store_connector, "request", remote)
    field = commerce.FIELDS[provider]
    domain = "fixture.myshopify.com" if provider == "shopify" else "https://fixture.example"
    commerce.start(USER, provider, {field: domain})
    attempt = store.read(USER, "COMMERCE")["attempt"]
    conn = {field: domain, "connectionVersion": 1, "connectionRevision": 1, "state": "connected", "currency": "MXN",
            "defaultLocation": {"id": "L1", "eligible": True, "name": "Main"}}
    variant = {"productId": "48", "variantId": "V42", "inventoryItemId": "INV42", "productTitle": "Camisa", "options": [],
               "type": "simple", "variationId": None, "tracked": True, "taxable": False, "published": True, "available": True,
               "stockOwnership": "self", "backorders": False, "stockQuantity": 3, "priceCents": 100}
    event = {"type": "catalog", "merchantId": USER, field: domain, "connectionVersion": 1, "eventId": str(uuid4()),
             "connection": conn, "attemptId": attempt, "complete": True, "catalogRevision": 1, "variants": [variant]}
    assert commerce.apply_event(provider, event, "initial")
    assert rpc("products-upsert", deployment[0], {"name": "Local", "priceCents": 100, "icon": "shirt"})[0] == 200
    assert rpc("categories-upsert", deployment[0], {"name": "Manual category", "icon": "bag"})[0] == 200
    return calls, event


@pytest.mark.parametrize("provider", ["shopify", "woocommerce"])
def test_disconnect_archives_all_catalog_releases_both_statuses_and_rejects_stale_callbacks(deployment, monkeypatch, provider):
    import catalog_store
    calls, event = connected_fixture(deployment, monkeypatch, provider)
    sale = {**store.key(USER, "SALE#live#paid"), "sale": {"id": "paid", "status": "paid", "items": []}}
    store.table().put_item(Item=sale)
    result = commerce.stop(USER, provider)[provider]
    assert calls[-1][0] == "/v1/disconnect"
    assert result["productCount"] == 0 and not result["verifiedBinding"]
    for source in commerce.FIELDS:
        authority = commerce.status(USER, source)[source]["commerce"]
        assert authority == {"activeProvider": None, "canSwitchProvider": True, "disconnectBlockedReason": None}
    assert all(p["archived"] for domain in catalog_store.load(USER)[1].values() for p in domain.values())
    assert store.read(USER, sale["sk"]) == sale
    assert not commerce.apply_event(provider, {**event, "eventId": str(uuid4()), "catalogRevision": 2}, "late")
    before = len(calls)
    commerce.stop(USER, provider)
    assert len(calls) == before, "Repeated disconnect is an idempotent no-op"
    other = "woocommerce" if provider == "shopify" else "shopify"
    other_domain = "https://other.example" if other == "woocommerce" else "other.myshopify.com"
    commerce.start(USER, other, {commerce.FIELDS[other]: other_domain})
    assert commerce.status(USER, provider)[provider]["commerce"]["activeProvider"] == other
    assert not commerce.apply_event(provider, {**event, "eventId": str(uuid4())}, "late-other")


@pytest.mark.parametrize("provider", ["shopify", "woocommerce"])
def test_disconnect_remote_failure_keeps_binding_and_catalog_then_retry_releases(deployment, monkeypatch, provider):
    from common import ApiError
    import catalog_store
    calls, _ = connected_fixture(deployment, monkeypatch, provider)
    original = store_connector.request
    def fail(*args, **kwargs):
        raise ApiError(503, "TEST", "Unavailable")
    monkeypatch.setattr(store_connector, "request", fail)
    with pytest.raises(ApiError):
        commerce.stop(USER, provider)
    assert store.read(USER, "COMMERCE")["verified"]
    assert not store.read(USER, "COMMERCE").get("released")
    assert all(not p["archived"] for p in catalog_store.load(USER)[1]["products"].values())
    with pytest.raises(ApiError):
        commerce.start(USER, provider, {commerce.FIELDS[provider]: "fixture.myshopify.com" if provider == "shopify" else "https://fixture.example"})
    monkeypatch.setattr(store_connector, "request", original)
    assert commerce.stop(USER, provider)[provider]["commerce"]["canSwitchProvider"]


@pytest.mark.parametrize("kind", ["pending_checkout", "pending_sales_sync"])
def test_disconnect_refuses_pending_work_before_remote_call(deployment, monkeypatch, kind):
    from common import ApiError
    calls, _ = connected_fixture(deployment, monkeypatch, "shopify")
    if kind == "pending_checkout":
        record = {**store.key(USER, "SALE#live#open"), "sale": {"status": "awaiting_payment", "items": []}}
    else:
        record = {**store.key(USER, "STORE_SALE#shopify#pending"), "state": "unknown"}
    store.table().put_item(Item=record)
    with pytest.raises(ApiError) as error:
        commerce.stop(USER, "shopify")
    assert error.value.body["error"]["details"]["reason"] == kind
    assert not any(path == "/v1/disconnect" for path, _ in calls)
    assert store.read(USER, record["sk"]) == record


@pytest.mark.parametrize("provider", ["shopify", "woocommerce"])
def test_same_store_reconnect_restores_catalog_only_after_fresh_authorization(deployment, monkeypatch, provider):
    _, old = connected_fixture(deployment, monkeypatch, provider)
    field = commerce.FIELDS[provider]
    released = commerce.stop(USER, provider)
    assert released["commerce"]["canSwitchProvider"] and released[provider]["productCount"] == 0
    commerce.start(USER, provider, {field: old[field]})
    assert not commerce.status(USER, provider)[provider]["verifiedBinding"]
    fresh = {**old, "eventId": str(uuid4()), "attemptId": store.read(USER, "COMMERCE")["attempt"]}
    assert fresh["attemptId"] != old["attemptId"]
    assert commerce.apply_event(provider, fresh, "fresh")
    restored = commerce.status(USER, provider)
    assert restored["commerce"]["activeProvider"] == provider
    assert restored[provider]["verifiedBinding"] and restored[provider][field] == old[field]
    assert restored[provider]["productCount"] == 1
    for attempt in (old["attemptId"], None):
        stale = {**old, "eventId": str(uuid4()), "attemptId": attempt, "catalogRevision": 100}
        assert not commerce.apply_event(provider, stale, "stale")


def test_disconnect_fences_parallel_disconnect_and_catalog_callback(deployment, monkeypatch):
    from common import ApiError
    _, event = connected_fixture(deployment, monkeypatch, "shopify")
    def remote(path, payload, **kwargs):
        with pytest.raises(ApiError) as error:
            commerce.stop(USER, "shopify")
        assert error.value.body["error"]["code"] == "OPERATION_IN_PROGRESS"
        assert not commerce.apply_event("shopify", {**event, "eventId": str(uuid4()), "catalogRevision": 2}, "racing")
        return {}
    monkeypatch.setattr(store_connector, "request", remote)
    assert commerce.stop(USER, "shopify")["shopify"]["commerce"]["canSwitchProvider"]


def test_disconnect_catalog_publish_retries_concurrent_catalog_write(deployment, monkeypatch):
    import catalog_store
    _, _ = connected_fixture(deployment, monkeypatch, "woocommerce")
    publish = catalog_store.publish
    raced = []
    def publish_after_write(user, head, catalog, *args, **kwargs):
        if not raced:
            raced.append(True)
            assert rpc("products-upsert", deployment[0], {"name": "Concurrent local", "priceCents": 200, "icon": "shirt"})[0] == 200
        return publish(user, head, catalog, *args, **kwargs)
    monkeypatch.setattr(catalog_store, "publish", publish_after_write)
    assert commerce.stop(USER, "woocommerce")["woocommerce"]["commerce"]["canSwitchProvider"]
    assert all(item["archived"] for item in catalog_store.load(USER)[1]["products"].values())


def test_checkout_cannot_race_first_disconnect_fence(deployment, monkeypatch):
    from common import ApiError
    calls, _ = connected_fixture(deployment, monkeypatch, "shopify")
    original = commerce.disconnect_blocker
    scanned = []
    def blocker(user):
        reason = original(user)
        if not scanned:
            scanned.append(True)
            store.table().update_item(Key=store.key(user, "PROFILE"), UpdateExpression="SET saleSeq=:seq",
                                      ExpressionAttributeValues={":seq": 1})
            store.table().put_item(Item={**store.key(user, "SALE#live#raced"), "sale": {"status": "awaiting_payment"}})
        return reason
    monkeypatch.setattr(commerce, "disconnect_blocker", blocker)
    with pytest.raises(ApiError):
        commerce.stop(USER, "shopify")
    assert not any(path == "/v1/disconnect" for path, _ in calls)
    assert not store.read(USER, "COMMERCE").get("disconnecting")


def test_local_and_quick_checkout_are_fenced_during_disconnect(deployment, monkeypatch):
    from common import ApiError
    connected_fixture(deployment, monkeypatch, "shopify")
    before = commerce_sales.validate(USER, [], {}, "none")
    assert before["ConditionCheck"]["ConditionExpression"] == "revision=:r"
    def remote(*args, **kwargs):
        for lines in ([], [{"external": None}]):
            with pytest.raises(ApiError) as error:
                commerce_sales.validate(USER, lines, {}, "none")
            assert error.value.body["error"]["code"] == "COMMERCE_DISCONNECT_IN_PROGRESS"
        assert not store.transact([before])
        return {}
    monkeypatch.setattr(store_connector, "request", remote)
    commerce.stop(USER, "shopify")


def test_terminal_imported_sale_needs_verified_unpaid_qr_not_end_of_watch(deployment, monkeypatch):
    from demo_payments import future
    from common import ApiError
    calls, _ = connected_fixture(deployment, monkeypatch, "shopify")
    record = {**store.key(USER, "SALE#live#test"), "watchUntil": future(86400), "dueAt": future(60),
              "sale": {"id": "test", "number": 9, "totalCents": 690, "status": "cancelled",
                       "items": [{"external": {"source": "shopify"}}], "charge": {"status": "expired", "expiresAt": future(-600)}}}
    for verified in (None, future(-660), future(-310)):
        if verified:
            record["unpaidCheckedAt"] = verified
        store.table().put_item(Item=record)
        blocker = commerce.status(USER, "shopify")["shopify"]["commerce"]["disconnectBlocker"]
        with pytest.raises(ApiError) as exc:
            commerce.stop(USER, "shopify")
        assert exc.value.body["error"]["details"] == blocker
        assert blocker["saleNumber"] == 9 and blocker["saleId"] == "test" and blocker["amountCents"] == 690
        assert blocker["action"] == "wait_for_reconciliation"
        assert not any(path == "/v1/disconnect" for path, _ in calls)
    record["unpaidCheckedAt"] = now()
    store.table().put_item(Item=record)
    assert commerce.stop(USER, "shopify")["shopify"]["commerce"]["canSwitchProvider"]
    assert store.read(USER, record["sk"]) == record


def test_late_confirmed_store_sale_is_fenced_or_flagged_for_original_store(deployment, monkeypatch):
    _, event = connected_fixture(deployment, monkeypatch, "shopify")
    sale = {"id": "late", "number": 9, "paymentIssues": [], "totalCents": 690, "subtotalCents": 690,
            "tipCents": 0, "demo": False, "paidAt": now(), "items": [{"productId": "a", "name": "A",
            "unitPriceCents": 690, "quantity": 1, "external": {"source": "shopify", "shopDomain": event["shopDomain"],
            "productId": "1", "connectionVersion": 1, "locationId": "L1"}}]}
    before = commerce_sales.settlement_intent(USER, sale, "tx", True)
    assert commerce.stop(USER, "shopify")["shopify"]["state"] == "disconnected"
    assert not store.transact(before)
    assert store.transact(commerce_sales.settlement_intent(USER, sale, "tx", True))
    assert sale["paymentIssues"] == ["late_payment_store_review"]
    assert not list(store.rows(USER, "STORE_SALE#"))

def test_installed_client_reads_release_at_top_level_even_with_woo_disabled(deployment, monkeypatch):
    connected_fixture(deployment, monkeypatch, "shopify")
    def request(provider, operation, enabled):
        monkeypatch.setenv("STORE_PROVIDER", provider)
        monkeypatch.setenv("CONNECTOR_ENABLED", enabled)
        result = commerce.merchant({"resource": "/functions/" + provider + "-" + operation + "/invoke",
                                   "headers": {"Authorization": "Bearer " + deployment[0]},
                                   "body": '{"payload":{}}'}, None)
        assert result["statusCode"] == 200
        payload = json.loads(result["body"])
        assert payload["commerce"] == payload[provider]["commerce"]
        return payload

    assert request("shopify", "status", "true")["commerce"]["activeProvider"] == "shopify"
    released = {"activeProvider": None, "canSwitchProvider": True, "disconnectBlockedReason": None}
    assert request("shopify", "disconnect", "true")["commerce"] == released
    for provider, enabled in (("shopify", "true"), ("woocommerce", "false")):
        payload = request(provider, "status", enabled)
        assert payload["commerce"] == released
        assert payload[provider]["productCount"] == 0
