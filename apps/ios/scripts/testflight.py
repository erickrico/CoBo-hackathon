#!/usr/bin/env python3
"""Repeatable, manual TestFlight archive/export for CoBo (local Mac only).

This tool NEVER uploads, never changes App Store Connect, and never stores
secrets. It produces a signed .xcarchive and an App Store Connect .ipa on disk
plus redacted evidence JSON; the upload is a separate, deliberate human step
(see docs/qa/repeatable-release.md).

    python3 apps/ios/scripts/testflight.py next-build [--asc-latest N]
    python3 apps/ios/scripts/testflight.py preflight --config Config/release-google.xcconfig
    python3 apps/ios/scripts/testflight.py archive   --config Config/release-google.xcconfig [--allow-provisioning-updates]
    python3 apps/ios/scripts/testflight.py export    --archive build/release/0.1.0-9/CoBo.xcarchive [--allow-provisioning-updates]
    python3 apps/ios/scripts/testflight.py verify    --archive ... | --ipa ... --config ... --build N
    python3 apps/ios/scripts/testflight.py record-upload N     # after App Store Connect shows the build

Paths are relative to apps/ios. Python 3.9+, standard library only.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import glob
import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import urlsplit

IOS_DIR = Path(__file__).resolve().parent.parent
LEDGER = IOS_DIR / "scripts" / "testflight-last-uploaded-build"
PROJECT = "CoBo.xcodeproj"
SCHEME = "CoBo"
TARGET = "CoBo"
EXPECTED_BUNDLE_ID = "mx.cobo.app"
DEFAULT_DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer"
# Apple's upload warning (apps/ios/README.md): from April 2027 uploads need the iOS 27 SDK.
SDK_REQUIREMENT = (_dt.date(2027, 4, 1), 27)

# Info.plist key -> build setting (apps/ios/project.yml `info.properties`).
PLIST_FROM_SETTING = {
    "CFBundleIdentifier": "PRODUCT_BUNDLE_IDENTIFIER",
    "CFBundleShortVersionString": "MARKETING_VERSION",
    "CFBundleVersion": "CURRENT_PROJECT_VERSION",
    "COBOAPIBaseURL": "COBO_API_BASE_URL",
    "COBOServiceMode": "COBO_SERVICE_MODE",
    "COBOVolcanoAnonKey": "COBO_VOLCANO_ANON_KEY",
    "COBOAuthEmailDelivery": "COBO_AUTH_EMAIL_DELIVERY",
    "COBOAuthPasswordReset": "COBO_AUTH_PASSWORD_RESET",
    "COBOBackendEnv": "COBO_BACKEND_ENV",
    "COBOOAuthProviders": "COBO_OAUTH_PROVIDERS",
    "COBOOAuthCallbackURL": "COBO_OAUTH_CALLBACK_URL",
    "COBOAppIdentifier": "COBO_APP_ID",
}
SECRET_SETTINGS = {"COBO_VOLCANO_ANON_KEY"}
# COBO_BACKEND_ENV (build intent, CoBo/Services/CoBoService.swift PaymentIntent). The app also accepts
# "production" as a synonym of "live" and is case-insensitive; release configs must use these exact spellings.
BACKEND_INTENTS = {"demo": "demo", "sandbox": "sandbox", "live": "production", "production": "production"}
SANDBOX_INCLUDE = "build/sandbox/cloud.xcconfig"
PILOT_INCLUDE = "build/pilot/cloud.xcconfig"
SHARED_DEMO_INCLUDE = "build/ui-verification/cloud.xcconfig"
# Ignored per-project includes, keyed by the intent they belong to. Every project is served from the same
# gateway origin (https://api.volcano.dev), so the publishable anon key, not the URL, identifies the project.
PROJECT_INCLUDES = {"demo": SHARED_DEMO_INCLUDE, "sandbox": SANDBOX_INCLUDE, "production": PILOT_INCLUDE}
KNOWN_PROVIDERS = {"google", "apple"}

_TOKEN_RE = re.compile(r"\b(ak|sk|pk|rk)-[A-Za-z0-9._\-]{6,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}")
_URL_QUERY_RE = re.compile(r"(https?://[^\s?#\"'<>]+)[?#][^\s\"'<>]*")


class ReleaseError(Exception):
    """A refusal: the release must not proceed."""


# --------------------------------------------------------------------------- redaction

def redact(text: str) -> str:
    """Remove API keys/JWTs and URL query strings/fragments from any text we print or log."""
    text = _TOKEN_RE.sub(lambda m: m.group(1) + "-<redacted>", text)
    text = _JWT_RE.sub("<redacted-jwt>", text)
    return _URL_QUERY_RE.sub(r"\1?<redacted>", text)


def describe_secret(value: str) -> str:
    if not value:
        return "missing"
    prefix = value.split("-", 1)[0] + "-" if "-" in value[:4] else "?"
    return "present (%s…, %d chars, sha256 %s)" % (prefix, len(value), hashlib.sha256(value.encode()).hexdigest()[:12])


def url_host(value: str) -> str:
    return urlsplit(value).hostname or "" if value else ""


# --------------------------------------------------------------------------- build numbers

_CPV_RE = re.compile(r"^\s*CURRENT_PROJECT_VERSION\s*[:=]\s*\"?([0-9]+)\"?\s*;?\s*$", re.M)


def _ints_in(text: str) -> List[int]:
    return [int(x) for x in _CPV_RE.findall(text)]


def read_ledger(path: Path = LEDGER) -> int:
    if not path.exists():
        raise ReleaseError("missing %s (highest build number App Store Connect has accepted)" % path)
    lines = [l.strip() for l in path.read_text().splitlines() if l.strip() and not l.strip().startswith("#")]
    if len(lines) != 1 or not lines[0].isdigit():
        raise ReleaseError("%s must contain exactly one integer line" % path)
    return int(lines[0])


def known_build_numbers(ios_dir: Path = IOS_DIR, ledger: Path = LEDGER) -> Dict[str, int]:
    """Highest build number seen per source. Every source counts: skipping numbers is harmless,
    reusing one that App Store Connect (or a local archive that may have been uploaded) saw is not."""
    found: Dict[str, int] = {"ledger": read_ledger(ledger)}

    def note(source: str, values: Iterable[int]) -> None:
        values = list(values)
        if values:
            found[source] = max(values + [found.get(source, 0)])

    for name in ("project.yml",):
        p = ios_dir / name
        if p.exists():
            note(name, _ints_in(p.read_text()))
    pbx = ios_dir / PROJECT / "project.pbxproj"
    if pbx.exists():
        note("project.pbxproj", _ints_in(pbx.read_text()))
    for pattern, source in (("Config/*.xcconfig", "Config/*.xcconfig"), ("build/*/*.xcconfig", "build/*/*.xcconfig"),
                            ("build/*/*/*.xcconfig", "build/*/*.xcconfig")):
        for p in sorted(ios_dir.glob(pattern)):
            note(source, _ints_in(p.read_text(errors="replace")))
    for pattern in ("build/*/*.xcarchive/Info.plist", "build/*/*/*.xcarchive/Info.plist"):
        for p in sorted(ios_dir.glob(pattern)):
            try:
                v = plistlib.loads(p.read_bytes()).get("ApplicationProperties", {}).get("CFBundleVersion", "")
            except Exception:
                continue
            if str(v).isdigit():
                note("local archives", [int(v)])
    for p in sorted(ios_dir.glob("design-qa/*/*evidence.json")):
        try:
            v = json.loads(p.read_text()).get("CFBundleVersion", "")
        except Exception:
            continue
        if str(v).isdigit():
            note("design-qa evidence", [int(v)])
    return found


def choose_build_number(found: Dict[str, int], asc_latest: Optional[int] = None,
                        requested: Optional[int] = None) -> int:
    floor = dict(found)
    if asc_latest is not None:
        floor["App Store Connect (operator)"] = asc_latest
    highest = max(floor.values())
    if requested is None:
        return highest + 1
    if requested <= highest:
        src = ", ".join("%s=%d" % kv for kv in sorted(floor.items()) if kv[1] >= requested)
        raise ReleaseError("build %d is not above every known build (%s); use %d or higher" % (requested, src, highest + 1))
    return requested


# --------------------------------------------------------------------------- configuration

def layered_xcconfig(base: Path, build: int, team: Optional[str] = None) -> str:
    """-xcconfig beats command-line build settings in xcodebuild, so the build number (and an
    optional team) must be the last assignments inside the xcconfig itself (verified, Xcode 26.6)."""
    if team is not None and not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise ReleaseError("--team must be a 10-character Apple team ID")
    text = ("// Generated by apps/ios/scripts/testflight.py. Do not edit or commit.\n"
            "#include \"%s\"\nCURRENT_PROJECT_VERSION = %d\n" % (base.resolve(), build))
    return text + ("DEVELOPMENT_TEAM = %s\n" % team if team else "")


def resolve_settings(xcconfig: Path, runner=subprocess.run) -> Dict[str, str]:
    cmd = ["xcodebuild", "-project", PROJECT, "-scheme", SCHEME, "-configuration", "Release",
           "-destination", "generic/platform=iOS", "-xcconfig", str(xcconfig), "-showBuildSettings", "-json"]
    out = runner(cmd, cwd=IOS_DIR, capture_output=True, text=True, env=xcode_env())
    if out.returncode != 0:
        raise ReleaseError("xcodebuild -showBuildSettings failed:\n" + redact(out.stderr[-2000:]))
    for entry in json.loads(out.stdout):
        if entry.get("target") == TARGET:
            return {k: str(v) for k, v in entry["buildSettings"].items()}
    raise ReleaseError("target %s not found in build settings" % TARGET)


def entitlement_domains(path: Path) -> List[str]:
    data = plistlib.loads(path.read_bytes())
    return list(data.get("com.apple.developer.associated-domains", []))


def _https_url_problems(name: str, value: str, allow_path: bool) -> List[str]:
    problems = []
    parts = urlsplit(value)
    if parts.scheme != "https" or not parts.hostname:
        problems.append("%s must be an absolute https URL" % name)
    if parts.query or parts.fragment or "?" in value or "#" in value:
        problems.append("%s must not carry a query or fragment" % name)
    if parts.username or parts.password:
        problems.append("%s must not embed credentials" % name)
    if not allow_path and parts.path not in ("", "/"):
        problems.append("%s must be a bare origin (got a path)" % name)
    return problems


def backend_intent_problems(env: str, allow_live_backend: bool, sandbox_backend: bool) -> Tuple[List[str], List[str]]:
    """The operator flag must match the config's intent exactly: demo needs no flag, sandbox needs
    --sandbox-backend (Pey sandbox, never money), live/production needs --allow-live-backend (real money)."""
    errors: List[str] = []
    warnings: List[str] = []
    intent = BACKEND_INTENTS.get(env)
    if intent is None:
        return ["COBO_BACKEND_ENV must be exactly demo, sandbox or live (got %r)" % env], []
    if allow_live_backend and sandbox_backend:
        errors.append("--allow-live-backend and --sandbox-backend are mutually exclusive")
    if intent == "demo":
        if allow_live_backend or sandbox_backend:
            errors.append("COBO_BACKEND_ENV=demo: drop --allow-live-backend/--sandbox-backend (flag does not match config)")
    elif intent == "sandbox":
        if allow_live_backend:
            errors.append("COBO_BACKEND_ENV=sandbox is not a real-money build; use --sandbox-backend, not "
                          "--allow-live-backend")
        elif not sandbox_backend:
            errors.append("COBO_BACKEND_ENV=sandbox needs --sandbox-backend (Pey sandbox build)")
        else:
            warnings.append("COBO_BACKEND_ENV=sandbox: Pey sandbox build (no real money); the app writes only when the "
                            "server reports providerEnvironment=sandbox; never add it to the shared CoBo Demo group")
    else:
        if sandbox_backend:
            errors.append("COBO_BACKEND_ENV=%s is a REAL-MONEY build; --sandbox-backend does not authorize it" % env)
        elif not allow_live_backend:
            errors.append("COBO_BACKEND_ENV=%s needs --allow-live-backend (shared payments remain demo)" % env)
        else:
            warnings.append("COBO_BACKEND_ENV=%s: restricted live-payment pilot build; never add it to the shared "
                            "CoBo Demo group" % env)
    return errors, warnings


def include_intent_problems(config_text: str, env: str) -> List[str]:
    """A sandbox build must take its API origin + anon key from the ignored build/sandbox include, and
    no other intent may pull that include in (keeps sandbox and production/demo projects apart)."""
    includes = [i.replace("\\", "/") for i in re.findall(r'^\s*#include\??\s*"([^"]+)"', config_text, re.M)]
    uses = lambda inc: any(i.endswith(inc) for i in includes)  # noqa: E731
    intent = BACKEND_INTENTS.get(env)
    if intent == "sandbox" and not uses(SANDBOX_INCLUDE):
        return ["a sandbox config must #include \"%s\" (isolated sandbox project and key)" % SANDBOX_INCLUDE]
    if intent in ("demo", "production") and uses(SANDBOX_INCLUDE):
        return ["COBO_BACKEND_ENV=%s config must not include the sandbox project's %s" % (env, SANDBOX_INCLUDE)]
    # A real-money build must take its key from the isolated pilot include, never the shared demo project's.
    if intent == "production" and not uses(PILOT_INCLUDE):
        return ["a live config must #include \"%s\" (isolated pilot project and key)" % PILOT_INCLUDE]
    if intent == "production" and uses(SHARED_DEMO_INCLUDE):
        return ["COBO_BACKEND_ENV=%s config must not include the shared demo project's %s" % (env, SHARED_DEMO_INCLUDE)]
    if intent in ("demo", "sandbox") and uses(PILOT_INCLUDE):
        return ["COBO_BACKEND_ENV=%s config must not include the live pilot project's %s" % (env, PILOT_INCLUDE)]
    return []


def xcconfig_value(text: str, name: str) -> str:
    """Last plain assignment of `name` in one xcconfig file (no include/conditional resolution)."""
    found = re.findall(r"^\s*%s\s*=(.*)$" % re.escape(name), text, re.M)
    # `//` starts an xcconfig comment; `/$()/` is how a literal `//` (https://) is written.
    return found[-1].split("//", 1)[0].replace("/$()/", "//").strip() if found else ""


def key_isolation_problems(env: str, key: str, project_includes: Dict[str, str]) -> List[str]:
    """`project_includes` maps intent -> text of that intent's ignored include (only those present). The
    resolved anon key must not be another intent's key: same gateway URL, so the key is the project.
    Compares in memory only; nothing about either key is printed."""
    intent = BACKEND_INTENTS.get(env)
    if not key or intent is None:
        return []
    return ["COBO_VOLCANO_ANON_KEY isolation: COBO_BACKEND_ENV=%s resolves to the %s project's anon key (%s); use the "
            "isolated %s project's key in %s" % (env, other, PROJECT_INCLUDES[other], intent, PROJECT_INCLUDES[intent])
            for other, text in sorted(project_includes.items())
            if other != intent and xcconfig_value(text, "COBO_VOLCANO_ANON_KEY") == key]


def validate_settings(s: Dict[str, str], build: int, entitlements: Sequence[str],
                      allow_live_backend: bool = False,
                      sandbox_backend: bool = False,
                      require_beta_auth: bool = False) -> Tuple[List[str], List[str]]:
    """Returns (errors, warnings). Pure: no I/O, so it is unit-tested with fixtures."""
    errors: List[str] = []
    warnings: List[str] = []
    g = lambda k: s.get(k, "")  # noqa: E731

    if g("PRODUCT_BUNDLE_IDENTIFIER") != EXPECTED_BUNDLE_ID:
        errors.append("PRODUCT_BUNDLE_IDENTIFIER must be %s" % EXPECTED_BUNDLE_ID)
    team = g("DEVELOPMENT_TEAM")
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        errors.append("DEVELOPMENT_TEAM must be a 10-character Apple team ID")
    if g("COBO_APP_ID") != "%s.%s" % (team, g("PRODUCT_BUNDLE_IDENTIFIER")):
        errors.append("COBO_APP_ID must equal DEVELOPMENT_TEAM.PRODUCT_BUNDLE_IDENTIFIER")
    if not re.fullmatch(r"[0-9]+\.[0-9]+(\.[0-9]+)?", g("MARKETING_VERSION")):
        errors.append("MARKETING_VERSION must be numeric (e.g. 0.1.0)")
    if g("CURRENT_PROJECT_VERSION") != str(build):
        errors.append("CURRENT_PROJECT_VERSION resolved to %r, expected %d" % (g("CURRENT_PROJECT_VERSION"), build))
    if g("CODE_SIGN_STYLE") and g("CODE_SIGN_STYLE") != "Automatic":
        warnings.append("CODE_SIGN_STYLE is %s; the documented flow uses Automatic" % g("CODE_SIGN_STYLE"))

    if g("COBO_SERVICE_MODE") != "live":
        errors.append("COBO_SERVICE_MODE must be live for TestFlight (demo builds are local fixtures)")
    errors += _https_url_problems("COBO_API_BASE_URL", g("COBO_API_BASE_URL"), allow_path=False)
    key = g("COBO_VOLCANO_ANON_KEY")
    if not key:
        errors.append("COBO_VOLCANO_ANON_KEY is empty (the ignored local xcconfig include is missing)")
    elif key.startswith("sk-") or "service" in key.lower():
        errors.append("COBO_VOLCANO_ANON_KEY looks like a SERVICE key; only the public anon key may ship")
    elif not key.startswith("ak-"):
        errors.append("COBO_VOLCANO_ANON_KEY must be a Volcano publishable anon key (ak-…)")
    elif key.startswith("ak-eyJ") and len(key[3:].split(".")) != 3:
        # Volcano anon keys are ak-<JWT>; cutting at the first '.' leaves only the JWT header (seen 2026-11-22).
        errors.append("COBO_VOLCANO_ANON_KEY is truncated (ak-<JWT> needs header.payload.signature)")
    for k, v in s.items():
        if k.startswith("COBO_") and k not in SECRET_SETTINGS and _TOKEN_RE.search(v):
            errors.append("%s contains something that looks like an API key" % k)

    intent_errors, intent_warnings = backend_intent_problems(g("COBO_BACKEND_ENV"), allow_live_backend, sandbox_backend)
    errors += intent_errors
    warnings += intent_warnings
    for k in ("COBO_AUTH_EMAIL_DELIVERY", "COBO_AUTH_PASSWORD_RESET"):
        if g(k) not in ("on", "off"):
            errors.append("%s must be on or off" % k)
    if g("COBO_AUTH_PASSWORD_RESET") == "on" and g("COBO_AUTH_EMAIL_DELIVERY") != "on":
        errors.append("COBO_AUTH_PASSWORD_RESET=on requires COBO_AUTH_EMAIL_DELIVERY=on")

    if any("?" in domain for domain in entitlements):
        errors.append("TestFlight release forbids alternate associated-domain modes (developer/managed); use standard domains")

    providers = [p.strip() for p in g("COBO_OAUTH_PROVIDERS").split(",") if p.strip()]
    if require_beta_auth:
        if providers != ["google"]:
            errors.append("--require-beta-auth requires Google as the only social provider")
        if g("COBO_AUTH_EMAIL_DELIVERY") != "on":
            errors.append("--require-beta-auth requires confirmed email fallback")
    callback = g("COBO_OAUTH_CALLBACK_URL")
    unknown = sorted(set(providers) - KNOWN_PROVIDERS)
    if unknown:
        errors.append("unknown COBO_OAUTH_PROVIDERS: %s" % ", ".join(unknown))
    if providers:
        errors += _https_url_problems("COBO_OAUTH_CALLBACK_URL", callback, allow_path=True)
        host = url_host(callback)
        if host and "webcredentials:%s" % host not in entitlements:
            errors.append("callback host is not a webcredentials: associated domain in CODE_SIGN_ENTITLEMENTS")
    elif callback:
        errors.append("COBO_OAUTH_CALLBACK_URL is set but COBO_OAUTH_PROVIDERS is empty")
    return errors, warnings


def settings_summary(s: Dict[str, str]) -> Dict[str, str]:
    out = {}
    for plist_key, setting in PLIST_FROM_SETTING.items():
        v = s.get(setting, "")
        if setting in SECRET_SETTINGS:
            out[plist_key] = describe_secret(v)
        elif setting in ("COBO_API_BASE_URL", "COBO_OAUTH_CALLBACK_URL"):
            out[plist_key] = ("https host " + url_host(v)) if v else ""
        else:
            out[plist_key] = v
    out["backend intent"] = BACKEND_INTENTS.get(s.get("COBO_BACKEND_ENV", ""), "INVALID")
    out["DEVELOPMENT_TEAM"] = s.get("DEVELOPMENT_TEAM", "")
    out["SDK_NAME"] = s.get("SDK_NAME", "")
    return out


def toolchain_problems(sdk_name: str, today: Optional[_dt.date] = None) -> Tuple[List[str], List[str]]:
    today = today or _dt.date.today()
    m = re.match(r"iphoneos([0-9]+)", sdk_name or "")
    if not m:
        return ["could not read the iOS SDK version (SDK_NAME=%r)" % sdk_name], []
    deadline, major = SDK_REQUIREMENT
    if int(m.group(1)) >= major:
        return [], []
    msg = "iOS %s SDK; App Store Connect requires the iOS %d SDK for uploads from %s" % (m.group(1), major, deadline)
    return ([msg], []) if today >= deadline else ([], [msg])


# --------------------------------------------------------------------------- artifacts

def export_options(team: str) -> bytes:
    opts = {
        "method": "app-store-connect",
        "destination": "export",          # NEVER "upload": this tool does not talk to App Store Connect.
        "signingStyle": "automatic",
        "teamID": team,
        "manageAppVersionAndBuildNumber": False,
        "uploadSymbols": True,
    }
    assert opts["destination"] == "export"
    return plistlib.dumps(opts)


def expected_plist(s: Dict[str, str]) -> Dict[str, str]:
    return {k: s.get(v, "") for k, v in PLIST_FROM_SETTING.items()}


def compare_info_plist(info: Dict, expected: Dict[str, str]) -> List[str]:
    problems = []
    for k, want in expected.items():
        got = str(info.get(k, ""))
        if got != want:
            if k == "COBOVolcanoAnonKey":
                problems.append("Info.plist %s differs from the validated config" % k)
            else:
                problems.append("Info.plist %s is %r, expected %r" % (k, redact(got), redact(want)))
    return problems


def compare_entitlements(ent: Dict, team: str, bundle: str, domains: Sequence[str], exported: bool) -> List[str]:
    problems = []
    if ent.get("application-identifier") != "%s.%s" % (team, bundle):
        problems.append("signed application-identifier is %r" % ent.get("application-identifier"))
    if ent.get("com.apple.developer.team-identifier") != team:
        problems.append("signed team-identifier is %r" % ent.get("com.apple.developer.team-identifier"))
    if sorted(ent.get("com.apple.developer.associated-domains", [])) != sorted(domains):
        problems.append("signed associated-domains differ from CoBo.entitlements")
    if exported:
        if any("?" in domain for domain in ent.get("com.apple.developer.associated-domains", [])):
            problems.append("exported app must not contain alternate associated-domain modes")
        if ent.get("get-task-allow") is not False:
            problems.append("exported app must have get-task-allow=false (distribution signing)")
        if ent.get("beta-reports-active") is not True:
            problems.append("exported app lacks beta-reports-active (not an App Store/TestFlight profile)")
    return problems


def check_profile(profile: Dict, team: str, bundle: str, now: Optional[_dt.datetime] = None) -> List[str]:
    problems = []
    if profile.get("ProvisionedDevices") or profile.get("ProvisionsAllDevices"):
        problems.append("embedded profile is a development/ad hoc/enterprise profile, not App Store")
    if team not in profile.get("TeamIdentifier", []):
        problems.append("embedded profile is for another team")
    app_id = profile.get("Entitlements", {}).get("application-identifier")
    if app_id != "%s.%s" % (team, bundle):
        problems.append("embedded profile application-identifier is %r" % app_id)
    exp = profile.get("ExpirationDate")
    now = now or _dt.datetime.now(_dt.timezone.utc).replace(tzinfo=None)
    if isinstance(exp, _dt.datetime) and exp.replace(tzinfo=None) <= now:
        problems.append("embedded profile has expired")
    return problems


def _run(cmd: List[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, env=xcode_env(), **kw)


def signed_entitlements(app: Path) -> Dict:
    out = subprocess.run(["codesign", "-d", "--entitlements", "-", "--xml", str(app)], capture_output=True)
    if out.returncode != 0 or not out.stdout.strip():
        raise ReleaseError("could not read signed entitlements of %s" % app.name)
    return plistlib.loads(out.stdout)


def strict_signature_ok(app: Path) -> bool:
    return subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)], capture_output=True).returncode == 0


def embedded_profile(app: Path) -> Dict:
    p = app / "embedded.mobileprovision"
    if not p.exists():
        raise ReleaseError("no embedded.mobileprovision in %s" % app.name)
    out = subprocess.run(["security", "cms", "-D", "-i", str(p)], capture_output=True)
    if out.returncode != 0:
        raise ReleaseError("could not decode embedded.mobileprovision")
    return plistlib.loads(out.stdout)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_app(app: Path, s: Dict[str, str], domains: Sequence[str], exported: bool) -> Dict:
    info = plistlib.loads((app / "Info.plist").read_bytes())
    problems = compare_info_plist(info, expected_plist(s))
    ent = signed_entitlements(app)
    problems += compare_entitlements(ent, s["DEVELOPMENT_TEAM"], s["PRODUCT_BUNDLE_IDENTIFIER"], domains, exported)
    strict = strict_signature_ok(app)
    if not strict:
        problems.append("codesign --verify --deep --strict failed")
    profile_kind = None
    if exported:
        prof = embedded_profile(app)
        problems += check_profile(prof, s["DEVELOPMENT_TEAM"], s["PRODUCT_BUNDLE_IDENTIFIER"])
        profile_kind = "app-store" if not prof.get("ProvisionedDevices") and not prof.get("ProvisionsAllDevices") else "other"
    if problems:
        raise ReleaseError("artifact verification failed:\n  - " + "\n  - ".join(problems))
    return {
        "info_plist": settings_summary(s),
        "entitlements": {k: v for k, v in ent.items() if k != "keychain-access-groups"},
        "strict_signature_valid": strict,
        "profile_kind": profile_kind,
    }


# --------------------------------------------------------------------------- environment / git

def xcode_env() -> Dict[str, str]:
    env = dict(os.environ)
    if not env.get("DEVELOPER_DIR") and Path(DEFAULT_DEVELOPER_DIR).is_dir():
        env["DEVELOPER_DIR"] = DEFAULT_DEVELOPER_DIR   # xcode-select may point at the Command Line Tools
    return env


def git_state() -> Dict[str, object]:
    def git(*a: str) -> str:
        r = subprocess.run(["git", *a], cwd=IOS_DIR, capture_output=True, text=True)
        return r.stdout.strip() if r.returncode == 0 else ""
    dirty = git("status", "--porcelain", "--untracked-files=no", "--", ".")
    return {"commit": git("rev-parse", "HEAD"), "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
            "tracked_changes_under_apps_ios": bool(dirty)}


def xcode_version() -> str:
    r = _run(["xcodebuild", "-version"])
    return " ".join(r.stdout.split()) if r.returncode == 0 else "unknown"


def stream(cmd: List[str], log: Path) -> int:
    """Run xcodebuild with a redacted log (build-setting dumps include the anon key)."""
    print("$ " + redact(" ".join(cmd)))
    with open(log, "w") as fh:
        p = subprocess.Popen(cmd, cwd=IOS_DIR, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                             env=xcode_env(), bufsize=1)
        tail: List[str] = []
        assert p.stdout is not None
        for line in p.stdout:
            line = redact(line)
            fh.write(line)
            if line.startswith(("** ", "error:", "warning: ")) or " error: " in line:
                print("  " + line.rstrip())
            tail = (tail + [line])[-25:]
        rc = p.wait()
    if rc != 0:
        sys.stdout.write("".join(l if len(l) < 400 else l[:400] + " …\n" for l in tail))
    return rc


# --------------------------------------------------------------------------- commands

def _relative(p: str) -> Path:
    path = Path(p)
    return path if path.is_absolute() else (IOS_DIR / path)


def preflight(args) -> Tuple[Dict[str, str], int, Path, List[str]]:
    base = _relative(args.config)
    if not base.is_file():
        raise ReleaseError("config %s does not exist" % args.config)
    if base.suffix != ".xcconfig":
        raise ReleaseError("config must be an .xcconfig")
    found = known_build_numbers()
    build = choose_build_number(found, args.asc_latest, args.build)
    git = git_state()
    if git["tracked_changes_under_apps_ios"] and not args.allow_dirty:
        raise ReleaseError("tracked files under apps/ios have uncommitted changes; commit first or pass --allow-dirty "
                           "(recorded in the evidence)")
    with tempfile.TemporaryDirectory() as tmp:
        layered = Path(tmp) / "preflight.xcconfig"
        layered.write_text(layered_xcconfig(base, build, args.team))
        s = resolve_settings(layered)
    ent_path = IOS_DIR / s.get("CODE_SIGN_ENTITLEMENTS", "")
    if not s.get("CODE_SIGN_ENTITLEMENTS") or not ent_path.is_file():
        raise ReleaseError("CODE_SIGN_ENTITLEMENTS file is missing")
    domains = entitlement_domains(ent_path)
    errors, warnings = validate_settings(s, build, domains, args.allow_live_backend, args.sandbox_backend,
                                         getattr(args, "require_beta_auth", False))
    errors += include_intent_problems(base.read_text(errors="replace"), s.get("COBO_BACKEND_ENV", ""))
    present = {i: (IOS_DIR / inc).read_text(errors="replace") for i, inc in PROJECT_INCLUDES.items()
               if (IOS_DIR / inc).is_file()}
    errors += key_isolation_problems(s.get("COBO_BACKEND_ENV", ""), s.get("COBO_VOLCANO_ANON_KEY", ""), present)
    tc_err, tc_warn = toolchain_problems(s.get("SDK_NAME", ""))
    errors += tc_err
    warnings += tc_warn
    print("toolchain: %s, SDK %s" % (xcode_version(), s.get("SDK_NAME")))
    print("git: %s (%s)%s" % (str(git["commit"])[:12], git["branch"],
                              ", TRACKED CHANGES under apps/ios" if git["tracked_changes_under_apps_ios"] else ""))
    print("build number sources: " + ", ".join("%s=%d" % kv for kv in sorted(found.items())))
    if args.asc_latest is None:
        if getattr(args, "require_asc", False):
            errors.append("--asc-latest is required: read the highest build for mx.cobo.app in App Store Connect "
                          "(TestFlight > iOS Builds, all versions, including Build Uploads still processing)")
        else:
            warnings.append("--asc-latest not given: confirm App Store Connect's highest build is <= %d" % (build - 1))
    print("selected build: %s (%d)" % (s.get("MARKETING_VERSION"), build))
    for k, v in settings_summary(s).items():
        print("  %-27s %s" % (k, v))
    for w in warnings:
        print("warning: " + w)
    if errors:
        raise ReleaseError("preflight refused:\n  - " + "\n  - ".join(errors))
    print("preflight OK")
    return s, build, base, domains


def cmd_next_build(args) -> None:
    found = known_build_numbers()
    for k, v in sorted(found.items()):
        print("%-28s %d" % (k, v))
    print(choose_build_number(found, args.asc_latest))


def cmd_preflight(args) -> None:
    preflight(args)


def cmd_archive(args) -> None:
    s, build, base, domains = preflight(args)
    out = _relative(args.out) if args.out else IOS_DIR / "build" / "release" / ("%s-%d" % (s["MARKETING_VERSION"], build))
    if out.exists():
        raise ReleaseError("%s already exists; never overwrite a release directory" % out)
    out.mkdir(parents=True)
    os.chmod(out, 0o700)
    layered = out / "release.xcconfig"
    layered.write_text(layered_xcconfig(base, build, args.team))
    archive = out / "CoBo.xcarchive"
    cmd = ["xcodebuild", "-project", PROJECT, "-scheme", SCHEME, "-configuration", "Release",
           "-destination", "generic/platform=iOS", "-xcconfig", str(layered), "-archivePath", str(archive)]
    if args.allow_provisioning_updates:
        cmd.append("-allowProvisioningUpdates")
    cmd.append("archive")
    if stream(cmd, out / "archive.log") != 0:
        raise ReleaseError("archive failed; see %s" % (out / "archive.log"))
    s2 = resolve_settings(layered)   # same file the archive used
    if expected_plist(s2) != expected_plist(s):
        raise ReleaseError("build settings changed between preflight and archive")
    app = archive / "Products" / "Applications" / "CoBo.app"
    evidence = verify_app(app, s, domains, exported=False)
    evidence.update({"kind": "archive", "build": build, "require_beta_auth": args.require_beta_auth, "config": str(base.relative_to(IOS_DIR)),
                     "toolchain": xcode_version(), "git": git_state(),
                     "binary_sha256": sha256(app / "CoBo"),
                     "created": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")})
    (out / "archive-evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print("archive OK: %s\nnext: python3 scripts/testflight.py export --archive %s" % (archive, archive.relative_to(IOS_DIR)))


def _archive_context(archive: Path) -> Tuple[Path, Dict[str, str], int, List[str]]:
    out = archive.parent
    ev_path = out / "archive-evidence.json"
    layered = out / "release.xcconfig"
    if not ev_path.is_file() or not layered.is_file():
        raise ReleaseError("export needs an archive produced by `testflight.py archive` (evidence + release.xcconfig)")
    ev = json.loads(ev_path.read_text())
    s = resolve_settings(layered)
    build = int(ev["build"])
    domains = entitlement_domains(IOS_DIR / s["CODE_SIGN_ENTITLEMENTS"])
    # The archive step already required the matching operator flag; re-derive it from the archived intent.
    intent = BACKEND_INTENTS.get(s.get("COBO_BACKEND_ENV", ""))
    errors, _ = validate_settings(s, build, domains, allow_live_backend=intent == "production",
                                  sandbox_backend=intent == "sandbox")
    if errors:
        raise ReleaseError("archive config no longer validates:\n  - " + "\n  - ".join(errors))
    return out, s, build, domains


def cmd_export(args) -> None:
    archive = _relative(args.archive)
    out, s, build, domains = _archive_context(archive)
    if build <= read_ledger():
        raise ReleaseError("build %d is not above the uploaded ledger (%d)" % (build, read_ledger()))
    export_dir = out / "export"
    if export_dir.exists():
        raise ReleaseError("%s already exists" % export_dir)
    opts = out / "ExportOptions.plist"
    opts.write_bytes(export_options(s["DEVELOPMENT_TEAM"]))
    if plistlib.loads(opts.read_bytes()).get("destination") != "export":
        raise ReleaseError("refusing: ExportOptions destination must be export")
    cmd = ["xcodebuild", "-exportArchive", "-archivePath", str(archive), "-exportPath", str(export_dir),
           "-exportOptionsPlist", str(opts)]
    if args.allow_provisioning_updates:
        cmd.append("-allowProvisioningUpdates")
    if stream(cmd, out / "export.log") != 0:
        raise ReleaseError("export failed; see %s" % (out / "export.log"))
    ipa = export_dir / "CoBo.ipa"
    evidence = verify_ipa(ipa, s, domains)
    evidence.update({"kind": "export", "build": build, "toolchain": xcode_version(), "git": git_state(),
                     "created": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")})
    (out / "export-evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print("export OK: %s (sha256 %s)" % (ipa, evidence["ipa_sha256"]))
    print("NOT uploaded. Upload manually (docs/qa/repeatable-release.md), then: "
          "python3 scripts/testflight.py record-upload %d" % build)


def verify_ipa(ipa: Path, s: Dict[str, str], domains: Sequence[str]) -> Dict:
    if not ipa.is_file():
        raise ReleaseError("no IPA at %s" % ipa)
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(ipa) as z:
        for name in z.namelist():   # zip-slip guard
            if name.startswith("/") or ".." in Path(name).parts:
                raise ReleaseError("unsafe path in IPA")
        # Use ditto: it keeps symlinks/permissions that codesign verification needs.
        if subprocess.run(["ditto", "-x", "-k", str(ipa), tmp], capture_output=True).returncode != 0:
            raise ReleaseError("could not unpack IPA")
        apps = glob.glob(os.path.join(tmp, "Payload", "*.app"))
        if len(apps) != 1:
            raise ReleaseError("IPA must contain exactly one app")
        ev = verify_app(Path(apps[0]), s, domains, exported=True)
    ev["ipa_sha256"] = sha256(ipa)
    return ev


def cmd_verify(args) -> None:
    if bool(args.archive) == bool(args.ipa):
        raise ReleaseError("pass exactly one of --archive or --ipa")
    base = _relative(args.config)
    with tempfile.TemporaryDirectory() as tmp:
        layered = Path(tmp) / "verify.xcconfig"
        layered.write_text(layered_xcconfig(base, args.build, args.team))
        s = resolve_settings(layered)
    domains = entitlement_domains(IOS_DIR / s["CODE_SIGN_ENTITLEMENTS"])
    if args.archive:
        app = _relative(args.archive) / "Products" / "Applications" / "CoBo.app"
        ev = verify_app(app, s, domains, exported=False)
    else:
        ev = verify_ipa(_relative(args.ipa), s, domains)
    print(json.dumps(ev, indent=2))
    print("verify OK")


def cmd_record_upload(args) -> None:
    current = read_ledger(LEDGER)
    if args.build <= current:
        raise ReleaseError("ledger is already %d; it only moves forward" % current)
    text = LEDGER.read_text()
    lines = [l for l in text.splitlines() if l.strip().startswith("#") or not l.strip()]
    LEDGER.write_text("\n".join(lines + [str(args.build)]) + "\n")
    print("ledger %d -> %d (%s); commit this file" % (current, args.build, LEDGER.name))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    def pos_int(v: str) -> int:
        n = int(v)
        if n < 1:
            raise argparse.ArgumentTypeError("must be >= 1")
        return n

    nb = sub.add_parser("next-build", help="print the next safe CFBundleVersion")
    nb.add_argument("--asc-latest", type=pos_int, help="highest build App Store Connect shows (read it manually)")
    nb.set_defaults(fn=cmd_next_build)

    for name, fn, hlp in (("preflight", cmd_preflight, "validate config + pick build number; builds nothing"),
                          ("archive", cmd_archive, "preflight, then a signed Release archive")):
        c = sub.add_parser(name, help=hlp)
        c.add_argument("--config", required=True, help="base xcconfig, e.g. Config/release-google.xcconfig")
        c.add_argument("--build", type=pos_int, help="explicit build number (must exceed every known one)")
        c.add_argument("--asc-latest", type=pos_int, help="highest build App Store Connect shows")
        c.add_argument("--allow-live-backend", action="store_true",
                       help="permit COBO_BACKEND_ENV=live/production: REAL MONEY (restricted pilot only)")
        c.add_argument("--sandbox-backend", action="store_true",
                       help="permit COBO_BACKEND_ENV=sandbox: Pey sandbox, no real money (not a live permission)")
        c.add_argument("--require-beta-auth", action="store_true",
                       help="require Google-only social sign-in plus confirmed email fallback (configuration gate, not runtime proof)")
        c.add_argument("--allow-dirty", action="store_true", help="permit uncommitted tracked changes in apps/ios")
        c.add_argument("--team", help="Apple team ID, when the base xcconfig does not set DEVELOPMENT_TEAM")
        c.set_defaults(require_asc=(name == "archive"))
        if name == "archive":
            c.add_argument("--out", help="release directory (default build/release/<version>-<build>)")
            c.add_argument("--allow-provisioning-updates", action="store_true",
                           help="let Xcode create/refresh signing assets in the Apple Developer account")
        c.set_defaults(fn=fn)

    e = sub.add_parser("export", help="export an App Store Connect IPA locally (never uploads)")
    e.add_argument("--archive", required=True)
    e.add_argument("--allow-provisioning-updates", action="store_true")
    e.set_defaults(fn=cmd_export)

    v = sub.add_parser("verify", help="re-verify an archive or IPA against a config")
    v.add_argument("--archive")
    v.add_argument("--ipa")
    v.add_argument("--config", required=True)
    v.add_argument("--build", type=pos_int, required=True)
    v.add_argument("--team")
    v.set_defaults(fn=cmd_verify)

    r = sub.add_parser("record-upload", help="raise the uploaded-build ledger after App Store Connect accepted a build")
    r.add_argument("build", type=pos_int)
    r.set_defaults(fn=cmd_record_upload)
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        args.fn(args)
    except ReleaseError as e:
        print("error: " + redact(str(e)), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
