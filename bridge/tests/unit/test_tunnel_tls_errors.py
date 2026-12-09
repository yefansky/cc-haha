"""Real loopback TLS rejection and safe supervisor classification.

The embedded key/certificates are public TEST-ONLY fixtures, valid 2020–2045.
They were generated offline with cryptography; tests need only ssl and aiohttp.
Never install this CA in an OS trust store or use this key in a deployment.
"""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
import ssl
import sys
import tempfile
import unittest
from unittest import mock

from aiohttp import ClientConnectorCertificateError, ClientConnectorSSLError, TCPConnector, web

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from cc_haha_tunnel import client as client_module
from cc_haha_tunnel.__main__ import _json_line_sink
from cc_haha_tunnel.client import TunnelClient
from cc_haha_tunnel.supervisor import TunnelSupervisor, _classify_failure

CA_PEM = """-----BEGIN CERTIFICATE-----
MIIC+jCCAeKgAwIBAgIUND9I2+ZAV+Lc6M2qsEs9naw91kUwDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYY2MtaGFoYSBpc29sYXRlZCB0ZXN0IENBMB4XDTIwMDEw
MTAwMDAwMFoXDTQ1MDEwMTAwMDAwMFowIzEhMB8GA1UEAwwYY2MtaGFoYSBpc29s
YXRlZCB0ZXN0IENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxn0c
hSsgFxgEotrlAirXPwOYCnkEMyBzZ+7Rx0KhRQQAM5emLUG4Xc+fteU3BX++s8dq
c5G44BaxiLAoeMro0AYuU/9AjCU+u/Ph6zgE6gDLN7LYebzYaGJThskTkEqftb5a
gF1WLhcP8P0W6bPMd7HoQTx8gfprv/IUY+nySVRrs4RT5C0AJZiomhZ2eQwz/FRU
7qWDJl90DgaOOo1l1vxRqw8WIISxyh1kALwezXwa1WcM5h3durr0JARVRz2R8Q1n
BA+OI1jkjSU8zMlQPIAtel6+Hv0Ibf5xa2DXfkyrKR3ygcb0rnA/eAQpw7QN7RFt
tBEq4vsulneSizLKDQIDAQABoyYwJDASBgNVHRMBAf8ECDAGAQH/AgEAMA4GA1Ud
DwEB/wQEAwIBhjANBgkqhkiG9w0BAQsFAAOCAQEAa1QFJl6+YsL8lnrGoVli6/4e
99KIJCMukVpz5/uB7OxKRcejEAqR7J58lkk3DtY/Zx7ExQ9bOR8CRJvR+fOtRtBL
jN6BzMV+6xIj4zqrXEhomYpv0ReHTOn7HsqTCyGNkl+s/lfMr3DLF6yi2LpovX8R
4Vq8AQ3YfCla436omu0V3JgXRctI7QYM2j+HyjAMgCw/khTdq/AglNYL60SbNR4e
TOs/dFomNcJ7hKFVg4yZUgC0OpBRsQFCiTyeHfV+hwUJYbj0Fit/xqDVZriSvr7l
JpqjGDNbvSY1h88izj9PHGPeMkKGFKXYtk5cZqJRsfwsXC3prI3JlsNqNTmNWQ==
-----END CERTIFICATE-----
"""

WRONG_HOST_PEM = """-----BEGIN CERTIFICATE-----
MIIC/DCCAeSgAwIBAgIUTiTgwphVhDlYUmdRtOQz/oup040wDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYY2MtaGFoYSBpc29sYXRlZCB0ZXN0IENBMB4XDTIwMDEw
MTAwMDAwMFoXDTQ1MDEwMTAwMDAwMFowHDEaMBgGA1UEAwwRaXNvbGF0ZWQgbG9v
cGJhY2swggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCZSQHMGDG9b6Sg
kSuM/PiCykbTnB9RDPlpXqIvFRA1yPhQa9/fg0+FiZUgALlD+Gwyr+BLgsFucfvj
SBF/TbFl+jpOkcw3+cyO2aiH48qRJNL0AGUPJdkXcnNjKu1j3D3YruF0gncWPa0Q
D6dyt9rEGigJ/9B+9yztozXOtJcNuFt8hXgHbX5KgZf6Ia1XhdplSsRWVQgIJpdM
B3B5WybZ5o0m2BktoJ0W9KYg7mljvJRTWxdcmlbG5aOMk0g/xFreGksOlidNRChM
kVeMomgzfq42H6z48oaDGyP2bDpVqhlzRhrdF88Aygpi1k0dyOUuOiyNEyl5NBDz
cxFwsLpLAgMBAAGjLzAtMAwGA1UdEwEB/wQCMAAwHQYDVR0RBBYwFIISd3Jvbmct
aG9zdC5pbnZhbGlkMA0GCSqGSIb3DQEBCwUAA4IBAQAic40onVUhB2ilPnWmsP77
hBe+5kbXFX0zgxKHEotgYlHWOJIlGYumJUxYvneb4yBpEhcTz+zYXB7uJYoOBCKz
J2qkPoyMskYPgarmNRQQxuLITuF+7XNke2wWTDbMQH14wfCFbvPkM1uO2JmpKgTa
IvIuLIZVh1jlqz/yA3ai6Fxtc441mG9pYWjBtiFTQdzJhxAX5GGybcc0TNqfDC1x
UwMRhiPBKn6NdG4VBxaiOAK/U+1mzxYRuYYZeyBCv0HL36iXRhP3FQwY5qT4BfVq
ETCguZKIbUKz4Ngc0tvm8bdZ5Z8CiDEHim40DVKXHVTkjlf7sgs4VKsCBvpuVtgC
-----END CERTIFICATE-----
"""

LOOPBACK_PEM = """-----BEGIN CERTIFICATE-----
MIIC7jCCAdagAwIBAgIUOo8zmTixpBjIMQdURnUB0nlTWfAwDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYY2MtaGFoYSBpc29sYXRlZCB0ZXN0IENBMB4XDTIwMDEw
MTAwMDAwMFoXDTQ1MDEwMTAwMDAwMFowHDEaMBgGA1UEAwwRaXNvbGF0ZWQgbG9v
cGJhY2swggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCZSQHMGDG9b6Sg
kSuM/PiCykbTnB9RDPlpXqIvFRA1yPhQa9/fg0+FiZUgALlD+Gwyr+BLgsFucfvj
SBF/TbFl+jpOkcw3+cyO2aiH48qRJNL0AGUPJdkXcnNjKu1j3D3YruF0gncWPa0Q
D6dyt9rEGigJ/9B+9yztozXOtJcNuFt8hXgHbX5KgZf6Ia1XhdplSsRWVQgIJpdM
B3B5WybZ5o0m2BktoJ0W9KYg7mljvJRTWxdcmlbG5aOMk0g/xFreGksOlidNRChM
kVeMomgzfq42H6z48oaDGyP2bDpVqhlzRhrdF88Aygpi1k0dyOUuOiyNEyl5NBDz
cxFwsLpLAgMBAAGjITAfMAwGA1UdEwEB/wQCMAAwDwYDVR0RBAgwBocEfwAAATAN
BgkqhkiG9w0BAQsFAAOCAQEASc2Ihcl4tzeiGo0sMB3Phz76kg2W6G22Le9r5Xk6
0lgmlg/0HgbSBrzn0+IuS6EiV+IJYNGP9A0AEwNLTym4d6yXcBSAna8W4UKI+RQz
794LkkMRgGDGoTa1h0rYBYH38y4A6FNvXpshZSdygZ8v7EpQC2sSgSbrQ7Okpilk
LiJwE0IGqpOp+V41pzJJSLMbO/sM2+BFCE9vlOiz0CFLH6yf/XXKI9ljCbNmPRpA
JDOaSpcOCahnqnwEHHEjIUN2cZCmvmjodp7YUjoaXa2yNf4DFDeA7RDmb3gVz7tn
wFFFDhxkX2Xw2efIhwvPGb9rneK5Rps3hGSH23W0Wua70A==
-----END CERTIFICATE-----
"""

TEST_KEY_PEM = """-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCZSQHMGDG9b6Sg
kSuM/PiCykbTnB9RDPlpXqIvFRA1yPhQa9/fg0+FiZUgALlD+Gwyr+BLgsFucfvj
SBF/TbFl+jpOkcw3+cyO2aiH48qRJNL0AGUPJdkXcnNjKu1j3D3YruF0gncWPa0Q
D6dyt9rEGigJ/9B+9yztozXOtJcNuFt8hXgHbX5KgZf6Ia1XhdplSsRWVQgIJpdM
B3B5WybZ5o0m2BktoJ0W9KYg7mljvJRTWxdcmlbG5aOMk0g/xFreGksOlidNRChM
kVeMomgzfq42H6z48oaDGyP2bDpVqhlzRhrdF88Aygpi1k0dyOUuOiyNEyl5NBDz
cxFwsLpLAgMBAAECggEAAky/nW6vt+q5usM4KKrBa4jvgajwRcptGRoCGe29B5Q4
uKWBP1H43i/fiRJw0Zhq2ynUQNaqxfS3g9Jm0iMyxpCifIpLIApRecNslIB5X2eP
FutTQ4Cj7LFpZ3MaYCPKvKUHD0NHZnVqGesWpwMjfkrxgWY7/8AcaS1y+pw9W0eY
lxR58A3vbnNgtMWssd3tQZbbZGrY4lpkWmeLvHRZG2FsZZkDIUkXshKV1SJS9GAE
b8i9quKXJhrmre+jEnMp4fiEqiA7kcgxGA0IPIv6wIP6cBuqQ8vrElS5VbFX3pDy
owBnA44pDuCykJAB1zsOaTkMR4DVmv9pliYkXH9+2QKBgQDS6NQ/qaP+tttRtwhe
L6nkEBJ0ShCHcSwJLPq9I9wBXGYJfRdRcWBNlclYWsdlapuoW97dZy2ElbIFHHRX
vWnpPAOQURlBRvsYGm+esUmyh6CkQepgpoiejWo2DXPzYTlXDws0DdbsA5Ka9Xpj
kzPGgLHpzEqHs6l7MF3r7+M1cwKBgQC6Dl+13QDBPperFMl2J5E1a8xBmWOm2l4L
GcSAptXUBtwOwj/9kMWlP4QNHsp+mxNur+KZ8/gox/3EbyRGTVMNjM8Y0g28CA3o
ksbilGMlsnJHbssixs1PCc5ZfJoV1FWZzdJ+6RlMP7a4ReHcScRLMq9XmNGZrA0L
LhYZM3xxyQKBgQDPkauKODeZMHdq1Zsbrwch2BuBbX8U/XGcWjMvQIJ+qGQXxI/V
bKKd2OO+3CDPk/s716bf+XKXwQfh9d4el+ELVTAgsWAMmYH3d9UQtmTUmpyj6+dy
VZOxj3XPWrAaAD6BiuG4ykISJ3X6octhAnd7Th9K/O8A3PXYsoJM+NuBNwKBgE18
ewPkvNG+XbAUgirBI8qZ0IFpfoUY4J3C54Gk+dzJ1pAW+kuCJa5Cm55TOoYr05X/
jmILp0hksh1DJFpbDcHQ6NcvdCThPdmkd0wZ/IjQnqN9UwByx0KplNTT/eAlhFj/
zTCpp62Hw3NPN1dlKWkf/MKAlJppey0yzmVEeglxAoGAYGU5zJQ/ljYTef7ube7h
ozkOyrFCxCpt7xxI/WPNAs+vxvgX+THTeXUcg6EnQGOVuQ2R47qDEtTai3T1WB8c
qp4tbZWPvwgOJCeBeqMkAGDQ0hdCI10QOCUa1arahH7U9kopX/XWlcDftaUBERQs
ZE6o2qmUjChFipwSPOkZc0Y=
-----END PRIVATE KEY-----
"""


class TLSClassificationTests(unittest.TestCase):
    def test_standard_certificate_and_ssl_errors_are_terminal_tls_errors(self):
        for error in (
            ssl.SSLCertVerificationError(1, "private certificate details"),
            ssl.SSLError(1, "private TLS details"),
            ClientConnectorCertificateError(None, ssl.CertificateError("private host")),
            ClientConnectorSSLError(None, ssl.SSLError(1, "private TLS details")),
        ):
            with self.subTest(error_type=type(error).__name__):
                self.assertEqual(_classify_failure(error), ("TLS_ERROR", True))

    def test_plain_network_errors_and_misleading_messages_are_not_tls(self):
        for error in (ConnectionRefusedError("TLS_ERROR"), TimeoutError("certificate verify failed"), OSError("ssl private text")):
            with self.subTest(error_type=type(error).__name__):
                self.assertEqual(_classify_failure(error), ("DEVICE_OFFLINE", False))
        self.assertEqual(_classify_failure(ValueError("certificate verify failed")), ("PROTOCOL_ERROR", True))


class RealLoopbackTLSTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="cc-haha-tls-test-")
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.hits = 0
        self.clients = []
        self.runners = []

    async def asyncTearDown(self):
        for client in self.clients:
            await client.stop()
        for runner in self.runners:
            await runner.cleanup()

    async def serve(self, certificate):
        certfile, keyfile = self.path / "leaf.pem", self.path / "test-key.pem"
        certfile.write_text(certificate, encoding="ascii")
        keyfile.write_text(TEST_KEY_PEM, encoding="ascii")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certfile, keyfile)

        async def reject_key(request):
            self.hits += 1
            return web.Response(status=401)

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", reject_key)
        runner = web.AppRunner(app)
        await runner.setup()
        self.runners.append(runner)
        site = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=context)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        return f"https://127.0.0.1:{port}"

    def trust_fixture_ca(self):
        # Test-only connector injection changes trust anchors, NOT verification.
        # Real TunnelClient.start and the OpenSSL handshake still execute.
        context = ssl.create_default_context(cadata=CA_PEM)
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        original = client_module._NoRedirectClientSession

        def session(*args, **kwargs):
            return original(*args, connector=TCPConnector(ssl=context), **kwargs)

        return mock.patch.object(client_module, "_NoRedirectClientSession", session)

    async def supervise(self, url, expected_code):
        output = io.StringIO()
        sink = _json_line_sink(output)
        settled = asyncio.Event()
        events = []

        def receive(event):
            sink(event)
            events.append(dict(event))
            if event["state"] in {"backoff", "terminal_error", "online"}:
                settled.set()

        def factory(**kwargs):
            client = TunnelClient(**kwargs)
            self.clients.append(client)
            return client

        supervisor = TunnelSupervisor(
            gateway_url=url, upstream_url="http://127.0.0.1:1",
            access_key="test-only-secret-key", forwarder_token="test-only-forwarder",
            client_factory=factory, event_sink=receive,
            random=lambda low, high: high,
        )
        try:
            await supervisor.start()
            await asyncio.wait_for(settled.wait(), 3)
            self.assertEqual(events[-1]["state"], "terminal_error")
            self.assertEqual(events[-1]["error_code"], expected_code)
            await asyncio.wait_for(supervisor.wait_closed(), 3)
            self.assertEqual(len(self.clients), 1, "TLS must not retry indefinitely")
            self.assertIsNone(self.clients[0]._session)
            self.assertIsNone(self.clients[0]._socket)
            self.assertIsNone(supervisor._client)
            encoded = output.getvalue()
            for secret in ("test-only-secret-key", "test-only-forwarder", url, "wrong-host.invalid", "PRIVATE KEY", "certificate verify failed"):
                self.assertNotIn(secret, encoded)
            for line in encoded.splitlines():
                self.assertLessEqual(set(json.loads(line)), {"event", "state", "attempt", "retry_delay", "error_code"})
        finally:
            await supervisor.stop()

    async def test_untrusted_ca_is_rejected_before_http_and_emits_tls_error(self):
        url = await self.serve(LOOPBACK_PEM)
        await self.supervise(url, "TLS_ERROR")
        self.assertEqual(self.hits, 0, "Authorization must not cross rejected TLS")

    async def test_trusted_ca_wrong_hostname_is_rejected_before_http(self):
        url = await self.serve(WRONG_HOST_PEM)
        with self.trust_fixture_ca():
            await self.supervise(url, "TLS_ERROR")
        self.assertEqual(self.hits, 0)

    async def test_trusted_matching_certificate_reaches_http_auth_not_tls_error(self):
        url = await self.serve(LOOPBACK_PEM)
        with self.trust_fixture_ca():
            await self.supervise(url, "KEY_INVALID")
        self.assertEqual(self.hits, 1)

    async def test_real_client_preserves_certificate_verification_exception(self):
        url = await self.serve(LOOPBACK_PEM)
        client = TunnelClient(
            gateway_url=url, upstream_url="http://127.0.0.1:1",
            access_key="test-only-key", forwarder_token="test-only-token",
        )
        self.clients.append(client)
        with self.assertRaises(ClientConnectorCertificateError) as raised:
            await client.start()
        self.assertIsInstance(raised.exception.certificate_error, ssl.SSLCertVerificationError)
        self.assertIsNone(client._session)
        self.assertIsNone(client._socket)
        self.assertEqual(self.hits, 0)


if __name__ == "__main__":
    unittest.main()
