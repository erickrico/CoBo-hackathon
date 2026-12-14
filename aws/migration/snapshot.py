"""Export one private, consistent snapshot using the operator's libpq connection."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent
EXPORTS = {"catalog": "export_catalog.sql", "live": "export_live_ledger.sql", "demo": "export_demo_ledger.sql", "auxiliary": "export_auxiliary.sql"}


def script():
    lines = ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;", "SET LOCAL TIME ZONE 'UTC';", r"\o source.json",
             "SELECT jsonb_build_object('snapshot',txid_current_snapshot()::text,'time',transaction_timestamp());"]
    for name, filename in EXPORTS.items():
        lines.extend([r"\o " + name + ".json", (ROOT / filename).read_text()])
    return "\n".join([*lines, r"\o", "COMMIT;", ""])


def manifest(directory):
    files = {}
    for name in ("source", *EXPORTS):
        raw = (directory / (name + ".json")).read_bytes()
        value = json.loads(raw)
        files[name] = {"sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}
        if name != "source":
            files[name]["counts"] = {k: len(v) for k, v in value.items()}
    return {"format": 1, "files": files}


def verify(directory):
    actual = manifest(directory)
    if actual != json.loads((directory / "manifest.json").read_text()):
        raise ValueError("snapshot manifest mismatch")


def export(directory):
    # New, owner-only directory makes a partial attempt distinguishable from a completed snapshot.
    os.umask(0o077)
    directory.mkdir(mode=0o700)
    subprocess.run(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1"], cwd=directory, input=script(), text=True, check=True)
    (directory / "manifest.json").write_text(json.dumps(manifest(directory), sort_keys=True) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    export(parser.parse_args().directory)
