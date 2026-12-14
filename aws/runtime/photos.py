"""Private photo tickets and attachment. Gateway streams multipart uploads to S3."""
import os
import re
import time
from email import policy
from email.parser import BytesParser
from functools import lru_cache

import boto3
from botocore.exceptions import ClientError

import auth
import catalog_store
from catalog import managed
from common import ApiError, UUID_RE, integer, invalid, not_found, now, uid, uuid_value
from store import key, put_new, read, table, transact

LIMIT = 5 * 1024 * 1024
MIME = {"jpg": "image/jpeg", "png": "image/png", "heic": "image/heic"}
PREFIX = "/storage/product-photos/"


@lru_cache
def s3():
    return boto3.client("s3")


def parts(path):
    segments = path.split("/") if isinstance(path, str) else []
    if len(segments) != 4 or segments[1] != "products" or path != path.lower():
        return None
    file_id, _, ext = segments[3].rpartition(".")
    if ext not in MIME or not all(UUID_RE.fullmatch(x) for x in (segments[0], segments[2], file_id)):
        return None
    return segments[0], segments[2], MIME[ext]


def authorize_storage(event, context):
    method = event.get("httpMethod")
    params = event.get("pathParameters") or {}
    path = "/".join([params.get("owner", ""), "products", params.get("product", ""), params.get("file", "")])
    parsed = parts(path)
    try:
        user = auth.authenticate(event.get("headers") or {})["id"]
    except ApiError as exc:
        if exc.status == 401:
            raise Exception("Unauthorized") from None
        raise
    allowed = bool(parsed and parsed[0] == user and method in ("GET", "POST"))
    if allowed:
        job = read(user, "ACCOUNT_CLEANUP")
        allowed = not job or job["phase"] == "done"
    if allowed and method == "POST":
        ticket = read(user, "UPLOAD#" + path)
        allowed = bool(ticket and ticket["expires"] > int(time.time()) and ticket["state"] == "ready")
    if allowed and method == "GET":
        _, catalog = catalog_store.load(user)
        allowed = (catalog["products"].get(parsed[1]) or {}).get("photoPath") == path
    return {"principalId": user, "policyDocument": {"Version": "2012-10-17", "Statement": [
        {"Action": "execute-api:Invoke", "Effect": "Allow" if allowed else "Deny", "Resource": event["methodArn"]}]}}


def sniff(data):
    if len(data) < 12:
        return None
    if data.startswith(b"\xff\xd8\xff"):
        return MIME["jpg"]
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return MIME["png"]
    brands = {b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx"}
    if data[4:8] == b"ftyp":
        major = data[8:12]
        if major in brands:
            return MIME["heic"]
        box_size = int.from_bytes(data[:4], "big")
        end = min(len(data), box_size if box_size >= 16 else len(data))
        compatible = {data[i:i+4] for i in range(16, end-3, 4)}
        if major in (b"mif1", b"msf1") and brands & compatible and not {b"avif", b"avis"} & compatible:
            return MIME["heic"]
    return None


def verify_and_copy(path, ticket):
    bucket = os.environ["PHOTOS_BUCKET"]
    try:
        obj = s3().get_object(Bucket=bucket, Key="staging/" + path)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
            raise not_found() from exc
        raise
    with obj["Body"] as body:
        mime = obj.get("Metadata", {}).get("form-type", "")
        if obj["ContentLength"] > LIMIT + 128 * 1024 or not mime.lower().startswith("multipart/form-data;"):
            raise invalid("path", "invalid multipart upload")
        if "\r" in mime or "\n" in mime or not mime.isascii():
            raise invalid("path", "invalid content type")
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {mime}\r\n\r\n".encode() + body.read())
    fields = list(message.iter_parts())
    if len(fields) != 1 or fields[0].get_param("name", header="content-disposition") != "file":
        raise invalid("path", "expected one file")
    photo = fields[0].get_payload(decode=True)
    if (not photo or not 0 < len(photo) == ticket["size"] <= LIMIT
            or fields[0].get_content_type() != ticket["mime"] or sniff(photo[:32]) != ticket["mime"]):
        raise invalid("path", "incorrect photo size or content type")
    # The ticket can be retried concurrently, but the canonical object is immutable.
    try:
        s3().put_object(Bucket=bucket, Key="photos/" + path, Body=photo,
                        ContentType=ticket["mime"], CacheControl="private, no-store", IfNoneMatch="*")
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise


def invoke(operation, account, data, origin):
    user = account["id"]
    ident = uuid_value(data.get("productId"), "productId")
    path = data.get("path") if operation.endswith("attach") else None
    checked = False
    for _ in range(4):
        head, catalog = catalog_store.load(user)
        row = catalog["products"].get(ident)
        if not row:
            raise not_found()
        managed(row)
        if row["archived"] and not operation.endswith("remove"):
            raise ApiError(409, "PRODUCT_UNAVAILABLE", "Producto archivado.", details={"productIds": [ident]})
        if operation.endswith("prepare"):
            mime = data.get("contentType")
            ext = next((e for e, v in MIME.items() if v == mime), None)
            if not ext:
                raise invalid("contentType", "unsupported image format")
            size = integer(data, "sizeBytes", 1, LIMIT)
            if not size:
                raise invalid("sizeBytes", "required")
            name = f"{user}/products/{ident}/{uid()}.{ext}"
            from account_cleanup import available, pending
            ticket = {**key(user, "UPLOAD#" + name), "size": size, "mime": mime, "state": "ready", "expires": int(time.time()) + 86400}
            if not transact([available(user), put_new(ticket)]):
                raise pending()
            return {"upload": {"bucket": "product-photos", "method": "POST", "path": name,
                               "url": origin + PREFIX + name, "auth": "user_access_token", "formField": "file",
                               "maxBytes": LIMIT, "contentType": mime}}
        changes = []
        if operation.endswith("attach"):
            parsed = parts(path)
            if not parsed or parsed[:2] != (user, ident):
                raise invalid("path", "not a photo path for this product")
        if row.get("photoPath") == path:
            return {"product": row}
        if path:
            ticket = read(user, "UPLOAD#" + path)
            if not ticket or ticket["state"] != "ready" or ticket["expires"] <= int(time.time()):
                raise not_found()
            if not checked:
                verify_and_copy(path, ticket)
                checked = True
            changes.append({"Delete": {"TableName": table().name, "Key": catalog_store.av(key(user, "UPLOAD#" + path)),
                                      "ConditionExpression": "attribute_exists(pk)"}})
        previous = row.get("photoPath")
        row.update(photoPath=path, updatedAt=now())
        if catalog_store.publish(user, head, catalog, additional=changes):
            if previous:
                s3().delete_object(Bucket=os.environ["PHOTOS_BUCKET"], Key="photos/" + previous)
            return {"product": row}
    raise ApiError(409, "OPERATION_IN_PROGRESS", "Vuelve a intentar.", retryable=True)
