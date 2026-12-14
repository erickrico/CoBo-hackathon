#!/usr/bin/env bash
# Runs the CoBo unit-test suite on an iOS simulator, in the deterministic DEMO
# fixture (no network, no credentials, no signing identity). Used by
# .github/workflows/ios-checks.yml and runnable locally:
#
#   apps/ios/scripts/ci-simulator-tests.sh [--dry-run]
#
# Environment (all optional):
#   DEVELOPER_DIR        Xcode to use (CI pins /Applications/Xcode_26.6.app/Contents/Developer).
#   COBO_SIM_NAME        Preferred simulator device name (default: iPhone 17e).
#   COBO_SIM_OS          Preferred iOS runtime version, e.g. 26.5 (default: newest available).
#   COBO_DERIVED_DATA    DerivedData path (default: apps/ios/build/ci/DerivedData).
#   COBO_RESULT_BUNDLE   .xcresult path (default: apps/ios/build/ci/CoBoTests.xcresult; replaced each run).
#   COBO_MIN_XCODE       Minimum Xcode major version (default 16: project objectVersion 77).
set -euo pipefail

IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$IOS_DIR"

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

PREFERRED_NAME="${COBO_SIM_NAME:-iPhone 17e}"
PREFERRED_OS="${COBO_SIM_OS:-}"
DERIVED="${COBO_DERIVED_DATA:-$IOS_DIR/build/ci/DerivedData}"
RESULT="${COBO_RESULT_BUNDLE:-$IOS_DIR/build/ci/CoBoTests.xcresult}"
MIN_XCODE="${COBO_MIN_XCODE:-16}"

if [ -z "${DEVELOPER_DIR:-}" ] && [ -d /Applications/Xcode.app/Contents/Developer ]; then
  # xcode-select may point at the Command Line Tools (true on the owner's Mac).
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

# Capture once: piping xcodebuild into head can SIGPIPE it under pipefail.
XCODE_VERSION_OUT="$(xcodebuild -version)"
XCODE_VERSION_LINE="${XCODE_VERSION_OUT%%$'\n'*}"   # "Xcode 26.6"
XCODE_MAJOR="$(sed -E 's/^Xcode ([0-9]+).*/\1/' <<<"$XCODE_VERSION_LINE")"
echo "toolchain: $XCODE_VERSION_LINE (${XCODE_VERSION_OUT#*$'\n'})"
if ! [ "$XCODE_MAJOR" -ge "$MIN_XCODE" ] 2>/dev/null; then
  echo "error: CoBo.xcodeproj (objectVersion 77) needs Xcode $MIN_XCODE+; found '$XCODE_VERSION_LINE'" >&2
  exit 2
fi

# Deployment target comes from the project itself, never assumed.
DEPLOY_TARGET="$(sed -n 's/^[[:space:]]*IPHONEOS_DEPLOYMENT_TARGET = \([0-9.]*\);/\1/p' CoBo.xcodeproj/project.pbxproj | sort -t. -k1,1n -k2,2n -u | tail -1)"  # highest = most restrictive
[ -n "$DEPLOY_TARGET" ] || { echo "error: IPHONEOS_DEPLOYMENT_TARGET not found in project.pbxproj" >&2; exit 2; }
echo "deployment target: iOS $DEPLOY_TARGET"

# Pick an available iPhone simulator whose runtime is >= the deployment target.
SIM_JSON="$(xcrun simctl list devices available -j)"
PICK="$(PREFERRED_NAME="$PREFERRED_NAME" PREFERRED_OS="$PREFERRED_OS" DEPLOY_TARGET="$DEPLOY_TARGET" \
  /usr/bin/python3 -I -c '
import json, os, re, sys
def ver(s): return tuple(int(x) for x in s.split("."))
data = json.load(sys.stdin)["devices"]
want_name, want_os = os.environ["PREFERRED_NAME"], os.environ["PREFERRED_OS"]
floor = ver(os.environ["DEPLOY_TARGET"])
cands = []
for runtime, devices in data.items():
    m = re.search(r"SimRuntime\.iOS-([0-9-]+)$", runtime)
    if not m: continue
    os_ver = m.group(1).replace("-", ".")
    if ver(os_ver) < floor: continue
    for d in devices:
        if d.get("isAvailable") and d["name"].startswith("iPhone"):
            cands.append((os_ver, d["name"], d["udid"]))
if not cands: sys.exit("no available iPhone simulator with iOS >= %s" % os.environ["DEPLOY_TARGET"])
def rank(c):
    os_ver, name, _ = c
    return (name == want_name, (not want_os) or os_ver == want_os, ver(os_ver))
best = max(cands, key=rank)
if want_os and best[0] != want_os: print("warning: iOS %s not installed; using %s" % (want_os, best[0]), file=sys.stderr)
print("%s|%s|%s" % best)
' <<<"$SIM_JSON")"
SIM_OS="${PICK%%|*}"; REST="${PICK#*|}"; SIM_NAME="${REST%%|*}"; SIM_UDID="${REST#*|}"
echo "simulator: $SIM_NAME (iOS $SIM_OS) $SIM_UDID"

CMD=(xcodebuild -project CoBo.xcodeproj -scheme CoBo -configuration Debug
  -destination "id=$SIM_UDID" -derivedDataPath "$DERIVED" -resultBundlePath "$RESULT"
  COBO_SERVICE_MODE=demo COBO_API_BASE_URL= COBO_VOLCANO_ANON_KEY= COBO_OAUTH_PROVIDERS= COBO_OAUTH_CALLBACK_URL=
  CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=
  test)
if [ "$DRY_RUN" = 1 ]; then
  printf 'dry run:'; printf ' %q' "${CMD[@]}"; echo
  exit 0
fi

rm -rf "$RESULT"
mkdir -p "$(dirname "$RESULT")"
# The opt-in cloud tests (COBO_E2E_*, COBO_MILESTONE_*) skip themselves unless their env is present.
# Drop every COBO_* variable a caller could forward to the app or the test runner so CI stays offline.
for v in $(env | sed -n -E 's/^((SIMCTL_CHILD_|TEST_RUNNER_)?COBO_[A-Z0-9_]*)=.*/\1/p'); do
  case "$v" in COBO_SIM_*|COBO_DERIVED_DATA|COBO_RESULT_BUNDLE|COBO_MIN_XCODE) ;; *) unset "$v" ;; esac
done
"${CMD[@]}"
echo "result bundle: $RESULT"
