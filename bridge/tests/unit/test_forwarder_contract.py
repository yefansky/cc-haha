"""Deterministic Stage 1.5 tests for the local forwarder trust boundary."""

from __future__ import annotations

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from aiohttp import ClientSession, CookieJar, web

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import (
    TunnelClient,
    TunnelClientError,
    _HTTPInbound,
    _WSInbound,
    validate_forward_target,
)


FORWARDER_HEADER = "X-CC-Haha-Gateway-Forwarder"
FORWARDER_TOKEN = "stage-1-5-forwarder-secret"
MALICIOUS_BOUNDARY_HEADERS = [
    ["X-CC-Haha-Gateway-Forwarder", "Bearer browser-forgery"],
    ["Authorization", "Bearer browser-auth"],
    ["Cookie", "browser=cookie"],
    ["Origin", "https://browser.invalid"],
    ["Referer", "https://browser.invalid/private"],
    ["Sec-Fetch-Site", "cross-site"],
    ["Sec-Fetch-Mode", "cors"],
    ["X-Forwarded-For", "203.0.113.9"],
    ["Accept", "application/json"],
]


class _RecordingLoopbackH5:
    def __init__(self) -> None:
        self.http_headers: dict[str, str] | None = None
        self.ws_headers: dict[str, str] | None = None
        self._runner: web.AppRunner | None = None
        self.base_url = ""

    async def start(self) -> None:
        app = web.Application()
        app.router.add_get("/http", self._http)
        app.router.add_get("/ws", self._ws)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        sockets = site._server.sockets
        port = sockets[0].getsockname()[1]
        self.base_url = f"http://127.0.0.1:{port}"

    async def stop(self) -> None:
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None

    async def _http(self, request: web.Request) -> web.Response:
        self.http_headers = dict(request.headers)
        return web.json_response({"ok": True})

    async def _ws(self, request: web.Request) -> web.WebSocketResponse:
        self.ws_headers = dict(request.headers)
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        async for _ in socket:
            pass
        return socket


class ForwarderBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.h5 = _RecordingLoopbackH5()
        await self.h5.start()
        self.client = TunnelClient(
            gateway_url="http://127.0.0.1:9999",
            access_key="test-access-key",
            upstream_url=self.h5.base_url,
            forwarder_token=FORWARDER_TOKEN,
        )
        self.client._session = ClientSession()
        self.client._send = AsyncMock()

    async def asyncTearDown(self) -> None:
        await self.client.stop()
        await self.h5.stop()

    async def test_http_removes_browser_identity_then_injects_forwarder(self) -> None:
        state = _HTTPInbound(asyncio.Queue())
        state.ended = True

        await self.client._forward_http(
            "http-contract",
            state,
            {
                "method": "GET",
                "target": "/http",
                "headers": MALICIOUS_BOUNDARY_HEADERS,
            },
        )

        self.assertIsNotNone(self.h5.http_headers)
        self._assert_forwarder_boundary(self.h5.http_headers or {})

    async def test_websocket_removes_browser_identity_then_injects_forwarder(self) -> None:
        state = _WSInbound(queue=asyncio.Queue(maxsize=4))
        await state.queue.put(
            {"type": "ws.close", "stream_id": "ws-contract", "code": 1000}
        )

        await self.client._forward_websocket(
            "ws-contract",
            state,
            {
                "target": "/ws",
                "headers": MALICIOUS_BOUNDARY_HEADERS,
                "protocols": [],
            },
        )

        self.assertIsNotNone(self.h5.ws_headers)
        self._assert_forwarder_boundary(self.h5.ws_headers or {})

    def test_forwarder_is_optional_and_secret_is_redacted_from_repr_and_errors(self) -> None:
        client = TunnelClient(
            gateway_url="http://127.0.0.1:9999",
            access_key="test-access-key",
            upstream_url=self.h5.base_url,
        )
        headers = client._upstream_request_headers(MALICIOUS_BOUNDARY_HEADERS)
        lowered = {name.lower(): value for name, value in headers}
        self.assertNotIn(FORWARDER_HEADER.lower(), lowered)
        self.assertEqual("application/json", lowered["accept"])

        self.assertNotIn(FORWARDER_TOKEN, repr(self.client))
        with self.assertRaises(ValueError) as raised:
            TunnelClient(
                gateway_url="http://127.0.0.1:9999",
                access_key="test-access-key",
                upstream_url=self.h5.base_url,
                forwarder_token=FORWARDER_TOKEN + "\n",
            )
        self.assertNotIn(FORWARDER_TOKEN, str(raised.exception))

    def test_three_reserved_prefixes_remain_forbidden_in_both_python_layers(self) -> None:
        for prefix in ("/gateway", "/api/h5-access", "/sdk"):
            for path in (prefix, prefix + "/child"):
                with self.subTest(layer="tunnel-client", path=path):
                    with self.assertRaises(TunnelClientError):
                        validate_forward_target(path)
                with self.subTest(layer="gateway", path=path):
                    self.assertTrue(GatewayApp._is_forbidden_proxy_path(path))

    def _assert_forwarder_boundary(self, headers: dict[str, str]) -> None:
        lowered = {name.lower(): value for name, value in headers.items()}
        self.assertEqual(
            f"Bearer {FORWARDER_TOKEN}",
            lowered.get(FORWARDER_HEADER.lower()),
        )
        self.assertEqual("application/json", lowered.get("accept"))
        for forbidden in (
            "authorization",
            "cookie",
            "origin",
            "referer",
            "sec-fetch-site",
            "sec-fetch-mode",
            "x-forwarded-for",
        ):
            self.assertNotIn(forbidden, lowered)


class GatewayClientConfigTests(unittest.IsolatedAsyncioTestCase):
    async def test_authenticated_client_config_advertises_gateway_session(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cc-haha-forwarder-config-") as temp:
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            try:
                user = await gateway.create_user(
                    username="forwarder-user",
                    password="Forwarder contract password 9!",
                    must_change_password=False,
                )
                created = gateway.store.create_session(user.id)
                await gateway.start(host="127.0.0.1", port=0)
                jar = CookieJar(unsafe=True)
                jar.update_cookies({"cc_haha_session_http": created.token})
                async with ClientSession(cookie_jar=jar) as browser:
                    async with browser.get(
                        gateway.base_url + "/gateway/client-config"
                    ) as response:
                        self.assertEqual(200, response.status)
                        payload = await response.json()
                self.assertEqual("gateway-session", payload["mode"])
                self.assertEqual(1, payload["protocol_version"])
            finally:
                await gateway.stop()


if __name__ == "__main__":
    unittest.main()
