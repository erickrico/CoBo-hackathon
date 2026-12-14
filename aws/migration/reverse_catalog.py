"""Prepare a guarded Postgres rollback for a cutover whose only writes were local product changes."""
import argparse
import base64
import json
import os
from pathlib import Path

from boto3.dynamodb.types import TypeDeserializer

import checkpoint
import snapshot
from import_catalog import translate
from import_live_ledger import require

COLUMNS = {"name":"name", "priceCents":"price_cents", "icon":"icon", "photoPath":"photo_path", "trackStock":"track_stock",
           "stockQuantity":"stock_quantity", "quickAccess":"quick_access", "sortOrder":"sort_order", "size":"size",
           "color":"color", "categoryId":"category_id", "external":"external", "createdAt":"created_at", "updatedAt":"updated_at"}


def items(directory):
    decoder = TypeDeserializer()
    result = {}
    for line in (directory/"items.ndjson").read_bytes().splitlines():
        item = {k: decoder.deserialize(checkpoint.decode(v)) for k,v in json.loads(line).items()}
        key = item["pk"], item["sk"]
        require(key not in result, "duplicate checkpoint identity")
        result[key] = item
    return result


def catalog(rows, owner):
    head = rows.get((owner, "CATALOG"), {})
    content = {"products":{}, "categories":{}}
    for h in head.get("pages", []):
        page = rows[(owner, "PAGE#" + h)]["content"]
        require(checkpoint.digest(page.encode()) == h, "invalid catalog page digest")
        for kind, r in json.loads(page):
            require(r["id"] not in content[kind], "duplicate item in catalog manifest")
            content[kind][r["id"]] = r
    require(sum(map(len, content.values())) == head.get("count", 0), "catalog item count differs")
    return content


def prepare(directory, before, after):
    snapshot.verify(directory)
    checkpoint.delta(before, after)
    require(json.loads((before/"manifest.json").read_text())["table"] == json.loads((after/"manifest.json").read_text())["table"],
            "cutover checkpoints must belong to the same table")
    old, new = (items(d) for d in (before, after))
    source = json.loads((directory/"catalog.json").read_text())
    expected = translate(source)
    sql_products = {r["id"]:r for r in source["products"]}
    owners = set()
    for (pk, sk) in old.keys() | new.keys():
        if old.get((pk, sk)) != new.get((pk, sk)):
            require(pk.startswith("USER#") and (sk == "CATALOG" or sk.startswith("PAGE#")),
                    "post-switch changes include another domain; keep the previous writer fenced")
            owners.add(pk)
    operations = []
    for pk in sorted(owners):
        user = pk.removeprefix("USER#")
        start, end = catalog(old, pk), catalog(new, pk)
        require(user in expected and all(expected[user][d] == start[d] for d in start), "initial AWS catalog differs from the frozen source")
        require(start["categories"] == end["categories"] and start["products"].keys() <= end["products"].keys(),
                "category changes or product deletion require a separate reconciliation")
        for ident, product in sorted(end["products"].items()):
            prev = start["products"].get(ident)
            if prev == product:
                continue
            old_row = sql_products.get(ident)
            require(not product.get("external") and not (prev or {}).get("external")
                    and product.get("photoPath") == (prev or {}).get("photoPath"), "external product or photo change requires its own rollback")
            require(prev or not old_row, "new product collides with another owner")
            desired = {dest: product.get(src) for src,dest in COLUMNS.items()}
            desired.update(id=ident, user_id=user)
            for flag, column in (("archived","archived_at"),("hidden","hidden_at")):
                desired[column] = ((old_row or {}).get(column) or product["updatedAt"]) if product.get(flag) else None
            operations.append({"previous":old_row, "desired":desired})
    return operations


def output(operations):
    # Base64 is a SQL-literal-safe wire encoding. Values never become executable SQL.
    blob = base64.b64encode(json.dumps(operations, ensure_ascii=False).encode()).decode()
    columns = ["id","user_id",*COLUMNS.values(),"hidden_at","archived_at"]
    updates = [c for c in columns if c not in ("id","user_id","created_at")]
    return f"""\\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL TIME ZONE 'UTC';
LOCK TABLE products IN SHARE ROW EXCLUSIVE MODE;
DO $restore$
DECLARE operation jsonb; desired products%ROWTYPE; existing products%ROWTYPE;
BEGIN
 FOR operation IN SELECT * FROM jsonb_array_elements(convert_from(decode('{blob}','base64'),'UTF8')::jsonb) LOOP
   desired := jsonb_populate_record(NULL::products,operation->'desired');
   SELECT * INTO existing FROM products WHERE id=desired.id;
   IF FOUND THEN
     IF (to_jsonb(existing)-'updated_at') = (to_jsonb(desired)-'updated_at') THEN CONTINUE; END IF;
     IF to_jsonb(existing) IS DISTINCT FROM operation->'previous' OR existing.user_id <> desired.user_id THEN
       RAISE EXCEPTION 'Rollback conflict, keep source fenced';
     END IF;
     UPDATE products SET {', '.join(c+'=desired.'+c for c in updates)} WHERE id=desired.id AND user_id=desired.user_id;
   ELSE
     IF operation->'previous' <> 'null'::jsonb THEN RAISE EXCEPTION 'Expected source product is missing'; END IF;
     INSERT INTO products ({', '.join(columns)}) VALUES ({', '.join('desired.'+c for c in columns)});
   END IF;
 END LOOP;
END $restore$;
COMMIT;
"""


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "before", "after", "sql_file"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    changes = prepare(args.source, args.before, args.after)
    os.umask(0o077)
    with args.sql_file.open("x") as f:
        f.write(output(changes))
    print(json.dumps({"localProductChanges":len(changes)}))
