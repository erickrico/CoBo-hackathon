#!/usr/bin/env bash
# Runs CoBo schema tests in a THROWAWAY Postgres 16 container (never the
# shared Volcano stack, never cloud). Usage: tests/sql/run.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
NAME=cobo-sqltest-$$
IMAGE=${COBO_PG_IMAGE:-mirror.gcr.io/library/postgres:16-alpine}
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test "$IMAGE" >/dev/null
TMPD=$(mktemp -d)
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$TMPD"' EXIT
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres -q && break; sleep 1; done
sleep 1
psql_() { docker exec -i "$NAME" psql -q -X -v ON_ERROR_STOP=1 -U postgres "$@"; }
psql_ -c "CREATE DATABASE app" >/dev/null
psql_ -d app < tests/sql/auth-shim.sql >/dev/null
for pass in 1 2; do   # second pass proves every migration is re-runnable
  for f in migrations/*.sql; do psql_ -d app < "$f" 2>/dev/null >/dev/null || { echo "FAIL applying $f (pass $pass)"; psql_ -d app < "$f"; exit 1; }; done
done
echo "PASS migrations apply twice ($(ls migrations/*.sql | wc -l | tr -d ' ') files)"
psql_ -d app < tests/sql/schema.test.sql 2>&1 | sed -n 's/.*NOTICE:  //p'

# Concurrency: two reconcilers confirm the same sale at once. Only one UPDATE
# may win; stock must drop exactly once.
psql_ -d app >/dev/null <<'SQL'
INSERT INTO products (id, user_id, name, price_cents, track_stock, stock_quantity)
VALUES ('c2000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Race', 100, TRUE, 50);
INSERT INTO sales (id, user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id)
VALUES ('c3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'itemized', 400, 'x', gen_random_uuid(), 'h', 'a1000000-0000-0000-0000-00000000000a', 'PEYBA_A');
INSERT INTO sale_items (sale_id, user_id, line_no, product_id, name_snapshot, icon_snapshot, unit_price_cents, quantity, line_total_cents)
VALUES ('c3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 1, 'c2000000-0000-0000-0000-000000000001', 'Race', 'bag', 100, 4, 400);
UPDATE sales SET status = 'awaiting_payment' WHERE id = 'c3000000-0000-0000-0000-000000000001';
SQL
race='BEGIN; UPDATE sales SET status = '"'paid'"' WHERE id = '"'c3000000-0000-0000-0000-000000000001'"' AND status IN ('"'awaiting_payment'"', '"'expired'"'); SELECT pg_sleep(1.5); COMMIT;'
race_() { docker exec -i "$NAME" psql -X -v ON_ERROR_STOP=1 -U postgres -d app -c "$race"; }
( race_ > "$TMPD/race-1" 2>&1 ) &
sleep 0.3
( race_ > "$TMPD/race-2" 2>&1 ) &
wait
updated=$(cat "$TMPD/race-1" "$TMPD/race-2" | grep -c '^UPDATE 1' || true)
stock=$(psql_ -d app -tA -c "SELECT stock_quantity FROM products WHERE id = 'c2000000-0000-0000-0000-000000000001'")
if [ "$updated" = "1" ] && [ "$stock" = "46" ]; then
  echo "PASS 9 concurrent confirmations: one winner, stock decremented once (50 -> 46)"
else
  echo "FAIL 9 concurrent confirmations: winners=$updated stock=$stock"; exit 1
fi
echo "ALL SQL TESTS PASSED"
