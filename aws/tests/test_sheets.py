import json

import boto3

import sheets
import store
from test_merchant_api import deployment, rpc, USER, OTHER


def test_sheets_sync_and_conflict_recovery(deployment, monkeypatch):
    bearer, other = deployment
    kms = boto3.client("kms")
    key_id = kms.create_key()["KeyMetadata"]["KeyId"]
    monkeypatch.setenv("SHEETS_KEY", key_id)
    monkeypatch.setenv("PAYMENT_MODE", "demo")
    data = {"Productos": [], "Ventas": []}
    oauth_calls = []
    def oauth(fields):
        oauth_calls.append(fields["grant_type"])
        return {"access_token": "access", "refresh_token": "fixture-refresh-only"}
    monkeypatch.setattr(sheets, "oauth", oauth)
    def remote(host, method, path, body=None, access=None, form=False):
        assert access == "access"
        if method == "GET":
            return {"values": [r for r in data["Productos"][1:] if r[0]]}
        if path.endswith(":batchUpdate"):
            assert body["valueInputOption"] == "RAW"
            for entry in body["data"]:
                data[entry["range"].split("!")[0]] = entry["values"]
            return {}
        assert path == "/v4/spreadsheets"
        return {"spreadsheetId": "sheet-1"}
    monkeypatch.setattr(sheets, "remote", remote)
    def call(action, payload, session=bearer):
        result = sheets.handler({"headers": {"authorization": "Bearer " + session},
            "resource": f"/functions/sheets-{action}/invoke", "body": json.dumps({"payload": payload})}, None)
        return result["statusCode"], json.loads(result["body"])
    credentials = {"code": "fake-code", "redirectUri": "https://fixture.example/auth"}
    assert call("connect", credentials)[0] == 200
    assert call("connect", credentials)[0] == 200 and oauth_calls == ["authorization_code"]
    assert b"fixture-refresh-only" not in bytes(store.read(USER, "SHEETS")["encryptedToken"])
    assert call("sync", {}, other)[0] == 404
    product = rpc("products-upsert", bearer, {"name": "Café", "priceCents": 1200})[1]["product"]
    assert call("sync", {})[0] == 200
    assert data["Productos"][1][1] == "Café" and data["Ventas"][0][0] == "Folio"
    data["Productos"][1][1] = "Café oscuro"
    assert call("sync", {})[1]["productosUpdated"] == 1
    rpc("products-upsert", bearer, {**product, "name": "Tienda", "priceCents": 2500})
    data["Productos"][1][1] = "Hoja"
    sync = call("sync", {})[1]
    assert sync["conflicts"][0]["cobo"]["name"] == "Tienda" and sync["conflicts"][0]["sheet"]["name"] == "Hoja"
    assert data["Productos"][1][1] == "Hoja"
    assert call("sync", {"resolutions": {product["id"]: "use_sheet"}})[1]["productosUpdated"] == 1
    assert rpc("products-list", bearer)[1]["products"][0]["name"] == "Hoja"
    assert call("disconnect", {}) == (200, {"connected": False})
    assert store.read(USER, "SHEETS") is None and store.read(OTHER, "SHEETS") is None
