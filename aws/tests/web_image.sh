#!/usr/bin/env bash
# Start the release image on loopback and check both frontend entry points.
set -euo pipefail
image=${1:?supply the built CoBo web image}
container=$(docker run --rm -d -e COBO_AUTH_ANON_KEY=fixture-public-anon -p 127.0.0.1::3000 "$image")
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
endpoint="http://$(docker port "$container" 3000/tcp)"
curl -fsS --retry 12 --retry-all-errors --retry-delay 1 "$endpoint/" -o /dev/null
for path in dashboard/index.html dashboard/app.js dashboard/api.js auth/callback reset; do
    curl -fsS "$endpoint/$path" -o /dev/null
done
curl -fsS "$endpoint/api/auth/session" | python -c 'import json, sys; assert json.load(sys.stdin)["authenticated"] is False'
