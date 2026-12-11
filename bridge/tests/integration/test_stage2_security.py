"""Stage 2 security regressions for authentication and live H5 sessions.

The tests in this module intentionally use the public HTTP interface for all
browser actions.  Narrow fault injection is used only to make concurrency and
audit-storage failures deterministic.
"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType
from yarl import URL

from cc_haha_gateway.app import GatewayApp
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
_SESSION_COOKIE = "cc_haha_session_http"
_CSRF_COOKIE = "cc_haha_csrf_http"
_ADMIN_PASSWORD = "Stage2 security admin 8! slate river"
_USER_PASSWORD = "Stage2 security user 7! amber cloud"
_CHANGED_PASSWORD = "Stage2 security changed 6! cedar field"


class Stage2SecurityRegressionTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _browser() -> ClientSession:
        return ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=_TIMEOUT)

    @asynccontextmanager
    async def _gateway(
        self, *, include_user: bool = True
    ) -> AsyncIterator[tuple[GatewayApp, object | None]]:
        with tempfile.TemporaryDirectory(prefix="cc-haha-stage2-security-") as temp:
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            user = None
            try:
                await gateway.create_user(
                    username="admin",
                    password=_ADMIN_PASSWORD,
                    is_admin=True,
                    must_change_password=False,
                )
                if include_user:
                    user = await gateway.create_user(
                        username="alice",
                        password=_USER_PASSWORD,
                        must_change_password=False,
                    )
                await gateway.start(host="127.0.0.1", port=0)
                yield gateway, user
            finally:
                await gateway.stop()

    async def _login_token(
        self, browser: ClientSession, base_url: str
    ) -> str:
        async with browser.get(f"{base_url}/gateway/login") as response:
            body = await response.text()
            self.assertEqual(200, response.status, body)
        match = _LOGIN_CSRF_RE.search(body)
        self.assertIsNotNone(match, "login page must issue a one-time CSRF token")
        return match.group(1)

    async def _login(
        self,
        browser: ClientSession,
        base_url: str,
        username: str,
        password: str,
        *,
        expected_location: str,
    ) -> None:
        token = await self._login_token(browser, base_url)
        async with browser.post(
            f"{base_url}/gateway/login",
            data={
                "username": username,
                "password": password,
                "csrf_token": token,
            },
            headers={"Origin": base_url},
            allow_redirects=False,
        ) as response:
            body = await response.text()
            self.assertEqual(303, response.status, body)
            self.assertEqual(expected_location, response.headers.get("Location"))

    def _cookie(self, browser: ClientSession, base_url: str, name: str) -> str:
        morsel = browser.cookie_jar.filter_cookies(URL(base_url)).get(name)
        self.assertIsNotNone(morsel, f"browser must hold {name}")
        return morsel.value

    async def _post_json(
        self,
        browser: ClientSession,
        base_url: str,
        path: str,
        payload: dict[str, object],
    ) -> tuple[int, dict[str, Any], list[str]]:
        csrf = self._cookie(browser, base_url, _CSRF_COOKIE)
        body = dict(payload)
        body["csrf_token"] = csrf
        async with browser.post(
            f"{base_url}{path}",
            json=body,
            headers={"Origin": base_url, "X-CSRF-Token": csrf},
            allow_redirects=False,
        ) as response:
            text = await response.text()
            parsed = json.loads(text) if text else {}
            return response.status, parsed, response.headers.getall("Set-Cookie", [])

    async def test_login_requires_exact_same_origin_before_authentication(self) -> None:
        async with self._gateway() as (gateway, _):
            base_url = gateway.base_url
            for label, origin in (
                ("missing", None),
                ("null", "null"),
                ("cross-origin", "http://attacker.invalid"),
            ):
                with self.subTest(origin=label):
                    async with self._browser() as browser:
                        token = await self._login_token(browser, base_url)
                        headers = {} if origin is None else {"Origin": origin}
                        async with browser.post(
                            f"{base_url}/gateway/login",
                            data={
                                "username": "alice",
                                "password": _USER_PASSWORD,
                                "csrf_token": token,
                            },
                            headers=headers,
                            allow_redirects=False,
                        ) as response:
                            body = await response.json()
                            self.assertEqual(403, response.status, body)
                            self.assertEqual({"error": "REQUEST_REJECTED"}, body)
                            self.assertFalse(
                                any(
                                    value.startswith(f"{_SESSION_COOKIE}=")
                                    for value in response.headers.getall(
                                        "Set-Cookie", []
                                    )
                                ),
                                "a rejected login must not issue an auth cookie",
                            )
                        self.assertIsNone(
                            browser.cookie_jar.filter_cookies(URL(base_url)).get(
                                _SESSION_COOKIE
                            )
                        )
                        async with browser.get(
                            f"{base_url}/gateway/account"
                        ) as account:
                            self.assertEqual(401, account.status)

            async with self._browser() as browser:
                await self._login(
                    browser,
                    base_url,
                    "alice",
                    _USER_PASSWORD,
                    expected_location="/gateway/devices",
                )
                session_token = self._cookie(browser, base_url, _SESSION_COOKIE)
                self.assertIsNotNone(
                    await asyncio.to_thread(
                        gateway.store.verify_session, session_token
                    )
                )

    async def test_password_version_change_between_auth_and_issue_rejects_login(
        self,
    ) -> None:
        async with self._gateway() as (gateway, user):
            self.assertIsNotNone(user)
            base_url = gateway.base_url
            authenticated = asyncio.Event()
            release_auth_result = asyncio.Event()
            original_authenticate = gateway._authenticate_login

            async def authenticate_then_pause(username: str, password: str):
                result = await original_authenticate(username, password)
                self.assertTrue(result.success)
                authenticated.set()
                await release_auth_result.wait()
                return result

            gateway._authenticate_login = authenticate_then_pause  # type: ignore[method-assign]
            try:
                async with self._browser() as browser:
                    token = await self._login_token(browser, base_url)

                    async def submit_old_password() -> tuple[int, list[str], str]:
                        async with browser.post(
                            f"{base_url}/gateway/login",
                            data={
                                "username": "alice",
                                "password": _USER_PASSWORD,
                                "csrf_token": token,
                            },
                            headers={"Origin": base_url},
                            allow_redirects=False,
                        ) as response:
                            return (
                                response.status,
                                response.headers.getall("Set-Cookie", []),
                                await response.text(),
                            )

                    pending_login = asyncio.create_task(submit_old_password())
                    await asyncio.wait_for(authenticated.wait(), timeout=5.0)
                    await asyncio.to_thread(
                        gateway.store.change_password,
                        user.id,
                        _USER_PASSWORD,
                        _CHANGED_PASSWORD,
                    )
                    release_auth_result.set()
                    status, set_cookies, body = await asyncio.wait_for(
                        pending_login, timeout=5.0
                    )

                    self.assertEqual(
                        401,
                        status,
                        "an authentication result for an obsolete password version "
                        f"must be rejected, got {status}: {body}",
                    )
                    self.assertFalse(
                        any(
                            value.startswith(f"{_SESSION_COOKIE}=")
                            for value in set_cookies
                        )
                    )
                    auth_cookie = browser.cookie_jar.filter_cookies(
                        URL(base_url)
                    ).get(_SESSION_COOKIE)
                    if auth_cookie is not None:
                        self.assertIsNone(
                            await asyncio.to_thread(
                                gateway.store.verify_session, auth_cookie.value
                            )
                        )
                    async with browser.get(
                        f"{base_url}/gateway/account"
                    ) as account:
                        self.assertEqual(401, account.status)
            finally:
                release_auth_result.set()
                gateway._authenticate_login = original_authenticate  # type: ignore[method-assign]

    async def test_audit_failure_never_turns_committed_operations_into_500(
        self,
    ) -> None:
        async with self._gateway() as (gateway, _):
            base_url = gateway.base_url
            for username in ("key-user", "change-user", "reset-user", "logout-user"):
                await gateway.create_user(
                    username=username,
                    password=_USER_PASSWORD,
                    must_change_password=False,
                )

            async with AsyncExitStack() as stack:
                admin = await stack.enter_async_context(self._browser())
                key_user = await stack.enter_async_context(self._browser())
                change_user = await stack.enter_async_context(self._browser())
                reset_user = await stack.enter_async_context(self._browser())
                logout_user = await stack.enter_async_context(self._browser())

                await self._login(
                    admin,
                    base_url,
                    "admin",
                    _ADMIN_PASSWORD,
                    expected_location="/gateway/devices",
                )
                for browser, username in (
                    (key_user, "key-user"),
                    (change_user, "change-user"),
                    (reset_user, "reset-user"),
                    (logout_user, "logout-user"),
                ):
                    await self._login(
                        browser,
                        base_url,
                        username,
                        _USER_PASSWORD,
                        expected_location="/gateway/devices",
                    )

                def fail_audit(*_args: object, **_kwargs: object) -> None:
                    raise OSError("deterministic audit sink failure")

                gateway.store.record_audit_event = fail_audit  # type: ignore[method-assign]

                status, key_payload, _ = await self._post_json(
                    key_user,
                    base_url,
                    "/gateway/keys/create",
                    {"label": "audit-failure-key"},
                )
                self.assertEqual(201, status, key_payload)
                plaintext_key = key_payload.get("access_key")
                self.assertIsInstance(plaintext_key, str)
                self.assertIsNotNone(
                    await asyncio.to_thread(
                        gateway.store.verify_access_key, plaintext_key
                    )
                )

                status, created_user, _ = await self._post_json(
                    admin,
                    base_url,
                    "/gateway/admin/users/create",
                    {"username": "created-under-audit-failure"},
                )
                self.assertEqual(201, status, created_user)
                temporary = created_user.get("temporary_password")
                self.assertIsInstance(temporary, str)
                self.assertTrue(
                    (
                        await asyncio.to_thread(
                            gateway.store.authenticate_user,
                            "created-under-audit-failure",
                            temporary,
                        )
                    ).success
                )

                reset_target = await asyncio.to_thread(
                    gateway.store.get_user_by_username, "reset-user"
                )
                self.assertIsNotNone(reset_target)
                status, reset_payload, _ = await self._post_json(
                    admin,
                    base_url,
                    f"/gateway/admin/users/{reset_target.id}/reset-password",
                    {},
                )
                self.assertEqual(200, status, reset_payload)
                reset_temporary = reset_payload.get("temporary_password")
                self.assertIsInstance(reset_temporary, str)
                self.assertTrue(
                    (
                        await asyncio.to_thread(
                            gateway.store.authenticate_user,
                            "reset-user",
                            reset_temporary,
                        )
                    ).success
                )

                status, change_payload, _ = await self._post_json(
                    change_user,
                    base_url,
                    "/gateway/change-password",
                    {
                        "current_password": _USER_PASSWORD,
                        "new_password": _CHANGED_PASSWORD,
                    },
                )
                self.assertEqual(204, status, change_payload)
                self.assertTrue(
                    (
                        await asyncio.to_thread(
                            gateway.store.authenticate_user,
                            "change-user",
                            _CHANGED_PASSWORD,
                        )
                    ).success
                )

                logout_session = self._cookie(
                    logout_user, base_url, _SESSION_COOKIE
                )
                status, logout_payload, _ = await self._post_json(
                    logout_user, base_url, "/gateway/logout", {}
                )
                self.assertEqual(204, status, logout_payload)
                self.assertIsNone(
                    await asyncio.to_thread(
                        gateway.store.verify_session, logout_session
                    )
                )

    async def _assert_websocket_revoked(
        self,
        trigger_name: str,
        trigger: Callable[
            [GatewayApp, ClientSession, ClientSession, object], Awaitable[None]
        ],
    ) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(
                tempfile.TemporaryDirectory(prefix=f"cc-haha-ws-{trigger_name}-")
            )
            fake_h5 = FakeH5Server()
            await fake_h5.start()
            stack.push_async_callback(fake_h5.stop)

            gateway = GatewayApp(data_dir=Path(temp) / "data")
            stack.push_async_callback(gateway.stop)
            await gateway.create_user(
                username="admin",
                password=_ADMIN_PASSWORD,
                is_admin=True,
                must_change_password=False,
            )
            user = await gateway.create_user(
                username="ws-user",
                password=_USER_PASSWORD,
                must_change_password=False,
            )
            key = await gateway.create_access_key(
                owner_username="ws-user", label=trigger_name
            )
            key_id = key.split(".", 1)[0]
            await gateway.start(host="127.0.0.1", port=0)

            tunnel = TunnelClient(
                gateway_url=gateway.base_url,
                access_key=key,
                upstream_url=fake_h5.base_url,
            )
            await tunnel.start()
            stack.push_async_callback(tunnel.stop)
            await tunnel.wait_until_ready(timeout=5.0)

            primary = await stack.enter_async_context(self._browser())
            actor = await stack.enter_async_context(self._browser())
            await self._login(
                primary,
                gateway.base_url,
                "ws-user",
                _USER_PASSWORD,
                expected_location="/gateway/devices",
            )
            async with primary.get(
                f"{gateway.base_url}/gateway/devices",
                headers={"Accept": "application/json"},
            ) as response:
                devices = await response.json()
                self.assertEqual(200, response.status, devices)
                csrf = devices["csrf_token"]
            async with primary.post(
                f"{gateway.base_url}/gateway/devices/{key_id}/select",
                json={"csrf_token": csrf},
                headers={
                    "Origin": gateway.base_url,
                    "X-CSRF-Token": csrf,
                },
            ) as response:
                self.assertIn(response.status, {200, 204})

            websocket_url = re.sub(r"^http", "ws", gateway.base_url)
            websocket = await primary.ws_connect(
                f"{websocket_url}/ws/echo",
                origin=gateway.base_url,
                compress=0,
            )
            stack.push_async_callback(websocket.close)
            await websocket.send_str("before-revocation")
            echoed = await websocket.receive(timeout=2.0)
            self.assertEqual(WSMsgType.TEXT, echoed.type)
            self.assertEqual("before-revocation", echoed.data)

            await trigger(gateway, primary, actor, user)

            closed = await websocket.receive(timeout=2.0)
            self.assertIn(
                closed.type,
                {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING},
                f"{trigger_name} must close the established H5 WebSocket within 2s; "
                f"received {closed.type!r} {closed.data!r}",
            )
            try:
                await websocket.send_str("after-revocation")
            except (ConnectionError, RuntimeError):
                return
            follow_up = await websocket.receive(timeout=0.5)
            self.assertFalse(
                follow_up.type == WSMsgType.TEXT
                and follow_up.data == "after-revocation",
                f"{trigger_name} allowed H5 traffic after Session revocation",
            )

    async def test_live_h5_websocket_closes_after_password_change(self) -> None:
        async def change_password(
            gateway: GatewayApp,
            _primary: ClientSession,
            actor: ClientSession,
            _user: object,
        ) -> None:
            await self._login(
                actor,
                gateway.base_url,
                "ws-user",
                _USER_PASSWORD,
                expected_location="/gateway/devices",
            )
            status, payload, _ = await self._post_json(
                actor,
                gateway.base_url,
                "/gateway/change-password",
                {
                    "current_password": _USER_PASSWORD,
                    "new_password": _CHANGED_PASSWORD,
                },
            )
            self.assertEqual(204, status, payload)

        await self._assert_websocket_revoked("password-change", change_password)

    async def test_live_h5_websocket_closes_after_admin_reset(self) -> None:
        async def reset_password(
            gateway: GatewayApp,
            _primary: ClientSession,
            actor: ClientSession,
            user: object,
        ) -> None:
            await self._login(
                actor,
                gateway.base_url,
                "admin",
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            status, payload, _ = await self._post_json(
                actor,
                gateway.base_url,
                f"/gateway/admin/users/{user.id}/reset-password",
                {},
            )
            self.assertEqual(200, status, payload)
            self.assertIsInstance(payload.get("temporary_password"), str)

        await self._assert_websocket_revoked("admin-reset", reset_password)

    async def test_live_h5_websocket_closes_after_logout(self) -> None:
        async def logout(
            gateway: GatewayApp,
            primary: ClientSession,
            _actor: ClientSession,
            _user: object,
        ) -> None:
            status, payload, _ = await self._post_json(
                primary, gateway.base_url, "/gateway/logout", {}
            )
            self.assertEqual(204, status, payload)

        await self._assert_websocket_revoked("logout", logout)


if __name__ == "__main__":
    unittest.main()
