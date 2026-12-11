"""Regression tests for TunnelClient WebSocket relay task cleanup."""

from __future__ import annotations

import asyncio
import gc
import unittest
from typing import Any
from unittest.mock import AsyncMock

from aiohttp import ClientSession, ClientWebSocketResponse, web

from cc_haha_gateway.protocol import ErrorCode
from cc_haha_tunnel.client import TunnelClient, _WSInbound


class _LoopbackWebSocketServer:
    def __init__(self) -> None:
        self._runner: web.AppRunner | None = None
        self.base_url = ""

    async def start(self) -> None:
        app = web.Application()
        app.router.add_get("/ws", self._websocket)
        app.router.add_get("/reject", self._reject)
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

    async def _websocket(self, request: web.Request) -> web.WebSocketResponse:
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        async for _ in socket:
            pass
        return socket

    async def _reject(self, request: web.Request) -> web.Response:
        return web.Response(status=403, text="rejected")


class _CancellationFailureTunnelClient(TunnelClient):
    """Make relay cancellation raise so an un-gathered task is deterministic."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.upstream_relay_started = asyncio.Event()
        self.upstream_relay_cancelled = asyncio.Event()

    async def _ws_upstream_to_gateway(
        self, stream_id: str, upstream: ClientWebSocketResponse
    ) -> None:
        self.upstream_relay_started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            self.upstream_relay_cancelled.set()
            raise RuntimeError("deterministic relay cleanup failure")


class TunnelWebSocketCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.server = _LoopbackWebSocketServer()
        await self.server.start()

    async def asyncTearDown(self) -> None:
        await self.server.stop()

    async def test_stop_cancels_and_retrieves_every_websocket_relay_exception(
        self,
    ) -> None:
        loop = asyncio.get_running_loop()
        unhandled: list[dict[str, Any]] = []
        previous_handler = loop.get_exception_handler()
        loop.set_exception_handler(lambda _loop, context: unhandled.append(context))

        client = _CancellationFailureTunnelClient(
            gateway_url="http://127.0.0.1:9999",
            access_key="test-access-key",
            upstream_url=self.server.base_url,
        )
        client._session = ClientSession()
        client._send = AsyncMock()
        state = _WSInbound(queue=asyncio.Queue(maxsize=4))
        state.task = client._spawn(
            client._forward_websocket(
                "ws-cleanup",
                state,
                {"target": "/ws", "headers": [], "protocols": []},
            )
        )

        try:
            await asyncio.wait_for(client.upstream_relay_started.wait(), 2.0)
            await client.stop()

            self.assertTrue(client.upstream_relay_cancelled.is_set())
            self.assertTrue(state.task.done())
            self.assertFalse(client._stream_tasks)

            # Let task finalizers and the loop's exception reporting run.  Before
            # the fix this reports "Task exception was never retrieved" for the
            # upstream-to-gateway relay's deterministic RuntimeError.
            gc.collect()
            await asyncio.sleep(0)
            gc.collect()
            await asyncio.sleep(0)

            never_retrieved = [
                context
                for context in unhandled
                if context.get("message") == "Task exception was never retrieved"
            ]
            self.assertEqual([], never_retrieved)
        finally:
            await client.stop()
            loop.set_exception_handler(previous_handler)

    async def test_handshake_failure_is_still_reported_as_ws_reject(self) -> None:
        client = TunnelClient(
            gateway_url="http://127.0.0.1:9999",
            access_key="test-access-key",
            upstream_url=self.server.base_url,
        )
        client._session = ClientSession()
        client._send = AsyncMock()
        state = _WSInbound(queue=asyncio.Queue(maxsize=4))

        try:
            await client._forward_websocket(
                "ws-reject",
                state,
                {"target": "/reject", "headers": [], "protocols": []},
            )

            sent = [call.args[0] for call in client._send.await_args_list]
            self.assertEqual(1, len(sent))
            self.assertEqual("ws.reject", sent[0]["type"])
            self.assertEqual("ws-reject", sent[0]["stream_id"])
            self.assertEqual(ErrorCode.UPSTREAM_REJECTED.value, sent[0]["code"])
        finally:
            await client.stop()


if __name__ == "__main__":
    unittest.main()
