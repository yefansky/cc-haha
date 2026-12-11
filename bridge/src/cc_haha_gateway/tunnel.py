"""Gateway-side lifecycle and multiplexing for protocol-v1 tunnels."""

from __future__ import annotations

import asyncio
import contextlib
import json
import secrets
from collections.abc import AsyncIterable, Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from aiohttp import WSMsgType

from .flow_control import CreditPump, ReceiveWindow, Reservation, SendWindow
from .protocol import (
    CREDIT_WINDOW_CAPABILITY,
    MAX_CONTROL_FRAME,
    STREAM_MESSAGE_TYPES,
    ErrorCode,
    ProtocolError,
    ProtocolLimits,
    chunk_bytes,
    decode_chunk,
    decode_message,
    encode_message,
    make_chunk,
    make_ws_data,
)


Headers = Mapping[str, str] | Iterable[tuple[str, str]] | Iterable[list[str]]
_TUNNEL_CLOSE_TIMEOUT_SECONDS = 1.0
_CONNECTION_ERROR_SEND_TIMEOUT_SECONDS = 0.1


class TunnelError(RuntimeError):
    """A stable tunnel failure suitable for translation to a gateway response."""

    def __init__(self, code: ErrorCode | str, message: str) -> None:
        super().__init__(message)
        self.code = code.value if isinstance(code, ErrorCode) else code


class TunnelHTTPBusyError(TunnelError):
    def __init__(self) -> None:
        super().__init__(ErrorCode.LIMIT_EXCEEDED, "too many in-flight HTTP requests")


@dataclass(frozen=True, slots=True)
class TunnelHTTPResponse:
    """A complete HTTP response returned through a tunnel."""

    status: int
    headers: tuple[tuple[str, str], ...]
    body: bytes

    def header(self, name: str, default: str | None = None) -> str | None:
        lowered = name.lower()
        for header_name, value in self.headers:
            if header_name.lower() == lowered:
                return value
        return default


@dataclass(frozen=True, slots=True)
class TunnelWSMessage:
    """One application or close frame received from the tunnel client."""

    kind: str
    data: str | bytes | None = None
    code: int | None = None
    reason: str = ""


@dataclass(slots=True)
class ReceivedChunk:
    """A body unit whose window slot remains occupied until delivery.

    Removing a unit from the receive queue does not acknowledge it.  The
    downstream owner calls ``delivered`` only after a successful write.
    """

    data: bytes
    seq: int
    _acknowledge: Callable[[int], None] = field(repr=False)
    _delivered: bool = field(default=False, init=False, repr=False)

    def delivered(self) -> None:
        if self._delivered:
            return
        self._acknowledge(self.seq)
        self._delivered = True


@dataclass(slots=True)
class ReceivedWSMessage:
    """An application message lease; a close notification consumes no slot."""

    message: TunnelWSMessage
    seq: int | None
    _acknowledge: Callable[[int], None] = field(repr=False)
    _delivered: bool = field(default=False, init=False, repr=False)

    def delivered(self) -> None:
        if self._delivered:
            return
        if self.seq is not None:
            self._acknowledge(self.seq)
        self._delivered = True


@dataclass(slots=True)
class _HTTPState:
    head: asyncio.Future[dict[str, Any]]
    queue: asyncio.Queue[ReceivedChunk] = field(default_factory=lambda: asyncio.Queue(maxsize=4))
    send_window: SendWindow = field(default_factory=SendWindow)
    receive_window: ReceiveWindow = field(default_factory=ReceiveWindow)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    failed: asyncio.Event = field(default_factory=asyncio.Event)
    terminal: BaseException | None = None
    ended: bool = False
    size: int = 0
    response: TunnelHTTPStreamResponse | None = None


class TunnelHTTPStreamResponse:
    """Own one admitted exchange, including upload, deadline and response body."""

    def __init__(self, tunnel: GatewayTunnel, stream_id: str, state: _HTTPState) -> None:
        self._tunnel, self.stream_id, self._state = tunnel, stream_id, state
        self.status = 0
        self.headers: tuple[tuple[str, str], ...] = ()
        self._upload: asyncio.Task[None] | None = None
        self._timer: asyncio.TimerHandle | None = None
        self._finished = False
        self._cleanup: asyncio.Task[None] | None = None
        self._previous: ReceivedChunk | None = None

    def __aiter__(self) -> TunnelHTTPStreamResponse:
        return self

    async def __anext__(self) -> bytes:
        if self._previous is not None:
            self._previous.delivered()
            self._previous = None
        chunk = await self.receive_chunk()
        if chunk is None:
            raise StopAsyncIteration
        self._previous = chunk
        return chunk.data

    async def receive_chunk(self) -> ReceivedChunk | None:
        state = self._state
        try:
            while True:
                if state.terminal is not None:
                    raise state.terminal
                if not state.queue.empty():
                    return state.queue.get_nowait()
                if state.ended or self._finished:
                    await self.aclose()
                    return None
                state.changed.clear()
                await state.changed.wait()
        except BaseException:
            await self.aclose()
            raise

    async def __aenter__(self) -> TunnelHTTPStreamResponse:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.aclose()

    async def wait_failed(self) -> None:
        """Wake even when the consumer is blocked writing to a slow browser."""
        await self._state.failed.wait()

    def _finish(self, *, cancel: bool) -> None:
        if self._finished:
            return
        self._finished = True
        self._tunnel._release_flow(self.stream_id, self._state)
        if self._timer is not None:
            self._timer.cancel()
        if self._upload is not None and not self._upload.done():
            self._upload.cancel()
        self._state.changed.set()
        self._cleanup = self._tunnel._spawn_control(self._clean(cancel))

    async def _clean(self, cancel: bool) -> None:
        try:
            if self._upload is not None:
                await asyncio.gather(self._upload, return_exceptions=True)
            if cancel:
                await self._tunnel._best_effort_cancel(self.stream_id, "HTTP exchange cancelled")
        finally:
            # Keep admission until cleanup completes, bounding pending control tasks too.
            self._tunnel._http_inflight -= 1

    async def aclose(self, *, reason: str = "HTTP consumer closed") -> None:
        self._finish(cancel=not self._state.ended or self._state.terminal is not None)
        if self._cleanup is not None:
            await asyncio.shield(self._cleanup)


@dataclass(slots=True)
class _WSState:
    accepted: asyncio.Future[dict[str, Any]]
    queue: asyncio.Queue[ReceivedWSMessage] = field(default_factory=lambda: asyncio.Queue(maxsize=4))
    send_window: SendWindow = field(default_factory=SendWindow)
    receive_window: ReceiveWindow = field(default_factory=ReceiveWindow)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    failed: asyncio.Event = field(default_factory=asyncio.Event)
    terminal: TunnelWSMessage | BaseException | None = None
    cleanup: asyncio.Task[None] | None = None


class TunnelRegistry:
    """Track at most one live :class:`GatewayTunnel` for each key ID."""

    def __init__(self) -> None:
        self._tunnels: dict[str, GatewayTunnel] = {}
        self._lock = asyncio.Lock()

    async def register(self, key_id: str, tunnel: "GatewayTunnel") -> None:
        async with self._lock:
            current = self._tunnels.get(key_id)
            if current is not None and not current.closed:
                raise TunnelError(ErrorCode.KEY_IN_USE, "tunnel key is already online")
            self._tunnels[key_id] = tunnel

    async def unregister(
        self, key_id: str, tunnel: "GatewayTunnel" | None = None
    ) -> None:
        """Remove ``key_id`` without letting a stale connection remove its successor."""

        async with self._lock:
            current = self._tunnels.get(key_id)
            if current is not None and (tunnel is None or current is tunnel):
                self._tunnels.pop(key_id, None)

    async def get(self, key_id: str) -> "GatewayTunnel" | None:
        async with self._lock:
            tunnel = self._tunnels.get(key_id)
            if tunnel is None or tunnel.closed:
                if tunnel is not None:
                    self._tunnels.pop(key_id, None)
                return None
            return tunnel

    async def require(self, key_id: str) -> "GatewayTunnel":
        tunnel = await self.get(key_id)
        if tunnel is None:
            raise TunnelError(ErrorCode.DEVICE_OFFLINE, "device is offline")
        return tunnel

    async def is_online(self, key_id: str) -> bool:
        return await self.get(key_id) is not None

    async def close_key(self, key_id: str) -> bool:
        """Atomically detach and close only the current tunnel for ``key_id``.

        Detaching under the registry lock lets a successor register while the
        old socket is being closed.  The old tunnel's identity-checked cleanup
        therefore cannot remove that successor.
        """

        async with self._lock:
            tunnel = self._tunnels.pop(key_id, None)
        if tunnel is None:
            return False
        with contextlib.suppress(Exception):
            await asyncio.wait_for(
                tunnel.close(
                    error=TunnelError(
                        ErrorCode.KEY_REVOKED, "access key was revoked"
                    )
                ),
                timeout=_TUNNEL_CLOSE_TIMEOUT_SECONDS,
            )
        return True

    async def attach(
        self,
        key_id: str,
        websocket: Any,
        *,
        limits: ProtocolLimits | None = None,
        hello_timeout: float = 5.0,
        authorize: Callable[[], Awaitable[bool]] | None = None,
    ) -> "GatewayTunnel":
        """Perform hello/ready and atomically attach an accepted WebSocket."""

        return await GatewayTunnel.accept(
            websocket,
            key_id=key_id,
            registry=self,
            limits=limits,
            hello_timeout=hello_timeout,
            authorize=authorize,
        )


class GatewayTunnel:
    """Multiplex HTTP requests and browser WebSockets over one client socket."""

    def __init__(
        self,
        websocket: Any,
        *,
        limits: ProtocolLimits | None = None,
        connection_id: str | None = None,
        key_id: str | None = None,
        registry: TunnelRegistry | None = None,
    ) -> None:
        self.websocket = websocket
        self.limits = limits or ProtocolLimits()
        self.connection_id = connection_id or secrets.token_urlsafe(24)
        self.key_id = key_id
        self._registry = registry
        self._send_lock = asyncio.Lock()
        self._states: dict[str, _HTTPState | _WSState] = {}
        self._reader_task: asyncio.Task[None] | None = None
        self._closed = asyncio.Event()
        self._close_error: BaseException | None = None
        self._http_inflight = 0
        self._control_tasks: set[asyncio.Task[None]] = set()
        self._ws_cleanup_count = 0
        self._credit_pump = CreditPump(
            self._send,
            max_streams=self.limits.max_inflight_http + self.limits.max_browser_websockets,
            send_timeout=self.limits.upstream_connect_timeout,
        )
        self._credit_task: asyncio.Task[None] | None = None

    @property
    def closed(self) -> bool:
        return self._closed.is_set() or bool(getattr(self.websocket, "closed", False))

    @classmethod
    async def accept(
        cls,
        websocket: Any,
        *,
        key_id: str | None = None,
        registry: TunnelRegistry | None = None,
        limits: ProtocolLimits | None = None,
        hello_timeout: float = 5.0,
        authorize: Callable[[], Awaitable[bool]] | None = None,
    ) -> "GatewayTunnel":
        """Receive a valid hello, claim the key, send ready, and start dispatching."""

        try:
            message = await asyncio.wait_for(websocket.receive(), hello_timeout)
            hello = _decode_ws_message(message)
            if hello["type"] != "hello":
                raise ProtocolError("first tunnel frame must be hello")
            if CREDIT_WINDOW_CAPABILITY not in hello["capabilities"]:
                await _send_direct_error(websocket, ErrorCode.PROTOCOL_ERROR.value,
                                         "credit-window-v1 capability required")
                raise ProtocolError("credit-window-v1 capability required")
        except BaseException as exc:
            if isinstance(exc, ProtocolError):
                await _send_direct_error(websocket, exc.code.value, str(exc))
            with contextlib.suppress(Exception):
                await websocket.close()
            raise

        if authorize is not None:
            try:
                authorized = await authorize()
            except BaseException:
                with contextlib.suppress(Exception):
                    await websocket.close()
                raise
            if not authorized:
                error = TunnelError(
                    ErrorCode.KEY_REVOKED,
                    "access key is no longer active",
                )
                await _send_direct_error(websocket, error.code, str(error))
                with contextlib.suppress(Exception):
                    await websocket.close()
                raise error

        tunnel = cls(
            websocket,
            limits=limits,
            key_id=key_id,
            registry=registry,
        )
        if registry is not None:
            if key_id is None:
                raise ValueError("key_id is required when using a registry")
            try:
                await registry.register(key_id, tunnel)
            except TunnelError as exc:
                await _send_direct_error(websocket, exc.code, str(exc))
                with contextlib.suppress(Exception):
                    await websocket.close()
                raise

            # Close the narrow revoke race after the pre-register check.  If
            # revoke ran before register(), close_key() saw no tunnel and this
            # post-register verification removes it.  If revoke runs after
            # register(), close_key() sees this exact tunnel instead.
            if authorize is not None:
                try:
                    authorized = await authorize()
                except BaseException:
                    await registry.unregister(key_id, tunnel)
                    with contextlib.suppress(Exception):
                        await websocket.close()
                    raise
                if not authorized:
                    error = TunnelError(
                        ErrorCode.KEY_REVOKED,
                        "access key is no longer active",
                    )
                    await registry.unregister(key_id, tunnel)
                    await tunnel.close(error=error)
                    raise error

        try:
            await tunnel._send(
                {
                    "type": "ready",
                    "protocol_version": 1,
                    "connection_id": tunnel.connection_id,
                    "limits": tunnel.limits.to_wire(),
                    "capabilities": [cap for cap in ("http", "websocket", CREDIT_WINDOW_CAPABILITY)
                                     if cap in hello["capabilities"]],
                }
            )
        except BaseException:
            if registry is not None and key_id is not None:
                await registry.unregister(key_id, tunnel)
            raise

        tunnel._reader_task = asyncio.create_task(
            tunnel._read_loop(), name=f"gateway-tunnel-{tunnel.connection_id}"
        )
        tunnel._start_credit_pump()
        return tunnel

    def _start_credit_pump(self) -> None:
        if self._credit_task is None:
            self._credit_task = asyncio.create_task(self._run_credit_pump())

    async def _run_credit_pump(self) -> None:
        try:
            await self._credit_pump.run()
        except asyncio.CancelledError:
            raise
        except Exception:
            await self.close(error=TunnelError(ErrorCode.DEVICE_OFFLINE, "credit transport failed"))

    def _register_flow(self, stream_id: str, state: _HTTPState | _WSState) -> None:
        self._credit_pump.register(stream_id)
        self._states[stream_id] = state
        self._start_credit_pump()

    def _release_flow(self, stream_id: str, state: _HTTPState | _WSState) -> None:
        state.send_window.close(state.terminal if isinstance(state.terminal, BaseException)
                                else TunnelError(ErrorCode.UPSTREAM_REJECTED, "stream closed"))
        state.receive_window.close()
        while not state.queue.empty():
            state.queue.get_nowait()
        if self._states.get(stream_id) is state:
            self._states.pop(stream_id, None)
            self._credit_pump.discard(stream_id)

    def _delivered(self, stream_id: str, state: _HTTPState | _WSState, seq: int) -> None:
        if self._states.get(stream_id) is state:
            self._credit_pump.mark(stream_id, state.receive_window.delivered(seq))

    async def wait_closed(self) -> None:
        await self._closed.wait()

    async def request(
        self,
        method: str,
        target: str,
        *,
        headers: Headers = (),
        body: bytes | bytearray | memoryview | AsyncIterable[bytes] | None = None,
        timeout: float | None = None,
    ) -> TunnelHTTPResponse:
        """Send one HTTP exchange and wait for its complete response."""

        async with await self.stream_request(
            method, target, headers=headers, body=body, timeout=timeout
        ) as response:
            chunks = [chunk async for chunk in response]
            return TunnelHTTPResponse(response.status, response.headers, b"".join(chunks))

    async def stream_request(
        self, method: str, target: str, *, headers: Headers = (),
        body: bytes | bytearray | memoryview | AsyncIterable[bytes] | None = None,
        timeout: float | None = None,
    ) -> TunnelHTTPStreamResponse:
        self._ensure_open()
        # No await or body iteration before admission is acquired.
        if self._http_inflight >= self.limits.max_inflight_http:
            raise TunnelHTTPBusyError()
        self._http_inflight += 1
        loop = asyncio.get_running_loop()
        stream_id = _new_stream_id()
        state = _HTTPState(loop.create_future())
        response = TunnelHTTPStreamResponse(self, stream_id, state)
        state.response = response
        self._register_flow(stream_id, state)
        duration = timeout if timeout is not None else self.limits.http_timeout
        absolute_deadline = loop.time() + duration
        response._timer = loop.call_later(
            duration, self._fail_http, stream_id, state,
            TunnelError(ErrorCode.UPSTREAM_TIMEOUT, "upstream request timed out"),
        )

        async def upload() -> None:
            iterator = _iterate_chunks(body, self.limits.max_chunk_bytes).__aiter__()
            try:
                await self._send({
                    "type": "http.request.start", "stream_id": stream_id,
                    "method": method, "target": target, "headers": _headers_to_wire(headers),
                })
                sent = 0
                while True:
                    reservation = await state.send_window.reserve(deadline=absolute_deadline)
                    try:
                        chunk = await anext(iterator, None)
                        if chunk is None:
                            break
                        sent += len(chunk)
                        if sent > self.limits.max_request_body:
                            raise TunnelError(ErrorCode.LIMIT_EXCEEDED, "HTTP request body is too large")
                        await self._send(make_chunk(stream_id, chunk, seq=reservation.commit()))
                    finally:
                        reservation.release()
                await self._send({"type": "stream.end", "stream_id": stream_id,
                                  "last_seq": state.send_window.sent_seq})
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                failure = exc if isinstance(exc, TunnelError) else TunnelError(
                    ErrorCode.UPSTREAM_TIMEOUT if isinstance(exc, TimeoutError) else
                    ErrorCode.PROTOCOL_ERROR if isinstance(exc, ProtocolError) else
                    ErrorCode.DEVICE_OFFLINE, "HTTP upload interrupted")
                self._fail_http(stream_id, state, failure)
            finally:
                await iterator.aclose()

        response._upload = asyncio.create_task(upload())
        try:
            head = await state.head
            if state.terminal is not None:
                raise state.terminal
            response.status = head["status"]
            response.headers = tuple((name, value) for name, value in head["headers"])
            return response
        except BaseException:
            await response.aclose()
            raise

    async def forward_http(self, *args: Any, **kwargs: Any) -> TunnelHTTPResponse:
        """Compatibility alias emphasizing that the request crosses the tunnel."""

        return await self.request(*args, **kwargs)

    async def ws_connect(
        self,
        target: str,
        *,
        headers: Headers = (),
        protocols: Iterable[str] = (),
        timeout: float | None = None,
    ) -> "GatewayWebSocket":
        """Open an upstream WebSocket and wait for accept/reject."""

        self._ensure_open()
        ws_count = sum(isinstance(state, _WSState) for state in self._states.values())
        if ws_count + self._ws_cleanup_count >= self.limits.max_browser_websockets:
            raise TunnelError(ErrorCode.LIMIT_EXCEEDED, "too many browser WebSockets")

        stream_id = _new_stream_id()
        loop = asyncio.get_running_loop()
        state = _WSState(loop.create_future())
        self._register_flow(stream_id, state)
        deadline = timeout if timeout is not None else self.limits.upstream_connect_timeout
        try:
            await self._send(
                {
                    "type": "ws.open",
                    "stream_id": stream_id,
                    "target": target,
                    "headers": _headers_to_wire(headers),
                    "protocols": list(protocols),
                }
            )
            async with asyncio.timeout(deadline):
                accepted = await state.accepted
            return GatewayWebSocket(self, stream_id, state, accepted)
        except TimeoutError as exc:
            error = TunnelError(ErrorCode.UPSTREAM_TIMEOUT, "WebSocket open timed out")
            self._fail_ws(stream_id, state, error)
            if state.cleanup is not None:
                await asyncio.shield(state.cleanup)
            raise error from exc
        except BaseException:
            self._fail_ws(stream_id, state,
                          TunnelError(ErrorCode.UPSTREAM_REJECTED, "WebSocket open interrupted"))
            if state.cleanup is not None:
                await asyncio.shield(state.cleanup)
            raise

    async def open_websocket(self, *args: Any, **kwargs: Any) -> "GatewayWebSocket":
        return await self.ws_connect(*args, **kwargs)

    async def close(self, *, error: BaseException | None = None) -> None:
        if self._reader_task is asyncio.current_task():
            return
        if isinstance(error, TunnelError) and error.code == ErrorCode.KEY_REVOKED.value:
            with contextlib.suppress(asyncio.TimeoutError, Exception):
                await asyncio.wait_for(
                    _send_direct_error(self.websocket, error.code, str(error)),
                    timeout=_CONNECTION_ERROR_SEND_TIMEOUT_SECONDS,
                )
        await self._mark_closed(
            error or TunnelError(ErrorCode.DEVICE_OFFLINE, "tunnel closed")
        )
        with contextlib.suppress(Exception):
            await self.websocket.close()
        task = self._reader_task
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        await self._mark_closed(
            error or TunnelError(ErrorCode.DEVICE_OFFLINE, "tunnel closed")
        )

    def _fail_http(self, stream_id: str, state: _HTTPState, error: BaseException) -> None:
        if state.terminal is not None:
            return
        state.terminal = error
        state.failed.set()
        if not state.head.done():
            state.head.set_exception(error)
            state.head.exception()  # Also safe if the caller was cancelled before awaiting head.
        state.changed.set()
        if state.response is not None:
            state.response._finish(cancel=True)

    def _dispatch_http(self, stream_id: str, state: _HTTPState, item: dict[str, Any]) -> None:
        if state.terminal is not None:
            return
        try:
            kind = item["type"]
            if kind == "stream.credit":
                state.send_window.apply_credit(item["consumed"])
                return
            if kind == "cancel":
                raise TunnelError(ErrorCode.UPSTREAM_REJECTED, "peer cancelled HTTP stream")
            if state.ended:
                raise TunnelError(ErrorCode.PROTOCOL_ERROR, "HTTP frame after end")
            if kind == "http.error":
                raise TunnelError(item["code"], item["message"])
            if kind == "http.response.start":
                if state.head.done():
                    raise TunnelError(ErrorCode.PROTOCOL_ERROR, "duplicate HTTP response start")
                state.head.set_result(item)
            elif kind in {"stream.data", "stream.end"}:
                if not state.head.done():
                    raise TunnelError(ErrorCode.PROTOCOL_ERROR, "HTTP body before response start")
                if kind == "stream.end":
                    state.receive_window.end(item["last_seq"])
                    state.ended = True
                else:
                    chunk = decode_chunk(item)
                    state.size += len(chunk)
                    if len(chunk) > self.limits.max_chunk_bytes or state.size > self.limits.max_response_body:
                        raise TunnelError(ErrorCode.LIMIT_EXCEEDED, "HTTP response body is too large")
                    state.receive_window.accept(item["seq"])
                    state.queue.put_nowait(ReceivedChunk(chunk, item["seq"],
                        lambda seq: self._delivered(stream_id, state, seq)))
            else:
                raise TunnelError(ErrorCode.PROTOCOL_ERROR, "unexpected HTTP stream frame")
            state.changed.set()
        except asyncio.QueueFull:
            self._fail_http(stream_id, state, TunnelError(
                ErrorCode.LIMIT_EXCEEDED, "HTTP response consumer is too slow"))
        except (TunnelError, ProtocolError) as exc:
            self._fail_http(stream_id, state, TunnelError(exc.code, str(exc)))

    def _spawn_control(self, coroutine: Any) -> asyncio.Task[None]:
        task = asyncio.create_task(coroutine)
        self._control_tasks.add(task)
        def done(completed: asyncio.Task[None]) -> None:
            self._control_tasks.discard(completed)
            if not completed.cancelled():
                completed.exception()
        task.add_done_callback(done)
        return task

    async def _read_loop(self) -> None:
        failure: BaseException = TunnelError(ErrorCode.DEVICE_OFFLINE, "tunnel disconnected")
        try:
            async for raw in self.websocket:
                try:
                    message = _decode_ws_message(raw)
                except ProtocolError as exc:
                    if self._isolate_invalid_stream_frame(raw, exc):
                        continue
                    raise
                stream_id = message.get("stream_id")
                if not isinstance(stream_id, str):
                    raise ProtocolError("unexpected connection-level tunnel frame")
                state = self._states.get(stream_id)
                if state is None:
                    # A late response to timeout/cancel is harmless and must not kill
                    # unrelated streams on the shared tunnel.
                    continue
                if isinstance(state, _HTTPState):
                    self._dispatch_http(stream_id, state, message)
                else:
                    try:
                        self._dispatch_ws(state, message)
                    except ProtocolError as exc:
                        self._fail_ws(stream_id, state, TunnelError(exc.code, str(exc)))
        except asyncio.CancelledError:
            failure = TunnelError(ErrorCode.DEVICE_OFFLINE, "tunnel closed")
            raise
        except BaseException as exc:
            failure = (
                TunnelError(exc.code, str(exc))
                if isinstance(exc, ProtocolError)
                else TunnelError(ErrorCode.DEVICE_OFFLINE, "tunnel disconnected")
            )
        finally:
            await self._mark_closed(failure)

    def _isolate_invalid_stream_frame(self, raw: Any, error: ProtocolError) -> bool:
        """Keep a malformed, bounded stream payload from killing other streams.

        Routing is recovered only from a JSON object with a known stream frame
        type. Invalid JSON, connection frames and oversized envelopes remain
        connection failures. No invalid payload is ever delivered downstream.
        """
        payload = getattr(raw, "data", None)
        if getattr(raw, "type", None) != WSMsgType.TEXT or not isinstance(payload, str):
            return False
        if len(payload.encode("utf-8")) > MAX_CONTROL_FRAME:
            return False
        try:
            envelope = json.loads(payload)
        except (ValueError, TypeError):
            return False
        if not isinstance(envelope, dict):
            return False
        kind, stream_id = envelope.get("type"), envelope.get("stream_id")
        if not isinstance(kind, str) or kind not in STREAM_MESSAGE_TYPES or not isinstance(stream_id, str):
            return False
        state = self._states.get(stream_id)
        if state is None:
            return True  # Late malformed data cannot revive a released stream.
        failure = TunnelError(error.code, str(error))
        if isinstance(state, _HTTPState):
            self._fail_http(stream_id, state, failure)
        else:
            self._fail_ws(stream_id, state, failure)
        return True

    def _dispatch_ws(self, state: _WSState, message: dict[str, Any]) -> None:
        if state.terminal is not None:
            return
        message_type = message["type"]
        if message_type == "stream.credit":
            state.send_window.apply_credit(message["consumed"])
            return
        if message_type == "cancel":
            self._fail_ws(message["stream_id"], state,
                TunnelError(ErrorCode.UPSTREAM_REJECTED, "peer cancelled WebSocket"), notify=False)
            return
        if message_type == "ws.accept":
            if state.accepted.done():
                raise ProtocolError("duplicate WebSocket accept")
            state.accepted.set_result(message)
            return
        if message_type == "ws.reject":
            error = TunnelError(message["code"], message["message"])
            self._fail_ws(message["stream_id"], state, error)
            return
        if message_type == "ws.message":
            if not state.accepted.done():
                raise ProtocolError("WebSocket message before accept")
            kind = message["kind"]
            data: str | bytes
            if kind == "text":
                data = message["text"]
                size = len(data.encode("utf-8"))
            else:
                data = decode_chunk(message)
                size = len(data)
            if size > self.limits.max_ws_message:
                raise ProtocolError(
                    "WebSocket message is too large",
                    ErrorCode.LIMIT_EXCEEDED,
                )
            try:
                state.receive_window.accept(message["seq"])
                state.queue.put_nowait(ReceivedWSMessage(
                    TunnelWSMessage(kind=kind, data=data), message["seq"],
                    lambda seq: self._delivered(message["stream_id"], state, seq)))
            except asyncio.QueueFull:
                self._fail_ws(message["stream_id"], state, TunnelError(
                    ErrorCode.LIMIT_EXCEEDED, "WebSocket consumer is too slow"))
            state.changed.set()
            return
        if message_type == "ws.close":
            if not state.accepted.done():
                self._fail_ws(message["stream_id"], state,
                    TunnelError(ErrorCode.UPSTREAM_REJECTED, "WebSocket closed before accept"))
            else:
                state.terminal = TunnelWSMessage(
                        kind="close",
                        code=message.get("code", 1000),
                        reason=message.get("reason", ""),
                )
                state.send_window.close(TunnelError(ErrorCode.UPSTREAM_REJECTED, "WebSocket closed"))
                state.changed.set()
            return
        raise ProtocolError("unexpected WebSocket stream frame")

    def _fail_ws(self, stream_id: str, state: _WSState, error: BaseException, *, notify: bool = True) -> None:
        if isinstance(state.terminal, BaseException):
            return
        state.terminal = error
        state.failed.set()
        state.changed.set()
        if not state.accepted.done():
            state.accepted.set_exception(error)
            state.accepted.exception()
        self._release_flow(stream_id, state)
        if notify and state.cleanup is None and not self.closed:
            self._ws_cleanup_count += 1
            async def cleanup() -> None:
                try:
                    await self._best_effort_cancel(stream_id, "WebSocket stream failed")
                finally:
                    self._ws_cleanup_count -= 1
            state.cleanup = self._spawn_control(cleanup())

    async def _send(self, message: Mapping[str, Any]) -> None:
        self._ensure_open()
        payload = encode_message(message)
        async with self._send_lock:
            await self.websocket.send_str(payload)

    async def _best_effort_cancel(self, stream_id: str, reason: str) -> None:
        with contextlib.suppress(Exception):
            async with asyncio.timeout(0.5):
                await self._send(
                    {"type": "cancel", "stream_id": stream_id, "reason": reason[:256]}
                )

    def _ensure_open(self) -> None:
        if self.closed:
            error = self._close_error
            if isinstance(error, BaseException):
                raise TunnelError(ErrorCode.DEVICE_OFFLINE, str(error)) from error
            raise TunnelError(ErrorCode.DEVICE_OFFLINE, "device is offline")

    async def _mark_closed(self, error: BaseException) -> None:
        if self._closed.is_set():
            return
        self._close_error = error
        self._closed.set()
        for stream_id, state in tuple(self._states.items()):
            if isinstance(state, _HTTPState):
                self._fail_http(stream_id, state, error)
            else:
                self._fail_ws(stream_id, state, error, notify=False)
        self._states.clear()
        await self._credit_pump.close()
        if self._credit_task is not None and self._credit_task is not asyncio.current_task():
            await asyncio.gather(self._credit_task, return_exceptions=True)
        if self._control_tasks:
            await asyncio.gather(*tuple(self._control_tasks), return_exceptions=True)
        if self._registry is not None and self.key_id is not None:
            await self._registry.unregister(self.key_id, self)


class GatewayWebSocket:
    """Gateway-facing handle for one multiplexed upstream WebSocket."""

    def __init__(
        self,
        tunnel: GatewayTunnel,
        stream_id: str,
        state: _WSState,
        accepted: dict[str, Any],
    ) -> None:
        self._tunnel = tunnel
        self.stream_id = stream_id
        self._state = state
        self.protocol: str | None = accepted.get("protocol")
        self.headers = tuple((name, value) for name, value in accepted["headers"])
        self.closed = False
        self._previous: ReceivedWSMessage | None = None

    async def reserve_send(self, deadline: float | None = None) -> Reservation:
        """Reserve before reading a browser message; None never expires idle."""
        self._ensure_writable()
        return await self._state.send_window.reserve(deadline=deadline)

    async def send_str(self, text: str, *, reservation: Reservation | None = None) -> None:
        await self._send_data("text", text, reservation)

    async def send_text(self, text: str) -> None:
        await self.send_str(text)

    async def send_bytes(self, data: bytes, *, reservation: Reservation | None = None) -> None:
        await self._send_data("binary", data, reservation)

    async def _send_data(self, kind: str, data: str | bytes, reservation: Reservation | None) -> None:
        committed = False
        try:
            self._ensure_writable()
            if not isinstance(data, str if kind == "text" else bytes):
                raise TypeError("invalid WebSocket payload type")
            size = len(data.encode("utf-8")) if isinstance(data, str) else len(data)
            if size > self._tunnel.limits.max_ws_message:
                raise TunnelError(ErrorCode.LIMIT_EXCEEDED, "WebSocket message is too large")
            if reservation is None:
                reservation = await self.reserve_send(
                    asyncio.get_running_loop().time() + self._tunnel.limits.http_timeout)
            self._ensure_writable()
            seq = reservation.commit()
            committed = True
            message = ({"type": "ws.message", "stream_id": self.stream_id,
                        "kind": "text", "text": data, "seq": seq}
                       if kind == "text" else make_ws_data(self.stream_id, "binary", data, seq=seq))
            async with asyncio.timeout(self._tunnel.limits.http_timeout):
                await self._tunnel._send(message)
        except BaseException as exc:
            if committed or isinstance(exc, TimeoutError):
                self._tunnel._fail_ws(self.stream_id, self._state, TunnelError(
                    ErrorCode.UPSTREAM_TIMEOUT if isinstance(exc, TimeoutError) else
                    ErrorCode.DEVICE_OFFLINE, "WebSocket send interrupted"))
            raise
        finally:
            if reservation is not None:
                reservation.release()

    async def send_binary(self, data: bytes) -> None:
        await self.send_bytes(data)

    def _ensure_writable(self) -> None:
        terminal = self._state.terminal
        if isinstance(terminal, BaseException):
            raise terminal
        if self.closed or terminal is not None:
            raise TunnelError(ErrorCode.UPSTREAM_REJECTED, "WebSocket stream is closed")

    async def wait_failed(self) -> None:
        """Allow the browser relay owner to abort a blocked downstream write."""
        await self._state.failed.wait()

    async def receive(self, *, timeout: float | None = None) -> TunnelWSMessage:
        if self._previous is not None:
            self._previous.delivered()
            self._previous = None
        lease = await self.receive_message(timeout=timeout)
        self._previous = lease
        return lease.message

    async def receive_message(self, *, timeout: float | None = None) -> ReceivedWSMessage:
        async def next_message() -> ReceivedWSMessage | BaseException:
            state = self._state
            while True:
                if isinstance(state.terminal, BaseException):
                    return state.terminal
                if not state.queue.empty():
                    return state.queue.get_nowait()
                if state.terminal is not None:
                    return ReceivedWSMessage(state.terminal, None, lambda seq: None)
                state.changed.clear()
                await state.changed.wait()
        waiter = next_message()
        item = await waiter if timeout is None else await asyncio.wait_for(waiter, timeout)
        if isinstance(item, BaseException):
            raise item
        if item.message.kind == "close":
            self.closed = True
            self._tunnel._release_flow(self.stream_id, self._state)
        return item

    async def close(self, *, code: int = 1000, reason: str = "") -> None:
        if self.closed:
            return
        self.closed = True
        if isinstance(self._state.terminal, BaseException):
            if self._state.cleanup is not None:
                await asyncio.shield(self._state.cleanup)
            return
        self._state.terminal = TunnelWSMessage(kind="close", code=code, reason=reason)
        self._state.send_window.close(TunnelError(ErrorCode.UPSTREAM_REJECTED, "WebSocket closed"))
        self._state.receive_window.close()
        self._state.changed.set()
        try:
            async with asyncio.timeout(0.5):
                await self._tunnel._send({
                    "type": "ws.close",
                    "stream_id": self.stream_id,
                    "code": code,
                    "reason": reason,
                })
        finally:
            self._tunnel._release_flow(self.stream_id, self._state)

    async def __aenter__(self) -> "GatewayWebSocket":
        return self

    async def __aexit__(self, *_exc_info: object) -> None:
        await self.close()


def _new_stream_id() -> str:
    return secrets.token_urlsafe(18)


def _headers_to_wire(headers: Headers) -> list[list[str]]:
    items = headers.items() if isinstance(headers, Mapping) else headers
    return [[name, value] for name, value in items]


async def _iterate_body(
    body: bytes | bytearray | memoryview | AsyncIterable[bytes] | None,
) -> AsyncIterable[bytes]:
    if body is None:
        return
    if isinstance(body, (bytes, bytearray, memoryview)):
        data = bytes(body)
        if data:
            yield data
        return
    iterator = body.__aiter__()
    try:
        async for block in iterator:
            if not isinstance(block, bytes):
                raise TypeError("HTTP body chunks must be bytes")
            if block:
                yield block
    finally:
        close = getattr(iterator, "aclose", None)
        if close is not None:
            await close()


async def _iterate_chunks(
    body: bytes | bytearray | memoryview | AsyncIterable[bytes] | None,
    chunk_size: int,
) -> AsyncIterable[bytes]:
    iterator = _iterate_body(body).__aiter__()
    try:
        async for block in iterator:
            for chunk in chunk_bytes(block, chunk_size):
                yield chunk
    finally:
        await iterator.aclose()


def _decode_ws_message(raw: Any) -> dict[str, Any]:
    if getattr(raw, "type", None) != WSMsgType.TEXT:
        raise ProtocolError("tunnel transport accepts text frames only")
    return decode_message(raw.data)


async def _send_direct_error(websocket: Any, code: str, message: str) -> None:
    payload = encode_message({"type": "error", "code": code, "message": message[:256]})
    with contextlib.suppress(Exception):
        await websocket.send_str(payload)
