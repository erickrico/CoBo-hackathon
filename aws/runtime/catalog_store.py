"""Publish catalog changes atomically, including imports over 100 rows.

Readers pin one manifest. Immutable pages are shared across versions, and a
conditional transaction publishes the new manifest and optional import receipt.
"""
import hashlib
import json
import time
from collections import defaultdict


from common import ApiError, uid
from store import av, key, read, table, transact


def load(user_id):
    head = read(user_id, "CATALOG") or {}
    pages = head.get("pages", [])
    catalog = {"products": {}, "categories": {}}
    for offset in range(0, len(pages), 100):
        remaining = [key(user_id, "PAGE#" + digest) for digest in pages[offset:offset + 100]]
        for attempt in range(5):
            result = table().meta.client.batch_get_item(RequestItems={
                table().name: {"Keys": remaining, "ConsistentRead": True}
            })
            for page in result["Responses"][table().name]:
                for domain, row in json.loads(page["content"]):
                    catalog[domain][row["id"]] = row
            remaining = result.get("UnprocessedKeys", {}).get(table().name, {}).get("Keys", [])
            if not remaining:
                break
            time.sleep(0.025 * (2 ** attempt))
        if remaining:
            raise ApiError(503, "STORAGE_UNAVAILABLE", "Vuelve a intentar.", retryable=True)
    if sum(len(items) for items in catalog.values()) != head.get("count", 0):
        raise RuntimeError("catalog manifest and pages disagree")
    return head, catalog


def publish(user_id, head, catalog, receipt=None, additional=(), cleanup=False):
    groups = defaultdict(list)
    for domain, rows in catalog.items():
        for ident, row in rows.items():
            groups[ident[0]].append((domain, ident, row))
    digests = []
    previous = set(head.get("pages", []))
    with table().batch_writer() as batch:
        for group in sorted(groups):
            ordered = sorted(groups[group], key=lambda entry: (entry[0], entry[1]))
            for offset in range(0, len(ordered), 32):
                content = json.dumps([(domain, row) for domain, _, row in ordered[offset:offset + 32]],
                                     sort_keys=True, ensure_ascii=False, separators=(",", ":"))
                digest = hashlib.sha256(content.encode()).hexdigest()
                if digest not in previous:
                    batch.put_item(Item={**key(user_id, "PAGE#" + digest), "content": content})
                digests.append(digest)
    item = {**key(user_id, "CATALOG"), "version": uid(), "pages": digests,
            "count": sum(len(rows) for rows in catalog.values())}
    change = {"TableName": table().name, "Item": av(item), "ConditionExpression": "attribute_not_exists(pk)"}
    if head:
        change.update(ConditionExpression="version=:previous", ExpressionAttributeValues={":previous": {"S": head["version"]}})
    operations = [{"Put": change}, *additional]
    if not cleanup:
        from account_cleanup import available
        operations.append(available(user_id))
    if receipt:
        operations.append({"Put": {"TableName": table().name, "Item": av(receipt),
                                   "ConditionExpression": "attribute_not_exists(pk)"}})
    return transact(operations)
