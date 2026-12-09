"""Stage 2 browser-facing HTML management acceptance test.

This suite intentionally drives a real ``GatewayApp`` over HTTP with normal
form submissions.  It covers the smallest complete browser loop for an
administrator and a newly-created user, including one-time secrets and XSS
escaping.  Production code is never replaced by test doubles.
"""

from __future__ import annotations

import base64
from contextlib import asynccontextmanager
import html
from html.parser import HTMLParser
import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any, AsyncIterator

from aiohttp import ClientSession, ClientTimeout, CookieJar

from cc_haha_gateway.app import GatewayApp
from tests.fixtures.key_copy_html import assert_copy_script_policy


_TIMEOUT = ClientTimeout(total=10.0)
_ADMIN_USERNAME = "admin"
_ADMIN_PASSWORD = "Stage2 HTML admin 8! stone river"
_PERMANENT_PASSWORD = "Stage2 HTML user 7! north cloud"
_MALICIOUS_USERNAME = 'alice<script>alert("user")</script>&\"\'<b>name</b>'
_MALICIOUS_LABEL = '<img src=x onerror="alert(1)">&\"\'<svg/onload=alert(2)>'
_ACCESS_KEY_RE = re.compile(r"cgk_[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]+")


class _HiddenCsrfParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tokens: list[str] = []

    def handle_starttag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        if tag.lower() != "input":
            return
        values = {name.lower(): value for name, value in attrs}
        if values.get("name") != "csrf_token":
            return
        value = values.get("value")
        if value:
            self.tokens.append(value)


class _HttpResult:
    def __init__(self, status: int, headers: dict[str, str], body: str) -> None:
        self.status = status
        self.headers = headers
        self.body = body


def _csrf_from_html(document: str) -> str:
    parser = _HiddenCsrfParser()
    parser.feed(document)
    if not parser.tokens:
        raise AssertionError("HTML form must contain a hidden csrf_token input")
    first = parser.tokens[0]
    if any(token != first for token in parser.tokens):
        raise AssertionError("all forms on one page must use the same session CSRF token")
    return first


class Stage2HtmlManagementE2ETests(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def _gateway(self) -> AsyncIterator[GatewayApp]:
        with tempfile.TemporaryDirectory(prefix="cc-haha-stage2-html-") as temp:
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            try:
                await gateway.create_user(
                    username=_ADMIN_USERNAME,
                    password=_ADMIN_PASSWORD,
                    is_admin=True,
                    must_change_password=False,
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
            headers={"Accept": "text/html"},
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
            result = _HttpResult(
                response.status,
                {name: value for name, value in response.headers.items()},
                await response.text(),
            )
        self._assert_gateway_security_headers(result)
        return result

    def _assert_gateway_security_headers(self, result: _HttpResult) -> None:
        cache_directives = {
            item.strip().lower()
            for item in result.headers.get("Cache-Control", "").split(",")
            if item.strip()
        }
        self.assertIn("no-store", cache_directives)

        policy = result.headers.get("Content-Security-Policy", "").lower()
        self.assertTrue(policy, "every gateway response must carry a CSP")
        directives: dict[str, list[str]] = {}
        for raw_directive in policy.split(";"):
            parts = raw_directive.strip().split()
            if parts:
                directives[parts[0]] = parts[1:]
        self.assertEqual(["'none'"], directives.get("default-src"))
        self.assertNotIn("'unsafe-inline'", policy)
        self.assertNotIn("'unsafe-eval'", policy)
        assert_copy_script_policy(self, result.body, result.headers.get("Content-Security-Policy", ""))

    def _assert_html_page(self, result: _HttpResult, chinese_marker: str) -> None:
        self.assertEqual(200, result.status, result.body)
        self.assertIn("text/html", result.headers.get("Content-Type", "").lower())
        self.assertIn('lang="zh-CN"', result.body)
        self.assertIn(chinese_marker, result.body)
        # Only the fixed, hash-authorized copy script is allowed; hostile scripts
        # and inline handlers are still rejected by the response helper above.

    async def _login(
        self,
        browser: ClientSession,
        base_url: str,
        username: str,
        password: str,
        expected_location: str,
    ) -> None:
        login_page = await self._request(
            browser, "GET", f"{base_url}/gateway/login"
        )
        self.assertEqual(200, login_page.status, login_page.body)
        self.assertIn("text/html", login_page.headers.get("Content-Type", "").lower())
        self.assertNotIn(password, login_page.body)
        csrf = _csrf_from_html(login_page.body)

        logged_in = await self._request(
            browser,
            "POST",
            f"{base_url}/gateway/login",
            data={
                "username": username,
                "password": password,
                "csrf_token": csrf,
            },
            headers={"Origin": base_url},
        )
        self.assertEqual(303, logged_in.status, logged_in.body)
        self.assertEqual(expected_location, logged_in.headers.get("Location"))

    async def _form_post(
        self,
        browser: ClientSession,
        base_url: str,
        path: str,
        csrf: str,
        fields: dict[str, str] | None = None,
    ) -> _HttpResult:
        payload = dict(fields or {})
        payload["csrf_token"] = csrf
        return await self._request(
            browser,
            "POST",
            f"{base_url}{path}",
            data=payload,
            headers={"Origin": base_url, "X-CSRF-Token": csrf},
        )

    async def test_complete_html_management_loop(self) -> None:
        async with self._gateway() as gateway:
            base_url = gateway.base_url
            async with self._browser() as admin, self._browser() as user:
                # Administrator lands on their account, then opens user management.
                await self._login(
                    admin,
                    base_url,
                    _ADMIN_USERNAME,
                    _ADMIN_PASSWORD,
"/gateway/devices",
                )
                admin_page = await self._request(
                    admin, "GET", f"{base_url}/gateway/admin/users"
                )
                self._assert_html_page(admin_page, "用户管理")
                self.assertIn('action="/gateway/admin/users/create"', admin_page.body)
                self.assertNotIn(_ADMIN_PASSWORD, admin_page.body)
                self.assertIsNone(_ACCESS_KEY_RE.search(admin_page.body))
                admin_csrf = _csrf_from_html(admin_page.body)

                # A hostile username is accepted as data, escaped in HTML, and the
                # generated temporary password appears on this response exactly once.
                created_user = await self._form_post(
                    admin,
                    base_url,
                    "/gateway/admin/users/create",
                    admin_csrf,
                    {"username": _MALICIOUS_USERNAME},
                )
                self._assert_html_page(created_user, "用户已创建")
                self.assertNotIn(_MALICIOUS_USERNAME, created_user.body)
                self.assertIn(html.escape(_MALICIOUS_USERNAME), created_user.body)
                code_values = re.findall(r"<code>([^<]+)</code>", created_user.body)
                self.assertEqual(1, len(code_values), created_user.body)
                temporary_password = html.unescape(code_values[0])
                self.assertTrue(temporary_password)
                self.assertEqual(1, created_user.body.count(code_values[0]))

                refreshed_admin_page = await self._request(
                    admin, "GET", f"{base_url}/gateway/admin/users"
                )
                self._assert_html_page(refreshed_admin_page, "用户管理")
                self.assertIn(html.escape(_MALICIOUS_USERNAME), refreshed_admin_page.body)
                self.assertNotIn(_MALICIOUS_USERNAME, refreshed_admin_page.body)
                self.assertNotIn(temporary_password, refreshed_admin_page.body)
                self.assertIsNone(_ACCESS_KEY_RE.search(refreshed_admin_page.body))

                # The temporary user is forced through the HTML password-change
                # form.  Changing it invalidates the current session.
                await self._login(
                    user,
                    base_url,
                    _MALICIOUS_USERNAME,
                    temporary_password,
                    "/gateway/change-password",
                )
                password_page = await self._request(
                    user, "GET", f"{base_url}/gateway/change-password"
                )
                self._assert_html_page(password_page, "修改密码")
                self.assertIn('action="/gateway/change-password"', password_page.body)
                self.assertNotIn(temporary_password, password_page.body)
                password_csrf = _csrf_from_html(password_page.body)

                changed = await self._form_post(
                    user,
                    base_url,
                    "/gateway/change-password",
                    password_csrf,
                    {
                        "current_password": temporary_password,
                        "new_password": _PERMANENT_PASSWORD,
                    },
                )
                self._assert_html_page(changed, "密码已修改")
                self.assertNotIn(temporary_password, changed.body)
                self.assertNotIn(_PERMANENT_PASSWORD, changed.body)

                await self._login(
                    user,
                    base_url,
                    _MALICIOUS_USERNAME,
                    _PERMANENT_PASSWORD,
"/gateway/devices",
                )
                account_page = await self._request(
                    user, "GET", f"{base_url}/gateway/account"
                )
                self._assert_html_page(account_page, "我的账号与接入密钥(Key)")
                self.assertIn(html.escape(_MALICIOUS_USERNAME), account_page.body)
                self.assertNotIn(_MALICIOUS_USERNAME, account_page.body)
                self.assertNotIn(temporary_password, account_page.body)
                self.assertNotIn(_PERMANENT_PASSWORD, account_page.body)
                self.assertIn('action="/gateway/bindings/create"', account_page.body)
                account_csrf = _csrf_from_html(account_page.body)

                # The one-time code is copyable; its embedded access key is never
                # rendered separately, and subsequent pages contain metadata only.
                created_code = await self._form_post(
                    user,
                    base_url,
                    "/gateway/bindings/create",
                    account_csrf,
                    {"label": _MALICIOUS_LABEL},
                )
                self._assert_html_page(created_code, "绑定码")
                for design_marker in (
                    "--bg:#F6F0E1", "--brand:#C45C26", "max-width:390px", "height:100dvh",
                    "page-rise .42s var(--ease)", "prefers-reduced-motion:reduce",
                    "overflow-y:auto;overscroll-behavior:contain", 'class="sticky-actions"',
                    "要绑定的电脑", "地址已包含在绑定码中",
                ):
                    self.assertIn(design_marker, created_code.body)
                self.assertIn('</section><div class="sticky-actions">', created_code.body)
                code_match = re.search(r'<textarea id="access-key-value"[^>]*>([^<]+)</textarea>', created_code.body)
                self.assertIsNotNone(code_match, created_code.body)
                binding_code = code_match.group(1)
                self.assertTrue(binding_code.startswith("cgb1."))
                encoded_payload = binding_code.split(".")[1]
                code_payload = json.loads(base64.urlsafe_b64decode(encoded_payload + "=" * (-len(encoded_payload) % 4)))
                access_key = code_payload["access_key"]
                key_id, key_secret = access_key.split(".", 1)
                self.assertNotIn(access_key, created_code.body)

                returned_account = await self._request(
                    user, "GET", f"{base_url}/gateway/account"
                )
                self._assert_html_page(returned_account, "我的账号与接入密钥(Key)")
                self.assertIn(key_id, returned_account.body)
                self.assertNotIn(access_key, returned_account.body)
                self.assertNotIn(key_secret, returned_account.body)
                self.assertNotIn(_MALICIOUS_LABEL, returned_account.body)
                self.assertIn(html.escape(_MALICIOUS_LABEL), returned_account.body)
                self.assertNotIn("<img", returned_account.body.lower())
                self.assertNotIn("<svg", returned_account.body.lower())
                revoke_csrf = _csrf_from_html(returned_account.body)

                revoked = await self._form_post(
                    user,
                    base_url,
                    f"/gateway/keys/{key_id}/revoke",
                    revoke_csrf,
                )
                self.assertEqual(303, revoked.status, revoked.body)
                self.assertEqual("/gateway/account", revoked.headers.get("Location"))

                after_revoke = await self._request(
                    user, "GET", f"{base_url}/gateway/account"
                )
                self._assert_html_page(after_revoke, "我的账号与接入密钥(Key)")
                self.assertNotIn(key_id, after_revoke.body)
                self.assertNotIn(access_key, after_revoke.body)
                self.assertNotIn(key_secret, after_revoke.body)
                self.assertNotIn(html.escape(_MALICIOUS_LABEL), after_revoke.body)

                logout_csrf = _csrf_from_html(after_revoke.body)
                logged_out = await self._form_post(
                    user,
                    base_url,
                    "/gateway/logout",
                    logout_csrf,
                )
                self.assertEqual(303, logged_out.status, logged_out.body)
                self.assertEqual("/gateway/login", logged_out.headers.get("Location"))

                denied_after_logout = await self._request(
                    user, "GET", f"{base_url}/gateway/account"
                )
                self.assertEqual(401, denied_after_logout.status)
                self.assertNotIn(access_key, denied_after_logout.body)
                self.assertNotIn(key_secret, denied_after_logout.body)


if __name__ == "__main__":
    unittest.main()
