"""Unit tests for apps/ios/scripts/testflight.py (pure logic; no Xcode, network or signing).

    python3 -m unittest discover -s apps/ios/scripts/tests -v
"""

import argparse
import datetime as dt
import importlib.util
import io
import json
import plistlib
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "testflight.py"
spec = importlib.util.spec_from_file_location("testflight", SCRIPT)
tf = importlib.util.module_from_spec(spec)
sys.modules["testflight"] = tf
spec.loader.exec_module(tf)

TEAM = "ABCDE12345"
ANON = "ak-" + "x" * 40
CALLBACK = "https://cb.example.test/auth/callback"
DOMAINS = ["webcredentials:cb.example.test"]


def good_settings(**over):
    s = {
        "PRODUCT_BUNDLE_IDENTIFIER": "mx.cobo.app",
        "DEVELOPMENT_TEAM": TEAM,
        "COBO_APP_ID": TEAM + ".mx.cobo.app",
        "MARKETING_VERSION": "0.1.0",
        "CURRENT_PROJECT_VERSION": "9",
        "CODE_SIGN_STYLE": "Automatic",
        "COBO_SERVICE_MODE": "live",
        "COBO_API_BASE_URL": "https://api.example.test",
        "COBO_VOLCANO_ANON_KEY": ANON,
        "COBO_BACKEND_ENV": "demo",
        "COBO_AUTH_EMAIL_DELIVERY": "on",
        "COBO_AUTH_PASSWORD_RESET": "off",
        "COBO_OAUTH_PROVIDERS": "google",
        "COBO_OAUTH_CALLBACK_URL": CALLBACK,
        "SDK_NAME": "iphoneos26.5",
    }
    s.update(over)
    return s


def errors_for(**over):
    errs, _ = tf.validate_settings(good_settings(**over), 9, DOMAINS)
    return errs


class RedactionTests(unittest.TestCase):
    def test_keys_jwts_and_queries_are_removed(self):
        text = ("COBO_VOLCANO_ANON_KEY = ak-abcdefghijklmnop sk-SERVICEKEY123 "
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2ln "
                "https://cb.example.test/auth/callback?code=SECRET#frag")
        out = tf.redact(text)
        for leaked in ("abcdefghijklmnop", "SERVICEKEY123", "eyJzdWIi", "SECRET", "frag"):
            self.assertNotIn(leaked, out)
        self.assertIn("https://cb.example.test/auth/callback?<redacted>", out)

    def test_secret_description_never_contains_value(self):
        d = tf.describe_secret(ANON)
        self.assertNotIn("x" * 10, d)
        self.assertIn("43 chars", d)
        self.assertEqual(tf.describe_secret(""), "missing")

    def test_summary_shows_hosts_not_urls_or_keys(self):
        summary = json.dumps(tf.settings_summary(good_settings(COBO_OAUTH_CALLBACK_URL=CALLBACK)))
        self.assertNotIn(ANON, summary)
        self.assertNotIn("/auth/callback", summary)
        self.assertIn("cb.example.test", summary)


class BuildNumberTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ledger = self.root / "ledger"
        self.ledger.write_text("# highest uploaded\n8\n")
        (self.root / "project.yml").write_text('    CURRENT_PROJECT_VERSION: "3"\n')
        (self.root / "Config").mkdir()
        (self.root / "Config" / "release-google.xcconfig").write_text("CURRENT_PROJECT_VERSION = 4\n")

    def tearDown(self):
        self.tmp.cleanup()

    def found(self):
        return tf.known_build_numbers(self.root, self.ledger)

    def test_next_is_one_above_ledger(self):
        self.assertEqual(tf.choose_build_number(self.found()), 9)

    def test_local_archive_and_evidence_raise_the_floor(self):
        arch = self.root / "build" / "x" / "CoBo.xcarchive"
        arch.mkdir(parents=True)
        (arch / "Info.plist").write_bytes(plistlib.dumps({"ApplicationProperties": {"CFBundleVersion": "11"}}))
        ev = self.root / "design-qa" / "b"
        ev.mkdir(parents=True)
        (ev / "export-evidence.json").write_text(json.dumps({"CFBundleVersion": "10"}))
        found = self.found()
        self.assertEqual(found["local archives"], 11)
        self.assertEqual(found["design-qa evidence"], 10)
        self.assertEqual(tf.choose_build_number(found), 12)

    def test_layered_local_xcconfig_counts(self):
        d = self.root / "build" / "candidate"
        d.mkdir(parents=True)
        (d / "release.xcconfig").write_text('#include "x"\nCURRENT_PROJECT_VERSION = 13\n')
        self.assertEqual(tf.choose_build_number(self.found()), 14)

    def test_operator_asc_value_wins_when_higher(self):
        self.assertEqual(tf.choose_build_number(self.found(), asc_latest=20), 21)

    def test_requested_must_exceed_every_source(self):
        with self.assertRaises(tf.ReleaseError) as cm:
            tf.choose_build_number(self.found(), requested=8)
        self.assertIn("ledger=8", str(cm.exception))
        self.assertEqual(tf.choose_build_number(self.found(), requested=15), 15)
        with self.assertRaises(tf.ReleaseError):
            tf.choose_build_number(self.found(), asc_latest=30, requested=15)

    def test_malformed_or_missing_ledger_is_refused(self):
        self.ledger.write_text("8\n9\n")
        with self.assertRaises(tf.ReleaseError):
            self.found()
        self.ledger.unlink()
        with self.assertRaises(tf.ReleaseError):
            self.found()

    def test_record_upload_only_moves_forward(self):
        old = tf.LEDGER
        tf.LEDGER = self.ledger
        try:
            with redirect_stdout(io.StringIO()):
                with self.assertRaises(tf.ReleaseError):
                    tf.cmd_record_upload(argparse.Namespace(build=8))
                tf.cmd_record_upload(argparse.Namespace(build=9))
            self.assertEqual(tf.read_ledger(self.ledger), 9)
            self.assertIn("# highest uploaded", self.ledger.read_text())
        finally:
            tf.LEDGER = old

    def test_repo_ledger_is_valid(self):
        self.assertGreaterEqual(tf.read_ledger(), 8)


class LayeredXcconfigTests(unittest.TestCase):
    def test_build_number_is_last_assignment(self):
        text = tf.layered_xcconfig(Path("/tmp/base.xcconfig"), 12)
        lines = [l for l in text.splitlines() if l and not l.startswith("//")]
        self.assertEqual(lines[0], '#include "%s"' % Path("/tmp/base.xcconfig").resolve())
        self.assertEqual(lines[-1], "CURRENT_PROJECT_VERSION = 12")

    def test_team_is_validated(self):
        self.assertIn("DEVELOPMENT_TEAM = %s" % TEAM, tf.layered_xcconfig(Path("/b"), 9, TEAM))
        with self.assertRaises(tf.ReleaseError):
            tf.layered_xcconfig(Path("/b"), 9, "bad team")


class ValidationTests(unittest.TestCase):
    def test_good_config_passes(self):
        errs, warns = tf.validate_settings(good_settings(), 9, DOMAINS)
        self.assertEqual(errs, [])
        self.assertEqual(warns, [])

    def test_email_only_config_passes(self):
        self.assertEqual(errors_for(COBO_OAUTH_PROVIDERS="", COBO_OAUTH_CALLBACK_URL=""), [])

    def test_refusals(self):
        cases = {
            "PRODUCT_BUNDLE_IDENTIFIER": dict(PRODUCT_BUNDLE_IDENTIFIER="mx.cobo.other"),
            "DEVELOPMENT_TEAM": dict(DEVELOPMENT_TEAM="", COBO_APP_ID=".mx.cobo.app"),
            "COBO_APP_ID": dict(COBO_APP_ID="OTHERTEAM1.mx.cobo.app"),
            "MARKETING_VERSION": dict(MARKETING_VERSION="1.0-beta"),
            "CURRENT_PROJECT_VERSION": dict(CURRENT_PROJECT_VERSION="4"),
            "COBO_SERVICE_MODE": dict(COBO_SERVICE_MODE="demo"),
            "absolute https": dict(COBO_API_BASE_URL="http://api.example.test"),
            "bare origin": dict(COBO_API_BASE_URL="https://api.example.test/v1"),
            "query or fragment": dict(COBO_API_BASE_URL="https://api.example.test?x=1"),
            "credentials": dict(COBO_API_BASE_URL="https://u:p@api.example.test"),
            "is empty": dict(COBO_VOLCANO_ANON_KEY=""),
            "SERVICE key": dict(COBO_VOLCANO_ANON_KEY="sk-" + "y" * 30),
            "publishable anon key": dict(COBO_VOLCANO_ANON_KEY="pk-" + "y" * 30),
            "exactly demo, sandbox or live": dict(COBO_BACKEND_ENV=""),
            "--allow-live-backend": dict(COBO_BACKEND_ENV="live"),
            "COBO_AUTH_EMAIL_DELIVERY must be": dict(COBO_AUTH_EMAIL_DELIVERY="yes"),
            "requires COBO_AUTH_EMAIL_DELIVERY": dict(COBO_AUTH_PASSWORD_RESET="on", COBO_AUTH_EMAIL_DELIVERY="off"),
            "unknown COBO_OAUTH_PROVIDERS": dict(COBO_OAUTH_PROVIDERS="google,github"),
            "COBO_OAUTH_CALLBACK_URL must not carry": dict(COBO_OAUTH_CALLBACK_URL=CALLBACK + "?state=1"),
            "webcredentials": dict(COBO_OAUTH_CALLBACK_URL="https://elsewhere.test/cb"),
            "PROVIDERS is empty": dict(COBO_OAUTH_PROVIDERS=""),
            "looks like an API key": dict(COBO_BACKEND_ENV_NOTE="sk-" + "z" * 20),
        }
        for needle, over in cases.items():
            with self.subTest(needle):
                errs = errors_for(**over)
                self.assertTrue(any(needle in e for e in errs), "%s not in %s" % (needle, errs))
                self.assertFalse(any("y" * 10 in e or "z" * 10 in e for e in errs), "error leaks a key")

    def test_live_backend_needs_flag_and_warns(self):
        errs, warns = tf.validate_settings(good_settings(COBO_BACKEND_ENV="live"), 9, DOMAINS, allow_live_backend=True)
        self.assertEqual(errs, [])
        self.assertTrue(any("pilot" in w for w in warns))


class BackendIntentTests(unittest.TestCase):
    """demo / sandbox / production(live) intents and every operator-flag mismatch."""

    def check(self, env, live=False, sandbox=False):
        return tf.validate_settings(good_settings(COBO_BACKEND_ENV=env), 9, DOMAINS,
                                    allow_live_backend=live, sandbox_backend=sandbox)

    def test_demo_default_needs_no_flag_and_rejects_both(self):
        self.assertEqual(self.check("demo"), ([], []))
        for live, sandbox in ((True, False), (False, True)):
            errs, _ = self.check("demo", live, sandbox)
            self.assertTrue(any("does not match config" in e for e in errs), errs)

    def test_sandbox_needs_its_own_flag(self):
        errs, _ = self.check("sandbox")
        self.assertTrue(any("needs --sandbox-backend" in e for e in errs), errs)
        errs, warns = self.check("sandbox", sandbox=True)
        self.assertEqual(errs, [])
        self.assertTrue(any("no real money" in w and "providerEnvironment=sandbox" in w for w in warns), warns)

    def test_live_flag_never_authorizes_sandbox(self):
        errs, _ = self.check("sandbox", live=True)
        self.assertTrue(any("not a real-money build" in e for e in errs), errs)

    def test_sandbox_flag_never_authorizes_production(self):
        for env in ("live", "production"):
            with self.subTest(env):
                errs, _ = self.check(env, sandbox=True)
                self.assertTrue(any("REAL-MONEY" in e for e in errs), errs)
                errs, _ = self.check(env)
                self.assertTrue(any("needs --allow-live-backend" in e for e in errs), errs)
                errs, warns = self.check(env, live=True)
                self.assertEqual(errs, [])
                self.assertTrue(any("pilot" in w for w in warns))

    def test_both_flags_are_refused(self):
        for env in ("demo", "sandbox", "live"):
            errs, _ = self.check(env, live=True, sandbox=True)
            self.assertTrue(any("mutually exclusive" in e for e in errs), (env, errs))

    def test_ambiguous_spellings_are_refused(self):
        for env in ("Sandbox", " sandbox", "staging", "prod", "LIVE"):
            errs, _ = self.check(env, sandbox=True)
            self.assertTrue(any("exactly demo, sandbox or live" in e for e in errs), (env, errs))

    def test_summary_names_the_intent(self):
        self.assertEqual(tf.settings_summary(good_settings(COBO_BACKEND_ENV="live"))["backend intent"], "production")
        self.assertEqual(tf.settings_summary(good_settings(COBO_BACKEND_ENV="sandbox"))["backend intent"], "sandbox")

    def test_include_isolation(self):
        sandbox_cfg = '#include "../build/sandbox/cloud.xcconfig"\nCOBO_BACKEND_ENV = sandbox\n'
        demo_cfg = '#include? "../build/ui-verification/cloud.xcconfig"\n'
        self.assertEqual(tf.include_intent_problems(sandbox_cfg, "sandbox"), [])
        self.assertEqual(len(tf.include_intent_problems(demo_cfg, "sandbox")), 1)
        self.assertEqual(len(tf.include_intent_problems(sandbox_cfg, "demo")), 1)
        self.assertEqual(len(tf.include_intent_problems(sandbox_cfg, "live")), 1)
        self.assertEqual(tf.include_intent_problems(demo_cfg, "demo"), [])
        self.assertEqual(tf.include_intent_problems('#include "../build/pilot/cloud.xcconfig"\n', "live"), [])

    def test_live_config_must_use_the_isolated_pilot_include(self):
        pilot_cfg = '#include "../build/pilot/cloud.xcconfig"\nCOBO_BACKEND_ENV = live\n'
        demo_cfg = '#include? "../build/ui-verification/cloud.xcconfig"\nCOBO_BACKEND_ENV = live\n'
        # Before: a real-money config pointing at the shared demo project passed this check.
        self.assertTrue(any("must #include" in e for e in tf.include_intent_problems(demo_cfg, "live")))
        self.assertTrue(any("must #include" in e for e in tf.include_intent_problems(demo_cfg, "production")))
        both = pilot_cfg + '#include? "../build/ui-verification/cloud.xcconfig"\n'
        self.assertTrue(any("shared demo" in e for e in tf.include_intent_problems(both, "live")))
        self.assertTrue(any("live pilot" in e for e in tf.include_intent_problems(pilot_cfg, "demo")))
        self.assertTrue(any("live pilot" in e for e in tf.include_intent_problems(
            '#include "../build/sandbox/cloud.xcconfig"\n' + pilot_cfg, "sandbox")))

    def test_truncated_jwt_anon_key_is_refused(self):
        full = "ak-eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2lnbmF0dXJlX2J5dGVz"
        cut = full.split(".", 1)[0]
        errs, _ = tf.validate_settings(good_settings(COBO_VOLCANO_ANON_KEY=cut), 9, DOMAINS)
        self.assertTrue(any("truncated" in e for e in errs), errs)
        errs, _ = tf.validate_settings(good_settings(COBO_VOLCANO_ANON_KEY=full), 9, DOMAINS)
        self.assertFalse(any("ANON_KEY" in e for e in errs), errs)

    def test_xcconfig_value(self):
        text = "// c\nCOBO_API_BASE_URL = https:/$()/api.example.test // note\nCOBO_VOLCANO_ANON_KEY = %s\n" % ANON
        self.assertEqual(tf.xcconfig_value(text, "COBO_API_BASE_URL"), "https://api.example.test")
        self.assertEqual(tf.xcconfig_value(text, "COBO_VOLCANO_ANON_KEY"), ANON)
        self.assertEqual(tf.xcconfig_value(text, "COBO_MISSING"), "")

    def test_live_key_must_differ_from_shared_demo_key(self):
        # Every project shares the gateway origin, so only the anon key tells the projects apart.
        demo = "COBO_API_BASE_URL = https:/$()/api.example.test\nCOBO_VOLCANO_ANON_KEY = %s\n" % ANON
        other = "ak-" + "y" * 40
        errs = tf.key_isolation_problems("live", ANON, {"demo": demo})
        self.assertEqual(len(errs), 1)
        self.assertIn("demo project's anon key", errs[0])
        self.assertNotIn(ANON, errs[0])
        self.assertNotIn(ANON[:8], errs[0])
        self.assertEqual(tf.key_isolation_problems("live", other, {"demo": demo}), [])
        self.assertEqual(tf.key_isolation_problems("live", ANON, {"production": demo}), [])  # its own include
        self.assertEqual(len(tf.key_isolation_problems("sandbox", ANON, {"demo": demo})), 1)
        self.assertEqual(tf.key_isolation_problems("live", "", {"demo": demo}), [])

    def test_repo_configs_match_their_intent(self):
        config = SCRIPT.parent.parent / "Config"
        expected = {"release-google.xcconfig": "demo", "release-email.xcconfig": None,
                    "release-live-pilot.xcconfig": "live", "release-sandbox.xcconfig": "sandbox"}
        for name, env in expected.items():
            text = (config / name).read_text()
            with self.subTest(name):
                found = __import__("re").findall(r"^COBO_BACKEND_ENV = (\S+)$", text, __import__("re").M)
                self.assertEqual(found, [env] if env else [])
                if env:
                    self.assertEqual(tf.include_intent_problems(text, env), [])
        sandbox = (config / "release-sandbox.xcconfig").read_text()
        self.assertNotIn("ak-", sandbox.replace("ak-…", ""), "template must not carry a key")


class ToolchainTests(unittest.TestCase):
    def test_sdk_deadline(self):
        before, after = dt.date(2027, 3, 31), dt.date(2027, 4, 1)
        self.assertEqual(tf.toolchain_problems("iphoneos26.5", before)[0], [])
        self.assertEqual(len(tf.toolchain_problems("iphoneos26.5", before)[1]), 1)
        self.assertEqual(len(tf.toolchain_problems("iphoneos26.5", after)[0]), 1)
        self.assertEqual(tf.toolchain_problems("iphoneos27.0", after), ([], []))
        self.assertEqual(len(tf.toolchain_problems("", before)[0]), 1)


class ArtifactTests(unittest.TestCase):
    def test_export_options_never_upload(self):
        opts = plistlib.loads(tf.export_options(TEAM))
        self.assertEqual(opts["destination"], "export")
        self.assertEqual(opts["method"], "app-store-connect")
        self.assertEqual(opts["teamID"], TEAM)
        self.assertIs(opts["manageAppVersionAndBuildNumber"], False)

    def info(self, **over):
        s = good_settings()
        info = {k: s[v] for k, v in tf.PLIST_FROM_SETTING.items()}
        info.update(over)
        return info

    def test_info_plist_matches(self):
        self.assertEqual(tf.compare_info_plist(self.info(), tf.expected_plist(good_settings())), [])

    def test_info_plist_mismatch_never_prints_key(self):
        probs = tf.compare_info_plist(self.info(COBOVolcanoAnonKey="ak-" + "q" * 30, CFBundleVersion="8"),
                                      tf.expected_plist(good_settings()))
        self.assertEqual(len(probs), 2)
        self.assertFalse(any("q" * 10 in p or ANON in p for p in probs))

    def entitlements(self, **over):
        e = {"application-identifier": TEAM + ".mx.cobo.app", "com.apple.developer.team-identifier": TEAM,
             "com.apple.developer.associated-domains": DOMAINS, "get-task-allow": False, "beta-reports-active": True}
        e.update(over)
        return e

    def test_entitlements(self):
        self.assertEqual(tf.compare_entitlements(self.entitlements(), TEAM, "mx.cobo.app", DOMAINS, True), [])
        dev = self.entitlements(**{"get-task-allow": True})
        del dev["beta-reports-active"]
        self.assertEqual(tf.compare_entitlements(dev, TEAM, "mx.cobo.app", DOMAINS, False), [])
        self.assertEqual(len(tf.compare_entitlements(dev, TEAM, "mx.cobo.app", DOMAINS, True)), 2)
        self.assertEqual(len(tf.compare_entitlements(self.entitlements(), TEAM, "mx.cobo.app", [], True)), 1)

    def test_profile(self):
        future = dt.datetime(2030, 1, 1)
        good = {"TeamIdentifier": [TEAM], "Entitlements": {"application-identifier": TEAM + ".mx.cobo.app"},
                "ExpirationDate": future}
        self.assertEqual(tf.check_profile(good, TEAM, "mx.cobo.app"), [])
        self.assertEqual(len(tf.check_profile(dict(good, ProvisionedDevices=["x"]), TEAM, "mx.cobo.app")), 1)
        self.assertEqual(len(tf.check_profile(dict(good, ExpirationDate=dt.datetime(2020, 1, 1)), TEAM,
                                              "mx.cobo.app")), 1)
        self.assertEqual(len(tf.check_profile(good, "OTHERTEAM1", "mx.cobo.app")), 2)


class CliTests(unittest.TestCase):
    def test_parser_requires_config_and_rejects_bad_numbers(self):
        p = tf.build_parser()
        with redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            p.parse_args(["archive"])
        import contextlib
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            p.parse_args(["preflight", "--config", "x.xcconfig", "--build", "0"])
        a = p.parse_args(["archive", "--config", "Config/release-google.xcconfig"])
        self.assertFalse(a.allow_provisioning_updates)
        self.assertFalse(a.allow_live_backend)
        self.assertFalse(a.sandbox_backend)
        self.assertTrue(a.require_asc, "archive must demand the App Store Connect build number")
        self.assertFalse(p.parse_args(["preflight", "--config", "x.xcconfig"]).require_asc)

    def test_no_upload_code_path(self):
        src = SCRIPT.read_text()
        for forbidden in ("altool", "notarytool", "iTMSTransporter", '"upload"'):
            self.assertNotIn(forbidden, src.replace('NEVER "upload"', ""))


class BetaAuthGateTests(unittest.TestCase):
    def test_google_and_email_pass(self):
        errors, _ = tf.validate_settings(good_settings(), 9, DOMAINS, require_beta_auth=True)
        self.assertEqual(errors, [])

    def test_email_only_apple_and_missing_email_are_refused(self):
        for overrides in (
            {"COBO_OAUTH_PROVIDERS": "", "COBO_OAUTH_CALLBACK_URL": ""},
            {"COBO_OAUTH_PROVIDERS": "google,apple"},
            {"COBO_AUTH_EMAIL_DELIVERY": "off"},
        ):
            with self.subTest(overrides=overrides):
                errors, _ = tf.validate_settings(good_settings(**overrides), 9, DOMAINS, require_beta_auth=True)
                self.assertTrue(any("--require-beta-auth" in error for error in errors))

    def test_preflight_and_archive_accept_gate(self):
        for command in ("preflight", "archive"):
            args = tf.build_parser().parse_args([command, "--config", "Config/release-live-pilot.xcconfig", "--require-beta-auth"])
            self.assertTrue(args.require_beta_auth)


class DistributionAssociationTests(unittest.TestCase):
    def test_alternate_modes_refused_even_alongside_standard_domain(self):
        for mode in ("developer", "managed", "developer+managed"):
            domains = DOMAINS + [DOMAINS[0] + "?mode=" + mode]
            errors, _ = tf.validate_settings(good_settings(), 9, domains)
            self.assertTrue(any("forbids alternate" in error for error in errors))

    def test_distribution_artifact_refuses_developer_domain_even_when_expected(self):
        domains = [DOMAINS[0] + "?mode=developer"]
        ent = {"application-identifier": TEAM + ".mx.cobo.app", "com.apple.developer.team-identifier": TEAM,
               "com.apple.developer.associated-domains": domains, "get-task-allow": False,
               "beta-reports-active": True}
        self.assertTrue(any("alternate associated" in error for error in
                            tf.compare_entitlements(ent, TEAM, "mx.cobo.app", domains, exported=True)))
        self.assertEqual(tf.compare_entitlements(ent, TEAM, "mx.cobo.app", domains, exported=False), [])


if __name__ == "__main__":
    unittest.main()
