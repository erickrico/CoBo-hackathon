import base64
import json
from uuid import uuid4

import boto3
import pytest
from moto import mock_aws

import api
import auth
import catalog_store
import store

PROJECT = str(uuid4())
USER = str(uuid4())
OTHER = str(uuid4())


def token(user, project=PROJECT):
    claims = {"project_id": project, "session_id": str(uuid4()), "sub": user, "role": "authenticated"}
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return "head." + body + ".sig"


@pytest.fixture
def deployment(monkeypatch):
    monkeypatch.setenv("TABLE_NAME", "cobo")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    monkeypatch.setenv("VOLCANO_PROJECT_ID", PROJECT)
    accounts = {token(u): {"id": u, "email": u + "@example.org", "email_confirmed": True} for u in (USER, OTHER)}

    def verify(bearer):
        if bearer not in accounts:
            raise auth.unauthorized()
        return accounts[bearer]

    monkeypatch.setattr(auth, "fetch_user", verify)
    store.table.cache_clear()
    store.client.cache_clear()
    with mock_aws():
        boto3.resource("dynamodb").create_table(TableName="cobo", BillingMode="PAY_PER_REQUEST",
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
            AttributeDefinitions=[{"AttributeName": k, "AttributeType": "S"} for k in ("pk", "sk")])
        yield list(accounts)
    store.table.cache_clear()
    store.client.cache_clear()


def rpc(route, bearer, data=None):
    result = api.handler({"routeKey": f"POST /functions/{route}/invoke", "headers": {"authorization": "Bearer " + bearer},
                          "body": json.dumps({"payload": data or {}})}, None)
    return result["statusCode"], json.loads(result["body"])


def test_auth_and_ownership(deployment):
    first, other = deployment
    assert rpc("merchant-me", token(USER))[0] == 401
    assert rpc("merchant-me", token(USER, str(uuid4())))[0] == 401
    assert rpc("merchant-settings-update", first, {"tipsEnabled": True})[0] == 409
    assert rpc("merchant-me", first)[1]["activation"]["state"] == "needs_profile"
    payload = {"businessName": "CoBo Store", "fullName": "Demo Merchant", "__volcano_auth": {"user_id": OTHER}}
    code, me = rpc("merchant-profile-upsert", first, payload)
    assert code == 200 and me["merchant"]["emailVerified"]
    assert rpc("merchant-settings-update", first, {"tipsEnabled": True})[1]["merchant"]["settings"]["tipsEnabled"]
    assert rpc("merchant-profile-upsert", first, payload)[1]["merchant"]["id"] == me["merchant"]["id"]
    assert rpc("merchant-me", other)[1]["merchant"] is None


def test_catalog_atomic_import(deployment):
    first, other = deployment
    _, data = rpc("categories-upsert", first, {"name": "Ropa"})
    cat = data["category"]["id"]
    batch = {"mode": "apply", "idempotencyKey": str(uuid4()), "items": [
        {"name": f"Camisa {i}", "priceCents": 1200, "categoryId": cat} for i in range(200)]}
    broken = {**batch, "items": [*batch["items"][:-1], {"name": "bad"}]}
    assert rpc("products-import", first, broken)[0] == 400
    assert rpc("products-list", first)[1]["products"] == []
    assert rpc("products-import", first, {**batch, "mode": "dry_run"})[1]["toCreate"] == 200
    status, result = rpc("products-import", first, batch)
    assert status == 200 and len(result["products"]) == result["toCreate"] == 200
    assert rpc("products-import", first, batch)[1] == result
    assert rpc("products-import", first, broken)[0] == 409
    assert rpc("categories-list", first)[1]["categories"][0]["productCount"] == 200
    assert rpc("categories-archive", first, {"id": cat})[0] == 409
    assert rpc("products-list", other)[1]["products"] == []
    assert rpc("products-archive", other, {"id": result["products"][0]["id"]})[0] == 404
    assert rpc("products-list", first, {"limit": 25})[1]["nextOffset"] == 25


def test_storage_gateway_and_maximum_photo(deployment, monkeypatch):
    import photos
    first, other = deployment
    monkeypatch.setenv("PHOTOS_BUCKET", "cobo-photos")
    photos.s3.cache_clear()
    bucket = photos.s3()
    bucket.create_bucket(Bucket="cobo-photos")
    status, data = rpc("products-upsert", first, {"name": "Foto", "priceCents": 100})
    assert status == 200
    product = data["product"]["id"]
    import api
    raw = {"httpMethod": "POST", "resource": "/functions/product-photo-prepare/invoke",
           "requestContext": {"domainName": "demo.example.com", "stage": "api"},
           "headers": {"Authorization": "Bearer " + first},
           "body": json.dumps({"payload": {"productId": product, "sizeBytes": photos.LIMIT, "contentType": "image/png"}})}
    upload = json.loads(api.handler(raw, None)["body"])["upload"]
    path = upload["path"]
    assert upload["url"] == "https://demo.example.com/api/storage/product-photos/" + path
    event = {"httpMethod": "POST", "methodArn": "arn:aws:execute-api:demo",
             "pathParameters": {"owner": USER, "product": product, "file": path.split("/")[-1]}}
    def effect(verb, token):
        authorization = photos.authorize_storage({**event, "httpMethod": verb,
            "headers": {"Authorization": "Bearer " + token}}, None)
        return authorization["policyDocument"]["Statement"][0]["Effect"]
    assert effect("POST", other) == effect("GET", first) == "Deny"
    assert effect("POST", first) == "Allow"
    photo = b"\x89PNG\r\n\x1a\n" + b"0" * (photos.LIMIT - 8)
    header = b'--cobo\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n'
    def stage(content):
        bucket.put_object(Bucket="cobo-photos", Key="staging/" + path,
                          Metadata={"form-type": "multipart/form-data; boundary=cobo"}, Body=header + content + b"\r\n--cobo--\r\n")
    args = {"productId": product, "path": path}
    raw.update(resource="/functions/product-photo-attach/invoke", body=json.dumps({"payload": args}))
    stage(b"invalid image")
    assert api.handler(raw, None)["statusCode"] == 400
    stage(photo)
    for _ in range(2):
        assert api.handler(raw, None)["statusCode"] == 200
    assert effect("GET", first) == "Allow"
    assert effect("GET", other) == effect("POST", first) == "Deny"
    assert bucket.get_object(Bucket="cobo-photos", Key="photos/" + path)["Body"].read() == photo
    raw.update(resource="/functions/product-photo-remove/invoke")
    assert api.handler(raw, None)["statusCode"] == 200
    assert effect("GET", first) == "Deny"


def test_optimistic_catalog_publish(deployment):
    _, old_catalog = catalog_store.load(USER)
    head, current = catalog_store.load(USER)
    assert catalog_store.publish(USER, head, current)
    assert not catalog_store.publish(USER, head, old_catalog)


def test_catalog_backfill_replay_and_conflict(deployment):
    import sys
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "migration"))
    import import_catalog
    timestamp = "2026-11-30T00:00:00Z"
    product_id = str(uuid4())
    source = {"merchants": [{"id": str(uuid4()), "user_id": USER, "full_name": "Ana CoBo",
        "business_name": "Tienda", "email": "ana@example.org", "sale_seq": 34,
        "created_at": timestamp, "updated_at": timestamp}], "products": [{"id": product_id, "user_id": USER,
        "name": "Mango", "icon": "bag", "price_cents": 1400, "track_stock": True, "stock_quantity": 4,
        "quick_access": True, "created_at": timestamp, "updated_at": timestamp}],
        "categories": [], "product_imports": []}
    plan = import_catalog.translate(source)
    import_catalog.migrate(plan)
    assert rpc("products-list", deployment[0])[1]["products"] == []
    import_catalog.migrate(plan, apply=True)
    import_catalog.migrate(plan, apply=True)
    assert rpc("products-list", deployment[0])[1]["products"][0]["id"] == product_id
    assert rpc("products-list", deployment[1])[1]["products"] == []
    assert store.read(USER, "PROFILE")["saleSeq"] == 34
    source["products"][0]["stock_quantity"] = 5
    with pytest.raises(ValueError, match="other writes"):
        import_catalog.migrate(import_catalog.translate(source), apply=True)


def test_demo_sale_settlement_is_atomic_and_isolated(deployment, monkeypatch):
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    user, other = deployment
    rpc("merchant-profile-upsert", user, {"businessName": "Ropa", "fullName": "Ana Vega"})
    bank = {"holderName": "Ana Vega", "clabe": "012180015826225713", "entity": "PERSON",
            "ownershipConfirmed": True, "idempotencyKey": str(uuid4()), "expectedPaymentMode": "demo"}
    assert rpc("bank-account-submit", user, bank)[1]["bankAccount"]["status"] == "PENDING"
    assert rpc("bank-account-submit", user, bank)[0] == 200
    assert rpc("demo-controls", user, {"action": "activate_account"})[1]["activation"]["paymentsEnabled"]
    _, product = rpc("products-upsert", user, {"name": "Camisa", "priceCents": 700, "stockQuantity": 6, "trackStock": True})
    ident = product["product"]["id"]
    intent = {"kind": "itemized", "items": [{"productId": ident, "quantity": 2}],
              "idempotencyKey": str(uuid4()), "expectedPaymentMode": "demo"}
    status, result = rpc("sales-create", user, intent)
    assert status == 200 and result["sale"]["totalCents"] == 1400
    assert result["sale"]["charge"]["qrString"].startswith("DEMO-NOT-PAYABLE:")
    assert rpc("sales-create", user, intent)[1] == result
    assert rpc("sales-create", user, {**intent, "concept": "Another sale"})[0] == 409
    second = rpc("sales-create", user, {**intent, "idempotencyKey": str(uuid4())})[1]["sale"]
    first_id = result["sale"]["id"]
    assert rpc("sales-get", other, {"saleId": first_id})[0] == 404
    assert len(rpc("sales-pending", user)[1]["open"]) == 2
    assert rpc("sales-cancel", user, {"saleId": first_id})[1]["cancellation"]["providerQrRevoked"] is False
    simulated = rpc("demo-controls", user, {"action": "simulate_payment", "saleId": first_id})
    assert simulated[1]["sale"]["status"] == "cancelled"
    state = rpc("sales-get", user, {"saleId": first_id})[1]["sale"]
    assert state["status"] == "paid" and state["paymentIssues"] == ["paid_after_cancel"]
    assert rpc("sales-get", user, {"saleId": first_id})[1]["sale"] == state
    assert rpc("sales-get", user, {"saleId": second["id"]})[1]["sale"]["status"] == "awaiting_payment"
    rpc("demo-controls", user, {"action": "simulate_payment", "saleId": first_id})
    assert "duplicate_payment" in rpc("sales-get", user, {"saleId": first_id})[1]["sale"]["paymentIssues"]
    assert rpc("products-list", user)[1]["products"][0]["stockQuantity"] == 4
    assert sorted(event["kind"] for event in store.rows(USER, "OUTBOX#")) == ["activation_active", "duplicate_payment", "payment_received"]
    report = rpc("sales-report", user, {"period": {"kind": "day", "date": state["createdAt"][:10], "timeZone": "UTC"},
                                        "includeCategorySummary": True, "limit": 1})[1]
    assert report["summary"]["paid"]["totalCents"] == report["summary"]["pending"]["totalCents"] == 1400
    assert report["categorySummary"]["buckets"][0]["key"] == "uncategorized"
    assert report["nextCursor"] == "n2"
    monkeypatch.setenv("PAYMENT_MODE", "unconfigured")
    assert rpc("demo-controls", user, {"action": "activate_account"})[0] == 501
    assert rpc("sales-get", user, {"saleId": first_id})[0] == 404


def test_configured_demo_bank_transition_survives_repeated_reads(deployment, monkeypatch):
    from demo_payments import future
    monkeypatch.setenv("PAYMENT_MODE","demo")
    monkeypatch.setenv("DEMO_AUTO_ACTIVATE_SECONDS","60")
    user = deployment[0]
    rpc("merchant-profile-upsert", user, {"businessName":"Flor","fullName":"Ana Vega"})
    result = rpc("bank-account-submit", user, {"expectedPaymentMode":"demo","holderName":"Ana Vega","entity":"PERSON",
        "clabe":"012180015826225713","ownershipConfirmed":True,"idempotencyKey":str(uuid4())})
    assert result[1]["bankAccount"]["status"] == "PENDING"
    bank = store.read(USER,"BANK#demo")
    assert bank["dueGroup"] == "demo-bank"
    bank["dueAt"] = future(-2)
    store.table().put_item(Item=bank)
    assert rpc("merchant-me", user)[1]["activation"]["paymentsEnabled"]
    assert rpc("merchant-me", user)[1]["bankAccount"]["status"] == "ACTIVE"
    assert len(list(store.rows(USER,"OUTBOX#activation_active#"))) == 1
