"""Stage 1 executable specification for the smallest useful gateway loop.

Production code does not exist yet.  The import seam below intentionally names
the two public classes this test expects.  Until those classes are implemented,
the full E2E fails at the seam with a focused message instead of being skipped
or replaced by an in-test tunnel.

Expected production interface
-----------------------------

``app.main.GatewayApp``
    ``GatewayApp(data_dir=Path)``
    ``await start(host="127.0.0.1", port=0)``
    ``base_url: str``
    ``await create_user(username=..., password=..., must_change_password=False)``
    ``await create_access_key(owner_username=..., label=...)`` returning either
    the one-time plaintext key string or an object with ``plaintext``/``key``
    and optional ``key_id``
    ``await stop()``

``client.tunnel_client.TunnelClient``
    ``TunnelClient(gateway_url=..., access_key=..., upstream_url=...)``
    ``await start()``
    ``await wait_until_ready(timeout=5.0)``
    ``await stop()``

Authentication failures from ``wait_until_ready`` (or ``start``) expose a
stable ``code`` attribute with value ``KEY_INVALID``.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import tempfile
import unittest
from contextlib import AsyncExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, cast

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType
from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient

try:
    from tests.fixtures.fake_h5 import FAKE_H5_MARKER, FakeH5Server
except ModuleNotFoundError as error:
    # ``unittest discover -s tests`` imports this module as
    # ``e2e.test_skeleton`` and places ``tests/`` on sys.path. This fallback
    # also avoids an unrelated site-packages package named ``tests`` masking
    # the repository's namespace-package directory.
    if error.name not in {
        "tests",
        "tests.fixtures",
        "tests.fixtures.fake_h5",
    }:
        raise
    from fixtures.fake_h5 import FAKE_H5_MARKER, FakeH5Server


USERNAME = "alice"
PASSWORD = "Stage1-only password 9! river glass"
HTTP_TIMEOUT = ClientTimeout(total=5.0)
CSRF_INPUT_RE = re.compile(
    r'name=["\']csrf_token["\'][^>]*value=["\']([^"\']+)["\']',
    re.IGNORECASE,
)


class _GatewayAppProtocol(Protocol):
    base_url: str

    async def start(self, *, host: str, port: int) -> object: ...

    async def create_user(
        self,
        *,
        username: str,
        password: str,
        must_change_password: bool,
    ) -> object: ...

    async def create_access_key(
        self,
        *,
        owner_username: str,
        label: str,
    ) -> object: ...

    async def stop(self) -> object: ...


class _TunnelClientProtocol(Protocol):
    async def start(self) -> object: ...

    async def wait_until_ready(self, *, timeout: float) -> object: ...

    async def stop(self) -> object: ...


@dataclass(frozen=True)
class _RuntimeTypes:
    gateway_app: type[_GatewayAppProtocol]
    tunnel_client: type[_TunnelClientProtocol]


@dataclass(frozen=True)
class _CreatedKey:
    plaintext: str
    key_id: str


def _load_runtime_types() -> _RuntimeTypes:
    return _RuntimeTypes(
        gateway_app=cast(type[_GatewayAppProtocol], GatewayApp),
        tunnel_client=cast(type[_TunnelClientProtocol], TunnelClient),
    )


async def _await_if_needed(value: object) -> object:
    if inspect.isawaitable(value):
        return await value
    return value


def _normalize_created_key(value: object) -> _CreatedKey:
    if isinstance(value, str):
        plaintext = value
        explicit_key_id = None
    else:
        plaintext = getattr(value, "plaintext", None) or getattr(value, "key", None)
        explicit_key_id = getattr(value, "key_id", None)
    if not isinstance(plaintext, str):
        raise AssertionError(
            "GatewayApp.create_access_key() must return the one-time plaintext "
            "key as str or as an object with .plaintext/.key"
        )
    if "." not in plaintext:
        raise AssertionError("access key must use cgk_<key_id>.<secret> format")
    parsed_key_id, secret = plaintext.split(".", 1)
    if not parsed_key_id.startswith("cgk_") or not secret:
        raise AssertionError("access key must use cgk_<key_id>.<secret> format")
    if explicit_key_id is not None and explicit_key_id != parsed_key_id:
        raise AssertionError("returned key_id does not match the plaintext key prefix")
    return _CreatedKey(plaintext=plaintext, key_id=parsed_key_id)


def _wrong_secret_for(access_key: str) -> str:
    key_id, secret = access_key.split(".", 1)
    replacement = "A" if not secret.startswith("A") else "B"
    return f"{key_id}.{replacement}{secret[1:]}"


def _csrf_from_html(html: str) -> str:
    match = CSRF_INPUT_RE.search(html)
    if match is None:
        raise AssertionError(
            "GET /gateway/login must render a hidden csrf_token input"
        )
    return match.group(1)


def _csrf_from_devices_response(
    payload: dict[str, object], response_headers: Any
) -> str:
    token = payload.get("csrf_token") or response_headers.get("X-CSRF-Token")
    if not isinstance(token, str) or not token:
        raise AssertionError(
            "GET /gateway/devices must return a session CSRF token in the "
            "csrf_token JSON field or X-CSRF-Token header"
        )
    return token


async def _assert_event_message(socket: Any) -> None:
    message = await socket.receive(timeout=5.0)
    if message.type != WSMsgType.TEXT:
        raise AssertionError(f"expected event TEXT frame, received {message.type!r}")
    payload = json.loads(message.data)
    if payload != {"type": "counter_changed", "value": 1}:
        raise AssertionError(f"unexpected operation event: {payload!r}")


async def _wait_for_offline(
    browser: ClientSession,
    gateway_url: str,
    *,
    timeout: float = 5.0,
) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    last_observation = "no response"
    while asyncio.get_running_loop().time() < deadline:
        try:
            async with browser.get(f"{gateway_url}/") as response:
                body = await response.text()
                last_observation = f"status={response.status}, body={body[:200]!r}"
                if response.status == 503:
                    try:
                        payload = json.loads(body)
                    except json.JSONDecodeError as error:
                        raise AssertionError(
                            "offline response must be JSON with error DEVICE_OFFLINE"
                        ) from error
                    if payload.get("error") != "DEVICE_OFFLINE":
                        raise AssertionError(
                            f"unexpected offline error payload: {payload!r}"
                        )
                    return
        except OSError as error:
            last_observation = f"gateway request failed: {error!r}"
        await asyncio.sleep(0.05)
    raise AssertionError(
        "selected device did not become 503 DEVICE_OFFLINE within "
        f"{timeout:.1f}s; last observation: {last_observation}"
    )


class FakeH5FixtureTests(unittest.IsolatedAsyncioTestCase):
    async def test_operation_event_and_echo_contract(self) -> None:
        """Prove the fixture itself before using it as tunnel evidence."""

        async with FakeH5Server() as fake_h5:
            async with ClientSession(timeout=HTTP_TIMEOUT) as client:
                async with client.get(f"{fake_h5.base_url}/") as response:
                    self.assertEqual(200, response.status)
                    self.assertIn(FAKE_H5_MARKER, await response.text())

                async with client.ws_connect(f"{fake_h5.base_url}/ws/events") as events:
                    async with client.post(
                        f"{fake_h5.base_url}/api/counter/increment"
                    ) as response:
                        self.assertEqual(200, response.status)
                        self.assertEqual({"counter": 1}, await response.json())
                    await _assert_event_message(events)

                async with client.ws_connect(f"{fake_h5.base_url}/ws/echo") as echo:
                    await echo.send_str("stage-1-text")
                    text_message = await echo.receive(timeout=5.0)
                    self.assertEqual(WSMsgType.TEXT, text_message.type)
                    self.assertEqual("stage-1-text", text_message.data)

                    binary_payload = b"\x00\x01cc-haha\xff"
                    await echo.send_bytes(binary_payload)
                    binary_message = await echo.receive(timeout=5.0)
                    self.assertEqual(WSMsgType.BINARY, binary_message.type)
                    self.assertEqual(binary_payload, binary_message.data)


class Stage1SkeletonE2ETests(unittest.IsolatedAsyncioTestCase):
    async def test_login_tunnel_http_ws_disconnect_and_wrong_key(self) -> None:
        """Exercise the complete Stage 1 value loop through public interfaces."""
        await self._exercise_value_loop()

    async def test_dual_port_login_tunnel_http_ws_disconnect_and_wrong_key(self) -> None:
        await self._exercise_value_loop(device_port=0)

    async def _exercise_value_loop(self, *, device_port: int | None = None) -> None:

        runtime = _load_runtime_types()
        async with AsyncExitStack() as resources:
            temp_dir = resources.enter_context(
                tempfile.TemporaryDirectory(prefix="cc-haha-gateway-e2e-")
            )
            data_dir = Path(temp_dir) / "gateway-data"
            self.assertFalse(data_dir.exists())

            fake_h5 = FakeH5Server()
            resources.push_async_callback(fake_h5.stop)
            await fake_h5.start()

            gateway = runtime.gateway_app(data_dir=data_dir)
            resources.push_async_callback(gateway.stop)
            await _await_if_needed(
                gateway.create_user(
                    username=USERNAME,
                    password=PASSWORD,
                    must_change_password=False,
                )
            )
            created_key = _normalize_created_key(
                await _await_if_needed(
                    gateway.create_access_key(
                        owner_username=USERNAME,
                        label="fake-h5-e2e",
                    )
                )
            )
            start_options = {} if device_port is None else {"device_port": device_port}
            await _await_if_needed(gateway.start(host="127.0.0.1", port=0, **start_options))
            self.assertTrue(data_dir.is_dir(), "GatewayApp must create its data dir")

            gateway_url = gateway.base_url.rstrip("/")
            self.assertRegex(gateway_url, r"^http://127\.0\.0\.1:\d+$")
            device_url = gateway.device_base_url.rstrip("/")
            if device_port is None:
                self.assertEqual(gateway_url, device_url)
            else:
                self.assertNotEqual(gateway_url, device_url)

            tunnel = runtime.tunnel_client(
                gateway_url=device_url,
                access_key=created_key.plaintext,
                upstream_url=fake_h5.base_url,
            )
            resources.push_async_callback(tunnel.stop)
            await _await_if_needed(tunnel.start())
            await _await_if_needed(tunnel.wait_until_ready(timeout=5.0))

            # unsafe=True is required only because this test intentionally uses
            # an IP-literal loopback origin. It does not relax TLS in production.
            cookie_jar = CookieJar(unsafe=True)
            async with ClientSession(
                cookie_jar=cookie_jar,
                timeout=HTTP_TIMEOUT,
            ) as browser:
                async with browser.get(f"{gateway_url}/gateway/login") as response:
                    self.assertEqual(200, response.status)
                    login_csrf = _csrf_from_html(await response.text())

                async with browser.post(
                    f"{gateway_url}/gateway/login",
                    data={
                        "username": USERNAME,
                        "password": PASSWORD,
                        "csrf_token": login_csrf,
                    },
                    headers={"Origin": gateway_url},
                    allow_redirects=False,
                ) as response:
                    self.assertIn(response.status, {302, 303})
                    set_cookie_headers = response.headers.getall("Set-Cookie", [])
                    self.assertTrue(
                        any("httponly" in value.lower() for value in set_cookie_headers),
                        "successful login must issue an HttpOnly session cookie",
                    )

                async with browser.get(
                    f"{gateway_url}/gateway/devices",
                    headers={"Accept": "application/json"},
                ) as response:
                    self.assertEqual(200, response.status)
                    devices_payload = await response.json()
                    self.assertIsInstance(devices_payload, dict)
                    session_csrf = _csrf_from_devices_response(
                        devices_payload, response.headers
                    )
                    devices = devices_payload.get("devices")
                    self.assertIsInstance(devices, list)
                    self.assertTrue(
                        any(
                            isinstance(device, dict)
                            and device.get("key_id") == created_key.key_id
                            and device.get("online") is True
                            for device in devices
                        ),
                        "Alice must see her authenticated tunnel as online",
                    )

                async with browser.post(
                    f"{gateway_url}/gateway/devices/{created_key.key_id}/select",
                    json={"csrf_token": session_csrf},
                    headers={
                        "X-CSRF-Token": session_csrf,
                        "Origin": gateway_url,
                    },
                ) as response:
                    self.assertIn(response.status, {200, 204})

                async with browser.get(f"{gateway_url}/") as response:
                    self.assertEqual(200, response.status)
                    self.assertIn(FAKE_H5_MARKER, await response.text())

                ws_gateway_url = re.sub(r"^http", "ws", gateway_url)
                async with browser.ws_connect(
                    f"{ws_gateway_url}/ws/events",
                    origin=gateway_url,
                    compress=0,
                ) as events:
                    async with browser.post(
                        f"{gateway_url}/api/counter/increment",
                        headers={"Origin": gateway_url},
                    ) as response:
                        self.assertEqual(200, response.status)
                        self.assertEqual({"counter": 1}, await response.json())
                    await _assert_event_message(events)

                async with browser.ws_connect(
                    f"{ws_gateway_url}/ws/echo",
                    origin=gateway_url,
                    compress=0,
                ) as echo:
                    await echo.send_str("through-the-gateway")
                    text_message = await echo.receive(timeout=5.0)
                    self.assertEqual(WSMsgType.TEXT, text_message.type)
                    self.assertEqual("through-the-gateway", text_message.data)

                    binary_payload = b"\x00stage-1-binary\x80\xff"
                    await echo.send_bytes(binary_payload)
                    binary_message = await echo.receive(timeout=5.0)
                    self.assertEqual(WSMsgType.BINARY, binary_message.type)
                    self.assertEqual(binary_payload, binary_message.data)

                await _await_if_needed(tunnel.stop())
                await _wait_for_offline(browser, gateway_url)

            wrong_key_tunnel = runtime.tunnel_client(
                gateway_url=device_url,
                access_key=_wrong_secret_for(created_key.plaintext),
                upstream_url=fake_h5.base_url,
            )
            resources.push_async_callback(wrong_key_tunnel.stop)
            with self.assertRaises(Exception) as raised:
                await _await_if_needed(wrong_key_tunnel.start())
                await _await_if_needed(
                    wrong_key_tunnel.wait_until_ready(timeout=5.0)
                )
            self.assertEqual(
                "KEY_INVALID",
                getattr(raised.exception, "code", None),
                "wrong-key failure must expose stable code KEY_INVALID",
            )


if __name__ == "__main__":
    unittest.main()
