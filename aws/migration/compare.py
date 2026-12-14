"""Compare two verified Postgres exports by destination identity, including changes and removals."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path

from rehearse import load


def entries(directory, mode):
    owners, _, sheets, plan = load(directory, mode)
    result = dict(plan)
    for user, own in owners.items():
        for domain in ("products", "categories", "records"):
            for ident, value in own[domain].items():
                result[("CATALOG_SOURCE#" + user, domain + "#" + ident)] = value
    for row in sheets:
        result[("SHEETS_SOURCE#" + row["user_id"], "connection")] = row
    return result


def compare(before, after, mode):
    old, new = (entries(d, mode) for d in (before, after))
    changes = Counter()
    for k in old.keys() | new.keys():
        if k not in old:
            changes["added"] += 1
        elif k not in new:
            changes["removed"] += 1
        elif old[k] != new[k]:
            changes["modified"] += 1
    return {k: changes[k] for k in ("added", "modified", "removed")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--mode", choices=["live", "demo"], required=True)
    parser.add_argument("--environment", choices=["sandbox", "production"], required=True)
    args = parser.parse_args()
    os.environ["PEY_ENVIRONMENT"] = args.environment
    print(json.dumps(compare(args.before, args.after, args.mode)))
