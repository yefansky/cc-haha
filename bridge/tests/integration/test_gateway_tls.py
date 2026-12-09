"""Actual HTTPS gateway and verified WSS tests; public TEST-ONLY certificates."""
from __future__ import annotations
import asyncio
from pathlib import Path
import re
import ssl
import tempfile
import unittest
from unittest import mock

from aiohttp import ClientSession, CookieJar, TCPConnector, ClientConnectorCertificateError, web
from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.transport_security import build_server_ssl_context, validate_listener_transport
from cc_haha_tunnel import client as client_module
from cc_haha_tunnel.client import TunnelClient
from tests.unit.test_tunnel_tls_errors import CA_PEM, LOOPBACK_PEM, WRONG_HOST_PEM, TEST_KEY_PEM

# Public offline fixture, deliberately expired in 2011. Never use in deployment.
EXPIRED_PEM = """-----BEGIN CERTIFICATE-----
MIIC2TCCAcGgAwIBAgICA+kwDQYJKoZIhvcNAQELBQAwJTEjMCEGA1UEAwwaVEVT
VCBPTkxZIGV4cGlyZWQgbG9vcGJhY2swHhcNMTAwMTAxMDAwMDAwWhcNMTEwMTAx
MDAwMDAwWjAlMSMwIQYDVQQDDBpURVNUIE9OTFkgZXhwaXJlZCBsb29wYmFjazCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAJlJAcwYMb1vpKCRK4z8+ILK
RtOcH1EM+Wleoi8VEDXI+FBr39+DT4WJlSAAuUP4bDKv4EuCwW5x++NIEX9NsWX6
Ok6RzDf5zI7ZqIfjypEk0vQAZQ8l2Rdyc2Mq7WPcPdiu4XSCdxY9rRAPp3K32sQa
KAn/0H73LO2jNc60lw24W3yFeAdtfkqBl/ohrVeF2mVKxFZVCAgml0wHcHlbJtnm
jSbYGS2gnRb0piDuaWO8lFNbF1yaVsblo4yTSD/EWt4aSw6WJ01EKEyRV4yiaDN+
rjYfrPjyhoMbI/ZsOlWqGXNGGt0XzwDKCmLWTR3I5S46LI0TKXk0EPNzEXCwuksC
AwEAAaMTMBEwDwYDVR0RBAgwBocEfwAAATANBgkqhkiG9w0BAQsFAAOCAQEAiPMA
IBmAWxDv5ResefC1+XZ4U+TfgBgVNM+Z9N4dXtwpuKVt0nbisrg62ytTP+y2kvkF
MskanmZBzC28dku/XNSQ5UBnu4d5xl5HFqeJ88/o/xeBWHY4cbDkk8Aff3bvrop7
KIdUbLZipUbFRqAXEcngsMBh7E8LGHkHZwq8tYPadaF6l2B9ICKGhyhsSlU18gpN
1K+8xBgnqi8L0CrsHnJNTCnZNLVWTHcPVMBkTcp4G3blC0TE6LbIr89A736oHVyr
M1ggbLifWJf0AeX12ktwZzYTShtCKpYp1puf/Z/x+0ZsaknqxXJdp2Hu/Q0Cu764
ROcMQXqi5hp6fqW/vA==
-----END CERTIFICATE-----
"""


class TransportPolicyTests(unittest.TestCase):
    def test_optional_pair_and_safe_errors(self):
        self.assertIsNone(build_server_ssl_context(None, None))
        for pair in ((None, "private-path"), ("private-path", None), ("private-path", "secret-path"), ("", "")):
            with self.subTest(pair=pair), self.assertRaisesRegex(ValueError, "^TLS_CONFIG_INVALID$"):
                build_server_ssl_context(*pair)

    def test_plaintext_requires_explicit_consent_except_loopback(self):
        for host in ("127.0.0.1", "::1", "localhost"):
            validate_listener_transport(host=host, public_origin=None, ssl_context=None)
        for host in ("0.0.0.0", "::", "192.168.0.8", "example.com"):
            with self.assertRaisesRegex(ValueError, "^INSECURE_HTTP_NOT_ALLOWED$"):
                validate_listener_transport(host, None, None)
            validate_listener_transport(host, "http://example.com", None, True)

    def test_non_loopback_http_requires_both_consent_and_public_origin(self):
        for host in ("0.0.0.0", "::", "192.168.0.8", "example.com"):
            for origin in (None, ""):
                with self.subTest(host=host, origin=origin), self.assertRaisesRegex(
                    ValueError, "^TRANSPORT_CONFIG_INVALID$"
                ):
                    validate_listener_transport(
                        host=host, public_origin=origin, ssl_context=None,
                        allow_insecure_http=True,
                    )
            with self.subTest(host=host), self.assertRaisesRegex(
                ValueError, "^INSECURE_HTTP_NOT_ALLOWED$"
            ):
                validate_listener_transport(host, "http://example.com", None, False)
            validate_listener_transport(host, "http://example.com", None, True)

    def test_scheme_and_tls_minimum(self):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        validate_listener_transport("0.0.0.0", "https://example.com", context)
        for origin, ctx in (("http://example.com", context), ("https://example.com", None)):
            with self.assertRaisesRegex(ValueError, "^TRANSPORT_CONFIG_INVALID$"):
                validate_listener_transport("127.0.0.1", origin, ctx)
        with self.assertRaisesRegex(ValueError, "^TLS_CONFIG_INVALID$"):
            validate_listener_transport("127.0.0.1", None, ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT))


class GatewayTLSTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gateway-testonly-tls-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    async def serve(self, certificate=LOOPBACK_PEM, origin=None):
        cert, key = self.root / "testonly-cert.pem", self.root / "testonly-key.pem"
        cert.write_text(certificate, encoding="ascii")
        key.write_text(TEST_KEY_PEM, encoding="ascii")
        context = build_server_ssl_context(cert, key)
        self.assertGreaterEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
        gateway = GatewayApp(data_dir=self.root / "data", public_origin=origin)
        self.addAsyncCleanup(gateway.stop)
        await gateway.start(ssl_context=context)
        self.assertTrue(gateway.base_url.startswith("https://"))
        self.assertEqual(gateway.base_url, gateway.canonical_origin)
        return gateway

    def trust(self, pem=CA_PEM):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=pem)
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        return context

    async def test_https_login_secure_cookies_and_real_wss_forwarding(self):
        gateway = await self.serve()
        await gateway.create_user(username="alice", password="TESTONLY password seven 7!", must_change_password=False)
        key = await gateway.create_access_key(owner_username="alice", label="test device")
        upstream = web.Application()
        async def hello(request):
            return web.Response(text="TLS forwarded HTTP")
        async def echo(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for message in ws:
                await ws.send_str(message.data)
            return ws
        upstream.router.add_get("/hello", hello)
        upstream.router.add_get("/ws", echo)
        runner = web.AppRunner(upstream, access_log=None)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        upstream_url = f"http://127.0.0.1:{runner.addresses[0][1]}"
        original = client_module._NoRedirectClientSession
        def trusted_session(*args, **kwargs):
            return original(*args, connector=TCPConnector(ssl=self.trust()), **kwargs)
        client = TunnelClient(gateway_url=gateway.base_url, upstream_url=upstream_url, access_key=key)
        self.addAsyncCleanup(client.stop)
        with mock.patch.object(client_module, "_NoRedirectClientSession", trusted_session):
            await client.start()
            await client.wait_until_ready(timeout=3)
        async with ClientSession(connector=TCPConnector(ssl=self.trust()), cookie_jar=CookieJar(unsafe=True)) as browser:
            async with browser.get(gateway.base_url + "/gateway/login") as response:
                csrf = re.search(r'name="csrf_token" value="([^"]+)"', await response.text()).group(1)
                self.assertIn("Secure", response.headers["Set-Cookie"])
            async with browser.post(gateway.base_url + "/gateway/login", data={"username":"alice", "password":"TESTONLY password seven 7!", "csrf_token":csrf}, headers={"Origin":gateway.base_url}, allow_redirects=False) as response:
                self.assertEqual(response.status, 303)
                cookie = next(c for c in response.headers.getall("Set-Cookie") if c.startswith("__Host-cc_haha_session="))
                self.assertIn("Secure", cookie)
                self.assertIn("HttpOnly", cookie)
                self.assertNotIn("Domain=", cookie)
            async with browser.get(gateway.base_url + "/gateway/devices") as response:
                payload = await response.json()
            async with browser.post(gateway.base_url + f"/gateway/devices/{key.split('.')[0]}/select", json={"csrf_token":payload["csrf_token"]}, headers={"Origin":gateway.base_url, "X-CSRF-Token":payload["csrf_token"]}) as response:
                self.assertEqual(response.status, 200, await response.text())
            async with browser.get(gateway.base_url + "/hello") as response:
                self.assertEqual(await response.text(), "TLS forwarded HTTP")
            async with browser.ws_connect(gateway.base_url + "/ws", origin=gateway.base_url) as ws:
                await ws.send_str("test-only WSS roundtrip")
                self.assertEqual((await ws.receive(timeout=3)).data, "test-only WSS roundtrip")

    async def assert_rejected(self, cert, trust, verify_code=None):
        gateway = await self.serve(cert)
        async with ClientSession(connector=TCPConnector(ssl=trust)) as browser:
            for websocket in (False, True):
                with self.subTest(websocket=websocket), self.assertRaises(ClientConnectorCertificateError) as raised:
                    if websocket:
                        await browser.ws_connect(gateway.base_url + "/gateway/v1/tunnels/connect")
                    else:
                        await browser.get(gateway.base_url + "/gateway/healthz")
                if verify_code is not None:
                    self.assertEqual(raised.exception.certificate_error.verify_code, verify_code)

    async def test_wrong_hostname_rejected_https_and_wss(self):
        await self.assert_rejected(WRONG_HOST_PEM, self.trust())

    async def test_untrusted_certificate_rejected_https_and_wss(self):
        # No OS anchors loaded: deterministic empty trust store.
        await self.assert_rejected(LOOPBACK_PEM, ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT))

    async def test_expired_trusted_certificate_rejected_https_and_wss(self):
        await self.assert_rejected(EXPIRED_PEM, self.trust(EXPIRED_PEM), 10)

    async def test_mismatched_public_origin_rejected_before_bind(self):
        gateway = GatewayApp(data_dir=self.root / "data", public_origin="https://example.com")
        self.addAsyncCleanup(gateway.stop)
        with self.assertRaisesRegex(ValueError, "^TRANSPORT_CONFIG_INVALID$"):
            await gateway.start()
        self.assertIsNone(gateway._runner)
        self.assertEqual(gateway.base_url, "")

    async def test_tls_listener_rejects_http_public_origin(self):
        cert, key = self.root / "cert.pem", self.root / "key.pem"
        cert.write_text(LOOPBACK_PEM, encoding="ascii")
        key.write_text(TEST_KEY_PEM, encoding="ascii")
        gateway = GatewayApp(data_dir=self.root / "data", public_origin="http://example.com")
        self.addAsyncCleanup(gateway.stop)
        with self.assertRaisesRegex(ValueError, "^TRANSPORT_CONFIG_INVALID$"):
            await gateway.start(ssl_context=build_server_ssl_context(cert, key))
        self.assertIsNone(gateway._runner)

    async def test_malformed_material_error_does_not_disclose_paths_or_content(self):
        cert, key = self.root / "private-certificate-name.pem", self.root / "private-key-name.pem"
        cert.write_text("TESTONLY private invalid certificate contents", encoding="ascii")
        key.write_text("TESTONLY private invalid key contents", encoding="ascii")
        with self.assertRaisesRegex(ValueError, "^TLS_CONFIG_INVALID$") as raised:
            build_server_ssl_context(cert, key)
        self.assertIsNone(raised.exception.__cause__)
        self.assertTrue(raised.exception.__suppress_context__)

    async def test_existing_http_api_remains_compatible(self):
        gateway = GatewayApp(data_dir=self.root / "data")
        self.addAsyncCleanup(gateway.stop)
        await gateway.start()
        async with ClientSession() as browser:
            async with browser.get(gateway.base_url + "/gateway/healthz") as response:
                self.assertEqual(response.status, 200)

    async def test_direct_lan_api_does_not_apply_cli_consent_policy(self):
        gateway = GatewayApp(data_dir=self.root / "data")
        self.addAsyncCleanup(gateway.stop)
        original_site = web.TCPSite

        def loopback_test_site(runner, *, host, port, ssl_context):
            # Exercise the LAN API argument without exposing a test listener
            # outside loopback or changing firewall/network settings.
            self.assertEqual(host, "0.0.0.0")
            self.assertEqual(gateway.canonical_origin, "")
            return original_site(runner, host="127.0.0.1", port=port, ssl_context=ssl_context)

        with mock.patch("cc_haha_gateway.app.web.TCPSite", side_effect=loopback_test_site) as site:
            await gateway.start(host="0.0.0.0", port=0)
            site.assert_called_once()
        async with ClientSession() as browser:
            async with browser.get(gateway.base_url + "/gateway/healthz") as response:
                self.assertEqual(response.status, 200)


if __name__ == "__main__":
    unittest.main()
