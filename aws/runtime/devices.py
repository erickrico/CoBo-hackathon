"""APNs device ownership and notification outbox records."""
import hashlib
import os
import re
from uuid import NAMESPACE_URL, uuid5

from common import boolean, invalid, now, uid
from store import av, key, put_new, table, transact


def environments():
    return set(os.environ.get("PUSH_ENVIRONMENTS", "sandbox").split(",")) if os.environ.get("PUSH_ENABLED") == "true" else set()


def token_key(token):
    return {"pk": "DEVICE_TOKEN#" + hashlib.sha256(token.encode()).hexdigest(), "sk": "OWNER"}


def register(account, data):
    from demo_payments import busy
    token, environment = data.get("apnsToken"), data.get("environment")
    if not isinstance(token, str) or not re.fullmatch(r"[a-fA-F0-9]{32,200}", token):
        raise invalid("apnsToken", "must be a hex APNs token")
    if environment not in ("sandbox", "production"):
        raise invalid("environment", "invalid APNs environment")
    token = token.lower()
    enabled = boolean(data, "enabled", True)
    user = account["id"]
    for _ in range(4):
        registry_key = token_key(token)
        previous = table().get_item(Key=registry_key, ConsistentRead=True).get("Item")
        ident = previous["id"] if previous else uid()
        current = {**registry_key, "user": user, "id": ident, "revision": uid()}
        dev = {**key(user, "DEVICE#" + ident), "id": ident, "apnsToken": token, "environment": environment,
               "enabled": enabled, "updatedAt": now(), "revision": current["revision"]}
        registry, device = put_new(current), put_new(dev)
        from account_cleanup import available
        operations = [registry, device, available(user)]
        if previous:
            values = av({":v": previous["revision"]})
            registry["Put"].update(ConditionExpression="revision=:v", ExpressionAttributeValues=values)
            if previous["user"] == user:
                device["Put"].update(ConditionExpression="revision=:v", ExpressionAttributeValues=values)
            else:
                operations.append({"Delete": {"TableName": table().name, "Key": av(key(previous["user"], "DEVICE#" + ident)),
                                              "ConditionExpression": "revision=:v", "ExpressionAttributeValues": values}})
        if transact(operations):
            accepted = environments()
            return {"device": {k: dev[k] for k in ("id", "environment", "enabled", "updatedAt")},
                    "push": {"configured": bool(accepted), "environmentAccepted": environment in accepted}}
    raise busy()


def outbox(user, event_key, kind, demo, sale_id=None, timestamp=None):
    stamp = timestamp or now()
    return {**key(user, "OUTBOX#" + event_key), "id": str(uuid5(NAMESPACE_URL, user + "/" + event_key)), "kind": kind,
            "saleId": sale_id, "demo": demo, "createdAt": stamp, "state": "pending", "dueGroup": "push",
            "dueAt": stamp, "attempts": 0}
