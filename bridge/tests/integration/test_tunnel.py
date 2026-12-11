from __future__ import annotations

import asyncio
import contextlib
import json
import unittest
from typing import Any

from aiohttp import WSMsgType, web

from cc_haha_gateway.protocol import ErrorCode
from cc_haha_gateway.tunnel import TunnelError, TunnelRegistry
from cc_haha_tunnel.client import TunnelClient, TunnelClientError


KEY_ID = "cgk_direct_test"
ACCESS_KEY = f"{KEY_ID}.test-secret-not-logged"


class _Server:
    def __init__(self, app: web.Application) -> None:
        self.app = app
        self.runner: web.AppRunner | None = None
        self.base_url: str | None = None

    async def start(self) -> "_Server":
        self.runner = web.AppRunner(self.app, access_log=None)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        host, port = self.runner.addresses[0][:2]
        self.base_url = f"http://{host}:{port}"
        return self

    async def stop(self) -> None:
        if self.runner is not None:
            await self.runner.cleanup()
            self.runner = None


class DirectTunnelIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.seen_headers: dict[str, str] = {}
        upstream_app = web.Application()
        upstream_app.router.add_post("/echo", self._http_echo)
        upstream_app.router.add_get("/ws", self._ws_echo)
        self.upstream = await _Server(upstream_app).start()

        self.registry = TunnelRegistry()
        gateway_app = web.Application()
        gateway_app.router.add_get(
            "/gateway/v1/tunnels/connect", self._accept_tunnel
        )
        self.gateway = await _Server(gateway_app).start()
        self.client = TunnelClient(
            gateway_url=self._url(self.gateway),
            access_key=ACCESS_KEY,
            upstream_url=self._url(self.upstream),
        )
        await self.client.start()
        await self.client.wait_until_ready(timeout=2.0)

    async def asyncTearDown(self) -> None:
        await self.client.stop()
        await self.gateway.stop()
        await self.upstream.stop()

    @staticmethod
    def _url(server: _Server) -> str:
        assert server.base_url is not None
        return server.base_url

    async def _accept_tunnel(self, request: web.Request) -> web.StreamResponse:
        if request.headers.get("Authorization") != f"Bearer {ACCESS_KEY}":
            return web.json_response({"error": "KEY_INVALID"}, status=401)
        socket = web.WebSocketResponse(compress=False, autoping=True)
        await socket.prepare(request)
        try:
            tunnel = await self.registry.attach(KEY_ID, socket)
        except TunnelError:
            return socket
        await tunnel.wait_closed()
        return socket

    async def _http_echo(self, request: web.Request) -> web.Response:
        self.seen_headers = {name.lower(): value for name, value in request.headers.items()}
        blocks: list[bytes] = []
        async for block in request.content.iter_chunked(3):
            blocks.append(block)
        return web.Response(
            status=201,
            body=b"reply:" + b"".join(blocks),
            headers={"X-Upstream": "fixed-loopback"},
        )

    async def _ws_echo(self, request: web.Request) -> web.WebSocketResponse:
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        async for message in socket:
            if message.type == WSMsgType.TEXT:
                await socket.send_str(message.data)
            elif message.type == WSMsgType.BINARY:
                await socket.send_bytes(message.data)
            elif message.type == WSMsgType.ERROR:
                break
        return socket

    async def test_fixed_loopback_http_and_websocket(self) -> None:
        tunnel = await self.registry.require(KEY_ID)

        async def request_body() -> Any:
            yield b"abc"
            yield b"def"

        response = await tunnel.request(
            "POST",
            "/echo?source=tunnel",
            headers=[
                ("Host", "forbidden.example"),
                ("Authorization", "forbidden"),
                ("Cookie", "forbidden=1"),
                ("X-Forwarded-For", "203.0.113.1"),
                ("X-Test", "preserved"),
            ],
            body=request_body(),
            timeout=3.0,
        )
        self.assertEqual(201, response.status)
        self.assertEqual(b"reply:abcdef", response.body)
        self.assertEqual("fixed-loopback", response.header("X-Upstream"))
        self.assertEqual("preserved", self.seen_headers["x-test"])
        self.assertNotEqual("forbidden.example", self.seen_headers.get("host"))
        self.assertNotIn("authorization", self.seen_headers)
        self.assertNotIn("cookie", self.seen_headers)
        self.assertNotIn("x-forwarded-for", self.seen_headers)

        async with await tunnel.ws_connect("/ws", timeout=3.0) as socket:
            await socket.send_str("hello through tunnel")
            text = await socket.receive(timeout=3.0)
            self.assertEqual("text", text.kind)
            self.assertEqual("hello through tunnel", text.data)

            payload = b"\x00binary\x80\xff"
            await socket.send_bytes(payload)
            binary = await socket.receive(timeout=3.0)
            self.assertEqual("binary", binary.kind)
            self.assertEqual(payload, binary.data)

    async def test_key_exclusivity_filters_and_disconnect_cleanup(self) -> None:
        second = TunnelClient(
            gateway_url=self._url(self.gateway),
            access_key=ACCESS_KEY,
            upstream_url=self._url(self.upstream),
        )
        try:
            with self.assertRaises(TunnelClientError) as raised:
                await second.start()
            self.assertEqual(ErrorCode.KEY_IN_USE, raised.exception.code)
        finally:
            await second.stop()

        tunnel = await self.registry.require(KEY_ID)
        for method, target in [
            ("CONNECT", "/echo"),
            ("GET", "http://127.0.0.1/echo"),
            ("GET", "/gateway/healthz"),
            ("GET", "/api/h5-access/token"),
            ("GET", "/sdk/file"),
        ]:
            with self.assertRaises(TunnelError) as blocked:
                await tunnel.request(method, target, timeout=2.0)
            self.assertEqual(ErrorCode.UPSTREAM_REJECTED, blocked.exception.code)

        await self.client.stop()
        for _ in range(100):
            if not await self.registry.is_online(KEY_ID):
                break
            await asyncio.sleep(0.01)
        self.assertFalse(await self.registry.is_online(KEY_ID))
        with self.assertRaises(TunnelError) as offline:
            await self.registry.require(KEY_ID)
        self.assertEqual(ErrorCode.DEVICE_OFFLINE, offline.exception.code)


if __name__ == "__main__":
    unittest.main()
