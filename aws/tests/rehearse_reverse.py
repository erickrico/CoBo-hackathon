"""Make a real AWS-runtime catalog change on a mock table loaded from the Postgres rehearsal."""
import json
import os
from pathlib import Path
import sys
import tempfile

import boto3
from moto import mock_aws

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"migration"))
import reverse_catalog
import catalog
import checkpoint
import import_catalog
import store


@mock_aws
def exercise(source):
    os.environ.update(AWS_DEFAULT_REGION="us-east-1", TABLE_NAME="fixture")
    boto3.resource("dynamodb").create_table(TableName="fixture",BillingMode="PAY_PER_REQUEST",
        KeySchema=[{"AttributeName":"pk","KeyType":"HASH"},{"AttributeName":"sk","KeyType":"RANGE"}],
        AttributeDefinitions=[{"AttributeName":n,"AttributeType":"S"} for n in ("pk","sk")])
    data = import_catalog.translate(json.loads((source/"catalog.json").read_text()))
    import_catalog.migrate(data, apply=True)
    user = next(u for u in data if "PROFILE" in data[u]["records"])
    with tempfile.TemporaryDirectory() as tmp:
        before, after = (Path(tmp)/n for n in ("before","after"))
        checkpoint.capture("fixture", before)
        product = catalog.invoke("products-upsert", {"id":user}, {"name":"Rollback fixture","priceCents":4321})["product"]
        checkpoint.capture("fixture", after)
        changes = reverse_catalog.prepare(source,before,after)
        assert len(changes) == 1 and changes[0]["desired"]["id"] == product["id"]
        (source/"reverse.sql").write_text(reverse_catalog.output(changes))
        # A later ledger write must stop any partial SQL rollback.
        store.table().put_item(Item={**store.key(user,"SALE_REQUEST#fixture"),"saleId":"fixture"})
        final = Path(tmp)/"final"
        checkpoint.capture("fixture", final)
        try:
            reverse_catalog.prepare(source,before,final)
        except ValueError as error:
            assert "another domain" in str(error)
        else:
            raise AssertionError("a partial reverse import was produced")


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
