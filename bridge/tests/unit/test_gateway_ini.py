"""INI parsing only: stdlib, temporary files, no listeners or package import."""

import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("_gateway_ini_tests", ROOT / "src/cc_haha_gateway/configuration.py")
config = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = config
SPEC.loader.exec_module(config)
INI = """[web]
host = 127.0.0.1
port = 8080
public_origin =
[device]
enabled = true
host = 127.0.0.1
port = 8081
public_origin =
[security]
allow_insecure_http = false
tls_cert =
tls_key =
"""


class GatewayIniTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gateway-ini-")
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "gateway.ini"

    def load(self, text=INI, overrides=None):
        self.path.write_text(text, encoding="utf-8")
        return config.load_ini(self.path, overrides=overrides)

    def test_shipped_defaults_and_temporary_defaults(self):
        for values in (config.load_ini(ROOT / "gateway.ini"), self.load()):
            self.assertEqual(("127.0.0.1", 8080, "127.0.0.1", 8081),
                             tuple(values[key] for key in ("host", "port", "device_host", "device_port")))
            self.assertFalse(values["allow_insecure_http"])

    def test_hand_edited_values_reload_without_cache(self):
        first = self.load()
        second = self.load(INI.replace("8080", "19080").replace("8081", "19081"))
        self.assertEqual((8080, 8081), (first["port"], first["device_port"]))
        self.assertEqual((19080, 19081), (second["port"], second["device_port"]))

    def test_cli_overrides_win_and_ephemeral_ports_are_supported(self):
        values = self.load(overrides={"port": 0, "device_port": 0})
        self.assertEqual((0, 0), (values["port"], values["device_port"]))
        config.validate_listeners(values)

    def test_disabled_device_preserves_single_port(self):
        values = self.load(INI.replace("enabled = true", "enabled = false"))
        self.assertIsNone(values["device_port"])

    def test_bad_ports_options_sections_defaults_and_booleans_are_rejected(self):
        invalid = []
        for port in ("-1", "65536", "abc", "1.5", "", "true"):
            for original in ("8080", "8081"):
                invalid.append(INI.replace(original, port))
        invalid.extend([
            INI.replace("port = 8080", "port = 8080\nporrt = 8082"),
            INI + "\n[other]\nport = 99\n",
            "[DEFAULT]\nport = 9090\n" + INI,
            INI.replace("enabled = true", "enabled = yes"),
            INI.replace("allow_insecure_http = false", "allow_insecure_http = 1"),
            INI.replace("port = 8080", "port = 8080\nport = 8082"),
        ])
        for index, text in enumerate(invalid):
            with self.subTest(case=index), self.assertRaises((ValueError, RuntimeError)):
                self.load(text)

    def test_bad_cli_ports_and_unknown_override_refused(self):
        for overrides in ({"port": -1}, {"device_port": 65536}, {"port": True}, {"porrt": 8082}):
            with self.subTest(overrides=overrides), self.assertRaises((ValueError, RuntimeError)):
                self.load(overrides=overrides)

    def test_missing_config_is_not_silently_defaulted(self):
        with self.assertRaises((OSError, ValueError, RuntimeError)):
            config.load_ini(self.path)


if __name__ == "__main__":
    unittest.main()
