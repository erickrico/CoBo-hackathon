"""Package the runtime and only the mobile assets referenced by the current build."""
import hashlib
import json
from pathlib import Path
import re
import sys
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

base = Path(__file__).resolve().parent
web = base.parent / "apps/landing/public/app"
files = json.loads(re.search(r"^const files = (.*);$", (web / "sw.js").read_text(), re.M)[1])
destination = Path(sys.argv[1])
entries = {p.name: p for p in (base / "runtime").glob("*.py")}
for name in [*files, "./sw.js"]:
    assert re.fullmatch(r"\./(?:assets/)?[\w-]+\.(?:png|js|css|svg|ttf|html|webmanifest)", name)
    entries["app/" + name[2:]] = web / name
with ZipFile(destination, "w") as archive:
    for path, source in sorted(entries.items()):
        info = ZipInfo(path)
        info.external_attr = 0o644 << 16
        archive.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED)
print(hashlib.sha256(destination.read_bytes()).hexdigest())
