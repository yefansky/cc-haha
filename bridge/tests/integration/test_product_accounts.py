"""Offline real HTTP account journeys; no model or external services involved."""

import unittest
import re

from tests.integration import test_account_management as support


class ProductAccountTests(unittest.IsolatedAsyncioTestCase):
    _gateway = support.Stage2AccountManagementWebTests._gateway
    _browser = staticmethod(support.Stage2AccountManagementWebTests._browser)
    _request = support.Stage2AccountManagementWebTests._request
    _login = support.Stage2AccountManagementWebTests._login
    _session_csrf = support.Stage2AccountManagementWebTests._session_csrf

    async def post(self, browser, gateway, path, payload, *, html=False):
        csrf = self._session_csrf(browser, gateway.base_url)
        return await self._request(
            browser, "POST", gateway.base_url + path,
            **{("data" if html else "json"): {**payload, "csrf_token": csrf}},
            headers={"Origin": gateway.base_url,
                     "Accept": "text/html" if html else "application/json"},
        )

    async def admin_login(self, browser, gateway):
        await self._login(browser, gateway.base_url, support._ADMIN_USERNAME,
                          support._ADMIN_PASSWORD,
                          expected_location="/gateway/devices")

    async def test_custom_initial_password_change_and_reset_journey(self):
        async with self._gateway() as gateway, self._browser() as admin, self._browser() as user:
            await self.admin_login(admin, gateway)
            initial = "Product initial password 7!"
            permanent = "Product permanent password 8!"
            created = await self.post(admin, gateway, "/gateway/admin/users/create",
                                      {"username": "product-user", "password": initial,
                                       "is_admin": True, "must_change_password": False})
            self.assertEqual(201, created.status)
            record = created.json()
            self.assertEqual(initial, record["temporary_password"])
            self.assertFalse(record["user"]["is_admin"])
            # 管理员自定了初始密码 → 不强制首登改密
            self.assertFalse(record["user"]["must_change_password"])
            await self._login(user, gateway.base_url, "product-user", initial,
                              expected_location="/gateway/devices")
            for path in ("/gateway/account", "/gateway/devices"):
                result = await self._request(user, "GET", gateway.base_url + path)
                self.assertEqual(200, result.status, result.body)
            admin_only = await self._request(
                user, "GET", gateway.base_url + "/gateway/admin/users"
            )
            self.assertEqual(
                {"error": "FORBIDDEN"}, admin_only.json()
            )
            for replacement in ("", "short", initial, " " * 12, "x" * 257):
                result = await self.post(user, gateway, "/gateway/change-password",
                                         {"current_password": initial, "new_password": replacement})
                self.assertEqual(400, result.status)
                self.assertEqual({"error": "INVALID_PASSWORD"}, result.json())
            mismatch = await self.post(user, gateway, "/gateway/change-password",
                                       {"current_password": initial, "new_password": permanent,
                                        "confirm_password": "different"}, html=True)
            self.assertEqual(400, mismatch.status)
            self.assertIn("两次输入", mismatch.body)
            changed = await self.post(user, gateway, "/gateway/change-password",
                                      {"current_password": initial, "new_password": permanent,
                                       "confirm_password": permanent}, html=True)
            self.assertEqual(200, changed.status)
            await self._login(user, gateway.base_url, "product-user", permanent,
                              expected_location="/gateway/devices")
            key = await self.post(user, gateway, "/gateway/keys/create", {"label": "product"})
            self.assertEqual(201, key.status)
            account = await self._request(user, "GET", gateway.base_url + "/gateway/account")
            self.assertNotIn(key.json()["access_key"], account.body)
            reset = await self.post(admin, gateway,
                                    f'/gateway/admin/users/{record["user"]["id"]}/reset-password', {})
            self.assertEqual(200, reset.status)
            stale = await self._request(user, "GET", gateway.base_url + "/gateway/account")
            self.assertEqual(401, stale.status)
            await self._login(user, gateway.base_url, "product-user", reset.json()["temporary_password"],
                              expected_location="/gateway/change-password")

    async def test_invitation_link_preview_switch_register_and_history(self):
        async with self._gateway() as gateway, self._browser() as admin:
            await self.admin_login(admin, gateway)
            created = await self.post(
                admin, gateway, "/gateway/admin/invitations/create",
                {"alias": "分给新成员", "duration_hours": "48"},
            )
            self.assertEqual(201, created.status, created.body)
            record = created.json()
            self.assertEqual(172800, record["expires_in"])
            self.assertTrue(record["invitation_url"].startswith(gateway.base_url + "/gateway/invite/"))
            invite_path = record["invitation_url"].removeprefix(gateway.base_url)

            # 管理员已登录时先询问；预览不消耗邀请，留在当前账号也不改会话。
            prompt = await self._request(admin, "GET", record["invitation_url"],
                                         headers={"Accept": "text/html"})
            self.assertEqual(200, prompt.status)
            self.assertIn("当前账号", prompt.body)
            self.assertIn("退出并注册", prompt.body)
            self.assertIn("留在当前账号", prompt.body)
            self.assertEqual("available", gateway.store.registration_invitation_state(
                record["invitation_url"].rsplit("/", 1)[-1]))

            switched = await self.post(
                admin, gateway, invite_path + "/switch", {}, html=True
            )
            self.assertEqual(303, switched.status, switched.body)
            self.assertEqual(invite_path, switched.headers["Location"])
            signup = await self._request(admin, "GET", record["invitation_url"],
                                         headers={"Accept": "text/html"})
            self.assertIn('name="password_confirm"', signup.body)
            # Anonymous registration uses the signed short-lived login CSRF cookie.
            token = re.search(r'name="csrf_token" value="([^"]+)"', signup.body).group(1)
            password = "New member password 7!"
            failed = await self._request(
                admin, "POST", record["invitation_url"],
                data={"csrf_token": token, "username": "admin", "password": password,
                      "password_confirm": password},
                headers={"Origin": gateway.base_url, "Accept": "text/html"},
            )
            self.assertEqual(200, failed.status)
            self.assertIn("换一个新用户名", failed.body)
            invitation_token = invite_path.rsplit("/", 1)[-1]
            self.assertEqual("available", gateway.store.registration_invitation_state(invitation_token))

            signup = await self._request(admin, "GET", record["invitation_url"],
                                         headers={"Accept": "text/html"})
            token = re.search(r'name="csrf_token" value="([^"]+)"', signup.body).group(1)
            success = await self._request(
                admin, "POST", record["invitation_url"],
                data={"csrf_token": token, "username": "new-member", "password": password,
                      "password_confirm": password},
                headers={"Origin": gateway.base_url, "Accept": "text/html"},
            )
            self.assertEqual(200, success.status, success.body)
            self.assertIn("账号已创建", success.body)
            self.assertEqual("used", gateway.store.registration_invitation_state(invitation_token))
            self.assertFalse(gateway.store.get_user_by_username("new-member").is_admin)

            # 已用码走可读失败态；管理员历史显示别名和新账号。
            replay = await self._request(admin, "GET", record["invitation_url"],
                                         headers={"Accept": "text/html"})
            self.assertIn("邀请已被使用", replay.body)
            await self.admin_login(admin, gateway)
            history = await self._request(admin, "GET", gateway.base_url + "/gateway/admin/invitations",
                                          headers={"Accept": "text/html"})
            self.assertIn("分给新成员", history.body)
            self.assertIn("new-member", history.body)

    async def test_pending_invitation_revoke_route_and_readable_state(self):
        async with self._gateway() as gateway, self._browser() as admin:
            await self.admin_login(admin, gateway)
            created = await self.post(
                admin, gateway, "/gateway/admin/invitations/create",
                {"alias": "待注销成员", "duration_hours": "72"},
            )
            self.assertEqual(201, created.status, created.body)
            payload = created.json()
            invite_path = payload["invitation_url"].removeprefix(gateway.base_url)
            invitation_token = invite_path.rsplit("/", 1)[-1]
            listing = await self._request(
                admin, "GET", gateway.base_url + "/gateway/admin/invitations",
                headers={"Accept": "application/json"},
            )
            self.assertEqual(200, listing.status, listing.body)
            rows = listing.json()["invitations"]
            invitation = next(row for row in rows if row["alias"] == "待注销成员")
            self.assertIsNone(invitation["revoked_at"])
            revoked = await self.post(
                admin, gateway, f'/gateway/admin/invitations/{invitation["id"]}/revoke', {},
            )
            self.assertEqual(204, revoked.status)
            self.assertEqual("revoked", gateway.store.registration_invitation_state(invitation_token))
            opened = await self._request(
                admin, "GET", payload["invitation_url"],
                headers={"Accept": "text/html"},
            )
            self.assertEqual(200, opened.status)
            self.assertIn("邀请已注销", opened.body)

    async def test_html_permissions_validation_and_json_contract(self):
        async with self._gateway() as gateway, self._browser() as admin, self._browser() as user:
            await gateway.create_user(username="reader", password="Product reader password 9!")
            await self.admin_login(admin, gateway)
            await self._login(user, gateway.base_url, "reader", "Product reader password 9!",
                              expected_location="/gateway/devices")
            for accept, is_html in (("text/html", True), ("application/json", False),
                                    ("*/*", False), ("text/html;q=0.5, application/json", False)):
                result = await self._request(user, "GET", gateway.base_url + "/gateway/admin/users",
                    headers={"Accept": accept, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate"})
                self.assertEqual(403, result.status)
                self.assertEqual("nosniff", result.headers["X-Content-Type-Options"])
                self.assertIn("default-src 'none'", result.headers["Content-Security-Policy"])
                self.assertNotIn("unsafe-inline", result.headers["Content-Security-Policy"])
                if is_html:
                    self.assertIn("没有管理员权限", result.body)
                    self.assertIn('href="/gateway/login"', result.body)
                    self.assertIn('href="/gateway/account"', result.body)
                    self.assertTrue(result.headers["Content-Type"].startswith("text/html"))
                else:
                    self.assertEqual({"error": "FORBIDDEN"}, result.json())
            for path in ("/gateway/admin/users/create", "/gateway/admin/users/1/reset-password",
                         "/gateway/admin/invitations/create"):
                denied = await self.post(user, gateway, path, {"username": "intruder"})
                self.assertEqual({"error": "FORBIDDEN"}, denied.json())
            for password in ("short", 42, " " * 12, "x" * 129, "密" * 100):
                bad = await self.post(admin, gateway, "/gateway/admin/users/create",
                                      {"username": "invalid", "password": password})
                self.assertEqual(400, bad.status)
                self.assertEqual({"error": "INVALID_PASSWORD"}, bad.json())
            duplicate = await self.post(admin, gateway, "/gateway/admin/users/create",
                                        {"username": "READER"}, html=True)
            self.assertEqual(400, duplicate.status)
            self.assertIn("用户名可能已存在", duplicate.body)
            invalid_label = await self.post(user, gateway, "/gateway/keys/create",
                                            {"label": "x" * 201}, html=True)
            self.assertEqual(400, invalid_label.status)
            self.assertIn("最多 200", invalid_label.body)
            rejected = await self._request(user, "POST", gateway.base_url + "/gateway/keys/create",
                                           data={"label": "unused"}, headers={"Accept": "text/html"})
            self.assertEqual(403, rejected.status)
            self.assertIn("重新登录", rejected.body)
            explicit_json = await self._request(user, "POST", gateway.base_url + "/gateway/keys/create",
                                                json={}, headers={"Accept": "text/html"})
            self.assertEqual({"error": "REQUEST_REJECTED"}, explicit_json.json())

    async def test_anonymous_html_recovery_and_escaped_username(self):
        async with self._gateway() as gateway, self._browser() as admin, self._browser() as anonymous:
            result = await self._request(anonymous, "GET", gateway.base_url + "/gateway/account",
                                         headers={"Accept": "text/html"})
            self.assertEqual(401, result.status)
            self.assertIn("登录已失效", result.body)
            await self.admin_login(admin, gateway)
            result = await self.post(admin, gateway, "/gateway/admin/users/create",
                                     {"username": "<script>alert(1)</script>"}, html=True)
            self.assertEqual(200, result.status)
            self.assertNotIn("<script>", result.body)
            self.assertIn("&lt;script&gt;", result.body)
            self.assertIn("24 小时", result.body)
            self.assertIn("no-store", result.headers["Cache-Control"])
            self.assertIn('<details><summary>', result.body)
            self.assertNotIn('<details open', result.body)
            self.assertIn('<code>', result.body)
            self.assertIn('离开本页后无法再次查看', result.body)
            key = await self.post(admin, gateway, "/gateway/keys/create", {}, html=True)
            self.assertEqual(200, key.status)
            self.assertIn('id="access-key-value"', key.body)
            self.assertIn('id="copy-access-key"', key.body)
            self.assertIn('一键复制接入密钥', key.body)
            reset = await self.post(admin, gateway, "/gateway/admin/users/1/reset-password", {}, html=True)
            self.assertEqual(200, reset.status)
            self.assertIn('<details><summary>', reset.body)
            self.assertNotIn('<details open', reset.body)
            self.assertIn('重新登录', reset.body)


if __name__ == "__main__":
    unittest.main()
