"""Stage 3 acceptance contract: canonical origin and silent-peer expiry.

Expected constructor: GatewayApp(data_dir=..., public_origin=None, limits=None).
Requests still use a real loopback socket; Host models the browser-facing URL.
No production patches or mocked heartbeat are used by these tests.
"""

from __future__ import annotations

import asyncio
import re
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.protocol import ProtocolLimits


_ORIGIN = "http://gateway.example.test:8080"
_HOST = "gateway.example.test:8080"
_PASSWORD = "Stage3 origin password 7! river slate"
_CSRF = re.compile(r'name="csrf_token" value="([^"]+)"')


class GatewayLivenessOriginTests(unittest.IsolatedAsyncioTestCase):
    async def _start(self, **options):
        temp = tempfile.TemporaryDirectory(prefix="gateway-origin-liveness-")
        self.addCleanup(temp.cleanup)
        gateway = GatewayApp(data_dir=Path(temp.name) / "data", **options)
        self.addAsyncCleanup(gateway.stop)
        await gateway.create_user(
            username="alice", password=_PASSWORD, must_change_password=False
        )
        await gateway.start(host="127.0.0.1", port=0)
        # Use the actual bind address independently of canonical URL semantics.
        port = gateway._runner.addresses[0][1]
        return gateway, f"http://127.0.0.1:{port}"

    async def _browser(self):
        browser = ClientSession(
            cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5)
        )
        self.addAsyncCleanup(browser.close)
        return browser

    async def _login_csrf(self, browser, transport_url):
        async with browser.get(
            f"{transport_url}/gateway/login", headers={"Host": _HOST}
        ) as response:
            self.assertEqual(200, response.status)
            match = _CSRF.search(await response.text())
            self.assertIsNotNone(match)
            return match.group(1)

    async def _post_login(self, browser, transport_url, csrf, *, host, origin):
        return await browser.post(
            f"{transport_url}/gateway/login",
            headers={"Host": host, "Origin": origin},
            data={"username": "alice", "password": _PASSWORD, "csrf_token": csrf},
            allow_redirects=False,
        )

    async def test_public_origin_distinct_from_bind_allows_real_login(self):
        _, url = await self._start(public_origin=_ORIGIN)
        self.assertNotEqual(_ORIGIN, url)
        browser = await self._browser()
        csrf = await self._login_csrf(browser, url)
        async with await self._post_login(
            browser, url, csrf, host=_HOST, origin=_ORIGIN
        ) as response:
            self.assertEqual(303, response.status)
            self.assertTrue(any(
                cookie.startswith("cc_haha_session_http=")
                for cookie in response.headers.getall("Set-Cookie", [])
            ))
        async with browser.get(
            f"{url}/gateway/devices", headers={"Host": _HOST}
        ) as response:
            self.assertEqual(200, response.status)
            self.assertIn("devices", await response.json())

    async def test_wrong_host_rejected_even_with_valid_origin_and_csrf(self):
        _, url = await self._start(public_origin=_ORIGIN)
        browser = await self._browser()
        csrf = await self._login_csrf(browser, url)
        async with await self._post_login(
            browser, url, csrf, host="attacker.invalid", origin=_ORIGIN
        ) as response:
            self.assertEqual(403, response.status)
            self.assertEqual("REQUEST_REJECTED", (await response.json())["error"])
            self.assertFalse(any(
                cookie.startswith("cc_haha_session_http=")
                for cookie in response.headers.getall("Set-Cookie", [])
            ))

    async def test_wrong_origin_rejected_even_with_valid_host_and_csrf(self):
        _, url = await self._start(public_origin=_ORIGIN)
        browser = await self._browser()
        csrf = await self._login_csrf(browser, url)
        async with await self._post_login(
            browser, url, csrf, host=_HOST, origin="http://attacker.invalid"
        ) as response:
            self.assertEqual(403, response.status)
            self.assertEqual("REQUEST_REJECTED", (await response.json())["error"])
            self.assertFalse(any(
                cookie.startswith("cc_haha_session_http=")
                for cookie in response.headers.getall("Set-Cookie", [])
            ))

    async def _handshake(self, browser, url, key):
        socket = await browser.ws_connect(
            f"{url}/gateway/v1/tunnels/connect",
            headers={"Authorization": f"Bearer {key}"},
            autoping=False, compress=0,
        )
        self.addAsyncCleanup(socket.close)
        await socket.send_json({
            "type": "hello", "protocol_version": 1,
            "client_version": "stage3-liveness-test",
            "capabilities": ["http", "websocket", "credit-window-v1"],
        })
        ready = await socket.receive_json(timeout=2)
        self.assertEqual("ready", ready["type"])
        return socket, ready

    async def test_silent_peer_expires_and_same_key_can_reconnect(self):
        limits = ProtocolLimits(liveness_timeout=0.6)
        gateway, url = await self._start(limits=limits)
        key = await gateway.create_access_key(owner_username="alice", label="silent")
        key_id = key.split(".", 1)[0]
        browser = await self._browser()
        socket, first = await self._handshake(browser, url, key)
        self.assertEqual(0.6, first["limits"]["liveness_timeout"])
        self.assertTrue(await gateway.tunnels.is_online(key_id))
        started = asyncio.get_running_loop().time()
        # Reading with autoping=False observes ping but deliberately sends no pong.
        async with asyncio.timeout(limits.liveness_timeout + 0.5):
            ping = await socket.receive()
            self.assertEqual(WSMsgType.PING, ping.type)
            while await gateway.tunnels.is_online(key_id):
                await asyncio.sleep(0.01)
        self.assertLess(
            asyncio.get_running_loop().time() - started,
            limits.liveness_timeout + 0.5,
        )
        # Do not close the old client first: the server must reap it itself.
        successor, second = await self._handshake(browser, url, key)
        self.assertNotEqual(first["connection_id"], second["connection_id"])
        self.assertTrue(await gateway.tunnels.is_online(key_id))
        await socket.close()
        self.assertTrue(await gateway.tunnels.is_online(key_id))
        await successor.close()


if __name__ == "__main__":
    unittest.main()
