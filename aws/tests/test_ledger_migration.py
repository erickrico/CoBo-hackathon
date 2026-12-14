import hashlib
import json
from pathlib import Path
import sys
from uuid import uuid4

import pytest

import pey
import pey_webhook as hook
import sharing
import store
from test_merchant_api import deployment, rpc, USER
from test_pey import FIXTURES, provider, signed

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "migration"))
import import_live_ledger as migration


def fixture(merchant_id):
    ident, bank, charge = (str(uuid4()) for _ in range(3))
    event = json.loads((FIXTURES / "bank-account-updated.json").read_bytes())
    payment = json.loads((FIXTURES / "qr-payment-received.json").read_bytes())
    timestamp = "2026-12-04T02:00:00+00:00"
    snapshot = {"sales": [{"id": ident, "user_id": USER, "merchant_id": merchant_id, "bank_account_id": bank,
        "pey_bank_account_id": event["bankAccountId"], "is_demo": False, "status": "awaiting_payment", "kind": "quick",
        "number": 25, "total_cents": 15050, "concept": "Venta", "created_at": timestamp, "updated_at": timestamp,
        "idempotency_key": str(uuid4()), "request_hash": "fixture"}],
        "banks": [{"id": bank, "user_id": USER, "merchant_id": merchant_id, "is_demo": False, "is_current": True,
        "holder_name": event["name"], "entity": event["entity"], "alias": "CoBo", "last_four": event["clabe"][-4:],
        "clabe_digest": hashlib.sha256(event["clabe"].encode()).hexdigest(), "status": "PENDING",
        "submitted_at": timestamp, "updated_at": timestamp, "pey_bank_account_id": event["bankAccountId"],
        "idempotency_key": str(uuid4()), "request_hash": "fixture"}],
        "charges": [{"id": charge, "sale_id": ident, "user_id": USER, "amount_cents": 15050, "is_demo": False,
        "status": "active", "pey_bank_account_id": event["bankAccountId"], "qr_string": "fixture-payable-string",
        "pey_qr_id": payment["codiQrId"], "expires_at": "2099-01-01T00:00:00+00:00", "updated_at": timestamp}],
        "items": [], "payments": [], "shares": []}
    return snapshot, {USER: {"records": {"PROFILE": {"id": merchant_id}}, "products": {}}}


def test_link_and_ledger_rehearsal(provider, monkeypatch):
    token = provider[0]
    merchant = rpc("merchant-profile-upsert", token, {"fullName": "Ana Ruiz", "businessName": "CoBo"})[1]["merchant"]
    source, catalog = fixture(merchant["id"])
    plan = migration.records(source, catalog)
    migration.apply(plan)
    migration.apply(plan)
    monkeypatch.setenv("LEDGER_MODE", "live")
    assert rpc("sales-get", token, {"saleId": source["sales"][0]["id"]})[1]["sale"]["demo"] is False
    assert len(rpc("sales-list", token)[1]["sales"]) == 1
    monkeypatch.setenv("SHARING_ENABLED", "true")
    monkeypatch.setattr(sharing, "secret", lambda name: {"sharingKey": "18" * 32})
    sale = source["sales"][0]
    bank = json.loads((FIXTURES / "bank-account-updated.json").read_bytes())
    def remote(path, api_key):
        if path.startswith("/bank-account/"):
            return {**bank, "id": bank["bankAccountId"], "alias": "CoBo"}
        tx = json.loads((FIXTURES / "qr-transactions-page1.json").read_bytes(), parse_float=pey.Decimal)["items"][0]
        if "/bank-account/" in path:
            tx.update(payableId=source["charges"][0]["pey_qr_id"], payableType="API_CODI_QR")
        return {"items": [tx]}
    monkeypatch.setattr(pey, "read_json", remote)
    activation = signed((FIXTURES / "bank-account-updated.json").read_bytes(), "activate")
    assert hook.handler(activation, None)["statusCode"] == 200
    assert store.read(USER, "BANK#live#" + source["banks"][0]["id"])["status"] == "ACTIVE"
    issue = {"httpMethod": "POST", "body": json.dumps({"payload": {"saleId": sale["id"]}}), "headers": {"authorization": "Bearer " + token}}
    issued = sharing.issue_handler(issue, None)
    assert issued["statusCode"] == 200, issued
    link = json.loads(issued["body"])["share"]["url"].split("/")[-1]
    assert sharing.issue_handler(issue, None)["body"] == issued["body"]
    resolve = {"httpMethod": "POST", "body": json.dumps({"token": link})}
    pending = json.loads(sharing.resolve_handler(resolve, None)["body"])["payment"]
    assert pending["status"] == "pending" and pending["qrString"] == "fixture-payable-string"
    assert len(pending) == 6 and "user" not in pending
    assert hook.handler(signed((FIXTURES / "qr-payment-received.json").read_bytes()), None)["statusCode"] == 200
    paid = json.loads(sharing.resolve_handler(resolve, None)["body"])["payment"]
    assert paid["status"] == "paid" and paid["qrString"] is None
    assert sharing.issue_handler(issue, None)["statusCode"] == 409
    with pytest.raises(ValueError, match="conflicting"):
        migration.apply(plan)
    source["charges"][0]["amount_cents"] = 1
    with pytest.raises(ValueError, match="mismatch"):
        migration.records(source, catalog)
    budget = hook.get_record(hook.provider_key("BUDGET", "share"))
    budget["used"] = 600
    store.table().put_item(Item=budget)
    assert sharing.resolve_handler(resolve, None)["statusCode"] == 429
