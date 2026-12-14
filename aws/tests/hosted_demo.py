"""Exercise checkout on a deployed CoBo demo with two designated Volcano test sessions."""
import argparse
from http.client import HTTPSConnection
import json
import os
import re
from urllib.parse import urlsplit
from uuid import UUID, uuid5

BUSINESS = "CoBo AWS acceptance"


def verify(call, run_id):
    def invoke(name, payload=None, *, other=False, code=200):
        status, body = call(name, payload or {}, other)
        if status != code:
            raise RuntimeError(f"{name} returned {status}, expected {code}")
        return body
    def receipt(name):
        return str(uuid5(run_id, name))

    me = invoke("merchant-me")
    if me["capabilities"]["paymentMode"] != "demo" or me["merchant"] and me["merchant"]["businessName"] != BUSINESS:
        raise ValueError("select an isolated demo acceptance merchant")
    other = invoke("merchant-me", other=True)
    if me["merchant"] and other["merchant"] and me["merchant"]["id"] == other["merchant"]["id"]:
        raise ValueError("provide a distinct second merchant")
    if not me["merchant"]:
        invoke("merchant-profile-upsert", {"businessName": BUSINESS, "fullName": "Demo Acceptance"})
    if not me["bankAccount"]:
        invoke("bank-account-submit", {"expectedPaymentMode":"demo","holderName":"Demo Acceptance","entity":"PERSON",
            "clabe":"012180015826225713","ownershipConfirmed":True,"idempotencyKey":receipt("bank")})
    if not invoke("merchant-me")["activation"]["paymentsEnabled"]:
        invoke("demo-controls", {"action":"activate_account"})
    items = [{"name":"Demo " + str(run_id)[:12],"priceCents":1250,"trackStock":True,"stockQuantity":5}]
    product = invoke("products-import", {"idempotencyKey":receipt("import"),"mode":"apply","items":items})["products"][0]
    intent = {"kind":"itemized","items":[{"productId":product["id"],"quantity":1}],"expectedPaymentMode":"demo"}
    a, b = [invoke("sales-create", {**intent,"idempotencyKey":receipt(name)})["sale"] for name in ("sale-a", "sale-b")]
    if a["id"] == b["id"] or any(not sale["demo"] or sale["totalCents"] != 1250 for sale in (a,b)):
        raise ValueError("demo sale binding differs")
    invoke("sales-get", {"saleId":a["id"]}, other=True, code=404)
    if a["status"] == "awaiting_payment":
        invoke("sales-cancel", {"saleId":a["id"]})
    for item in (b, a):
        sale = invoke("sales-get", {"saleId":item["id"]})["sale"]
        if sale["status"] != "paid":
            invoke("demo-controls", {"action":"simulate_payment","saleId":sale["id"]})
        paid = invoke("sales-get", {"saleId":sale["id"]})["sale"]
        if paid["status"] != "paid" or item is a and "paid_after_cancel" not in paid["paymentIssues"]:
            raise ValueError("demo settlement differs")
    page, offset = [], 0
    while True:
        result = invoke("products-list", {"limit":100, "offset":offset})
        page.extend(p for p in result["products"] if p["id"] == product["id"])
        offset = result["nextOffset"]
        if offset is None or page:
            break
    if len(page) != 1 or page[0]["stockQuantity"] != 3:
        raise ValueError("unexpected remaining inventory")
    pending = invoke("sales-pending")
    if any(s["id"] in (a["id"], b["id"]) for s in pending["open"]):
        raise ValueError("paid sales remain pending")
    period = {"kind":"day","date":a["createdAt"][:10],"timeZone":"UTC"}
    report = invoke("sales-report", {"period":period})
    if report["summary"]["paid"]["totalCents"] < 2500:
        raise ValueError("paid sales missing from report")
    return {"demoSales":2, "stockRemaining":3, "crossMerchantRead":404, "paidAfterCancellation":True}


def hosted(origin):
    url = urlsplit(origin)
    if not re.fullmatch(r"[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com", url.netloc) or url.scheme != "https" or url.path.rstrip("/") != "/api" or url.query or url.fragment:
        raise ValueError("use ApplicationOrigin from the demo CDK output")
    sessions = [os.environ[name] for name in ("COBO_DEMO_ACCESS_TOKEN", "COBO_SECOND_DEMO_ACCESS_TOKEN")]
    if sessions[0] == sessions[1]:
        raise ValueError("distinct designated Volcano sessions required")
    def call(name, data, other):
        conn = HTTPSConnection(url.netloc, timeout=30)
        try:
            conn.request("POST", "/api/functions/" + name + "/invoke", body=json.dumps({"payload":data}).encode(),
                         headers={"authorization":"Bearer " + sessions[int(other)],"content-type":"application/json"})
            response = conn.getresponse()
            return response.status, json.loads(response.read(2_000_000))
        finally:
            conn.close()
    return call


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("run_id", type=UUID, help="reuse the same UUID to resume one demo rehearsal")
    args = parser.parse_args()
    print(json.dumps(verify(hosted(args.origin), args.run_id)))
