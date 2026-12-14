import base64
import hashlib
import hmac
import json
import time
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import pytest

import catalog_store
import pey
import pey_webhook as hook
import store
from test_merchant_api import deployment, rpc, USER

FIXTURES = Path(__file__).resolve().parents[2] / "volcano/tests/pey/fixtures"
SIGNING_KEY = b"fixture-only-signing-key"


def signed(body, ident="fixture-1", clock=None):
    timestamp = str(clock if clock is not None else int(time.time()))
    mac = hmac.digest(SIGNING_KEY, ident.encode() + b"." + timestamp.encode() + b"." + body, "sha256")
    return {"httpMethod": "POST", "isBase64Encoded": True, "body": base64.b64encode(body).decode(),
            "headers": {"WebHook-Id": ident, "Webhook-Timestamp": timestamp, "Webhook-Signature": "v1," + base64.b64encode(mac).decode()}}


@pytest.fixture
def provider(deployment, monkeypatch):
    monkeypatch.setenv("PEY_ENVIRONMENT", "sandbox")
    monkeypatch.setenv("PEY_WRITER_ENABLED", "true")
    def unavailable(path, api_key):
        raise RuntimeError("unscripted fixture read")
    monkeypatch.setattr(pey, "read_json", unavailable)
    monkeypatch.setattr(hook, "signing_keys", lambda: [b"previous", SIGNING_KEY])
    monkeypatch.setattr(hook, "secret", lambda name: {"apiKey": "fixture-key"})
    return deployment


def test_delivery_validation_and_storage(provider):
    raw = (FIXTURES / "qr-payment-received.json").read_bytes()
    assert hook.handler(signed(raw, clock=10000), None)["statusCode"] == 401
    bad = signed(raw)
    bad["body"] = base64.b64encode(raw.strip()).decode()
    assert hook.handler(bad, None)["statusCode"] == 401
    assert hook.handler(signed(b"["), None)["statusCode"] == 400
    assert not store.table().scan()["Items"]
    assert hook.handler(signed(raw), None)["statusCode"] == 503
    observed = hook.get_record(hook.provider_key("EVENT", "fixture-1"))
    assert observed["state"] == "pending" and observed["event"]["amountCents"] == 15050
    assert "metadata" not in observed["event"]
    assert hook.handler(signed(b'{"type":"other"}'), None)["statusCode"] == 400
    ignored = signed(b'{"type":"other"}', "fixture-2")
    assert hook.handler(ignored, None)["statusCode"] == 200
    assert json.loads(hook.handler(ignored, None)["body"])["duplicate"]
    raw_bank = (FIXTURES / "bank-account-updated.json").read_bytes()
    assert hook.handler(signed(raw_bank, "bank"), None)["statusCode"] == 503
    assert json.loads(raw_bank)["clabe"] not in str(store.table().scan()["Items"])


def test_authoritative_qr_read_settles_bound_sale_once(provider, monkeypatch):
    merchant, _ = provider
    product = rpc("products-upsert", merchant, {"name": "Café", "priceCents": 15050, "trackStock": True, "stockQuantity": 4})[1]["product"]
    evidence = (FIXTURES / "qr-payment-received.json").read_bytes()
    parsed = hook.normalized(evidence)
    sale_id = str(uuid4())
    target = "SALE#live#2026-12-01T10:00:00.000Z#" + sale_id
    binding = {**hook.provider_key("QR", parsed["qr"]), "user": USER, "saleId": sale_id, "target": target,
               "version": "binding-1", "totalCents": 15050, "recipient": parsed["recipient"], "qr": parsed["qr"]}
    store.table().put_item(Item=binding)
    store.table().put_item(Item={**store.key(USER, target), "qr": binding["qr"], "recipient": binding["recipient"], "version": "sale-1",
        "sale": {"id": sale_id, "demo": False, "totalCents": 15050, "paymentIssues": [], "status": "cancelled",
                 "charge": {"status": "active"}, "cancelledAt": "2026-12-01T10:00:00.000Z",
                 "items": [{"productId": product["id"], "quantity": 1}]}})
    page = json.loads((FIXTURES / "qr-transactions-page1.json").read_bytes(), parse_float=Decimal)
    calls = []
    def response(path, api_key):
        calls.append(path)
        if len(calls) == 1:
            return {"items": [], "nextToken": None}
        if "nextToken" not in path:
            return {"items": [], "nextToken": "second/page"}
        tx = page["items"][0]
        if "/bank-account/" in path:
            tx = {**tx, "payableId": parsed["qr"], "payableType": "API_CODI_QR"}
        return {"items": [tx]}
    monkeypatch.setattr(pey, "read_json", response)
    assert hook.handler(signed(evidence), None)["statusCode"] == 503
    assert store.read(USER, target)["sale"]["status"] == "cancelled"
    assert hook.handler(signed(evidence), None)["statusCode"] == 200
    assert "nextToken=second%2Fpage" in calls[-1]
    assert hook.handler(signed(evidence, "redelivery"), None)["statusCode"] == 200
    item = store.read(USER, target)["sale"]
    assert item["status"] == "paid" and item["paymentIssues"] == ["paid_after_cancel"]
    assert catalog_store.load(USER)[1]["products"][product["id"]]["stockQuantity"] == 3
    assert len(list(store.rows(USER, "OUTBOX#"))) == 1
    tampered = json.loads(evidence)
    tampered["bankAccountId"] = "OTHER"
    assert hook.handler(signed(json.dumps(tampered).encode(), "wrong-bank"), None)["statusCode"] == 200
    assert store.read(USER, target)["recipientDisputed"]


def test_provider_requires_recipient_and_whole_centavos(monkeypatch):
    for value in (Decimal("1.000000000000000000000000000001"), Decimal("0.001"), True, "3", -1):
        with pytest.raises(ValueError):
            pey.cents(value)
    binding = {"qr": "Q1", "recipient": "B1", "totalCents": 151}
    tx = {"id": "T1", "amount": Decimal("1.51"), "amountBreakdown": {"base": Decimal("1.51")},
          "datePaid": 1234567, "status": "PAID", "currency": "MXN", "paymentMethod": "CODI"}
    bank = {**tx, "payableType": "API_CODI_QR", "payableId": "Q1"}
    for bad in ({}, {"status": "PENDING"}, {"payableType": "OTHER"}, {"payableId": "other"}, {"currency": "USD"},
                {"paymentMethod": None}, {"amountBreakdown": {}}, {"amount": 12}):
        other = None if not bad else {**bank, **bad}
        assert pey.confirmed_amount(tx, other, binding) == ("awaiting_confirmation", None)
    assert pey.confirmed_amount(tx, bank, binding)[0] == "paid"
    assert pey.confirmed_amount(tx, bank, {**binding, "totalCents": 199})[0] == "amount_mismatch"


def test_reconciliation_orders_and_cross_checks_each_paid_transfer(monkeypatch):
    binding = {"qr": "Q1", "recipient": "B1", "totalCents": 100}
    def transfer(ident, paid):
        return {"id": ident, "datePaid": paid, "status": "PAID", "amount": 1, "amountBreakdown": {"base": 1},
                "currency": "MXN", "paymentMethod": "CODI"}
    early, late, unbound = [transfer(t, stamp) for t, stamp in (("early", 10), ("late", 12), ("unbound", 11))]
    def read(path, api_key):
        if path == "/transaction/codi/qr/Q1":
            return {"items": [late, unbound], "nextToken": "page2"}
        if path.endswith("nextToken=page2"):
            return {"items": [early]}
        assert path == "/transaction/bank-account/B1"
        return {"items": [{**t, "payableId": "Q1" if t != unbound else "Q2", "payableType": "API_CODI_QR"}
                          for t in (early, unbound, late)]}
    monkeypatch.setattr(pey, "read_json", read)
    matches, complete, seen = pey.confirmations(binding, "fixture")
    assert complete and seen and [proof["id"] for _, proof in matches] == ["early", "late"]
