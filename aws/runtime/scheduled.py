from datetime import datetime, timezone

from boto3.dynamodb.conditions import Key

from demo_payments import enabled, reconcile, refresh_demo_bank
from store import read, table


def reconcile_due(event, context):
    if not enabled():
        return {"refreshed": 0}
    cutoff = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    refreshed = 0
    for group in ("demo-bank", "demo"):
        page = table().query(IndexName="DuePayments", KeyConditionExpression=Key("dueGroup").eq(group) & Key("dueAt").lte(cutoff),
                             Limit=50)
        for row in page["Items"]:
            if context.get_remaining_time_in_millis() < 8000:
                return {"refreshed": refreshed}
            user = row["pk"].removeprefix("USER#")
            if group == "demo-bank":
                refresh_demo_bank(user, read(user, "BANK#demo"))
            else:
                reconcile(user, row["sk"].rsplit("#", 1)[-1])
            refreshed += 1
    return {"refreshed": refreshed}
