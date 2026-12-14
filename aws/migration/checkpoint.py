"""Capture private, exact DynamoDB item changes between two writer-fenced checkpoints."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path

import boto3
from botocore.exceptions import ClientError


def encode(value):
    if isinstance(value, bytes):
        return base64.b64encode(value).decode("ascii")
    raise TypeError("invalid DynamoDB wire value")


def normalize(attribute):
    kind, value = next(iter(attribute.items()))
    if kind == "M":
        value = {k: normalize(v) for k, v in value.items()}
    elif kind == "L":
        value = [normalize(v) for v in value]
    elif kind in ("SS", "NS", "BS"):
        value = sorted(value)
    return {kind: value}


def decode(attribute):
    kind, value = next(iter(attribute.items()))
    if kind == "B":
        value = base64.b64decode(value, validate=True)
    elif kind == "BS":
        value = [base64.b64decode(v, validate=True) for v in value]
    elif kind == "M":
        value = {k: decode(v) for k, v in value.items()}
    elif kind == "L":
        value = [decode(v) for v in value]
    return {kind: value}


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def capture(table, directory):
    os.umask(0o077)
    directory.mkdir(mode=0o700)
    client = boto3.client("dynamodb")
    meta = client.describe_table(TableName=table)["Table"]
    names = [k["AttributeName"] for k in meta["KeySchema"]]
    hashes = {}
    with (directory / "items.ndjson").open("xb") as out:
        for page in client.get_paginator("scan").paginate(TableName=table, ConsistentRead=True):
            for item in page["Items"]:
                item = {k: normalize(v) for k, v in item.items()}
                key = json.dumps([item[n] for n in names], sort_keys=True, default=encode).encode()
                raw = json.dumps(item, sort_keys=True, separators=(",", ":"), default=encode).encode()
                ident = digest(key)
                if ident in hashes:
                    raise ValueError("duplicate key in scan")
                hashes[ident] = digest(raw)
                out.write(raw + b"\n")
    meta = {"table": meta["TableArn"], "keyNames": names, "rows": hashes,
            "fileSha256": digest_file(directory / "items.ndjson")}
    (directory / "manifest.json").write_text(json.dumps(meta, sort_keys=True))
    return len(hashes)


def digest_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def delta(before, after):
    old, new = [json.loads((d / "manifest.json").read_text()) for d in (before, after)]
    for directory, manifest in ((before, old), (after, new)):
        if digest_file(directory / "items.ndjson") != manifest["fileSha256"]:
            raise ValueError("checkpoint bytes differ from manifest")
    if old["keyNames"] != new["keyNames"]:
        raise ValueError("incompatible table keys")
    old, new = old["rows"], new["rows"]
    return {"added": len(new.keys() - old.keys()), "removed": len(old.keys() - new.keys()),
            "modified": sum(old[k] != new[k] for k in old.keys() & new.keys())}


def restore(directory, target, verification):
    manifest = json.loads((directory / "manifest.json").read_text())
    source = directory / "items.ndjson"
    if digest_file(source) != manifest["fileSha256"]:
        raise ValueError("source checkpoint checksum mismatch")
    client = boto3.client("dynamodb")
    info = client.describe_table(TableName=target)["Table"]
    if info["TableArn"] == manifest["table"] or [k["AttributeName"] for k in info["KeySchema"]] != manifest["keyNames"]:
        raise ValueError("use an isolated target with the same key schema")
    with source.open("rb") as raw:
        for line in raw:
            item = {k: decode(v) for k, v in json.loads(line).items()}
            try:
                client.put_item(TableName=target, Item=item, ConditionExpression="attribute_not_exists(#partition)",
                                ExpressionAttributeNames={"#partition": manifest["keyNames"][0]})
            except ClientError as error:
                if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
                key = {k: item[k] for k in manifest["keyNames"]}
                prior = client.get_item(TableName=target, Key=key, ConsistentRead=True).get("Item", {})
                if {k: normalize(v) for k, v in prior.items()} != {k: normalize(v) for k, v in item.items()}:
                    raise ValueError("restore target contains conflicting writes") from error
    capture(target, verification)
    result = delta(directory, verification)
    if any(result.values()):
        raise ValueError("restored table differs from source")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    save = sub.add_parser("capture")
    save.add_argument("table")
    save.add_argument("directory", type=Path)
    compare = sub.add_parser("compare")
    compare.add_argument("before", type=Path)
    compare.add_argument("after", type=Path)
    replay = sub.add_parser("restore")
    replay.add_argument("directory", type=Path)
    replay.add_argument("target")
    replay.add_argument("verification", type=Path)
    args = parser.parse_args()
    if args.cmd == "capture":
        result = {"rows": capture(args.table, args.directory)}
    elif args.cmd == "compare":
        result = delta(args.before, args.after)
    else:
        result = restore(args.directory, args.target, args.verification)
    print(json.dumps(result))
