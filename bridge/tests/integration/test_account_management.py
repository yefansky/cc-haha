"""Stage 2 public HTTP contract for account and access-key management.

These tests intentionally describe the Stage 2 interface before production
routes exist.  Apart from the local-only first-admin bootstrap seam below, all
behaviour is exercised through the browser-facing HTTP API.

Bootstrap seam
--------------

``await GatewayApp.create_user(..., is_admin=True, must_change_password=False)``
creates the first local administrator.  The CLI may wrap this seam, but the
Web API must never allow an unauthenticated caller to create an administrator.

Stage 2 JSON routes
-------------------

* ``GET /gateway/account`` returns ``account``, ``keys`` and ``csrf_token``.
* ``POST /gateway/change-password`` accepts ``current_password``,
  ``new_password`` and ``csrf_token`` and returns 204.
* ``POST /gateway/keys/create`` accepts ``label`` and ``csrf_token`` and
  returns 201 with ``access_key`` plus key metadata under ``key``.
* ``POST /gateway/keys/{key_id}/revoke`` returns 204.
* ``GET /gateway/admin/users`` returns ``users`` and ``csrf_token``.
* ``POST /gateway/admin/users/create`` accepts ``username`` and
  ``csrf_token`` and returns 201 with ``temporary_password`` plus metadata
  under ``user``.
* ``POST /gateway/admin/users/{user_id}/reset-password`` accepts
  ``csrf_token`` and returns 200 with a new ``temporary_password``.

Every mutating route requires both a same-origin ``Origin`` header and a CSRF
token bound to the active session.  One-time secret responses are ``no-store``.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any, AsyncIterator

from aiohttp import ClientSession, ClientTimeout, CookieJar
from yarl import URL

from cc_haha_gateway.app import GatewayApp


_TIMEOUT = ClientTimeout(total=8.0)
_LOGIN_CSRF_RE = re.compile(
    r'name=["\']csrf_token["\'][^>]*value=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
_SESSION_CSRF_COOKIE = "cc_haha_csrf_http"
_ADMIN_USERNAME = "admin"
_ADMIN_PASSWORD = "Stage2 admin password 8! stone river"
_ALICE_PASSWORD = "Stage2 Alice permanent 7! north cloud"
_ALICE_RESET_PASSWORD = "Stage2 Alice after reset 4! amber field"


class _HttpResult:
    def __init__(self, status: int, headers: dict[str, str], body: str) -> None:
        self.status = status
        self.headers = headers
        self.body = body

    def json(self) -> dict[str, Any]:
        try:
            value = json.loads(self.body)
        except json.JSONDecodeError as error:
            raise AssertionError(
                f"expected JSON response, got status={self.status}, body={self.body!r}"
            ) from error
        if not isinstance(value, dict):
            raise AssertionError(f"expected JSON object, got {value!r}")
        return value


def _assert_no_store(test: unittest.TestCase, result: _HttpResult) -> None:
    directives = {
        item.strip().lower()
        for item in result.headers.get("Cache-Control", "").split(",")
        if item.strip()
    }
    test.assertIn("no-store", directives)


class Stage2AccountManagementWebTests(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def _gateway(self) -> AsyncIterator[GatewayApp]:
        with tempfile.TemporaryDirectory(prefix="cc-haha-stage2-web-") as temp:
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            try:
                try:
                    await gateway.create_user(
                        username=_ADMIN_USERNAME,
                        password=_ADMIN_PASSWORD,
                        is_admin=True,
                        must_change_password=False,
                    )
                except TypeError as error:
                    self.fail(
                        "Stage 2 bootstrap seam is missing: GatewayApp.create_user() "
                        "must accept is_admin=True"
                    )
                await gateway.start(host="127.0.0.1", port=0)
                yield gateway
            finally:
                await gateway.stop()

    @staticmethod
    def _browser() -> ClientSession:
        return ClientSession(
            cookie_jar=CookieJar(unsafe=True),
            timeout=_TIMEOUT,
        )

    async def _request(
        self,
        browser: ClientSession,
        method: str,
        url: str,
        **kwargs: Any,
    ) -> _HttpResult:
        kwargs.setdefault("allow_redirects", False)
        async with browser.request(method, url, **kwargs) as response:
            return _HttpResult(
                response.status,
                {name: value for name, value in response.headers.items()},
                await response.text(),
            )

    async def _login(
        self,
        browser: ClientSession,
        base_url: str,
        username: str,
        password: str,
        *,
        expected_location: str,
    ) -> _HttpResult:
        login_page = await self._request(
            browser, "GET", f"{base_url}/gateway/login"
        )
        self.assertEqual(200, login_page.status)
        match = _LOGIN_CSRF_RE.search(login_page.body)
        self.assertIsNotNone(match, "login page must contain its one-time CSRF token")
        result = await self._request(
            browser,
            "POST",
            f"{base_url}/gateway/login",
            data={
                "username": username,
                "password": password,
                "csrf_token": match.group(1),
            },
            headers={"Origin": base_url},
        )
        self.assertEqual(303, result.status, result.body)
        self.assertEqual(expected_location, result.headers.get("Location"))
        return result

    def _session_csrf(self, browser: ClientSession, base_url: str) -> str:
        morsel = browser.cookie_jar.filter_cookies(URL(base_url)).get(
            _SESSION_CSRF_COOKIE
        )
        self.assertIsNotNone(
            morsel, "successful login must issue the readable session CSRF cookie"
        )
        value = morsel.value
        self.assertTrue(value)
        return value

    async def _admin_create_user(
        self,
        admin: ClientSession,
        base_url: str,
        username: str,
    ) -> tuple[int, str, _HttpResult]:
        csrf = self._session_csrf(admin, base_url)
        created = await self._request(
            admin,
            "POST",
            f"{base_url}/gateway/admin/users/create",
            json={"username": username, "csrf_token": csrf},
            headers={"Origin": base_url, "X-CSRF-Token": csrf},
        )
        self.assertEqual(201, created.status, created.body)
        _assert_no_store(self, created)
        payload = created.json()
        password = payload.get("temporary_password")
        user = payload.get("user")
        self.assertIsInstance(password, str)
        self.assertTrue(password)
        self.assertIsInstance(user, dict)
        self.assertEqual(username, user.get("username"))
        self.assertIs(user.get("is_admin"), False)
        self.assertIs(user.get("must_change_password"), True)
        self.assertIsInstance(user.get("id"), int)
        self.assertEqual(1, created.body.count(password))
        return user["id"], password, created

    async def _change_password(
        self,
        browser: ClientSession,
        base_url: str,
        current_password: str,
        new_password: str,
    ) -> _HttpResult:
        csrf = self._session_csrf(browser, base_url)
        return await self._request(
            browser,
            "POST",
            f"{base_url}/gateway/change-password",
            json={
                "current_password": current_password,
                "new_password": new_password,
                "csrf_token": csrf,
            },
            headers={"Origin": base_url, "X-CSRF-Token": csrf},
        )

    async def test_binding_code_issue_redeem_replay_reissue_and_self_revoke(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(admin, base_url, _ADMIN_USERNAME, _ADMIN_PASSWORD,
                expected_location="/gateway/devices")
            csrf = self._session_csrf(admin, base_url)
            headers = {"Origin": base_url, "X-CSRF-Token": csrf}

            async def issue(label: str) -> str:
                result = await self._request(admin, "POST", f"{base_url}/gateway/bindings/create",
                    json={"label": label, "csrf_token": csrf}, headers=headers)
                self.assertEqual(201, result.status, result.body)
                _assert_no_store(self, result)
                code = result.json().get("binding_code")
                self.assertIsInstance(code, str)
                self.assertTrue(code.startswith("cgb1."))
                return code

            obsolete = await issue("obsolete")
            current = await issue("current")
            redeemed = await self._request(admin, "POST", f"{base_url}/gateway/bindings/redeem",
                json={"binding_code": obsolete})
            self.assertEqual(400, redeemed.status)
            redeemed = await self._request(admin, "POST", f"{base_url}/gateway/bindings/redeem",
                json={"binding_code": current})
            self.assertEqual(200, redeemed.status, redeemed.body)
            _assert_no_store(self, redeemed)
            credentials = redeemed.json()
            self.assertEqual(base_url, credentials.get("gateway_url"))
            token = credentials.get("access_key")
            self.assertIsInstance(token, str)

            replay = await self._request(admin, "POST", f"{base_url}/gateway/bindings/redeem",
                json={"binding_code": current})
            self.assertEqual(400, replay.status)
            revoked = await self._request(admin, "POST", f"{base_url}/gateway/keys/self/revoke",
                headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(204, revoked.status, revoked.body)
            rejected = await self._request(admin, "POST", f"{base_url}/gateway/keys/self/revoke",
                headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(404, rejected.status)

    async def test_admin_creates_user_and_temporary_password_is_one_time(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(
                admin,
                base_url,
                _ADMIN_USERNAME,
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            user_id, temporary_password, created = await self._admin_create_user(
                admin, base_url, "alice"
            )

            listing = await self._request(
                admin, "GET", f"{base_url}/gateway/admin/users"
            )
            self.assertEqual(200, listing.status, listing.body)
            self.assertNotIn(temporary_password, listing.body)
            users = listing.json().get("users")
            self.assertIsInstance(users, list)
            self.assertTrue(
                any(
                    isinstance(user, dict)
                    and user.get("id") == user_id
                    and user.get("username") == "alice"
                    and user.get("must_change_password") is True
                    for user in users
                )
            )
            forbidden_secret_fields = {
                "password",
                "password_hash",
                "password_digest",
                "password_salt",
                "temporary_password",
                "scrypt_n",
                "scrypt_r",
                "scrypt_p",
                "scrypt_dklen",
                "scrypt_maxmem",
            }
            for listed_user in users:
                self.assertIsInstance(listed_user, dict)
                self.assertTrue(
                    forbidden_secret_fields.isdisjoint(listed_user),
                    f"user metadata exposed a secret field: {listed_user.keys()}",
                )
            self.assertEqual(1, created.body.count(temporary_password))

    async def test_forced_change_allows_bind_then_invalidates_old_session(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(
                admin,
                base_url,
                _ADMIN_USERNAME,
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            _, temporary_password, _ = await self._admin_create_user(
                admin, base_url, "alice"
            )

            async with self._browser() as alice:
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    temporary_password,
                    expected_location="/gateway/change-password",
                )
                csr = self._session_csrf(alice, base_url)
                # 新行为：临时密码用户不再被硬拦，可直接看设备、取连接配置、生成 Key
                devices = await self._request(
                    alice, "GET", f"{base_url}/gateway/devices"
                )
                self.assertEqual(200, devices.status, devices.body)
                cfg = await self._request(
                    alice, "GET", f"{base_url}/gateway/client-config"
                )
                self.assertEqual(200, cfg.status, cfg.body)
                created_key = await self._request(
                    alice,
                    "POST",
                    f"{base_url}/gateway/keys/create",
                    json={"label": "temp-bind", "csrf_token": csr},
                    headers={"Origin": base_url, "X-CSRF-Token": csr},
                )
                self.assertEqual(201, created_key.status, created_key.body)

                changed = await self._change_password(
                    alice, base_url, temporary_password, _ALICE_PASSWORD
                )
                self.assertEqual(204, changed.status, changed.body)
                _assert_no_store(self, changed)

                old_session = await self._request(
                    alice, "GET", f"{base_url}/gateway/account"
                )
                self.assertEqual(401, old_session.status, old_session.body)
                self.assertEqual({"error": "UNAUTHENTICATED"}, old_session.json())

            async with self._browser() as old_password_browser:
                login_page = await self._request(
                    old_password_browser, "GET", f"{base_url}/gateway/login"
                )
                csrf_match = _LOGIN_CSRF_RE.search(login_page.body)
                self.assertIsNotNone(csrf_match)
                rejected = await self._request(
                    old_password_browser,
                    "POST",
                    f"{base_url}/gateway/login",
                    data={
                        "username": "alice",
                        "password": temporary_password,
                        "csrf_token": csrf_match.group(1),
                    },
                    headers={"Origin": base_url},
                )
                self.assertEqual(401, rejected.status)

            async with self._browser() as alice_again:
                await self._login(
                    alice_again,
                    base_url,
                    "alice",
                    _ALICE_PASSWORD,
                    expected_location="/gateway/devices",
                )
                account = await self._request(
                    alice_again, "GET", f"{base_url}/gateway/account"
                )
                self.assertEqual(200, account.status, account.body)
                self.assertIs(
                    account.json()["account"]["must_change_password"], False
                )

    async def test_key_secret_is_one_time_and_cross_user_revoke_is_opaque(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(
                admin,
                base_url,
                _ADMIN_USERNAME,
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            _, alice_temporary, _ = await self._admin_create_user(
                admin, base_url, "alice"
            )
            _, bob_temporary, _ = await self._admin_create_user(
                admin, base_url, "bob"
            )

            async with self._browser() as alice, self._browser() as bob:
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    alice_temporary,
                    expected_location="/gateway/change-password",
                )
                self.assertEqual(
                    204,
                    (
                        await self._change_password(
                            alice, base_url, alice_temporary, _ALICE_PASSWORD
                        )
                    ).status,
                )
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    _ALICE_PASSWORD,
                    expected_location="/gateway/devices",
                )

                await self._login(
                    bob,
                    base_url,
                    "bob",
                    bob_temporary,
                    expected_location="/gateway/change-password",
                )
                self.assertEqual(
                    204,
                    (
                        await self._change_password(
                            bob,
                            base_url,
                            bob_temporary,
                            "Stage2 Bob permanent 3! silver lake",
                        )
                    ).status,
                )
                await self._login(
                    bob,
                    base_url,
                    "bob",
                    "Stage2 Bob permanent 3! silver lake",
                    expected_location="/gateway/devices",
                )

                bob_csrf = self._session_csrf(bob, base_url)
                created = await self._request(
                    bob,
                    "POST",
                    f"{base_url}/gateway/keys/create",
                    json={"label": "Bob laptop", "csrf_token": bob_csrf},
                    headers={"Origin": base_url, "X-CSRF-Token": bob_csrf},
                )
                self.assertEqual(201, created.status, created.body)
                _assert_no_store(self, created)
                payload = created.json()
                access_key = payload.get("access_key")
                key = payload.get("key")
                self.assertIsInstance(access_key, str)
                self.assertRegex(access_key, r"^cgk_[^.]+\.[A-Za-z0-9_-]+$")
                self.assertIsInstance(key, dict)
                self.assertEqual("Bob laptop", key.get("label"))
                self.assertEqual(access_key.split(".", 1)[0], key.get("key_id"))
                self.assertEqual(1, created.body.count(access_key))

                account = await self._request(
                    bob, "GET", f"{base_url}/gateway/account"
                )
                self.assertEqual(200, account.status, account.body)
                self.assertNotIn(access_key, account.body)
                self.assertNotIn(access_key.split(".", 1)[1], account.body)
                keys = account.json().get("keys")
                self.assertIsInstance(keys, list)
                self.assertTrue(
                    any(
                        isinstance(item, dict)
                        and item.get("key_id") == key["key_id"]
                        and item.get("label") == "Bob laptop"
                        and "access_key" not in item
                        and "secret" not in item
                        for item in keys
                    )
                )

                alice_csrf = self._session_csrf(alice, base_url)
                denied_existing = await self._request(
                    alice,
                    "POST",
                    f"{base_url}/gateway/keys/{key['key_id']}/revoke",
                    json={"csrf_token": alice_csrf},
                    headers={"Origin": base_url, "X-CSRF-Token": alice_csrf},
                )
                denied_missing = await self._request(
                    alice,
                    "POST",
                    f"{base_url}/gateway/keys/cgk_not_a_real_key/revoke",
                    json={"csrf_token": alice_csrf},
                    headers={"Origin": base_url, "X-CSRF-Token": alice_csrf},
                )
                self.assertEqual(404, denied_existing.status)
                self.assertEqual(denied_existing.status, denied_missing.status)
                self.assertEqual(
                    {"error": "KEY_NOT_FOUND"}, denied_existing.json()
                )
                self.assertEqual(denied_existing.json(), denied_missing.json())

    async def test_normal_user_cannot_admin_and_reset_revokes_password_sessions(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(
                admin,
                base_url,
                _ADMIN_USERNAME,
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            alice_id, temporary_password, _ = await self._admin_create_user(
                admin, base_url, "alice"
            )

            async with self._browser() as alice, self._browser() as alice_second:
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    temporary_password,
                    expected_location="/gateway/change-password",
                )
                self.assertEqual(
                    204,
                    (
                        await self._change_password(
                            alice, base_url, temporary_password, _ALICE_PASSWORD
                        )
                    ).status,
                )
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    _ALICE_PASSWORD,
                    expected_location="/gateway/devices",
                )
                await self._login(
                    alice_second,
                    base_url,
                    "alice",
                    _ALICE_PASSWORD,
                    expected_location="/gateway/devices",
                )

                forbidden = await self._request(
                    alice, "GET", f"{base_url}/gateway/admin/users"
                )
                self.assertEqual(403, forbidden.status, forbidden.body)
                self.assertEqual({"error": "FORBIDDEN"}, forbidden.json())

                admin_csrf = self._session_csrf(admin, base_url)
                reset = await self._request(
                    admin,
                    "POST",
                    f"{base_url}/gateway/admin/users/{alice_id}/reset-password",
                    json={"csrf_token": admin_csrf},
                    headers={
                        "Origin": base_url,
                        "X-CSRF-Token": admin_csrf,
                    },
                )
                self.assertEqual(200, reset.status, reset.body)
                _assert_no_store(self, reset)
                reset_password = reset.json().get("temporary_password")
                self.assertIsInstance(reset_password, str)
                self.assertTrue(reset_password)
                self.assertNotEqual(_ALICE_PASSWORD, reset_password)
                self.assertEqual(1, reset.body.count(reset_password))

                for browser in (alice, alice_second):
                    with self.subTest(session=id(browser)):
                        expired = await self._request(
                            browser, "GET", f"{base_url}/gateway/account"
                        )
                        self.assertEqual(401, expired.status, expired.body)

            async with self._browser() as old_password_browser:
                page = await self._request(
                    old_password_browser, "GET", f"{base_url}/gateway/login"
                )
                match = _LOGIN_CSRF_RE.search(page.body)
                rejected = await self._request(
                    old_password_browser,
                    "POST",
                    f"{base_url}/gateway/login",
                    data={
                        "username": "alice",
                        "password": _ALICE_PASSWORD,
                        "csrf_token": match.group(1),
                    },
                    headers={"Origin": base_url},
                )
                self.assertEqual(401, rejected.status)

            async with self._browser() as reset_browser:
                await self._login(
                    reset_browser,
                    base_url,
                    "alice",
                    reset_password,
                    expected_location="/gateway/change-password",
                )
                changed = await self._change_password(
                    reset_browser,
                    base_url,
                    reset_password,
                    _ALICE_RESET_PASSWORD,
                )
                self.assertEqual(204, changed.status, changed.body)

    async def test_every_mutation_rejects_missing_origin_and_wrong_csrf(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            base_url = gateway.base_url
            await self._login(
                admin,
                base_url,
                _ADMIN_USERNAME,
                _ADMIN_PASSWORD,
                expected_location="/gateway/devices",
            )
            alice_id, temporary_password, _ = await self._admin_create_user(
                admin, base_url, "alice"
            )
            admin_csrf = self._session_csrf(admin, base_url)

            async with self._browser() as alice:
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    temporary_password,
                    expected_location="/gateway/change-password",
                )
                alice_csrf = self._session_csrf(alice, base_url)

                mutations = [
                    (
                        admin,
                        "/gateway/admin/users/create",
                        {"username": "mallory", "csrf_token": admin_csrf},
                        admin_csrf,
                    ),
                    (
                        admin,
                        f"/gateway/admin/users/{alice_id}/reset-password",
                        {"csrf_token": admin_csrf},
                        admin_csrf,
                    ),
                    (
                        alice,
                        "/gateway/change-password",
                        {
                            "current_password": temporary_password,
                            "new_password": _ALICE_PASSWORD,
                            "csrf_token": alice_csrf,
                        },
                        alice_csrf,
                    ),
                ]
                for browser, path, payload, valid_csrf in mutations:
                    with self.subTest(path=path, failure="missing-origin"):
                        missing_origin = await self._request(
                            browser,
                            "POST",
                            f"{base_url}{path}",
                            json=payload,
                            headers={"X-CSRF-Token": valid_csrf},
                        )
                        self.assertEqual(403, missing_origin.status)
                        self.assertEqual(
                            {"error": "REQUEST_REJECTED"}, missing_origin.json()
                        )
                    with self.subTest(path=path, failure="wrong-csrf"):
                        wrong_payload = dict(payload)
                        wrong_payload["csrf_token"] = "wrong-csrf-token"
                        wrong_csrf = await self._request(
                            browser,
                            "POST",
                            f"{base_url}{path}",
                            json=wrong_payload,
                            headers={
                                "Origin": base_url,
                                "X-CSRF-Token": "wrong-csrf-token",
                            },
                        )
                        self.assertEqual(403, wrong_csrf.status)
                        self.assertEqual(
                            {"error": "REQUEST_REJECTED"}, wrong_csrf.json()
                        )

                changed = await self._change_password(
                    alice, base_url, temporary_password, _ALICE_PASSWORD
                )
                self.assertEqual(204, changed.status)
                await self._login(
                    alice,
                    base_url,
                    "alice",
                    _ALICE_PASSWORD,
                    expected_location="/gateway/devices",
                )
                alice_csrf = self._session_csrf(alice, base_url)
                created = await self._request(
                    alice,
                    "POST",
                    f"{base_url}/gateway/keys/create",
                    json={"label": "csrf fixture", "csrf_token": alice_csrf},
                    headers={"Origin": base_url, "X-CSRF-Token": alice_csrf},
                )
                self.assertEqual(201, created.status, created.body)
                key_id = created.json()["key"]["key_id"]

                key_mutations = [
                    ("/gateway/keys/create", {"label": "must fail"}),
                    (f"/gateway/keys/{key_id}/revoke", {}),
                ]
                for path, fields in key_mutations:
                    payload = {**fields, "csrf_token": alice_csrf}
                    with self.subTest(path=path, failure="missing-origin"):
                        result = await self._request(
                            alice,
                            "POST",
                            f"{base_url}{path}",
                            json=payload,
                            headers={"X-CSRF-Token": alice_csrf},
                        )
                        self.assertEqual(403, result.status)
                        self.assertEqual(
                            {"error": "REQUEST_REJECTED"}, result.json()
                        )
                    with self.subTest(path=path, failure="wrong-csrf"):
                        wrong = await self._request(
                            alice,
                            "POST",
                            f"{base_url}{path}",
                            json={**fields, "csrf_token": "wrong-csrf-token"},
                            headers={
                                "Origin": base_url,
                                "X-CSRF-Token": "wrong-csrf-token",
                            },
                        )
                        self.assertEqual(403, wrong.status)
                        self.assertEqual(
                            {"error": "REQUEST_REJECTED"}, wrong.json()
                        )


if __name__ == "__main__":
    unittest.main()
