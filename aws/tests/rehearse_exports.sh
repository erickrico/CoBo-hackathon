#!/usr/bin/env bash
# Validate the actual export/import programs against a disposable Postgres 16 database.
set -euo pipefail
cd "$(dirname "$0")/../.."
database="cobo-export-test-$$"
working=$(mktemp -d)
cleanup() {
    docker rm -f "$database" >/dev/null 2>&1 || true
    rm -rf "$working"
}
trap cleanup EXIT
docker run -d --rm --name "$database" -e POSTGRES_PASSWORD=fixture postgres:16-alpine >/dev/null
for _ in {1..60}; do
    if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -q; then break; fi
    sleep 1
done
psql_fixture() {
    docker exec -i "$database" psql -qXAt -v ON_ERROR_STOP=1 -U postgres
}
{
    for migration in volcano/tests/sql/auth-shim.sql volcano/migrations/*.sql; do
        cat "$migration"
        printf '\n;\n'
    done
} | psql_fixture >/dev/null
psql_fixture < volcano/tests/sql/schema.test.sql >/dev/null
# Use the production exporter in one repeatable-read transaction, including its psql file redirections.
docker exec "$database" mkdir -m 700 /tmp/fixture-export
python -c 'import sys; sys.path.insert(0, "aws/migration"); import snapshot; print(snapshot.script())' |
    docker exec -i -w /tmp/fixture-export "$database" psql -qXAt -v ON_ERROR_STOP=1 -U postgres >/dev/null
docker cp "$database:/tmp/fixture-export/." "$working"
python - "$working" <<'PYTHON'
import json, sys
from pathlib import Path
sys.path.insert(0, "aws/migration")
import snapshot
directory = Path(sys.argv[1])
(directory / "manifest.json").write_text(json.dumps(snapshot.manifest(directory)))
PYTHON
for stage in demo live; do
    python aws/migration/rehearse.py "$working" --mode "$stage" --environment sandbox
done
python aws/tests/rehearse_reverse.py "$working"
psql_fixture < "$working/reverse.sql" >/dev/null
psql_fixture < "$working/reverse.sql" >/dev/null
restored=$(psql_fixture <<<"SELECT count(*) FROM products WHERE name='Rollback fixture' AND price_cents=4321")
[[ "$restored" == "1" ]]
echo "Reopened the isolated Postgres catalog with the AWS-accepted product and verified an idempotent replay."
