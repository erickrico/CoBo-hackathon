"""Validate, reconcile or import one stage from a verified private CoBo snapshot."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path

import import_catalog
import import_live_ledger as ledger
import import_auxiliary as aux
import snapshot


def load(directory, mode):
    snapshot.verify(directory)
    def get(name):
        return json.loads((directory / (name + ".json")).read_text())
    catalog = import_catalog.translate(get("catalog"))
    source, extra = get(mode), get("auxiliary")
    demo = mode == "demo"
    plan = ledger.records(source, catalog, demo=demo)
    additional = aux.records(extra, catalog, source, demo=demo)
    ledger.require(not (plan.keys() & additional.keys()), "overlapping migration domains")
    plan.update(additional)
    ledger.require(len({(s["merchant_id"],s["number"]) for s in source["sales"]}) == len(source["sales"]), "duplicate sale number")
    for sale in source["sales"]:
        ledger.require(sale["number"] <= catalog[sale["user_id"]]["records"]["PROFILE"]["saleSeq"], "sequence behind issued sales")
    return catalog, source, extra["sheets"], plan


def inspect(directory, mode, photo_dir, apply=False):
    catalog, sales, sheets, records = load(directory, mode)
    inventory = {}
    owners = set(catalog) | {s["user_id"] for s in sales["sales"]}
    for owner in sorted(owners):
        products = catalog[owner]["products"]
        paid = [s for s in sales["sales"] if s["user_id"] == owner and s["status"] == "paid"]
        quantities = [(p, v["stockQuantity"]) for p, v in sorted(products.items()) if v["trackStock"]]
        inventory[owner] = {"products": len(products), "paidSales": len(paid), "paidCentavos": sum(s["total_cents"] for s in paid),
                            "inventorySha256": hashlib.sha256(json.dumps(quantities).encode()).hexdigest()}
    import_catalog.migrate(catalog, photo_dir)
    if apply:
        ledger.apply(records)
        import_catalog.migrate(catalog, photo_dir, True)
        aux.migrate_sheets(sheets, catalog)
    classes = Counter(k[1].split("#")[0] if k[0].startswith("USER#") else k[0].split("#")[0] for k in records)
    return {"owners": len(inventory), "targetRecords": len(records), "classes": dict(classes), "sheets": len(sheets),
            "paidCentavos": sum(i["paidCentavos"] for i in inventory.values()), "applied": apply,
            "inventoryAndSalesSha256": hashlib.sha256(json.dumps(inventory, sort_keys=True).encode()).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--mode", choices=["demo", "live"], required=True)
    parser.add_argument("--environment", choices=["sandbox", "production"], required=True)
    parser.add_argument("--photo-dir", type=Path)
    parser.add_argument("--apply", action="store_true", help="write to the offline destination set in TABLE_NAME and PHOTOS_BUCKET")
    args = parser.parse_args()
    os.environ["PEY_ENVIRONMENT"] = args.environment
    print(json.dumps(inspect(args.directory, args.mode, args.photo_dir, args.apply), sort_keys=True))
