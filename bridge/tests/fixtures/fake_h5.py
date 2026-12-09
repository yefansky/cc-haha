"""A minimal, stateful H5 upstream used by the Stage 1 end-to-end test.

The fixture deliberately exposes only the four behaviors needed to prove the
gateway skeleton:

* a recognizable HTML shell;
* an HTTP operation that changes state;
* a WebSocket event emitted by that operation; and
* a WebSocket that preserves text and binary frame types.

It always binds to an ephemeral IPv4 loopback port and has no authentication;
the fixture is never suitable for non-test use.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable

from aiohttp import WSMsgType, web


FAKE_H5_MARKER = "cc-haha-stage1-fake-h5"


class FakeH5Server:
    """Small aiohttp server that models the Stage 1 H5 traffic contract."""

    def __init__(self) -> None:
        self._counter = 0
        self._event_sockets: set[web.WebSocketResponse] = set()
        self._runner: web.AppRunner | None = None
        self._site: web.TCPSite | None = None
        self._base_url: str | None = None

        app = web.Application(client_max_size=2 * 1024 * 1024)
        app.router.add_get("/", self._handle_index)
        app.router.add_post("/api/counter/increment", self._handle_increment)
        app.router.add_get("/ws/events", self._handle_events)
        app.router.add_get("/ws/echo", self._handle_echo)
        self.app = app

    @property
    def base_url(self) -> str:
        """Return the bound URL after :meth:`start` has completed."""

        if self._base_url is None:
            raise RuntimeError("FakeH5Server has not been started")
        return self._base_url

    @property
    def counter(self) -> int:
        return self._counter

    async def start(self) -> "FakeH5Server":
        """Bind to ``127.0.0.1`` using an operating-system-selected port."""

        if self._runner is not None:
            raise RuntimeError("FakeH5Server is already running")

        runner = web.AppRunner(self.app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, host="127.0.0.1", port=0)
        try:
            await site.start()
            addresses = runner.addresses
            if len(addresses) != 1:
                raise RuntimeError(
                    f"expected one fake H5 listener, found {addresses!r}"
                )
            host, port = addresses[0][:2]
        except BaseException:
            await runner.cleanup()
            raise

        self._runner = runner
        self._site = site
        self._base_url = f"http://{host}:{port}"
        return self

    async def stop(self) -> None:
        """Close active WebSockets and release the ephemeral listener."""

        sockets = tuple(self._event_sockets)
        self._event_sockets.clear()
        await asyncio.gather(
            *(
                socket.close(
                    code=web.WSCloseCode.GOING_AWAY,
                    message=b"fixture stopping",
                )
                for socket in sockets
                if not socket.closed
            ),
            return_exceptions=True,
        )

        runner = self._runner
        self._runner = None
        self._site = None
        self._base_url = None
        if runner is not None:
            await runner.cleanup()

    async def __aenter__(self) -> "FakeH5Server":
        return await self.start()

    async def __aexit__(self, *_exc_info: object) -> None:
        await self.stop()

    async def _handle_index(self, _request: web.Request) -> web.Response:
        html = (
            "<!doctype html><html><head><title>Fake cc-haha H5</title></head>"
            f'<body data-fixture="{FAKE_H5_MARKER}">{FAKE_H5_MARKER}</body>'
            "</html>"
        )
        return web.Response(text=html, content_type="text/html")

    async def _handle_increment(self, _request: web.Request) -> web.Response:
        self._counter += 1
        event = {"type": "counter_changed", "value": self._counter}
        await self._broadcast_event(event)
        return web.json_response({"counter": self._counter})

    async def _broadcast_event(self, event: dict[str, object]) -> None:
        stale: list[web.WebSocketResponse] = []
        for socket in tuple(self._event_sockets):
            if socket.closed:
                stale.append(socket)
                continue
            try:
                await socket.send_json(event)
            except (ConnectionError, RuntimeError):
                stale.append(socket)
        self._event_sockets.difference_update(stale)

    async def _handle_events(self, request: web.Request) -> web.WebSocketResponse:
        socket = self._new_websocket()
        await socket.prepare(request)
        self._event_sockets.add(socket)
        try:
            async for message in socket:
                if message.type == WSMsgType.ERROR:
                    break
                # The event endpoint is server-push only. Incoming application
                # frames are intentionally ignored while protocol ping/pong is
                # handled automatically by aiohttp.
        finally:
            self._event_sockets.discard(socket)
        return socket

    async def _handle_echo(self, request: web.Request) -> web.WebSocketResponse:
        socket = self._new_websocket()
        await socket.prepare(request)
        async for message in socket:
            if message.type == WSMsgType.TEXT:
                await socket.send_str(message.data)
            elif message.type == WSMsgType.BINARY:
                await socket.send_bytes(message.data)
            elif message.type == WSMsgType.ERROR:
                break
        return socket

    @staticmethod
    def _new_websocket() -> web.WebSocketResponse:
        return web.WebSocketResponse(
            autoping=True,
            autoclose=True,
            compress=False,
            max_msg_size=1024 * 1024,
        )


async def stop_fake_h5_servers(servers: Iterable[FakeH5Server]) -> None:
    """Best-effort cleanup helper for tests that launch several fixtures."""

    await asyncio.gather(*(server.stop() for server in servers), return_exceptions=True)

