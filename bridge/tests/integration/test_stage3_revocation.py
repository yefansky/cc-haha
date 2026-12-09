"""Stage 3 identity-lifecycle and online-key revocation regressions."""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
import json
import re
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from typing import Any

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType, web
from yarl import URL

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.tunnel import TunnelRegistry
from cc_haha_tunnel.client import TunnelClient

try:
    from tests.fixtures.fake_h5 import FakeH5Server
except ModuleNotFoundError as error:
    if error.name not in {"tests", "tests.fixtures", "tests.fixtures.fake_h5"}:
        raise
    from fixtures.fake_h5 import FakeH5Server


_TIMEOUT = ClientTimeout(total=10.0)
_LOGIN_CSRF_RE = re.compile(
    r'name=["\']csrf_token["\'][^>]*value=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
_CSRF_COOKIE = "cc_haha_csrf_http"
_PASSWORD = "Stage3 lifecycle user 8! river slate"


class Stage3RevocationTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _browser() -> ClientSession:
        return ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=_TIMEOUT)

    async def _login(
        self, browser: ClientSession, gateway: GatewayApp, username: str
    ) -> None:
        async with browser.get(f"{gateway.base_url}/gateway/login") as response:
            body = await response.text()
            self.assertEqual(200, response.status, body)
        match = _LOGIN_CSRF_RE.search(body)
        self.assertIsNotNone(match)
        async with browser.post(
            f"{gateway.base_url}/gateway/login",
            data={
                "username": username,
                "password": _PASSWORD,
                "csrf_token": match.group(1),
            },
            headers={"Origin": gateway.base_url},
            allow_redirects=False,
        ) as response:
            body = await response.text()
            self.assertEqual(303, response.status, body)

    def _csrf(self, browser: ClientSession, gateway: GatewayApp) -> str:
        cookie = browser.cookie_jar.filter_cookies(URL(gateway.base_url)).get(
            _CSRF_COOKIE
        )
        self.assertIsNotNone(cookie)
        return cookie.value

    async def _select(
        self, browser: ClientSession, gateway: GatewayApp, key_id: str
    ) -> None:
        async with browser.get(
            f"{gateway.base_url}/gateway/devices",
            headers={"Accept": "application/json"},
        ) as response:
            payload = await response.json()
            self.assertEqual(200, response.status, payload)
            csrf = payload["csrf_token"]
        async with browser.post(
            f"{gateway.base_url}/gateway/devices/{key_id}/select",
            json={"csrf_token": csrf},
            headers={"Origin": gateway.base_url, "X-CSRF-Token": csrf},
        ) as response:
            payload = await response.json()
            self.assertEqual(200, response.status, payload)
            self.assertEqual(key_id, payload["selected_key_id"])

    async def _revoke(
        self, browser: ClientSession, gateway: GatewayApp, key_id: str
    ) -> None:
        csrf = self._csrf(browser, gateway)
        async with browser.post(
            f"{gateway.base_url}/gateway/keys/{key_id}/revoke",
            json={"csrf_token": csrf},
            headers={"Origin": gateway.base_url, "X-CSRF-Token": csrf},
        ) as response:
            body = await response.text()
            self.assertEqual(204, response.status, body)

    async def test_idle_websocket_does_not_refresh_session_idle_expiry(self) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="stage3-idle-"))
            fake_h5 = await stack.enter_async_context(FakeH5Server())
            gateway = GatewayApp(data_dir=Path(temp) / "gateway")
            stack.push_async_callback(gateway.stop)
            now = [10_000.0]
            gateway.store._clock = lambda: now[0]
            gateway.store._session_idle = 1.0
            await gateway.create_user(
                username="idle-user",
                password=_PASSWORD,
                must_change_password=False,
            )
            access_key = await gateway.create_access_key(
                owner_username="idle-user", label="idle"
            )
            key_id = access_key.split(".", 1)[0]
            await gateway.start(host="127.0.0.1", port=0)

            tunnel = TunnelClient(
                gateway_url=gateway.base_url,
                access_key=access_key,
                upstream_url=fake_h5.base_url,
            )
            await tunnel.start()
            stack.push_async_callback(tunnel.stop)
            await tunnel.wait_until_ready(timeout=5.0)

            browser = await stack.enter_async_context(self._browser())
            await self._login(browser, gateway, "idle-user")
            await self._select(browser, gateway, key_id)
            ws_url = re.sub(r"^http", "ws", gateway.base_url)
            socket = await browser.ws_connect(
                f"{ws_url}/ws/echo", origin=gateway.base_url, compress=0
            )
            stack.push_async_callback(socket.close)
            await socket.send_str("alive")
            self.assertEqual("alive", (await socket.receive(timeout=2.0)).data)

            now[0] = 10_000.6
            await asyncio.sleep(0.65)
            now[0] = 10_001.1
            closed = await socket.receive(timeout=1.5)
            self.assertIn(
                closed.type,
                {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING},
            )

    async def test_revoking_key_closes_only_its_live_data_plane(self) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="stage3-revoke-"))
            fake_h5 = FakeH5Server()
            hang_started = asyncio.Event()
            never_finish = asyncio.Event()

            async def hang(_request: web.Request) -> web.Response:
                hang_started.set()
                await never_finish.wait()
                return web.json_response({"unexpected": True})

            fake_h5.app.router.add_get("/api/hang", hang)
            await fake_h5.start()
            stack.push_async_callback(fake_h5.stop)
            stack.callback(never_finish.set)

            gateway = GatewayApp(data_dir=Path(temp) / "gateway")
            stack.push_async_callback(gateway.stop)
            for username in ("alice", "bob"):
                await gateway.create_user(
                    username=username,
                    password=_PASSWORD,
                    must_change_password=False,
                )
            alice_key = await gateway.create_access_key(
                owner_username="alice", label="alice-device"
            )
            bob_key = await gateway.create_access_key(
                owner_username="bob", label="bob-device"
            )
            alice_other_key = await gateway.create_access_key(
                owner_username="alice", label="alice-other-device"
            )
            alice_key_id = alice_key.split(".", 1)[0]
            bob_key_id = bob_key.split(".", 1)[0]
            alice_other_id = alice_other_key.split(".", 1)[0]
            await gateway.start(host="127.0.0.1", port=0)

            alice_tunnel = TunnelClient(
                gateway_url=gateway.base_url,
                access_key=alice_key,
                upstream_url=fake_h5.base_url,
            )
            bob_tunnel = TunnelClient(
                gateway_url=gateway.base_url,
                access_key=bob_key,
                upstream_url=fake_h5.base_url,
            )
            await alice_tunnel.start()
            await bob_tunnel.start()
            stack.push_async_callback(alice_tunnel.stop)
            stack.push_async_callback(bob_tunnel.stop)
            await alice_tunnel.wait_until_ready(timeout=5.0)
            await bob_tunnel.wait_until_ready(timeout=5.0)
            other_tunnel = TunnelClient(
                gateway_url=gateway.base_url, access_key=alice_other_key,
                upstream_url=fake_h5.base_url,
            )
            stack.push_async_callback(other_tunnel.stop)
            await other_tunnel.start()
            await other_tunnel.wait_until_ready(timeout=5.0)

            alice = await stack.enter_async_context(self._browser())
            bob = await stack.enter_async_context(self._browser())
            await self._login(alice, gateway, "alice")
            await self._login(bob, gateway, "bob")
            await self._select(alice, gateway, alice_key_id)
            await self._select(bob, gateway, bob_key_id)
            alice_other = await stack.enter_async_context(self._browser())
            await self._login(alice_other, gateway, "alice")
            await self._select(alice_other, gateway, alice_other_id)

            ws_url = re.sub(r"^http", "ws", gateway.base_url)
            alice_socket = await alice.ws_connect(
                f"{ws_url}/ws/echo", origin=gateway.base_url, compress=0
            )
            stack.push_async_callback(alice_socket.close)
            await alice_socket.send_str("before")
            self.assertEqual("before", (await alice_socket.receive(timeout=2.0)).data)
            unaffected_sockets = []
            for client in (alice_other, bob):
                socket = await client.ws_connect(
                    f"{ws_url}/ws/echo", origin=gateway.base_url, compress=0
                )
                stack.push_async_callback(socket.close)
                await socket.send_str("before-delete")
                self.assertEqual("before-delete", (await socket.receive(timeout=2.0)).data)
                unaffected_sockets.append(socket)

            async def pending_http() -> tuple[int, dict[str, Any]]:
                async with alice.get(f"{gateway.base_url}/api/hang") as response:
                    return response.status, await response.json()

            pending = asyncio.create_task(pending_http())
            stack.callback(pending.cancel)
            await asyncio.wait_for(hang_started.wait(), timeout=2.0)

            await asyncio.wait_for(
                self._revoke(alice, gateway, alice_key_id), timeout=2.0
            )
            await asyncio.wait_for(alice_tunnel.wait_closed(), timeout=2.0)
            self.assertFalse(await gateway.tunnels.is_online(alice_key_id))
            self.assertTrue(await gateway.tunnels.is_online(bob_key_id))
            self.assertTrue(await gateway.tunnels.is_online(alice_other_id))
            self.assertIsNone(gateway.store.verify_access_key(alice_key))

            closed = await alice_socket.receive(timeout=2.0)
            self.assertIn(
                closed.type,
                {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING},
            )
            status, payload = await asyncio.wait_for(pending, timeout=2.0)
            self.assertEqual(503, status, payload)
            self.assertEqual({"error": "KEY_REVOKED"}, payload)

            # A fresh real client must fail authentication with the deleted key;
            # checking the store alone would miss an authentication-path regression.
            reconnect = TunnelClient(
                gateway_url=gateway.base_url, access_key=alice_key,
                upstream_url=fake_h5.base_url,
            )
            stack.push_async_callback(reconnect.stop)
            with self.assertRaises(Exception) as denied:
                await reconnect.start()
                await reconnect.wait_until_ready(timeout=2.0)
            self.assertEqual("KEY_INVALID", getattr(denied.exception, "code", None))
            self.assertFalse(await gateway.tunnels.is_online(alice_key_id))
            for key_id, socket in zip((alice_other_id, bob_key_id), unaffected_sockets, strict=True):
                self.assertTrue(await gateway.tunnels.is_online(key_id))
                await socket.send_str("still-connected-after-delete")
                self.assertEqual("still-connected-after-delete", (await socket.receive(timeout=2.0)).data)

            async with bob.get(f"{gateway.base_url}/") as response:
                body = await response.text()
                self.assertEqual(200, response.status, body)
                self.assertIn("cc-haha-stage1-fake-h5", body)
            never_finish.set()

    async def test_revoke_between_authentication_and_attach_never_registers(self) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="stage3-race-"))
            gateway = GatewayApp(data_dir=Path(temp) / "gateway")
            stack.push_async_callback(gateway.stop)
            user = await gateway.create_user(
                username="race-user",
                password=_PASSWORD,
                must_change_password=False,
            )
            access_key = await gateway.create_access_key(
                owner_username="race-user", label="race"
            )
            key_id = access_key.split(".", 1)[0]
            await gateway.start(host="127.0.0.1", port=0)

            client = await stack.enter_async_context(self._browser())
            ws_url = re.sub(r"^http", "ws", gateway.base_url)
            socket = await client.ws_connect(
                f"{ws_url}/gateway/v1/tunnels/connect",
                headers={"Authorization": f"Bearer {access_key}"},
                compress=0,
            )
            stack.push_async_callback(socket.close)

            self.assertTrue(
                gateway.store.revoke_access_key(key_id, user_id=user.id)
            )
            await socket.send_json(
                {
                    "type": "hello",
                    "protocol_version": 1,
                    "client_version": "stage3-race-test",
                    "capabilities": ["http", "websocket", "credit-window-v1"],
                }
            )
            message = await socket.receive(timeout=2.0)
            self.assertEqual(WSMsgType.TEXT, message.type)
            payload = json.loads(message.data)
            self.assertEqual("error", payload["type"])
            self.assertEqual("KEY_REVOKED", payload["code"])
            self.assertFalse(await gateway.tunnels.is_online(key_id))

    async def test_close_key_stale_cleanup_cannot_remove_successor(self) -> None:
        registry = TunnelRegistry()
        close_started = asyncio.Event()
        release_close = asyncio.Event()

        class StaleTunnel:
            closed = False

            async def close(self, *, error: BaseException | None = None) -> None:
                self.error = error
                close_started.set()
                await release_close.wait()
                self.closed = True
                await registry.unregister("shared", self)  # type: ignore[arg-type]

        class SuccessorTunnel:
            closed = False

        stale = StaleTunnel()
        successor = SuccessorTunnel()
        await registry.register("shared", stale)  # type: ignore[arg-type]
        closing = asyncio.create_task(registry.close_key("shared"))
        await asyncio.wait_for(close_started.wait(), timeout=1.0)
        await registry.register("shared", successor)  # type: ignore[arg-type]
        release_close.set()
        self.assertTrue(await asyncio.wait_for(closing, timeout=1.0))
        self.assertIs(successor, await registry.get("shared"))

    async def test_close_key_has_a_bounded_transport_close_wait(self) -> None:
        registry = TunnelRegistry()

        class HangingTunnel:
            closed = False

            async def close(self, *, error: BaseException | None = None) -> None:
                self.error = error
                await asyncio.Event().wait()

        tunnel = HangingTunnel()
        await registry.register("hanging", tunnel)  # type: ignore[arg-type]
        with patch(
            "cc_haha_gateway.tunnel._TUNNEL_CLOSE_TIMEOUT_SECONDS", 0.05
        ):
            self.assertTrue(
                await asyncio.wait_for(
                    registry.close_key("hanging"), timeout=0.25
                )
            )
        self.assertIsNone(await registry.get("hanging"))


if __name__ == "__main__":
    unittest.main()
