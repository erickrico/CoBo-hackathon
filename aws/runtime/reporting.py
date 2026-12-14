"""Ventas reporting with merchant-local calendar dates and immutable line snapshots."""
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from boto3.dynamodb.conditions import Key

import catalog_store
import demo_payments
from common import boolean, integer, invalid, not_found, text_value, uuid_value
from store import owner_key, table

VIRTUAL = {"quick": ("Cobro rápido", "bolt"), "uncategorized": ("Sin categoría", "bag"),
           "historical_unknown": ("Sin registro histórico", "bag")}
GROUP = {"paid": "paid", "creating": "pending", "awaiting_payment": "pending", "expired": "notPaid",
         "creation_failed": "notPaid", "cancelled": "notPaid", "creation_unknown": "review"}
GROUPS = ("paid", "pending", "notPaid", "review")


def iso(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_period(data):
    if not isinstance(data, dict):
        raise invalid("period", "required")
    kind, zone = data.get("kind"), data.get("timeZone")
    tz = None
    if kind != "range" or zone is not None:
        try:
            tz = ZoneInfo(zone)
        except (TypeError, ValueError, ZoneInfoNotFoundError):
            raise invalid("period.timeZone", "must be an IANA time zone")
    day = None
    if kind == "range":
        try:
            start, end = [datetime.fromisoformat(data[k]) for k in ("from", "to")]
            if start.tzinfo is None:
                start = start.replace(tzinfo=timezone.utc)
            if end.tzinfo is None:
                end = end.replace(tzinfo=timezone.utc)
        except (KeyError, TypeError, ValueError):
            raise invalid("period", "must provide ISO timestamps")
        if not timedelta(0) < end - start <= timedelta(days=93):
            raise invalid("period", "range must be positive and at most 93 days")
    elif kind in ("week", "day"):
        try:
            day = date.fromisoformat(data["date"])
            if day.isoformat() != data["date"]:
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise invalid("period.date", "must be YYYY-MM-DD")
        if kind == "week":
            first = data.get("weekStart", "monday")
            if first not in ("monday", "sunday"):
                raise invalid("period.weekStart", "must be monday or sunday")
            day -= timedelta(days=(day.weekday() + (first == "sunday")) % 7)
        start = datetime.combine(day, time.min, tz)
        end = datetime.combine(day + timedelta(days=7 if kind == "week" else 1), time.min, tz)
    else:
        raise invalid("period.kind", "must be day, week or range")
    return {"kind": kind, "timeZone": zone, "from": iso(start), "to": iso(end), "date": day.isoformat() if day else None}


def money_bucket():
    return {"count": 0, "subtotalCents": 0, "tipCents": 0, "totalCents": 0}


def allocations(sale):
    if sale["kind"] == "quick":
        return {"quick": (sale["subtotalCents"], *VIRTUAL["quick"])}, True
    items = sale["items"]
    if not items or sum(line["lineTotalCents"] for line in items) != sale["subtotalCents"]:
        return {"historical_unknown": (sale["subtotalCents"], *VIRTUAL["historical_unknown"])}, False
    amounts = {}
    for line in items:
        key = (line.get("categoryId") or "uncategorized") if line.get("categorySnapshotVersion") else "historical_unknown"
        name, icon = VIRTUAL.get(key, (line.get("categoryName"), line.get("categoryIcon") or "bag"))
        amounts[key] = (line["lineTotalCents"] + amounts.get(key, (0,))[0], name, icon)
    return amounts, True


def period_rows(user, period):
    prefix = "SALE#" + demo_payments.ledger_mode() + "#"
    bounds = Key("sk").between(prefix + period["from"], prefix + period["to"])
    params = {"KeyConditionExpression": Key("pk").eq(owner_key(user)) & bounds,
              "ConsistentRead": True, "ScanIndexForward": False}
    while True:
        page = table().query(**params)
        yield from page["Items"]
        if "LastEvaluatedKey" not in page:
            return
        params["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def report(account, data):
    period = parse_period(data.get("period"))
    key = data.get("categoryKey")
    if key is not None and (not isinstance(key, str) or key not in VIRTUAL):
        key = uuid_value(key, "categoryKey")
    user = account["id"]
    summary_requested = boolean(data, "includeSummary", True) and key is None
    category_requested = boolean(data, "includeCategorySummary", False) or key is not None
    status, tip = data.get("status"), data.get("tip")
    if status is not None and status not in ("paid", "pending", "not_paid", "review"):
        raise invalid("status", "unknown status filter")
    if tip is not None and tip not in ("with_tip", "without_tip"):
        raise invalid("tip", "unknown tip filter")
    cursor = data.get("cursor")
    if cursor is not None and (not isinstance(cursor, str) or not re.fullmatch(r"n[1-9][0-9]{0,9}", cursor)):
        raise invalid("cursor", "invalid cursor")
    limit = integer(data, "limit", 1, 50, 30)
    term = text_value(data, "concept", 40).casefold() if data.get("concept") else ""
    term = " ".join(re.sub(r"[%_\\]", " ", term).split())
    if summary_requested or key and key not in VIRTUAL:
        _, catalog = catalog_store.load(user)
        if key and key not in VIRTUAL and key not in catalog["categories"]:
            raise not_found()
    sums = {name: money_bucket() for name in GROUPS}
    categories, selected = {}, []
    complete, category_complete = True, True
    count = tipped_count = sample = 0
    rate_sum = Decimal(0)
    for row in period_rows(user, period) if demo_payments.ledger_mode() else ():
        sale = demo_payments.sale_view(row)
        if term not in (sale["concept"] or "").casefold() or (tip is not None and (tip == "with_tip") != bool(sale["tipCents"])):
            continue
        group = GROUP[sale["status"]]
        count += 1
        if count <= 20000 and summary_requested:
            sums[group]["count"] += 1
            for field in ("subtotalCents", "totalCents", "tipCents"):
                sums[group][field] += sale[field]
            if group == "paid" and sale["tipCents"]:
                tipped_count += 1
                if sale["subtotalCents"]:
                    sample += 1
                    rate_sum += Decimal(10000 * sale["tipCents"]) / sale["subtotalCents"]
        if count > 20000:
            complete = False
        if category_requested:
            amounts, valid = allocations(sale)
            category_complete = category_complete and valid
            if count <= 20000:
                for category, (amount, name, icon) in amounts.items():
                    if category not in categories:
                        categories[category] = {"key": category, "categoryId": None if category in VIRTUAL else category,
                            "name": name, "icon": icon, **{g: {"count": 0, "subtotalCents": 0} for g in GROUPS}}
                    bucket = categories[category][group]
                    bucket["count"] += 1
                    bucket["subtotalCents"] += amount
            if key:
                if key not in amounts:
                    continue
                sale.update(categorySubtotalCents=amounts[key][0], categoryAttributionComplete=valid)
        wanted = "notPaid" if status == "not_paid" else status
        if (wanted is None or wanted == group) and (cursor is None or sale["number"] < int(cursor[1:])):
            selected.append(sale)
            # Keep a bounded keyset page even if the database timestamp order
            # differs from the sale sequence following an import.
            if len(selected) > limit:
                selected.sort(key=lambda s: s["number"], reverse=True)
                selected.pop()
    selected.sort(key=lambda s: s["number"], reverse=True)
    summary = None
    if summary_requested:
        stocks = [p["stockQuantity"] for p in catalog["products"].values() if not p["archived"] and p["trackStock"]]
        avg = int((rate_sum / sample).to_integral_value(rounding=ROUND_HALF_UP)) if complete and sample and sample == tipped_count else None
        summary = {**sums, "complete": complete, "lowStockCount": sum(0 < stock <= 2 for stock in stocks),
                   "outOfStockCount": sum(stock <= 0 for stock in stocks), "tips": {
                       "paidSalesWithTip": tipped_count, "tipCents": sums["paid"]["tipCents"],
                       "averageTipBasisPoints": avg, "averageTipSampleCount": sample}}
    return {"period": period, "sales": selected, "nextCursor": f"n{selected[-1]['number']}" if len(selected) == limit else None,
            "summary": summary, "categorySummary": {"buckets": list(categories.values()), "complete": complete and category_complete}
            if category_requested else None}
