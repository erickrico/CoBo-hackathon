"""Resume merchant data erasure across DynamoDB and versioned private storage."""
import os

from boto3.dynamodb.conditions import Key

import catalog_store
import devices
import photos
from demo_payments import future
from common import ApiError, boolean, invalid, now, uid
from store import av, check, key, put_new, read, rows, table, transact

MARKER = "ACCOUNT_CLEANUP"


def available(user):
    return check(user, MARKER, "attribute_not_exists(pk) OR phase=:done", {":done": "done"})


def pending():
    return ApiError(409, "OPERATION_IN_PROGRESS", "La eliminación de datos sigue en curso.", retryable=True)


def job_change(job, updates):
    prior = job["revision"]
    job.update(updates, revision=uid())
    return {"Put": {"TableName": table().name, "Item": av(job), "ConditionExpression": "revision=:v",
                    "ExpressionAttributeValues": av({":v": prior})}}


def start(user):
    for _ in range(4):
        previous = read(user, MARKER)
        if previous and previous["phase"] != "done":
            return previous
        job = {**key(user, MARKER), "phase": "catalog", "revision": uid(), "startedAt": now(), "photosRemoved": 0,
               "dueGroup": "account-cleanup", "dueAt": now()}
        write = put_new(job)
        if previous:
            write["Put"].update(ConditionExpression="revision=:v", ExpressionAttributeValues=av({":v": previous["revision"]}))
        if transact([write]):
            return job
    raise pending()


def archive(user, job):
    head, catalog = catalog_store.load(user)
    count = 0
    for domain, products in catalog.items():
        for row in products.values():
            row.update(archived=True, updatedAt=job["startedAt"])
            if domain == "products":
                count += int(bool(row.get("photoPath")))
                row["photoPath"] = None
    operations = [job_change(job, {"phase": "objects", "photosRemoved": count})]
    from merchant_pey import CONNECTION
    connection = read(user, CONNECTION)
    if connection:
        # Erase the credential and its exclusive binding together with the profile.
        for target in (key(user, CONNECTION), connection["registryKey"]):
            operations.append({"Delete": {"TableName": table().name, "Key": av(target)}})
    if read(user, "PROFILE"):
        operations.append({"Update": {"TableName": table().name, "Key": av(key(user, "PROFILE")),
            "UpdateExpression": "SET fullName=:name, businessName=:name, phoneE164=:nil, phoneVerified=:off, email=:nil, updatedAt=:at",
            "ExpressionAttributeValues": av({":name": "Deleted Merchant", ":nil": None, ":off": False, ":at": job["startedAt"]})}})
    return catalog_store.publish(user, head, catalog, additional=operations, cleanup=True)


def remove_objects(user, context):
    s3 = photos.s3()
    bucket = os.environ["PHOTOS_BUCKET"]
    for prefix in ("staging/", "photos/"):
        while context is None or context.get_remaining_time_in_millis() > 6000:
            page = s3.list_object_versions(Bucket=bucket, Prefix=prefix + user + "/", MaxKeys=200)
            objects = [{"Key": entry["Key"], "VersionId": entry["VersionId"]} for kind in ("Versions", "DeleteMarkers")
                       for entry in page.get(kind, [])]
            if not objects:
                break
            reply = s3.delete_objects(Bucket=bucket, Delete={"Objects": objects, "Quiet": True})
            if reply.get("Errors"):
                raise RuntimeError("object erasure incomplete")
        else:
            return False
    return True


def remove_devices(user, context):
    for device in rows(user, "DEVICE#"):
        if context and context.get_remaining_time_in_millis() < 6000:
            return False
        values = av({":v": device["revision"]})
        keys = [devices.token_key(device["apnsToken"]), key(user, device["sk"])]
        if not transact([{"Delete": {"TableName": table().name, "Key": av(k), "ConditionExpression": "revision=:v",
                                     "ExpressionAttributeValues": values}} for k in keys]):
            if read(user, device["sk"]):
                return False
    for ticket in rows(user, "UPLOAD#"):
        if context and context.get_remaining_time_in_millis() < 6000:
            return False
        table().delete_item(Key=key(user, ticket["sk"]))
    return True


def process(user, context):
    job = read(user, MARKER)
    if not job:
        return None
    if job["phase"] == "catalog" and not archive(user, job):
        return None
    if job["phase"] == "objects":
        # One worker owns destructive operations for longer than either Lambda can run.
        # A timed-out worker can resume after the lease without racing a new catalog.
        if job.get("leaseUntil", "") > now():
            return None
        if not transact([job_change(job, {"leaseUntil": future(65)})]):
            return None
        if not remove_objects(user, context) or not remove_devices(user, context):
            return None
        job.pop("dueAt", None)
        job.pop("dueGroup", None)
        if not transact([job_change(job, {"phase": "done", "completedAt": now()})]):
            return None
    return {"deleted": True, "photosRemoved": job["photosRemoved"]}


def delete(account, data, context):
    if boolean(data, "confirm") is not True:
        raise invalid("confirm", "must be true to delete account")
    start(account["id"])
    result = process(account["id"], context)
    if result is None:
        raise pending()
    return result


def scheduled(event, context):
    due = table().query(IndexName="DuePayments", KeyConditionExpression=Key("dueGroup").eq("account-cleanup") & Key("dueAt").lte(now()), Limit=25)
    finished = 0
    for row in due["Items"]:
        if context.get_remaining_time_in_millis() < 8000:
            break
        finished += process(row["pk"].removeprefix("USER#"), context) is not None
    return {"finished": finished}
