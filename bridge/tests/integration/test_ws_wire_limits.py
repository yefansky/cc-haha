"""Inclusive WS byte limits over real browser -> gateway -> client -> H5 sockets."""
from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path
import tempfile
import unittest

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType
from yarl import URL

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient

try:
    from tests.fixtures.fake_h5 import FakeH5Server, FAKE_H5_MARKER
except ModuleNotFoundError as error:
    if error.name not in {"tests", "tests.fixtures", "tests.fixtures.fake_h5"}:
        raise
    from fixtures.fake_h5 import FakeH5Server, FAKE_H5_MARKER


def payload(kind: str, size: int) -> str | bytes:
    if kind == "binary":
        return (bytes(range(256)) * ((size + 255) // 256))[:size]
    if kind == "unicode":
        # End with a four-byte emoji: the boundary is UTF-8 bytes, not characters.
        unit = "中🙂\x00\x01\n\t"
        count, remainder = divmod(size - 4, len(unit.encode("utf-8")))
        return unit * count + "x" * remainder + "🙂"
    # Worst-case JSON escaping exercises the custom control-frame envelope too.
    return "\x00" * size


class WSWireLimitsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.stack = AsyncExitStack()
        self.addAsyncCleanup(self.stack.aclose)
        temp = self.stack.enter_context(tempfile.TemporaryDirectory(prefix="ws-wire-"))
        self.upstream_sockets = asyncio.Queue()
        self.upstream_closed = asyncio.Event()
        self.received = []
        self.fake = FakeH5Server()
        self.fake.app.router.add_get("/ws/wire", self.echo)
        await self.stack.enter_async_context(self.fake)
        self.gateway = GatewayApp(data_dir=Path(temp))
        self.stack.push_async_callback(self.gateway.stop)
        user = await self.gateway.create_user(
            username="wire-user", password="Wire limit test password 9!",
            must_change_password=False,
        )
        key = await self.gateway.create_access_key(owner_username="wire-user")
        self.key_id = key.split(".")[0]
        session = self.gateway.store.create_session(user.id)
        self.gateway.store.select_device(session.token, self.key_id)
        await self.gateway.start(host="127.0.0.1", port=0)
        self.client = TunnelClient(
            gateway_url=self.gateway.base_url, access_key=key,
            upstream_url=self.fake.base_url,
        )
        self.stack.push_async_callback(self.client.stop)
        await self.client.start()
        await self.client.wait_until_ready(timeout=5)
        self.browser = await self.stack.enter_async_context(ClientSession(
            cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5),
        ))
        self.browser.cookie_jar.update_cookies(
            {"cc_haha_session_http": session.token},
            response_url=URL(self.gateway.base_url),
        )

    async def echo(self, request):
        socket = self.fake._new_websocket()
        await socket.prepare(request)
        self.upstream_sockets.put_nowait(socket)
        async for message in socket:
            if message.type == WSMsgType.TEXT:
                self.received.append(message.data)
                await socket.send_str(message.data)
            elif message.type == WSMsgType.BINARY:
                self.received.append(message.data)
                await socket.send_bytes(message.data)
        self.upstream_closed.set()
        return socket

    async def check_wire(self, direction: str, kind: str, size: int) -> None:
        data = payload(kind, size)
        self.assertEqual(size, len(data if isinstance(data, bytes) else data.encode("utf-8")))
        socket = await self.browser.ws_connect(
            self.gateway.base_url + "/ws/wire", origin=self.gateway.base_url,
            compress=0, max_msg_size=1024 * 1024,
        )
        self.stack.push_async_callback(socket.close)
        upstream = await asyncio.wait_for(self.upstream_sockets.get(), 2)
        sender = socket if direction == "browser" else upstream
        if isinstance(data, bytes):
            await sender.send_bytes(data)
        else:
            await sender.send_str(data)
        message = await socket.receive(timeout=3)
        if size <= 32768:
            self.assertEqual(WSMsgType.BINARY if kind == "binary" else WSMsgType.TEXT,
                             message.type, f"close={socket.close_code}, error={socket.exception()}")
            self.assertEqual(data, message.data)
            self.assertEqual([data] if direction == "browser" else [], self.received)
        else:
            self.assertIn(message.type, {WSMsgType.CLOSE, WSMsgType.CLOSED,
                                        WSMsgType.CLOSING, WSMsgType.ERROR})
            self.assertIsNotNone(socket.close_code)
            self.assertNotIn(socket.close_code, {1000, 1001}, "oversize must not close normally")
            self.assertEqual([], self.received, "oversize browser data must not reach H5")
            await asyncio.wait_for(self.upstream_closed.wait(), 2)
        await socket.close()
        self.assertTrue(await self.gateway.tunnels.is_online(self.key_id))
        async with self.browser.get(self.gateway.base_url + "/") as response:
            self.assertEqual(200, response.status)
            self.assertIn(FAKE_H5_MARKER, await response.text())
        if size > 32768:
            self.assertIsNotNone(upstream.close_code)
            self.assertNotIn(upstream.close_code, {1000, 1001},
                             f"{direction} oversize: browser={socket.close_code}, "
                             f"upstream={upstream.close_code}")


def _wire_test(direction: str, kind: str, size: int):
    async def test(self):
        await self.check_wire(direction, kind, size)
    test.__doc__ = f"{direction} -> gateway: {kind}, {size} UTF-8/payload bytes."
    return test


# Separate cases keep one failed boundary from hiding evidence for the others.
for _direction in ("browser", "upstream"):
    for _kind in ("controls", "unicode", "binary"):
        for _size in (32767, 32768, 32769):
            setattr(WSWireLimitsTests, f"test_{_direction}_{_kind}_{_size}",
                    _wire_test(_direction, _kind, _size))
