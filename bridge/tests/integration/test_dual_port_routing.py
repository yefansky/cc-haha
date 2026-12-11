"""Actual aiohttp dual listeners with temporary accounts and ephemeral ports."""

from contextlib import AsyncExitStack
from pathlib import Path
import re
import tempfile
import unittest
from urllib.parse import urlsplit

from aiohttp import WSServerHandshakeError

from cc_haha_gateway.app import GatewayApp
from tests.integration import test_stage3_revocation as support


class DualPortRoutingTests(unittest.IsolatedAsyncioTestCase):
    _browser = staticmethod(support.Stage3RevocationTests._browser)
    _login = support.Stage3RevocationTests._login
    _csrf = support.Stage3RevocationTests._csrf

    async def test_device_listener_rejects_web_routes_and_web_rejects_tunnel_even_with_valid_credentials(self):
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="gateway-dual-routing-"))
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            stack.push_async_callback(gateway.stop)
            await gateway.create_user(username="dual-user", password=support._PASSWORD,
                                      must_change_password=False)
            secret = await gateway.create_access_key(owner_username="dual-user", label="temporary")
            await gateway.start(host="127.0.0.1", port=0, device_host="127.0.0.1", device_port=0)
            self.assertNotEqual(gateway.base_url, gateway.device_base_url)
            browser = await stack.enter_async_context(self._browser())
            device = gateway.device_base_url
            async with browser.get(gateway.base_url + "/gateway/login") as response:
                self.assertEqual(200, response.status)
                login_html = await response.text()
                csrf = support._LOGIN_CSRF_RE.search(login_html).group(1)
            for method, path in (("GET", "/gateway/login"), ("POST", "/gateway/login"),
                                 ("GET", "/gateway/admin/users"), ("GET", "/gateway/account"),
                                 ("GET", "/"), ("GET", "/api/sessions")):
                with self.subTest(method=method, path=path):
                    async with browser.request(method, device + path, allow_redirects=False,
                            headers={"Host": urlsplit(gateway.base_url).netloc,
                                     "Origin": gateway.base_url, "Accept": "text/html"},
                            data={"username": "dual-user", "password": support._PASSWORD,
                                  "csrf_token": csrf} if method == "POST" else None) as response:
                        self.assertIn(response.status, {403, 404, 405})
                        self.assertNotIn("Set-Cookie", response.headers)
                        self.assertNotIn("name=\"password\"", await response.text())
            await self._login(browser, gateway, "dual-user")
            for path in ("/gateway/account", "/gateway/client-config"):
                async with browser.get(device + path) as response:
                    self.assertIn(response.status, {403, 404, 405})
            async with browser.get(gateway.base_url + "/gateway/client-config") as response:
                self.assertEqual(200, response.status)
                metadata = await response.json()
                self.assertEqual(device, metadata["gateway_url"])
                self.assertEqual(re.sub(r"^http", "ws", device) + "/gateway/v1/tunnels/connect",
                                 metadata["tunnel_url"])
                self.assertNotIn(secret, str(metadata))
            csrf = self._csrf(browser, gateway)
            async with browser.post(gateway.base_url + "/gateway/bindings/create",
                    json={"label": "dual-port binding", "csrf_token": csrf},
                    headers={"Origin": gateway.base_url, "X-CSRF-Token": csrf}) as response:
                self.assertEqual(201, response.status)
                binding_code = (await response.json())["binding_code"]
            async with browser.post(device + "/gateway/bindings/redeem",
                    json={"binding_code": binding_code}) as response:
                self.assertEqual(200, response.status)
                provisioned = await response.json()
                self.assertEqual(device, provisioned["gateway_url"])
            async with browser.post(device + "/gateway/keys/self/revoke",
                    headers={"Authorization": "Bearer " + provisioned["access_key"]}) as response:
                self.assertEqual(204, response.status)
            for authority in (urlsplit(gateway.base_url).netloc, urlsplit(device).netloc):
                with self.subTest(host=authority), self.assertRaises(WSServerHandshakeError) as denied:
                    await browser.ws_connect(gateway.base_url + "/gateway/v1/tunnels/connect",
                        headers={"Authorization": "Bearer " + secret, "Host": authority})
                self.assertIn(denied.exception.status, {403, 404, 405})
            self.assertFalse(await gateway.tunnels.is_online(secret.split(".", 1)[0]))
            async with browser.get(device + "/gateway/healthz") as response:
                self.assertEqual(200, response.status)


if __name__ == "__main__":
    unittest.main()
