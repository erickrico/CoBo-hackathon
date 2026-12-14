"""Merchant-scoped DynamoDB keys. All business callers receive a verified user ID."""
import os
from functools import lru_cache

import boto3
from boto3.dynamodb.conditions import Key
from boto3.dynamodb.types import TypeSerializer
from botocore.exceptions import ClientError


@lru_cache
def table():
    return boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])


def owner_key(user_id):
    return "USER#" + user_id


def key(user_id, sort):
    return {"pk": owner_key(user_id), "sk": sort}


def read(user_id, sort):
    return table().get_item(Key=key(user_id, sort), ConsistentRead=True).get("Item")


def rows(user_id, prefix, descending=False):
    params = {"KeyConditionExpression": Key("pk").eq(owner_key(user_id)) & Key("sk").begins_with(prefix),
              "ConsistentRead": True, "ScanIndexForward": not descending}
    while True:
        page = table().query(**params)
        yield from page["Items"]
        if "LastEvaluatedKey" not in page:
            break
        params["ExclusiveStartKey"] = page["LastEvaluatedKey"]


@lru_cache
def client():
    return boto3.client("dynamodb")


def av(item):
    serializer = TypeSerializer()
    return {k: serializer.serialize(v) for k, v in item.items()}


def put_new(item):
    return {"Put": {"TableName": table().name, "Item": av(item), "ConditionExpression": "attribute_not_exists(pk)"}}


def check(user_id, sort, expression, values):
    result = {"TableName": table().name, "Key": av(key(user_id, sort)), "ConditionExpression": expression}
    if values:
        result["ExpressionAttributeValues"] = av(values)
    return {"ConditionCheck": result}


def transact(operations):
    try:
        client().transact_write_items(TransactItems=operations)
        return True
    except ClientError as error:
        if error.response["Error"]["Code"] == "TransactionCanceledException" and any(
            r.get("Code") in ("ConditionalCheckFailed", "TransactionConflict")
            for r in error.response.get("CancellationReasons", [])
        ):
            return False
        raise
