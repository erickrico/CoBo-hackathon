"""Store-scoped connector identities. Existing primary connections keep their original keys."""
from uuid import NAMESPACE_URL, uuid5

from common import invalid, uuid_value
from store import read, table

PRIMARY = "COMMERCE"
PREFIX = "COMMERCE#"
FIELDS = {"shopify": "shopDomain", "woocommerce": "storeUrl"}


def store_id(user, provider, address):
    # Stable over reauthorization. The signed connector protocol expects a UUID per identity.
    return str(uuid5(NAMESPACE_URL, "\n".join(("cobo/store/v1", user, provider, address))))


def record_key(scope):
    return PREFIX + uuid_value(scope, "storeId") if scope is not None else PRIMARY


def order_key(provider, sale_id, scope=None):
    return "STORE_SALE#" + provider + "#" + (scope + "#" if scope else "") + sale_id


def alias_key(scope):
    return {"pk": "COMMERCE_LINK#" + scope, "sk": "ORIGIN"}


def resolve_event(merchant, provider, address):
    # Called only after signature verification. Never take an owner from the event body.
    link = table().get_item(Key=alias_key(merchant), ConsistentRead=True).get("Item")
    if not link:
        return merchant, PRIMARY
    user = link["owner"]
    if store_id(user, provider, address) != merchant:
        raise invalid("connection", "invalid connector scope")
    return user, record_key(merchant)


def selected(user, provider, scope):
    record = read(user, record_key(scope))
    if scope is not None and (not record or record.get("provider") != provider or record.get("storeId") != scope
                              or store_id(user, provider, record["store"]) != scope):
        raise invalid("storeId", "unknown store")
    return record
