from types import SimpleNamespace
from uuid import uuid4

import devices
import push_delivery
import store
from common import now
from test_merchant_api import deployment, USER, OTHER, rpc


def test_device_transfer_and_per_device_retry(deployment, monkeypatch):
    merchant, other = deployment
    monkeypatch.setenv("PUSH_ENABLED", "true")
    monkeypatch.setenv("PUSH_ENVIRONMENTS", "sandbox")
    a, b = "a" * 64, "b" * 64
    def register(token, who=merchant):
        result = rpc("devices-register", who, {"apnsToken": token, "environment": "sandbox"})
        assert result[0] == 200 and result[1]["push"]["environmentAccepted"]
        return result[1]["device"]["id"]
    id_a, id_b = register(a), register(b)
    assert register(a.upper()) == id_a
    notice = devices.outbox(USER, "activation#1", "activation_active", True)
    store.table().put_item(Item=notice)
    calls = []
    def send(device, record, payload, expires):
        calls.append(device["id"])
        assert payload["cobo"] == {"v": 1, "kind": "activation_active", "route": "account"}
        assert record["id"] == notice["id"]
        return "sent" if device["id"] == id_a else "retry" if calls.count(id_b) == 1 else "invalid_token"
    monkeypatch.setattr(push_delivery, "send", send)
    ctx = SimpleNamespace(get_remaining_time_in_millis=lambda: 50000)
    push_delivery.process(USER, notice["sk"], ctx)
    deferred = store.read(USER, notice["sk"])
    assert deferred["state"] == "pending"
    deferred["dueAt"] = now()
    store.table().put_item(Item=deferred)
    push_delivery.process(USER, notice["sk"], ctx)
    assert calls.count(id_a) == 1 and calls.count(id_b) == 2
    assert store.read(USER, notice["sk"])["state"] == "sent"
    assert store.read(USER, "DEVICE#" + id_b)["enabled"] is False
    assert register(b) == id_b and store.read(USER, "DEVICE#" + id_b)["enabled"]
    assert register(a, other) == id_a and store.read(USER, "DEVICE#" + id_a) is None
    assert store.read(OTHER, "DEVICE#" + id_a)["apnsToken"] == a


def test_unpaid_sale_suppresses_push(deployment):
    ident = str(uuid4())
    target = "SALE#demo#t#" + ident
    store.table().put_item(Item={**store.key(USER, "SALE_ID#" + ident), "target": target})
    store.table().put_item(Item={**store.key(USER, target), "sale": {"demo": True, "id": ident, "number": 12, "status": "awaiting_payment"}})
    assert push_delivery.notification(USER, devices.outbox(USER, "example", "payment_received", True, ident)) is None


def test_account_erasure_resumes_and_removes_only_owner_versions(deployment, monkeypatch):
    import boto3
    import account_cleanup
    import photos

    merchant, other = deployment
    bucket = "fixture-private-uploads"
    monkeypatch.setenv("PHOTOS_BUCKET", bucket)
    photos.s3.cache_clear()
    s3 = boto3.client("s3")
    s3.create_bucket(Bucket=bucket)
    s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    for owner in (USER, OTHER):
        for prefix in ("photos/", "staging/"):
            for _ in range(2):
                s3.put_object(Bucket=bucket, Key=prefix + owner + "/private.jpg", Body=b"fixture")
    rpc("merchant-profile-upsert", merchant, {"businessName": "Ropa", "fullName": "Ana Vega"})
    rpc("devices-register", merchant, {"apnsToken": "d"*64, "environment": "sandbox"})
    product = rpc("products-upsert", merchant, {"name": "Camisa", "priceCents": 200})[1]["product"]
    store.table().put_item(Item={**store.key(USER, "SALE#demo#test"), "sale": {"number": 12}})
    assert rpc("account-delete", merchant, {"confirm": False})[0] == 400
    account_cleanup.start(USER)
    assert rpc("merchant-profile-upsert", merchant, {"businessName": "Changed", "fullName": "Ana Vega"})[0] == 409
    assert rpc("account-delete", merchant, {"confirm": True}) == (200, {"deleted": True, "photosRemoved": 0})
    assert store.read(USER, "PROFILE")["email"] is None and list(store.rows(USER, "DEVICE#")) == []
    assert store.read(USER, "SALE#demo#test") is not None
    assert rpc("products-list", merchant)[1]["products"] == []
    assert len(s3.list_object_versions(Bucket=bucket)["Versions"]) == 4
    assert all(OTHER in version["Key"] for version in s3.list_object_versions(Bucket=bucket)["Versions"])
    photos.s3.cache_clear()
