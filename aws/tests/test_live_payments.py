import hashlib
from decimal import Decimal
from uuid import uuid4

import pytest

import live_payments as live
import live_reconcile as poll
import pey
import pey_webhook as hook
import store
from test_merchant_api import deployment, rpc, USER
from test_pey import provider

BANK = "01JBAVWE4NS5TGXHWGMX3KH23Q"
# Synthetic CLABE with valid checksum.
CLABE = "123456789012345673"


@pytest.fixture
def pilot(provider, monkeypatch):
    monkeypatch.setenv("LEDGER_MODE", "live")
    monkeypatch.setattr(live, "secret", lambda name: {"apiKey": "fixture"})
    user = provider[0]
    rpc("merchant-profile-upsert", user, {"fullName": "Ana Vega", "businessName": "Flor"})
    bank = {"holderName": "Ana Vega", "clabe": CLABE, "entity": "PERSON", "ownershipConfirmed": True,
            "idempotencyKey": str(uuid4()), "expectedPaymentMode": "live"}
    store.table().put_item(Item={**store.key(USER, "PILOT"), "id": str(uuid4()), "revision": str(uuid4()), "enabled": True,
        "chargeEnabled": True, "amountPolicy": "exact", "amountCents": 3200, "maxSales": 1, "maxOpenSales": 1,
        "clabeDigest": hashlib.sha256(CLABE.encode()).hexdigest()})
    assert not live.writes_enabled()
    assert rpc("bank-account-submit", user, bank)[0] == 409
    monkeypatch.setenv("PEY_NEW_CHARGES", "true")
    return user, bank


def test_single_attempt_and_late_recipient_confirmation(pilot, monkeypatch):
    user, bank = pilot
    calls = []
    def submit(path, data, api_key):
        calls.append(path)
        if path == "/bank-account":
            assert data["clabe"] == CLABE and data["alias"] == "Flor"
            return {"id": BANK, "codiStatus": "PENDING"}
        assert data["bankAccountId"] == BANK and data["amount"] == 32 and data["expiration"] == 600
        return {"id": "Q1", "qrString": "fixture-qr"}
    monkeypatch.setattr(pey, "post", submit)
    assert rpc("bank-account-submit", user, {**bank, "expectedPaymentMode": "demo"})[0] == 409
    assert rpc("bank-account-submit", user, bank)[1]["bankAccount"]["status"] == "PENDING"
    assert rpc("bank-account-submit", user, bank)[0] == 200
    assert CLABE not in str(store.table().scan()["Items"])
    tx = {"id": "T1", "amount": Decimal("32.00"), "status": "PAID", "datePaid": 1800000000,
          "amountBreakdown": {"base": Decimal("32.00")}, "currency": "MXN", "paymentMethod": "CODI"}
    paid_at_bank = False
    def get(path, api_key):
        if path.startswith("/bank-account/"):
            return {"id": BANK, "codiStatus": "ACTIVE", "name": bank["holderName"], "entity": "PERSON", "alias": "Flor", "clabe": CLABE}
        assert path in ("/transaction/codi/qr/Q1", "/transaction/bank-account/" + BANK)
        if not paid_at_bank:
            return {"items": []}
        if "/bank-account/" in path:
            return {"items": [{**tx, "payableId": "Q1", "payableType": "API_CODI_QR"}]}
        return {"items": [tx]}
    monkeypatch.setattr(pey, "read_json", get)
    assert poll.refresh_bank(USER, live.current_bank(USER), "fixture")
    assert rpc("merchant-me", user)[1]["activation"]["paymentsEnabled"]
    intent = {"kind": "quick", "amountCents": 3200, "idempotencyKey": str(uuid4()), "expectedPaymentMode": "live"}
    assert rpc("sales-create", user, {**intent, "amountCents": 3199})[0] == 409
    status, data = rpc("sales-create", user, intent)
    assert status == 200, data
    sale = data["sale"]
    assert sale["charge"]["qrString"] == "fixture-qr" and not sale["demo"]
    assert rpc("sales-create", user, intent) == (status, data)
    assert rpc("sales-create", user, {**intent, "idempotencyKey": str(uuid4())})[0] == 409
    assert rpc("sales-cancel", user, {"saleId": sale["id"]})[1]["sale"]["status"] == "cancelled"
    paid_at_bank = True
    sk = store.read(USER, "SALE_ID#" + sale["id"])["target"]
    for _ in range(2):
        assert poll.refresh_sale(USER, store.read(USER, sk), "fixture")
    paid = rpc("sales-get", user, {"saleId": sale["id"]})[1]["sale"]
    assert paid["status"] == "paid" and paid["paymentIssues"] == ["paid_after_cancel"]
    assert len(list(store.rows(USER, "OUTBOX#payment_received#"))) == 1
    assert calls == ["/bank-account", "/codi/qr"]


def test_unknown_post_never_reissued_or_matched_by_amount(pilot, monkeypatch):
    user, bank = pilot
    calls = []
    def submit(path, data, api_key):
        calls.append(path)
        if path == "/bank-account":
            return {"id": BANK, "codiStatus": "ACTIVE"}
        raise TimeoutError()
    monkeypatch.setattr(pey, "post", submit)
    assert rpc("bank-account-submit", user, bank)[0] == 200
    args = {"kind": "quick", "amountCents": 3200, "idempotencyKey": str(uuid4()), "expectedPaymentMode": "live"}
    status, result = rpc("sales-create", user, args)
    assert status == 200 and result["sale"]["status"] == "creation_unknown"
    assert rpc("sales-create", user, args)[1] == result
    assert [s["id"] for s in rpc("sales-pending", user)[1]["open"]] == [result["sale"]["id"]]
    assert rpc("sales-create", user, {**args, "idempotencyKey": str(uuid4())})[0] == 409
    tx = {"id": "unattributed", "amount": Decimal("32.00"), "status": "PAID", "payableId": "unknownQR"}
    monkeypatch.setattr(pey, "read_json", lambda path, key: {"items": [tx]})
    sk = store.read(USER, "SALE_ID#" + result["sale"]["id"])["target"]
    for _ in range(2):
        assert poll.refresh_sale(USER, store.read(USER, sk), "fixture")
    assert hook.get_record(hook.provider_key("TRANSACTION", "unattributed"))["disposition"] == "orphan"
    assert store.read(USER, sk)["sale"]["status"] == "creation_unknown"
    assert len(list(store.rows(USER, "OUTBOX#payment_needs_review#"))) == 1
    assert calls == ["/bank-account", "/codi/qr"]


def test_reconcile_records_complete_post_expiry_provider_check_only(pilot, monkeypatch):
    from demo_payments import future
    row = {**store.key(USER, "SALE#live#9"), "version": "old", "qr": "qr", "dueGroup": "live",
           "watchUntil": future(86400), "sale": {"status": "cancelled",
           "charge": {"status": "active", "expiresAt": future(-120)}}}
    store.table().put_item(Item=row)
    for empty in (False, True, False):
        monkeypatch.setattr(poll, "reconcile_qr", lambda *args: (empty, False))
        assert poll.refresh_sale(USER, row, "fixture")
        row = store.read(USER, row["sk"])
        assert bool(row.get("unpaidCheckedAt")) == empty
        assert row["dueGroup"] == "live" and row.get("dueAt") and row["sale"]["status"] == "cancelled"
