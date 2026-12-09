"""Canonical origin validation and server CLI contract."""
import contextlib
import io
import unittest
import tempfile
from aiohttp import ClientSession, CookieJar

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.__main__ import _parse_args


class PublicOriginTests(unittest.TestCase):
    def test_valid_origins_normalize(self):
        for value, expected in [
            ("http://Example.test:80", "http://example.test"),
            ("https://example.test:443", "https://example.test"),
            ("http://192.168.1.2:8080", "http://192.168.1.2:8080"),
            ("https://[::1]:8443", "https://[::1]:8443"),
        ]:
            with self.subTest(value=value):
                self.assertEqual(expected, GatewayApp._normalized_origin(value))

    def test_invalid_origins_rejected(self):
        for value in [
            "ftp://example.test", "http://u:p@example.test", "http://example.test/",
            "http://example.test/path", "http://example.test?", "http://example.test#",
            "http://example.test:0", "http://example.test:65536", "http://example.test:-1",
            "http://example.test:", "http://example.test:x", "http://",
            " http://example.test", "http://exam\nple.test", "http://example.test\\evil",
            "http://example.test%2fevil", "http://*", "http://[invalid]",
        ]:
            with self.subTest(value=value):
                self.assertIsNone(GatewayApp._normalized_origin(value))

    def test_cli_before_after_subcommand_and_default(self):
        for options in [
            ["--public-origin", "https://Example.test:443", "server"],
            ["server", "--public-origin", "https://Example.test:443"],
            ["--public-origin", "https://Example.test:443"],
        ]:
            _, args = _parse_args(["--data-dir", "unused", *options])
            self.assertEqual("https://example.test", args.public_origin)
        _, args = _parse_args(["--data-dir", "unused", "server"])
        self.assertIsNone(args.public_origin)

    def test_cli_rejects_invalid_origin_before_start(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            _parse_args(["--data-dir", "unused", "server", "--public-origin", "http://host/path"])


class PublicOriginHTTPTests(unittest.IsolatedAsyncioTestCase):
    async def test_config_uses_canonical_origin_and_get_rejects_unknown_host(self):
        with tempfile.TemporaryDirectory() as directory:
            gateway = GatewayApp(data_dir=directory, public_origin="http://gateway.example.test")
            try:
                user = await gateway.create_user(username="alice", password="long enough test password 47!")
                session = gateway.store.create_session(user.id)
                await gateway.start()
                self.assertTrue(gateway.base_url.startswith("http://127.0.0.1:"))
                async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as browser:
                    async with browser.get(gateway.base_url + "/gateway/login",
                                           headers={"Host": "attacker.invalid"}) as response:
                        self.assertEqual(403, response.status)
                    async with browser.get(gateway.base_url + "/gateway/client-config",
                                           headers={"Host": "gateway.example.test"},
                                           cookies={"cc_haha_session_http": session.token}) as response:
                        self.assertEqual(200, response.status)
                        config = await response.json()
                        self.assertEqual("http://gateway.example.test", config["gateway_url"])
                        self.assertEqual("ws://gateway.example.test/gateway/v1/tunnels/connect", config["tunnel_url"])
            finally:
                await gateway.stop()
