"""Google Sheets OAuth, merchant-owned catalog edits and read-only sales export."""
import base64
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import hashlib
from http.client import HTTPException, HTTPSConnection
import itertools
import json
import os
import re
from urllib.parse import quote, urlencode

import boto3
from botocore.exceptions import ClientError

import auth
import catalog_store
from api import response
from common import ApiError, invalid, not_found, now, uid
from demo_payments import busy, future, ledger_mode
from store import check, key, read, rows, table

RECORD = "SHEETS"
TITLE = "CoBo — Catálogo y Ventas"
FIELDS = ("name", "priceCents", "trackStock", "stockQuantity")
MAX_ROWS = 500


def unavailable():
    return ApiError(503, "PROVIDER_UNAVAILABLE", "Google Sheets no está disponible.", retryable=True)


def remote(host, method, path, body=None, access=None, form=False):
    if host not in ("oauth2.googleapis.com", "sheets.googleapis.com"):
        raise ValueError("unknown Google API")
    conn = HTTPSConnection(host, timeout=5)
    headers = {"accept": "application/json"}
    if access:
        headers["authorization"] = "Bearer " + access
    content = None
    if body is not None:
        headers["content-type"] = "application/x-www-form-urlencoded" if form else "application/json"
        content = urlencode(body).encode() if form else json.dumps(body, separators=(",", ":")).encode()
    try:
        conn.request(method, path, headers=headers, body=content)
        reply = conn.getresponse()
        raw = reply.read(2_000_001)
        if not 200 <= reply.status < 300 or len(raw) > 2_000_000:
            raise unavailable()
        return json.loads(raw)
    except (OSError, HTTPException, ValueError) as error:
        raise unavailable() from error
    finally:
        conn.close()


def oauth(fields):
    document = boto3.client("secretsmanager").get_secret_value(SecretId=os.environ["SHEETS_CLIENT_ARN"])
    credentials = json.loads(document["SecretString"])
    if not credentials.get("clientId") or not credentials.get("clientSecret"):
        raise unavailable()
    return remote("oauth2.googleapis.com", "POST", "/token", {**fields, "client_id": credentials["clientId"],
                   "client_secret": credentials["clientSecret"]}, form=True)


def opaque(data, field, limit=2048):
    value = data.get(field)
    if value is None:
        return None
    if not isinstance(value, str) or not 1 <= len(value) <= limit or not value.isprintable():
        raise invalid(field, "invalid value")
    return value


def view(row):
    return {k: row.get(k) for k in ("spreadsheetId", "spreadsheetTitle", "spreadsheetUrl", "lastSyncedAt")}


def acquire(user, action):
    stamp, lease = now(), uid()
    try:
        row = table().update_item(Key=key(user, RECORD), ReturnValues="ALL_NEW",
            UpdateExpression="SET leaseId=:l, leaseUntil=:until", ConditionExpression=(
                "(attribute_not_exists(leaseUntil) OR leaseUntil<:now)" +
                (" AND attribute_exists(spreadsheetId)" if action == "sync" else "")),
            ExpressionAttributeValues={":l": lease, ":until": future(60), ":now": stamp})["Attributes"]
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        if action == "sync" and not (read(user, RECORD) or {}).get("spreadsheetId"):
            raise not_found() from error
        raise busy() from error
    return row


def release(user, lease):
    try:
        table().update_item(Key=key(user, RECORD), UpdateExpression="REMOVE leaseId, leaseUntil",
                            ConditionExpression="leaseId=:l", ExpressionAttributeValues={":l": lease})
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise


def write_connection(row):
    table().put_item(Item=row, ConditionExpression="leaseId=:l", ExpressionAttributeValues={":l": row["leaseId"]})


def connect(user, data):
    code, refresh, access = (opaque(data, name) for name in ("code", "refreshToken", "accessToken"))
    title, sheet = opaque(data, "spreadsheetTitle", 200) or TITLE, opaque(data, "spreadsheetId", 256)
    redirect = opaque(data, "redirectUri", 512)
    if not code and not refresh or code and not redirect:
        raise invalid("code", "provide authorization and its redirect URI")
    if sheet and not re.fullmatch(r"[a-zA-Z0-9_-]+", sheet):
        raise invalid("spreadsheetId", "invalid sheet ID")
    fingerprint = hashlib.sha256(json.dumps([code, refresh, redirect, sheet, title], separators=(",", ":")).encode()).hexdigest()
    row = acquire(user, "connect")
    try:
        if row.get("connectId") == fingerprint and row.get("spreadsheetId") and not row.get("creating"):
            return {"connected": True, **view(row)}
        if row.get("creating") and not sheet:
            raise ApiError(409, "OPERATION_IN_PROGRESS", "Indica el ID de la hoja para recuperar la conexión.")
        scope = "https://www.googleapis.com/auth/drive.file"
        if code:
            result = oauth({"code": code, "redirect_uri": redirect, "grant_type": "authorization_code"})
            access, refresh, scope = result.get("access_token"), result.get("refresh_token") or refresh, result.get("scope") or scope
        if not refresh:
            raise invalid("refreshToken", "Google did not issue a refresh token")
        kms = boto3.client("kms")
        encrypted = kms.encrypt(KeyId=os.environ["SHEETS_KEY"], Plaintext=refresh.encode(),
                                EncryptionContext={"owner": user, "use": "google-sheets"})["CiphertextBlob"]
        if not sheet:
            access = access or oauth({"refresh_token": refresh, "grant_type": "refresh_token"}).get("access_token")
            if not access:
                raise unavailable()
            # Google does not supply a create idempotency key. A lost reply can be
            # recovered by selecting the existing sheet ID without issuing another POST.
            row["creating"] = True
            write_connection(row)
            reply = remote("sheets.googleapis.com", "POST", "/v4/spreadsheets", {"properties": {"title": title},
                           "sheets": [{"properties": {"title": name}} for name in ("Productos", "Ventas")]}, access)
            sheet = reply["spreadsheetId"]
            if not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", sheet):
                raise unavailable()
        if row.get("spreadsheetId") != sheet:
            row.pop("lastSyncedAt", None)
            row.pop("baselines", None)
        row.update(spreadsheetId=sheet, spreadsheetTitle=title, spreadsheetUrl="https://docs.google.com/spreadsheets/d/" + sheet,
                   encryptedToken=encrypted, scope=scope, connectId=fingerprint, creating=False)
        write_connection(row)
        return {"connected": True, **view(row)}
    finally:
        release(user, row["leaseId"])


def signature(values):
    return hashlib.sha256(json.dumps([values[f] for f in FIELDS], separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def parse_values(cells):
    if len(cells) < 4 or not isinstance(cells[1], str):
        return None
    name = " ".join(cells[1].split())[:80]
    try:
        amount = Decimal(str(cells[2]))
        if not amount.is_finite() or not 0 < amount <= Decimal("99999.99") or not name:
            return None
        price = int((amount * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
        track = str(cells[3]).lower() == "true"
        stock = int(str(cells[4])) if track and len(cells) > 4 else None
        if (track and (stock is None or not -999999 <= stock <= 999999)) or not 1 <= price <= 9999999:
            return None
    except (InvalidOperation, ValueError, OverflowError):
        return None
    return dict(zip(FIELDS, (name, price, track, stock), strict=True))


def project(catalog, sheet_rows, baselines, resolutions, timestamp):
    by_id = {r[0]: r for r in sheet_rows if isinstance(r, list) and r and isinstance(r[0], str)}
    products = sorted((p for p in catalog["products"].values() if not p["archived"]), key=lambda p: (p["sortOrder"], p["name"], p["id"]))[:MAX_ROWS]
    values = [["ID", "Nombre", "Precio MXN", "Controlar Stock", "Stock", "Actualizado"]]
    saved, conflicts, updated = {}, [], 0
    for p in products:
        ident = p["id"]
        cells = by_id.get(ident) or []
        incoming = parse_values(cells) if cells else None
        local = {f: p[f] for f in FIELDS}
        prior = baselines.get(ident)
        if incoming and incoming != local and not p.get("external"):
            choice = resolutions.get(ident)
            sheet_changed = signature(incoming) != prior
            local_changed = bool(prior and signature(local) != prior)
            if sheet_changed and local_changed and choice not in ("use_sheet", "use_cobo"):
                conflicts.append({"productId": ident, "name": p["name"], "cobo": local, "sheet": incoming, "reason": "both_modified"})
                saved[ident] = prior
                values.append(cells[:6])
                continue
            if choice == "use_sheet" or sheet_changed and not local_changed and choice != "use_cobo":
                p.update(incoming, updatedAt=timestamp)
                updated += 1
        saved[ident] = signature(p)
        values.append([ident, p["name"], f'{p["priceCents"] / 100:.2f}', "TRUE" if p["trackStock"] else "FALSE",
                       str(p["stockQuantity"]) if p["trackStock"] else "", p["updatedAt"]])
    return values, saved, conflicts, updated


def sales_values(user):
    values = [["Folio", "Fecha", "Estado", "Concepto", "Propina MXN", "Total MXN"]]
    mode = ledger_mode()
    if mode:
        for row in itertools.islice(rows(user, "SALE#" + mode + "#", descending=True), MAX_ROWS):
            sale = row["sale"]
            values.append([str(sale["number"]), sale["createdAt"], sale["status"], sale["concept"],
                           f'{sale["tipCents"] / 100:.2f}', f'{sale["totalCents"] / 100:.2f}'])
    return values


def sync(user, data):
    resolutions = data.get("resolutions", {})
    if not isinstance(resolutions, dict) or len(resolutions) > MAX_ROWS:
        raise invalid("resolutions", "invalid conflict resolutions")
    token = opaque(data, "accessToken")
    row = acquire(user, "sync")
    try:
        if not token:
            decrypted = boto3.client("kms").decrypt(KeyId=os.environ["SHEETS_KEY"], CiphertextBlob=bytes(row["encryptedToken"]),
                EncryptionContext={"owner": user, "use": "google-sheets"})["Plaintext"].decode()
            token = oauth({"refresh_token": decrypted, "grant_type": "refresh_token"}).get("access_token")
            if not token:
                raise unavailable()
        path = "/v4/spreadsheets/" + quote(row["spreadsheetId"], safe="")
        remote_rows = remote("sheets.googleapis.com", "GET", path + "/values/" + quote("Productos!A2:F501", safe=""), access=token).get("values", [])
        if not isinstance(remote_rows, list):
            raise unavailable()
        stamp = now()
        for _ in range(4):
            head, catalog = catalog_store.load(user)
            products, baselines, conflicts, updated = project(catalog, remote_rows, row.get("baselines", {}), resolutions, stamp)
            if not updated or catalog_store.publish(user, head, catalog, additional=[check(user, RECORD, "leaseId=:l", {":l": row["leaseId"]})]):
                break
        else:
            raise busy()
        sales = sales_values(user)
        batch = []
        for title, values in (("Productos", products), ("Ventas", sales)):
            # The explicit empty tail removes values left behind after archiving a product.
            batch.append({"range": title + "!A1:F501", "values": values + [[""] * 6] * (MAX_ROWS + 1 - len(values))})
        remote("sheets.googleapis.com", "POST", path + "/values:batchUpdate", {"valueInputOption": "RAW", "data": batch}, token)
        row.update(baselines=baselines, lastSyncedAt=stamp)
        write_connection(row)
        return {**view(row), "synced": True, "productosUpdated": updated, "ventasExported": len(sales)-1, "conflicts": conflicts}
    finally:
        release(user, row["leaseId"])


def handler(event, context):
    try:
        user = auth.authenticate(event.get("headers") or {})["id"]
        raw = event.get("body") or ""
        data = json.loads(base64.b64decode(raw, validate=True) if event.get("isBase64Encoded") else raw)["payload"]
        if not isinstance(data, dict):
            raise invalid("payload", "invalid payload")
        action = event["resource"].split("/")[-2]
        if action == "sheets-disconnect":
            row = acquire(user, "disconnect")
            table().delete_item(Key=key(user, RECORD), ConditionExpression="leaseId=:l", ExpressionAttributeValues={":l": row["leaseId"]})
            result = {"connected": False}
        elif action == "sheets-connect":
            result = connect(user, data)
        elif action == "sheets-sync":
            result = sync(user, data)
        else:
            raise not_found()
        return response(200, result)
    except ApiError as error:
        return response(error.status, error.body)
    except (ValueError, TypeError, KeyError):
        return response(400, invalid("payload", "invalid request").body)
    except Exception:
        return response(503, unavailable().body)
