"""Stage 3 protocol consistency and WebSocket lifecycle contract tests."""

from __future__ import annotations

import asyncio
import math
import unittest
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import aiohttp
from aiohttp import WSMsgType

from cc_haha_gateway.app import GatewayApp, _selected_browser_protocols
from cc_haha_gateway.protocol import (
    MAX_WS_MESSAGE,
    ErrorCode,
    ProtocolError,
    ProtocolLimits,
    decode_message,
    encode_message,
    make_ws_data,
)
from cc_haha_gateway.tunnel import (
    GatewayTunnel,
    GatewayWebSocket,
    TunnelError,
    TunnelRegistry,
    _WSState,
)
from cc_haha_tunnel.client import (
    TunnelClient,
    TunnelClientError,
    _WSInbound,
    _negotiated_limits,
    _websocket_timeout,
)


STREAM_ID = "stage3_protocol_stream"


class ProtocolLimitTests(unittest.TestCase):
    def test_v1_websocket_limit_is_32_kib(self) -> None:
        self.assertEqual(32 * 1024, MAX_WS_MESSAGE)
        self.assertEqual(MAX_WS_MESSAGE, ProtocolLimits().max_ws_message)

    def test_text_limit_uses_utf8_bytes_including_unicode_and_controls(self) -> None:
        for size in (MAX_WS_MESSAGE - 1, MAX_WS_MESSAGE):
            self.assertIsInstance(
                encode_message(
                    {
                        "type": "ws.message", "seq": 1,
                        "stream_id": STREAM_ID,
                        "kind": "text",
                        "text": "x" * size,
                    }
                ),
                str,
            )
        with self.assertRaises(ProtocolError):
            encode_message(
                {
                    "type": "ws.message", "seq": 1,
                    "stream_id": STREAM_ID,
                    "kind": "text",
                    "text": "x" * (MAX_WS_MESSAGE + 1),
                }
            )

        atom = "中😀\x01"
        atom_bytes = len(atom.encode("utf-8"))
        text = atom * (MAX_WS_MESSAGE // atom_bytes)
        text += "x" * (MAX_WS_MESSAGE - len(text.encode("utf-8")))
        self.assertEqual(MAX_WS_MESSAGE, len(text.encode("utf-8")))

        encoded = encode_message(
            {
                "type": "ws.message", "seq": 1,
                "stream_id": STREAM_ID,
                "kind": "text",
                "text": text,
            }
        )
        self.assertIsInstance(encoded, str)

        with self.assertRaises(ProtocolError) as raised:
            encode_message(
                {
                    "type": "ws.message", "seq": 1,
                    "stream_id": STREAM_ID,
                    "kind": "text",
                    "text": text + "x",
                }
            )
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, raised.exception.code)

    def test_binary_limit_accepts_limit_minus_one_and_limit_but_rejects_plus_one(self) -> None:
        for size in (MAX_WS_MESSAGE - 1, MAX_WS_MESSAGE):
            self.assertIsInstance(make_ws_data(STREAM_ID, "binary", b"x" * size, seq=1), dict)
        with self.assertRaises(ProtocolError) as raised:
            make_ws_data(STREAM_ID, "binary", b"x" * (MAX_WS_MESSAGE + 1), seq=1)
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, raised.exception.code)

    def test_ready_limits_reject_invalid_types_non_finite_and_local_overrides(self) -> None:
        defaults = ProtocolLimits().to_wire()
        invalid_values: tuple[tuple[str, Any], ...] = (
            ("max_ws_message", True),
            ("max_ws_message", 0),
            ("max_ws_message", -1),
            ("max_ws_message", "32768"),
            ("max_ws_message", MAX_WS_MESSAGE + 1),
            ("max_chunk_bytes", 64 * 1024 + 1),
            ("upstream_connect_timeout", math.nan),
            ("http_timeout", math.inf),
            ("liveness_timeout", -math.inf),
            ("max_inflight_http", 1.5),
        )
        for name, value in invalid_values:
            with self.subTest(name=name, value=value):
                limits = dict(defaults)
                limits[name] = value
                with self.assertRaises(TunnelClientError) as raised:
                    _negotiated_limits(limits)
                self.assertEqual(ErrorCode.PROTOCOL_ERROR.value, raised.exception.code)

    def test_ready_limits_allow_omissions_and_stricter_positive_values(self) -> None:
        negotiated = _negotiated_limits(
            {"max_ws_message": 4096, "http_timeout": 1.25}
        )
        self.assertEqual(4096, negotiated.max_ws_message)
        self.assertEqual(1.25, negotiated.http_timeout)
        self.assertEqual(ProtocolLimits().max_request_body, negotiated.max_request_body)

    def test_ready_limits_reject_unknown_fields(self) -> None:
        with self.assertRaises(TunnelClientError) as raised:
            _negotiated_limits({"unexpected": 1})
        self.assertEqual(ErrorCode.PROTOCOL_ERROR.value, raised.exception.code)

    def test_ready_limits_cannot_raise_a_stricter_client_cap(self) -> None:
        with self.assertRaises(TunnelClientError):
            _negotiated_limits(
                {"max_ws_message": 9},
                local_limits=ProtocolLimits(max_ws_message=8),
            )

    def test_websocket_timeout_shape_matches_installed_aiohttp(self) -> None:
        timeout = _websocket_timeout(5.0)
        native_timeout = getattr(aiohttp, "ClientWSTimeout", None)
        if native_timeout is None:
            self.assertEqual(5.0, timeout)
        else:
            self.assertIsInstance(timeout, native_timeout)


class _RecordingTunnel:
    def __init__(self, limit: int) -> None:
        self.limits = ProtocolLimits(max_ws_message=limit)
        self._states: dict[str, Any] = {}
        self._send = AsyncMock()


class WebSocketSemanticTests(unittest.IsolatedAsyncioTestCase):
    async def test_gateway_send_enforces_negotiated_utf8_and_binary_limit(self) -> None:
        tunnel = _RecordingTunnel(8)
        state = _WSState(asyncio.get_running_loop().create_future(), asyncio.Queue())
        socket = GatewayWebSocket(
            tunnel, STREAM_ID, state, {"protocol": None, "headers": []}
        )
        await socket.send_str("中😀x")
        await socket.send_bytes(b"x" * 8)
        with self.assertRaises(TunnelError):
            await socket.send_str("中😀xx")
        with self.assertRaises(TunnelError):
            await socket.send_bytes(b"x" * 9)

    async def test_client_dispatch_enforces_negotiated_utf8_and_binary_limit(self) -> None:
        client = TunnelClient(
            gateway_url="http://127.0.0.1:1",
            access_key="secret",
            upstream_url="http://127.0.0.1:2",
        )
        client.limits = ProtocolLimits(max_ws_message=8)
        state = _WSInbound(queue=asyncio.Queue(maxsize=4))
        client._streams[STREAM_ID] = state

        await client._dispatch(
            {
                "type": "ws.message", "seq": 1,
                "stream_id": STREAM_ID,
                "kind": "text",
                "text": "中😀x",
            }
        )
        with self.assertRaises(ProtocolError) as text_error:
            await client._dispatch(
                {
                    "type": "ws.message", "seq": 1,
                    "stream_id": STREAM_ID,
                    "kind": "text",
                    "text": "中😀xx",
                }
            )
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, text_error.exception.code)

        with self.assertRaises(ProtocolError) as binary_error:
            await client._dispatch(
                make_ws_data(STREAM_ID, "binary", b"x" * 9, seq=2)
            )
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, binary_error.exception.code)

    async def test_gateway_dispatch_enforces_negotiated_utf8_and_binary_limit(self) -> None:
        tunnel = GatewayTunnel(
            SimpleNamespace(closed=False),
            limits=ProtocolLimits(max_ws_message=8),
        )
        accepted = asyncio.get_running_loop().create_future()
        accepted.set_result({"protocol": None, "headers": []})
        state = _WSState(accepted, asyncio.Queue())

        tunnel._dispatch_ws(
            state,
            {
                "type": "ws.message", "seq": 1,
                "stream_id": STREAM_ID,
                "kind": "text",
                "text": "中😀x",
            },
        )
        received = await state.queue.get()
        self.assertEqual("中😀x", received.message.data)

        with self.assertRaises(ProtocolError) as text_error:
            tunnel._dispatch_ws(
                state,
                {
                    "type": "ws.message", "seq": 1,
                    "stream_id": STREAM_ID,
                    "kind": "text",
                    "text": "中😀xx",
                },
            )
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, text_error.exception.code)

        with self.assertRaises(ProtocolError) as binary_error:
            tunnel._dispatch_ws(
                state, make_ws_data(STREAM_ID, "binary", b"x" * 9, seq=2)
            )
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, binary_error.exception.code)

    async def test_ready_connection_error_is_preserved_for_supervisor(self) -> None:
        client = TunnelClient(
            gateway_url="http://127.0.0.1:1",
            access_key="secret",
            upstream_url="http://127.0.0.1:2",
        )
        with self.assertRaises(TunnelClientError) as raised:
            await client._dispatch(
                {
                    "type": "error",
                    "code": ErrorCode.KEY_REVOKED.value,
                    "message": "access key was revoked",
                }
            )
        self.assertEqual(ErrorCode.KEY_REVOKED.value, raised.exception.code)
        self.assertIs(raised.exception, client._failure)

    async def test_upstream_close_code_and_reason_are_forwarded_to_gateway(self) -> None:
        class Upstream:
            close_code = 1013

            async def receive(self) -> Any:
                self.sent = True
                return SimpleNamespace(
                    type=WSMsgType.CLOSE,
                    data=1013,
                    extra="try later",
                )

        client = TunnelClient(
            gateway_url="http://127.0.0.1:1",
            access_key="secret",
            upstream_url="http://127.0.0.1:2",
        )
        client._send = AsyncMock()
        client._streams[STREAM_ID] = _WSInbound()
        await client._ws_upstream_to_gateway(STREAM_ID, Upstream())
        client._send.assert_awaited_once_with(
            {
                "type": "ws.close",
                "stream_id": STREAM_ID,
                "code": 1013,
                "reason": "try later",
            }
        )

    async def test_gateway_close_code_and_reason_are_forwarded_to_upstream(self) -> None:
        state = _WSInbound(queue=asyncio.Queue(maxsize=4))
        await state.queue.put(
            {
                "type": "ws.close",
                "stream_id": STREAM_ID,
                "code": 1001,
                "reason": "phone leaving",
            }
        )
        upstream = SimpleNamespace(close=AsyncMock())
        client = TunnelClient(
            gateway_url="http://127.0.0.1:1",
            access_key="secret",
            upstream_url="http://127.0.0.1:2",
        )
        await client._ws_gateway_to_upstream(state, upstream)
        upstream.close.assert_awaited_once_with(
            code=1001, message=b"phone leaving"
        )

    async def test_browser_close_code_and_reason_enter_the_tunnel_unchanged(self) -> None:
        class Browser:
            close_code = 1001

            async def receive(self) -> Any:
                return SimpleNamespace(
                    type=WSMsgType.CLOSE,
                    data=1001,
                    extra="phone leaving",
                )

        upstream = SimpleNamespace(close=AsyncMock(), reserve_send=AsyncMock(return_value=SimpleNamespace(release=lambda: None)))
        await GatewayApp._relay_browser_websocket(Browser(), upstream)
        upstream.close.assert_awaited_once_with(
            code=1001, reason="phone leaving"
        )

    async def test_browser_no_status_close_is_encodable_and_releases_reservation(self) -> None:
        for received, expected in ((0, 1000), (1005, 1000), (1006, 1011), (1015, 1011)):
            with self.subTest(received=received):
                released = []
                async def send_close(**kwargs):
                    encode_message({"type": "ws.close", "stream_id": STREAM_ID, **kwargs})
                browser = SimpleNamespace(receive=AsyncMock(return_value=SimpleNamespace(
                    type=WSMsgType.CLOSE, data=received, extra="")))
                upstream = SimpleNamespace(close=AsyncMock(side_effect=send_close),
                    reserve_send=AsyncMock(return_value=SimpleNamespace(release=lambda: released.append(True))))
                await GatewayApp._relay_browser_websocket(browser, upstream)
                upstream.close.assert_awaited_once_with(code=expected, reason="")
                self.assertEqual(released, [True])

    def test_browser_protocol_list_contains_only_upstream_selection(self) -> None:
        self.assertEqual(("v2",), _selected_browser_protocols(("v1", "v2"), "v2"))
        self.assertEqual((), _selected_browser_protocols(("v1", "v2"), None))
        with self.assertRaises(TunnelError):
            _selected_browser_protocols(("v1", "v2"), "v3")

    async def test_tunnel_transport_failure_is_not_reported_as_normal_close(self) -> None:
        class BrokenUpstream:
            async def receive(self) -> Any:
                raise TunnelError(ErrorCode.DEVICE_OFFLINE, "transport lost")

        class Browser:
            def __init__(self) -> None:
                self.closed = False
                self.close = AsyncMock(side_effect=self._mark_closed)

            async def _mark_closed(self, **_kwargs: Any) -> None:
                self.closed = True

        browser = Browser()
        await GatewayApp._relay_tunnel_websocket(BrokenUpstream(), browser)
        browser.close.assert_awaited_once_with(
            code=1011, message=b"tunnel disconnected"
        )


class _HandshakeSocket:
    def __init__(self) -> None:
        self.closed = False
        self.close_code: int | None = None
        self.sent: list[str] = []
        self._forever = asyncio.Event()

    async def send_str(self, payload: str) -> None:
        self.sent.append(payload)

    async def receive(self) -> Any:
        from cc_haha_gateway.protocol import encode_message

        return SimpleNamespace(
            type=WSMsgType.TEXT,
            data=encode_message(
                {
                    "type": "ready",
                    "protocol_version": 1,
                    "connection_id": "stage3_connection_id",
                    "capabilities": ["http", "websocket", "credit-window-v1"],
                    "limits": ProtocolLimits().to_wire(),
                }
            ),
        )

    def __aiter__(self) -> Any:
        return self

    async def __anext__(self) -> Any:
        await self._forever.wait()
        raise StopAsyncIteration

    async def close(self) -> None:
        self.closed = True
        self._forever.set()


class _HandshakeSession:
    calls = 0
    entered: asyncio.Event | None = None
    release: asyncio.Event | None = None

    def __init__(self, **_kwargs: Any) -> None:
        self.closed = False
        self.socket = _HandshakeSocket()

    async def ws_connect(self, *_args: Any, **_kwargs: Any) -> _HandshakeSocket:
        type(self).calls += 1
        if type(self).entered is not None:
            type(self).entered.set()
        if type(self).release is not None:
            await type(self).release.wait()
        return self.socket

    async def close(self) -> None:
        self.closed = True
        await self.socket.close()


class TunnelClientLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        _HandshakeSession.calls = 0
        _HandshakeSession.entered = None
        _HandshakeSession.release = None

    def make_client(self) -> TunnelClient:
        return TunnelClient(
            gateway_url="http://127.0.0.1:1",
            access_key="secret",
            upstream_url="http://127.0.0.1:2",
        )

    async def test_concurrent_starts_create_one_transport(self) -> None:
        client = self.make_client()
        with patch(
            "cc_haha_tunnel.client._NoRedirectClientSession",
            _HandshakeSession,
        ):
            await asyncio.gather(client.start(), client.start())
            self.assertEqual(1, _HandshakeSession.calls)
            await client.stop()

    async def test_stop_interrupts_connect_and_repeated_stop_is_idempotent(self) -> None:
        _HandshakeSession.entered = asyncio.Event()
        _HandshakeSession.release = asyncio.Event()
        client = self.make_client()
        with patch(
            "cc_haha_tunnel.client._NoRedirectClientSession",
            _HandshakeSession,
        ):
            starting = asyncio.create_task(client.start())
            await asyncio.wait_for(_HandshakeSession.entered.wait(), 1.0)
            await asyncio.wait_for(client.stop(), 1.0)
            with self.assertRaises(asyncio.CancelledError):
                await starting
            await asyncio.wait_for(client.stop(), 1.0)
            self.assertIsNone(client._socket)
            self.assertIsNone(client._session)
            self.assertEqual(1, _HandshakeSession.calls)


class _AcceptSocket:
    def __init__(self) -> None:
        self.closed = False
        self.sent: list[str] = []

    async def receive(self) -> Any:
        return SimpleNamespace(
            type=WSMsgType.TEXT,
            data=encode_message(
                {
                    "type": "hello",
                    "protocol_version": 1,
                    "client_version": "test/1",
                    "capabilities": ["http", "websocket", "credit-window-v1"],
                }
            ),
        )

    async def send_str(self, payload: str) -> None:
        self.sent.append(payload)

    async def close(self) -> None:
        self.closed = True

    def __aiter__(self) -> Any:
        return self

    async def __anext__(self) -> Any:
        await asyncio.Future()
        raise StopAsyncIteration


class _RegisterBarrierRegistry(TunnelRegistry):
    def __init__(self) -> None:
        super().__init__()
        self.before_register = asyncio.Event()
        self.allow_register = asyncio.Event()

    async def register(self, key_id: str, tunnel: GatewayTunnel) -> None:
        self.before_register.set()
        await self.allow_register.wait()
        await super().register(key_id, tunnel)


class PostRegisterAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    async def test_online_revoke_emits_connection_error_before_close(self) -> None:
        registry = TunnelRegistry()
        socket = _AcceptSocket()
        tunnel = GatewayTunnel(
            socket,
            key_id="key-online",
            registry=registry,
        )
        await registry.register("key-online", tunnel)

        self.assertTrue(await registry.close_key("key-online"))
        frames = [decode_message(payload) for payload in socket.sent]
        self.assertEqual(1, len(frames))
        self.assertEqual("error", frames[0]["type"])
        self.assertEqual(ErrorCode.KEY_REVOKED.value, frames[0]["code"])
        self.assertTrue(socket.closed)
        self.assertFalse(await registry.is_online("key-online"))

    async def test_revoke_after_precheck_before_register_is_closed_by_postcheck(self) -> None:
        registry = _RegisterBarrierRegistry()
        socket = _AcceptSocket()
        active = True
        checks = 0

        async def authorize() -> bool:
            nonlocal checks
            checks += 1
            return active

        accepting = asyncio.create_task(
            registry.attach("key-stage3", socket, authorize=authorize)
        )
        await asyncio.wait_for(registry.before_register.wait(), 1.0)
        self.assertEqual(1, checks)

        # This models DB revoke + close_key in the exact gap after the
        # pre-register verification but before registry.register().
        active = False
        self.assertFalse(await registry.close_key("key-stage3"))
        registry.allow_register.set()

        with self.assertRaises(TunnelError) as raised:
            await accepting
        self.assertEqual(ErrorCode.KEY_REVOKED.value, raised.exception.code)
        self.assertGreaterEqual(checks, 2)
        self.assertFalse(await registry.is_online("key-stage3"))
        self.assertTrue(socket.closed)
        frames = [decode_message(payload) for payload in socket.sent]
        self.assertEqual(ErrorCode.KEY_REVOKED.value, frames[-1]["code"])


if __name__ == "__main__":
    unittest.main()
