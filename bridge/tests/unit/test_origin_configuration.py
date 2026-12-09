"""Origin preflight parity and restart safety, using only temporary fixtures."""

import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.configuration import _valid_origin, load_ini


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("_origin_manager_tests", ROOT / "scripts/manage_gateway.py")
manage = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = manage
SPEC.loader.exec_module(manage)

VALID = (
    "http://127.0.0.1:8080", "http://localhost", "http://EXAMPLE.COM:80",
    "https://example.com:443", "https://example.com:8443", "http://[::1]:8081",
    "http://xn--bcher-kva.example", "http://example.com.",
)
INVALID = (
    "http://127.0.0.1:8080/", "http://localhost:0", "http://localhost:",
    "http://localhost:65536", "http://localhost:abc", "http://bad_host:8080",
    "http://bad%20host", "http://[fe80::1%25eth0]:8080", "http://[::1",
    "http://user:password@localhost", "http://localhost/path", "http://localhost?",
    "http://localhost#", "http://local\\host", "http://bücher.example",
    "ftp://localhost", "http://", "http://local host", "http://local\x7fhost",
)


class OriginConfigurationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="origin-preflight-")
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "gateway.ini"
        self.data = Path(temp.name) / "not-created"

    def write_ini(self, section, origin):
        tls = "tls_cert=fixture.pem\ntls_key=fixture.key\n" if origin.startswith("https:") else ""
        self.path.write_text(f"[{section}]\npublic_origin={origin}\n[security]\n{tls}", encoding="utf-8")

    def test_strict_predicate_matches_existing_application(self):
        for origin in (*VALID, *INVALID, "", None, 123, "http://local\nhost", " http://localhost"):
            with self.subTest(origin=origin):
                self.assertEqual(GatewayApp._normalized_origin(origin) is not None, _valid_origin(origin))

    def test_load_ini_accepts_application_valid_origins_for_both_listeners(self):
        for section in ("web", "device"):
            for origin in VALID:
                with self.subTest(section=section, origin=origin):
                    self.assertIsNotNone(GatewayApp._normalized_origin(origin))
                    self.write_ini(section, origin)
                    config = load_ini(self.path)
                    field = "public_origin" if section == "web" else "device_public_origin"
                    self.assertEqual(origin, config[field])

    def test_load_ini_rejects_application_invalid_origins_for_both_listeners(self):
        for section in ("web", "device"):
            for origin in INVALID:
                with self.subTest(section=section, origin=origin):
                    self.assertIsNone(GatewayApp._normalized_origin(origin))
                    self.write_ini(section, origin)
                    with self.assertRaises(ValueError):
                        load_ini(self.path)

    def test_missing_and_empty_remain_optional(self):
        for text in ("", "[web]\npublic_origin=\n[device]\npublic_origin=\n"):
            self.path.write_text(text, encoding="utf-8")
            config = load_ini(self.path)
            self.assertIsNone(config["public_origin"])
            self.assertIsNone(config["device_public_origin"])

    def test_restart_rejects_bad_edited_origin_without_stopping(self):
        self.path.write_text("", encoding="utf-8")
        saved = {"instance_id": "a" * 32, "config": load_ini(self.path)}
        for section in ("web", "device"):
            for origin in INVALID:
                self.write_ini(section, origin)
                with self.subTest(section=section, origin=origin), \
                     patch.object(manage.lifecycle, "read_state", return_value=saved), \
                     patch.object(manage.lifecycle, "request_stop") as stop, \
                     patch.object(manage, "existing_python") as python, \
                     patch.object(manage, "launch_foreground") as launch, \
                     patch("sys.stdout", new_callable=io.StringIO), \
                     patch("sys.stderr", new_callable=io.StringIO):
                    self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
                    stop.assert_not_called()
                    python.assert_not_called()
                    launch.assert_not_called()
        self.assertFalse(self.data.exists())


if __name__ == "__main__":
    unittest.main()
