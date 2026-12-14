"""Rehearse or import live payment history into an offline AWS pilot table."""
import argparse
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from botocore.exceptions import ClientError
from pey import identifier
from pey_webhook import get_record, provider_key
from store import key, table
from import_catalog import source_uuid, translate


def instant(value):
    if value is None:
        return None
    date = datetime.fromisoformat(value)
    if not date.tzinfo:
        raise ValueError("timestamp requires an offset")
    return date.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def unique(rows, field="id"):
    result = {r[field]: r for r in rows}
    if len(result) != len(rows):
        raise ValueError("duplicate source key")
    return result


def require(condition, message):
    if not condition:
        raise ValueError(message)


def line_view(row):
    pairs = {"productId": "product_id", "name": "name_snapshot", "size": "size_snapshot", "color": "color_snapshot",
             "icon": "icon_snapshot", "unitPriceCents": "unit_price_cents", "quantity": "quantity",
             "lineTotalCents": "line_total_cents", "categorySnapshotVersion": "category_snapshot_version",
             "categoryId": "category_id_snapshot", "categoryName": "category_name_snapshot",
             "categoryIcon": "category_icon_snapshot", "external": "external"}
    return {k: row.get(v) for k, v in pairs.items()}


def records(snapshot, catalog, *, demo=False):
    mode = "demo" if demo else "live"
    optional = {"pilots", "provider_qrs", "provider_banks", "provider_transactions"} if demo else {"pilots"}
    require((set(snapshot) - optional) == {"banks", "sales", "items", "charges", "payments", "shares"}, "incomplete source")
    banks = unique(snapshot["banks"])
    sales = unique(snapshot["sales"])
    charges = unique(snapshot["charges"], "sale_id")
    payments = unique(snapshot["payments"])
    items = defaultdict(list)
    plan = {}
    def add(target, values):
        index = (target["pk"], target["sk"])
        require(index not in plan, "duplicate target binding")
        plan[index] = {**target, **values}

    if not demo:
        add({"pk": "MIGRATION", "sk": "PEY_ENVIRONMENT"}, {"environment": os.environ["PEY_ENVIRONMENT"]})
    for g in snapshot.get("pilots", []):
        u = source_uuid(g["user_id"])
        require(re.fullmatch("[a-f0-9]{64}", g["clabe_sha256"]) and 1 <= g["max_open_sales"] <= g["max_sales"] <= 50
                and g["amount_policy"] in ("exact", "max"), "invalid pilot grant")
        add(key(u, "PILOT"), {"id": g["id"], "enabled": g["enabled"], "chargeEnabled": g["charge_enabled"],
            "clabeDigest": g["clabe_sha256"], "amountCents": g["amount_cents"], "amountPolicy": g["amount_policy"],
            "maxSales": g["max_sales"], "maxOpenSales": g["max_open_sales"],
            "revision": hashlib.sha256(json.dumps(g, sort_keys=True).encode()).hexdigest()})
    simulated_banks = unique(snapshot.get("provider_banks", []))
    for ident, b in banks.items():
        u = source_uuid(b["user_id"])
        require(catalog[u]["records"]["PROFILE"]["id"] == b["merchant_id"] and b["is_demo"] is demo, "bank owner / mode mismatch")
        digest = b["clabe_digest"]
        require(re.fullmatch("[0-9a-f]{64}", digest) and re.fullmatch("[0-9]{4}", b["last_four"]), "invalid bank digest")
        record = {"id": ident, "merchantId": b["merchant_id"], "holderName": b["holder_name"], "entity": b["entity"],
                  "clabeMasked": "…" + b["last_four"], "clabeDigest": digest, "alias": b["alias"], "status": b["status"],
                  "demo": demo, "isCurrent": b["is_current"], "errorMessage": b.get("error_message"), "recipient": b.get("pey_bank_account_id"),
                  "submittedAt": instant(b["submitted_at"]), "lastCheckedAt": instant(b.get("last_checked_at")), "version": b["updated_at"]}
        if not demo and record["isCurrent"] and record["status"] in ("SUBMITTING", "PENDING", "PROCESSING"):
            record.update(dueGroup="live-bank", dueAt=instant((datetime.fromisoformat(record["lastCheckedAt"] or record["submittedAt"]) + timedelta(seconds=120)).isoformat()))
        add(key(u, "BANK#" + mode + "#" + ident), record)
        if demo and b["is_current"]:
            provider_bank = simulated_banks.get(record["recipient"], {})
            at = instant(provider_bank.get("auto_activate_at"))
            schedule = {"dueGroup": "demo-bank", "dueAt": at} if at and record["status"] in ("PENDING", "PROCESSING") else {}
            add(key(u, "BANK#demo"), {**record, **schedule})
        add(key(u, "BANK_REQUEST#" + source_uuid(b["idempotency_key"])), {"digest": b["request_hash"], "bankId": ident})
        if record["recipient"] and not demo:
            add(provider_key("BANK", identifier(record["recipient"])), {"user": u, "bankId": ident})
        if b["is_current"] and not demo:
            add(key(u, "BANK_CURRENT#live"), {"bankId": ident})
        if not demo:
            add(provider_key("CLABE", digest), {"user": u, "bankId": ident})
        elif b["is_current"]:
            add(key(u, "DEMO_CLABE#" + b["demo_clabe_digest"]), {"bankId": ident})

    for line in snapshot["items"]:
        s = sales[line["sale_id"]]
        u = s["user_id"]
        require(line["user_id"] == u and line["product_id"] in catalog[u]["products"], "sale line owner mismatch")
        items[s["id"]].append(line)

    require(set(charges) <= set(sales), "charge without sale")
    for ident, s in sales.items():
        u = s["user_id"]
        bank = banks[s["bank_account_id"]]
        require(bank["user_id"] == u and bank["merchant_id"] == s["merchant_id"] and s["is_demo"] is demo, "sale owner / mode mismatch")
        require(s["pey_bank_account_id"] == bank.get("pey_bank_account_id") or s.get("recipient_disputed"), "sale recipient mismatch")
        c = charges.get(ident)
        charge = None
        if c:
            require(c["user_id"] == u and c["amount_cents"] == s["total_cents"] and c["is_demo"] is demo, "charge mismatch")
            require(c["pey_bank_account_id"] == s["pey_bank_account_id"] or s.get("recipient_disputed"), "charge recipient mismatch")
            charge = {"status": c["status"], "qrString": c.get("qr_string"), "expiresAt": instant(c.get("expires_at")),
                      "failureReason": c.get("failure_reason")}
        target = "SALE#" + mode + "#" + instant(s["created_at"]) + "#" + ident
        own_lines = sorted(items[ident], key=lambda item: item["line_no"])
        subtotal = s["total_cents"] - (s.get("tip_cents") or 0)
        require(s.get("subtotal_cents", subtotal) == subtotal, "inconsistent sale total")
        if s["kind"] == "itemized" and own_lines:
            require(sum(i["line_total_cents"] for i in own_lines) == subtotal, "inconsistent item total")
        winner = payments[s["winning_payment_id"]] if s.get("winning_payment_id") else None
        if winner:
            require(winner["sale_id"] == ident and winner["disposition"] == "applied" and s["status"] == "paid", "invalid winning payment")
        sale = {"id": ident, "number": s["number"], "kind": s["kind"], "status": s["status"], "demo": demo,
                "subtotalCents": subtotal, "totalCents": s["total_cents"], "tipCents": s.get("tip_cents") or 0,
                "tip": {"mode": s.get("tip_mode") or "none", "basisPoints": s.get("tip_basis_points")},
                "concept": s["concept"], "items": [line_view(i) for i in own_lines], "charge": charge,
                "paidAt": instant(s.get("paid_at")), "cancelledAt": instant(s.get("cancelled_at")), "paymentIssues": s.get("payment_issues") or [],
                "createdAt": instant(s["created_at"]), "updatedAt": instant(s["updated_at"])}
        qr = c.get("pey_qr_id") if c else None
        schedule = {}
        if c and (qr or sale["status"] in ("creating", "creation_unknown")):
            checked = instant(c.get("last_reconciled_at") or c.get("requested_at") or s["created_at"])
            until = c.get("reconcile_until") or (datetime.fromisoformat(c.get("expires_at") or s["created_at"]) + timedelta(days=1)).isoformat()
            schedule.update(dueGroup=mode, dueAt=instant((datetime.fromisoformat(checked) + timedelta(seconds=120)).isoformat()),
                            watchUntil=instant(until))
        add(key(u, target), {**schedule, "sale": sale, "bankId": bank["id"], "merchantId": s["merchant_id"], "recipient": s["pey_bank_account_id"],
                             "pilotId": s.get("live_pilot_id"), "chargeId": c["id"] if c else None, "qr": qr, "stockAppliedAt": instant(s.get("stock_applied_at")),
                             "recipientDisputed": s.get("recipient_disputed", False), "version": s["updated_at"],
                             "winningTransaction": winner["pey_transaction_id"] if winner else None})
        add(key(u, "SALE_ID#" + ident), {"target": target})
        add(key(u, "SALE_REQUEST#" + source_uuid(s["idempotency_key"])), {"saleId": ident, "digest": s["request_hash"]})
        if qr and not demo:
            add(provider_key("QR", identifier(qr)), {"qr": qr, "user": u, "target": target, "saleId": ident,
                "recipient": c["pey_bank_account_id"], "totalCents": s["total_cents"], "version": c["updated_at"]})

    for p in payments.values():
        u, sid = p["user_id"], p.get("sale_id")
        require(p["is_demo"] is demo and banks[p["bank_account_id"]]["user_id"] == u, "payment bank mismatch")
        if sid:
            require(sales[sid]["user_id"] == u and charges[sid]["id"] == p["charge_id"] and
                    sales[sid]["bank_account_id"] == p["bank_account_id"], "payment sale mismatch")
        if demo:
            continue
        add(provider_key("TRANSACTION", identifier(p["pey_transaction_id"])), {"user": u, "saleId": sid, "qr": p.get("pey_qr_id"),
            "id": p["pey_transaction_id"], "sourceId": p["id"], "amount": p["base_amount_cents"], "totalCents": p["amount_cents"],
            "disposition": p["disposition"], "providerPaidAt": instant(p.get("provider_paid_at"))})

    if demo:
        require(not snapshot["shares"], "demo should have no public shares")
        add_demo_provider(snapshot, banks, charges, sales, payments, add)
    for share in snapshot["shares"]:
        sid, u = share["sale_id"], share["user_id"]
        s, c = sales[sid], charges[sid]
        require(s["user_id"] == u and s["merchant_id"] == share["merchant_id"] and c["id"] == share["charge_id"]
                and c["amount_cents"] == share["total_cents"] and c["pey_bank_account_id"] == share["recipient_id"]
                and instant(c["expires_at"]) == instant(share["expires_at"]) and c.get("qr_string")
                and hashlib.sha256(c["qr_string"].encode()).hexdigest() == share["qr_hash"]
                and re.fullmatch("[a-f0-9]{64}", share["token_hash"]), "invalid share binding")
        add(provider_key("SHARE", share["token_hash"]), {"user": u, "saleId": sid, "merchantId": s["merchant_id"],
            "chargeId": c["id"], "recipient": share["recipient_id"], "qrHash": share["qr_hash"], "totalCents": share["total_cents"],
            "expiresAt": instant(share["expires_at"]), "revokedAt": instant(share.get("revoked_at"))})
        add(key(u, "SHARE#" + sid), {"tokenHash": share["token_hash"]})
    return plan


def add_demo_provider(snapshot, banks, charges, sales, payments, add):
    by_qr = unique([c for c in charges.values() if c.get("pey_qr_id")], "pey_qr_id")
    by_tx = unique(payments.values(), "pey_transaction_id")
    provider_qrs = unique(snapshot.get("provider_qrs", []))
    for r in snapshot.get("provider_banks", []):
        add({"pk": "DEMO_PROVIDER", "sk": "BANK#" + r["id"]}, r)
    for r in provider_qrs.values():
        require(r["qr_string"].startswith("DEMO-NOT-PAYABLE:"), "payable QR in demo")
        add({"pk": "DEMO_PROVIDER", "sk": "QR#" + r["id"]}, r)
    for p in payments.values():
        add(key(p["user_id"], "DEMO_PAYMENT#" + p["pey_transaction_id"]), p)
    for tx in snapshot.get("provider_transactions", []):
        add({"pk": "DEMO_PROVIDER", "sk": "TX#" + tx["id"]}, tx)
        c = by_qr.get(tx["qr_id"])
        if not c or tx["status"] != "PAID":
            continue
        sale = sales[c["sale_id"]]
        require(tx["bank_account_id"] == banks[sale["bank_account_id"]]["pey_bank_account_id"]
                and provider_qrs[tx["qr_id"]]["bank_account_id"] == tx["bank_account_id"], "invalid demo recipient")
        payment = by_tx.get(tx["id"])
        if payment:
            require(payment["sale_id"] == sale["id"] and payment["user_id"] == sale["user_id"], "invalid demo payment binding")
        values = {"id": tx["id"], "bankId": sale["bank_account_id"], "qr": tx["qr_id"],
                  "amount": tx["base_amount_cents"], "paidAt": instant(tx["paid_at"])}
        if payment and payment["disposition"] != "pending":
            values["disposition"] = payment["disposition"]
        add(key(sale["user_id"], "DEMO_TX#" + sale["id"] + "#" + tx["id"]), values)


def apply(plan):
    for (pk, sk), item in plan.items():
        existing = get_record({"pk": pk, "sk": sk})
        require(existing is None or existing == item, "destination contains conflicting data")
    for (pk, sk), item in plan.items():
        try:
            table().put_item(Item=item, ConditionExpression="attribute_not_exists(pk)")
        except ClientError as error:
            if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
        require(get_record({"pk": pk, "sk": sk}) == item, "destination verification failed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("--environment", choices=["sandbox", "production"], required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    os.environ["PEY_ENVIRONMENT"] = args.environment
    plan = records(json.loads(args.ledger.read_text()), translate(json.loads(args.catalog.read_text())))
    if args.apply:
        apply(plan)
    print(json.dumps({"records": len(plan), "applied": args.apply}))
