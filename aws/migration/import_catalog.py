"""Import a catalog snapshot into a new AWS stack, then verify per-owner records."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from botocore.exceptions import ClientError

import catalog_store
import photos
from store import key, read, table


def source_uuid(value):
    # PostgreSQL accepts historical UUIDs with any version and variant.
    parsed = str(UUID(value))
    if parsed != value.lower():
        raise ValueError("source UUID is not canonical")
    return parsed


def translate(snapshot):
    expected = {"merchants", "categories", "products", "product_imports"}
    if set(snapshot) != expected or not all(isinstance(snapshot[k], list) for k in expected):
        raise ValueError("expected the four tables produced by export_catalog.sql")
    owners = {}
    for domain in ("merchants", "categories", "products", "product_imports"):
        for raw in snapshot[domain]:
            user = source_uuid(raw["user_id"])
            plan = owners.setdefault(user, {"categories": {}, "products": {}, "records": {}})
            ident = source_uuid(raw["id"])
            if domain == "merchants":
                item = {"id": ident, "fullName": raw["full_name"], "businessName": raw["business_name"],
                        "phoneE164": raw.get("phone_e164"), "phoneVerified": bool(raw.get("phone_verified_at")),
                        "email": raw["email"], "createdAt": raw["created_at"], "updatedAt": raw["updated_at"],
                        "tipsEnabled": raw.get("tips_enabled", False), "saleSeq": raw["sale_seq"]}
                destination, name = plan["records"], "PROFILE"
            elif domain == "product_imports":
                name = "IMPORT#" + source_uuid(raw["idempotency_key"])
                item = {"digest": raw["request_hash"], "ids": raw["result_product_ids"],
                        "toCreate": raw["to_create"], "toUpdate": raw["to_update"]}
                destination = plan["records"]
            else:
                item = {"id": ident, "name": raw["name"], "icon": raw["icon"], "archived": bool(raw.get("archived_at")),
                        "sortOrder": raw.get("sort_order", 0), "createdAt": raw["created_at"], "updatedAt": raw["updated_at"]}
                if domain == "products":
                    item.update(priceCents=raw["price_cents"], stockQuantity=raw.get("stock_quantity"),
                                trackStock=raw["track_stock"], quickAccess=raw["quick_access"],
                                hidden=bool(raw.get("hidden_at")), external=raw.get("external"), size=raw.get("size"),
                                color=raw.get("color"), photoPath=raw.get("photo_path"), categoryId=raw.get("category_id"))
                name, destination = ident, plan[domain]
            if name in destination:
                raise ValueError("duplicate record in source")
            destination[name] = item
    for user, plan in owners.items():
        for product in plan["products"].values():
            category = product["categoryId"]
            path = product["photoPath"]
            if category and category not in plan["categories"]:
                raise ValueError("dangling or cross-owner product category")
            parsed = photos.parts(path) if path else None
            if path and (not parsed or parsed[:2] != (user, product["id"])):
                raise ValueError("invalid source photo ownership")
        for name, receipt in plan["records"].items():
            if name.startswith("IMPORT#") and any(i not in plan["products"] for i in receipt["ids"]):
                raise ValueError("dangling or cross-owner import receipt")
    return owners


def copy_photo(path, directory, apply):
    if directory is None:
        raise ValueError("the snapshot references photos; supply --photo-dir")
    photo = (directory / path).read_bytes()
    mime = photos.parts(path)[2]
    if not 0 < len(photo) <= photos.LIMIT or photos.sniff(photo[:32]) != mime:
        raise ValueError("source photo has invalid bytes or size")
    if not apply:
        return
    bucket = os.environ["PHOTOS_BUCKET"]
    target = "photos/" + path
    try:
        photos.s3().put_object(Bucket=bucket, Key=target, Body=photo, ContentType=mime,
                               CacheControl="private, no-store", IfNoneMatch="*")
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
    with photos.s3().get_object(Bucket=bucket, Key=target)["Body"] as body:
        if hashlib.sha256(photo).digest() != hashlib.sha256(body.read()).digest():
            raise ValueError("target photo checksum differs")


def migrate(owners, directory=None, apply=False):
    # Validate the complete source before attempting a write.
    for plan in owners.values():
        for product in plan["products"].values():
            if product["photoPath"]:
                copy_photo(product["photoPath"], directory, False)
    if not apply:
        return
    for user, plan in owners.items():
        for product in plan["products"].values():
            if product["photoPath"]:
                copy_photo(product["photoPath"], directory, True)
        for name, record in plan["records"].items():
            item = {**key(user, name), **record}
            try:
                table().put_item(Item=item, ConditionExpression="attribute_not_exists(pk)")
            except ClientError as error:
                if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
            if read(user, name) != item:
                raise ValueError("target profile or import receipt differs; stopped without replacement")
        head, existing = catalog_store.load(user)
        desired = {domain: plan[domain] for domain in ("products", "categories")}
        if desired != existing and (head or not catalog_store.publish(user, head, desired)):
            raise ValueError("target catalog has other writes; stopped without replacement")
        if catalog_store.load(user)[1] != desired:
            raise ValueError("catalog verification failed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--photo-dir", type=Path, help="private objects exported under their original keys")
    parser.add_argument("--apply", action="store_true", help="copy to TABLE_NAME and PHOTOS_BUCKET in the configured AWS account")
    args = parser.parse_args()
    owners = translate(json.loads(args.snapshot.read_text()))
    migrate(owners, args.photo_dir, args.apply)
    print(json.dumps({"mode": "applied and verified" if args.apply else "validated source",
                      "owners": len(owners), "products": sum(len(p["products"]) for p in owners.values()),
                      "categories": sum(len(p["categories"]) for p in owners.values())}))
