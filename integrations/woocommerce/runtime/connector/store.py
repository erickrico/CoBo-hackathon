"""Small CAS store. Whole records are JSON strings so monetary integers remain exact.

No automatic TTL on sale or dedupe records: deleting them would permit a replay.
Lease expiry is longer than Lambda's execution deadline; a timed-out owner cannot
still be making remote mutations when another invocation takes over.
"""
import copy
import json
from contextlib import contextmanager
from uuid import uuid4

from .common import Fault, encoded


class MemoryStore:
    def __init__(self):
        self.rows = {}

    def get(self, key):
        return copy.deepcopy(self.rows.get(key))

    def put(self, key, value, revision=None):
        current = self.rows.get(key)
        if (current or {}).get('_rev') != revision:
            raise Fault('concurrent_update')
        value = {**value, '_rev': (revision or 0) + 1}
        self.rows[key] = copy.deepcopy(value)
        return copy.deepcopy(value)

    def scan(self, prefix):
        return [(k, copy.deepcopy(v)) for k, v in list(self.rows.items()) if k.startswith(prefix)]


class DynamoStore:
    def __init__(self, table):
        self.table = table

    def get(self, key):
        item = self.table.get_item(Key={'pk': key}, ConsistentRead=True).get('Item')
        return json.loads(item['document']) if item else None

    def put(self, key, value, revision=None):
        value = {**value, '_rev': (revision or 0) + 1}
        args = dict(Item={'pk': key, 'revision': value['_rev'], 'document': encoded(value).decode()},
                    ConditionExpression='attribute_not_exists(pk)' if revision is None else 'revision = :r')
        if revision is not None:
            args['ExpressionAttributeValues'] = {':r': revision}
        try:
            self.table.put_item(**args)
        except Exception as exc:
            if getattr(exc, 'response', {}).get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
                raise Fault('concurrent_update') from None
            raise
        return value

    def scan(self, prefix):
        args = {'FilterExpression': 'begins_with(pk, :p)', 'ExpressionAttributeValues': {':p': prefix},
                'ConsistentRead': True}
        while True:
            page = self.table.scan(**args)
            for row in page.get('Items', []):
                yield row['pk'], json.loads(row['document'])
            if not page.get('LastEvaluatedKey'):
                break
            args['ExclusiveStartKey'] = page['LastEvaluatedKey']


def save(store, key, value):
    return store.put(key, value, value.get('_rev'))


@contextmanager
def lease(store, key, now, seconds=180):
    key = 'lock#' + key
    old = store.get(key)
    if old and old['until'] > now():
        raise Fault('operation_in_progress', 409)
    owner = str(uuid4())
    row = store.put(key, {'owner': owner, 'until': now() + seconds}, (old or {}).get('_rev'))
    try:
        yield
    finally:
        current = store.get(key)
        if current and current['owner'] == owner:
            save(store, key, {**current, 'until': 0})
