"""Assert the synthesized pilot replaces every legacy public, private and merchant entry point."""
import json
from pathlib import Path
import sys

template = json.loads(Path(sys.argv[1]).read_text())
resources = template["Resources"]
legacy = {p.stem for p in (Path(__file__).resolve().parents[2] / "volcano/functions").glob("*.js")}
jobs = {"notifications-dispatch": "Push", "reconcile-payments": "ReconcileLive", "shopify-dispatch": "shopifyDispatch",
        "woocommerce-dispatch": "woocommerceDispatch"}
routes = {r["Properties"]["PathPart"] for r in resources.values() if r["Type"] == "AWS::ApiGateway::Resource"}
missing = legacy - routes - jobs.keys()
assert not missing, sorted(missing)
assert not (routes & jobs.keys()), "scheduler is exposed over the public API"
for job, logical in jobs.items():
    assert any(logical.lower() in k.lower() and r["Type"] == "AWS::Lambda::Function" for k, r in resources.items()), job
for r in resources.values():
    if r["Type"] == "AWS::Events::Rule":
        assert r["Properties"]["State"]["Fn::If"][0] == "ServeApplication"
    if r["Type"] == "AWS::Lambda::Function" and (r["Properties"].get("Runtime", "").startswith("python") or r["Properties"].get("PackageType") == "Image"):
        assert r["Properties"]["ReservedConcurrentExecutions"]["Fn::If"][-1] == 0
print(f"Verified {len(legacy) - len(jobs)} HTTP entry points and {len(jobs)} private job replacements")
