"""Pey ledger lookups and single-attempt pilot requests."""
import json
import os
import re
import time
from contextlib import contextmanager
from contextvars import ContextVar
from decimal import Decimal
from http.client import HTTPSConnection
from urllib.parse import quote, urlencode

HOSTS = {"production": "api.pey.mx", "sandbox": "api.dev.pey.mx"}


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise ValueError("invalid provider identifier")
    return value


def cents(value):
    if not isinstance(value, (Decimal, int)) or isinstance(value, bool):
        raise ValueError("invalid money")
    amount = Decimal(value)
    if not amount.is_finite() or not 0 <= amount <= Decimal("999999999.99"):
        raise ValueError("invalid money")
    # Check the decimal representation without rounding under the Decimal context.
    _, digits, exponent = amount.as_tuple()
    if exponent < -2 and any(digits[max(0, len(digits) + exponent + 2):]):
        raise ValueError("invalid centavos")
    return int(amount * 100)


_read_until = ContextVar("pey_read_until", default=None)


@contextmanager
def read_deadline(deadline):
    token = _read_until.set(deadline)
    try:
        yield
    finally:
        _read_until.reset(token)


class ReadDenied(RuntimeError):
    pass


def read_json(path, api_key):
    deadline = _read_until.get()
    remaining = min(3, deadline - time.monotonic()) if deadline is not None else 3
    if remaining <= 0:
        raise TimeoutError("provider read budget exhausted")
    conn = HTTPSConnection(HOSTS[os.environ["PEY_ENVIRONMENT"]], timeout=remaining)
    try:
        conn.request("GET", path, headers={"Authorization": "Bearer " + api_key, "Accept": "application/json"})
        response = conn.getresponse()
        if response.status in (401, 403):
            raise ReadDenied()
        if response.status != 200:
            raise RuntimeError("Pey read unavailable")
        raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError("oversized provider response")
        return json.loads(raw, parse_float=Decimal)
    finally:
        conn.close()


def ledger_pages(path, api_key, pages=10):
    tokens, items = set(), []
    query = ""
    for _ in range(pages):
        page = read_json(path + query, api_key)
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            raise ValueError("invalid transaction page")
        items.extend(page["items"])
        token = page.get("nextToken")
        if not token:
            return items, True
        if not isinstance(token, str) or len(token) > 4096 or token in tokens:
            raise ValueError("invalid pagination")
        tokens.add(token)
        query = "?" + urlencode({"nextToken": token})
    return items, False


def confirmed_amount(tx, other, binding):
    # The QR listing does not identify the recipient. The independent recipient
    # listing must name this exact CoDi QR and agree on the transaction amounts.
    if (not other or tx.get("status") != "PAID" or other.get("status") != "PAID" or other.get("id") != tx.get("id")
            or other.get("payableId") != binding["qr"] or other.get("payableType") != "API_CODI_QR"
            or any(r.get("currency") != "MXN" or r.get("paymentMethod") != "CODI" for r in (tx, other))):
        return "awaiting_confirmation", None
    base, bank_base = ((r.get("amountBreakdown") or {}).get("base") for r in (tx, other))
    if base is None or bank_base is None or cents(base) != cents(bank_base) or cents(tx["amount"]) != cents(other["amount"]):
        return "awaiting_confirmation", None
    paid_at = tx.get("datePaid")
    if type(paid_at) is not int or not 0 < paid_at <= 253402300799:
        return "awaiting_confirmation", None
    amount = cents(base)
    confirmed = {"id": identifier(tx["id"]), "amount": amount, "paidAtEpoch": paid_at}
    return ("paid" if amount == binding["totalCents"] else "amount_mismatch"), confirmed


def confirmations(binding, api_key):
    qr, bank = identifier(binding["qr"]), identifier(binding["recipient"])
    items, complete = ledger_pages("/transaction/codi/qr/" + quote(qr, safe=""), api_key)
    paid = [r for r in items if isinstance(r, dict) and r.get("status") == "PAID"]
    if not paid:
        return [], complete, False
    if binding.get("merchantKey"):
        bank_by_id = {tx["id"]: read_json("/transaction/" + identifier(tx["id"]), api_key) for tx in paid}
    else:
        bank_items, _ = ledger_pages("/transaction/bank-account/" + quote(bank, safe=""), api_key)
        bank_by_id = {r["id"]: r for r in bank_items if isinstance(r, dict) and r.get("id")}
    result = []
    for tx in sorted(paid, key=lambda r: (r.get("datePaid") or 0, r.get("id") or "")):
        verdict, proof = confirmed_amount(tx, bank_by_id.get(tx.get("id")), binding)
        if proof:
            result.append((verdict, proof))
    return result, complete, True


class Refused(Exception):
    """Pey returned a documented, definitive refusal before creating the resource."""


def post(path, payload, api_key):
    errors = {"/bank-account": {"INVALID_REQUEST", "INCOMPLETE_PARAMETERS", "INVALID_PARAMETER", "INVALID_CLABE"},
              "/codi/qr": {"INVALID_REQUEST", "INVALID_AMOUNT", "INVALID_PARAMETER", "INVALID_STATE", "PEY_CONSISTENCY_ERROR"}}
    if path not in errors or not api_key:
        raise ValueError("unknown provider operation")
    conn = HTTPSConnection(HOSTS[os.environ["PEY_ENVIRONMENT"]], timeout=6)
    try:
        conn.request("POST", path, body=json.dumps(payload, separators=(",", ":")).encode(),
                     headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json", "Accept": "application/json"})
        reply = conn.getresponse()
        raw = reply.read(65537)
        if len(raw) > 65536:
            raise RuntimeError("provider outcome unknown")
        data = json.loads(raw, parse_float=Decimal)
        if reply.status == 400 and isinstance(data, dict) and isinstance(data.get("error"), dict) and data["error"].get("type") in errors[path]:
            raise Refused()
        if not 200 <= reply.status < 300 or not isinstance(data, dict):
            raise RuntimeError("provider outcome unknown")
        return data
    finally:
        conn.close()
