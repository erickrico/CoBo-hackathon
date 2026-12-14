import hashlib
import os
from pathlib import Path
import sys
from uuid import uuid4

import boto3
import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from test_merchant_api import deployment, rpc, USER
from test_ledger_migration import fixture
import store

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "migration"))
import checkpoint
import import_auxiliary as aux
import import_live_ledger as ledger
import sheets

STAMP = "2026-11-01T00:00:00Z"


def test_store_claim_device_receipts_and_rewrapped_sheets(deployment, monkeypatch):
    monkeypatch.setenv("PEY_ENVIRONMENT", "sandbox")
    source, catalog = fixture(str(uuid4()))
    extra = {k: [] for k in aux.TABLES}
    sale = source["sales"][0]["id"]
    site = "fixture.myshopify.com"
    extra["bindings"] = [{"user_id": USER, "provider": "shopify", "store": site}]
    extra["shopify"] = [{"user_id": USER, "shop_domain": site, "state": "connected", "connection_version": 3,
                         "connection_revision": 7, "catalog_revision": 12, "data": {"shopDomain": site, "currency": "MXN"},
                         "locally_disconnected": False, "updated_at": STAMP}]
    order_id = "fixture-order"
    extra["shopify_outbox"] = [{"user_id": USER, "sale_id": sale, "payload": {"merchantId": USER, "saleId": sale, "isDemo": False,
        "paidTotalMinor": 15050}, "state": "synced", "result_revision": 5, "projection_revision": 9, "attempts": 2,
        "updated_at": STAMP, "order_id": order_id, "error_code": None}]
    device, outbox = str(uuid4()), str(uuid4())
    extra["devices"] = [{"id": device, "user_id": USER, "apns_token": "ab"*32, "environment": "sandbox",
                         "enabled": True, "updated_at": STAMP}]
    extra["outbox"] = [{"id": outbox, "user_id": USER, "kind": "payment_received", "dedupe_key": "payment_received:" + sale,
                        "status": "sent", "attempts": 2, "payload": {"saleId": sale}, "created_at": STAMP}]
    extra["deliveries"] = [{"outbox_id": outbox, "device_id": device, "status": "sent", "environment": "sandbox", "created_at": STAMP}]
    source_secret = "fixture-only"
    token = b"fixture-refresh-token"
    iv = os.urandom(12)
    sealed = AESGCM(hashlib.sha256(source_secret.encode()).digest()).encrypt(iv, token, None)
    extra["sheets"] = [{"id": str(uuid4()), "user_id": USER, "refresh_token_encrypted": ".".join(v.hex() for v in (iv, sealed[-16:], sealed[:-16])),
                        "spreadsheet_id": "fixture", "spreadsheet_title": "CoBo", "spreadsheet_url": "https://docs.google.com/spreadsheets/d/fixture",
                        "scope": "fixture", "last_synced_at": STAMP}]
    monkeypatch.setenv("SOURCE_SHEETS_KEY_ARN", boto3.client("secretsmanager").create_secret(Name="test", SecretString=source_secret)["ARN"])
    kms = boto3.client("kms")
    monkeypatch.setenv("SHEETS_KEY", kms.create_key()["KeyMetadata"]["Arn"])
    plan = aux.records(extra, catalog, source)
    for _ in range(2):
        ledger.apply(plan)
        aux.migrate_sheets(extra["sheets"], catalog)
    assert store.read(USER, "COMMERCE")["verified"]
    assert "dueAt" not in store.read(USER, "STORE_SALE#shopify#" + sale)
    assert "dueAt" not in store.read(USER, "OUTBOX#payment_received#" + sale)
    assert store.read(USER, "DELIVERY#" + outbox + "#" + device)["state"] == "sent"
    row = store.read(USER, sheets.RECORD)
    assert token not in bytes(row["encryptedToken"])
    assert kms.decrypt(CiphertextBlob=bytes(row["encryptedToken"]), EncryptionContext={"owner":USER,"use":"google-sheets"})["Plaintext"] == token


def test_audited_rollback_keeps_a_postswitch_catalog_write(deployment, tmp_path):
    user = deployment[0]
    before, after, restored = (tmp_path/n for n in ("before", "after", "restored"))
    assert checkpoint.capture("cobo", before) == 0
    status, result = rpc("products-upsert", user, {"name":"Mango", "priceCents":2500})
    assert status == 200
    checkpoint.capture("cobo", after)
    assert checkpoint.delta(before, after)["added"] >= 2
    # Model the isolated restored table from the exact fenced wire image.
    boto3.resource("dynamodb").create_table(TableName="restored", BillingMode="PAY_PER_REQUEST",
        KeySchema=[{"AttributeName":"pk","KeyType":"HASH"},{"AttributeName":"sk","KeyType":"RANGE"}],
        AttributeDefinitions=[{"AttributeName":"pk","AttributeType":"S"},{"AttributeName":"sk","AttributeType":"S"}])
    checkpoint.restore(after, "restored", restored)
    assert checkpoint.delta(after, restored) == {"added":0,"modified":0,"removed":0}
    (restored/"items.ndjson").write_text("changed")
    with pytest.raises(ValueError, match="checkpoint bytes"):
        checkpoint.delta(after, restored)


def test_fifty_line_transaction_with_settlement(deployment, monkeypatch):
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    user = deployment[0]
    rpc("merchant-profile-upsert", user, {"businessName": "Tienda", "fullName": "Ana Vega"})
    rpc("bank-account-submit", user, {"holderName":"Ana Vega","clabe":"012180015826225713","entity":"PERSON",
        "ownershipConfirmed":True,"idempotencyKey":str(uuid4()),"expectedPaymentMode":"demo"})
    rpc("demo-controls", user, {"action":"activate_account"})
    _, imported = rpc("products-import", user, {"mode":"apply","idempotencyKey":str(uuid4()),
        "items":[{"name":f"Producto {n}","priceCents":101,"trackStock":True,"stockQuantity":3} for n in range(50)]})
    intent = {"kind":"itemized","expectedPaymentMode":"demo","idempotencyKey":str(uuid4()),
              "items":[{"productId":p["id"],"quantity":2} for p in imported["products"]]}
    status, value = rpc("sales-create", user, intent)
    assert status == 200 and value["sale"]["totalCents"] == 10100 and len(value["sale"]["items"]) == 50
    ident = value["sale"]["id"]
    rpc("demo-controls", user, {"action":"simulate_payment","saleId":ident})
    assert rpc("sales-get", user, {"saleId":ident})[1]["sale"]["status"] == "paid"
    assert all(p["stockQuantity"] == 1 for p in rpc("products-list", user, {"limit":100})[1]["products"])


def test_same_hosted_acceptance_script_can_resume(deployment, monkeypatch):
    from hosted_demo import verify
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    run = uuid4()
    def call(name, body, other):
        return rpc(name, deployment[int(other)], body)
    first = verify(call, run)
    assert first["stockRemaining"] == 3 and verify(call, run) == first
