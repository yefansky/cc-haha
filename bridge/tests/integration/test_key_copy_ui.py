"""Real loopback HTTP Key UI contracts, not a browser/clipboard acceptance test."""

import html
import unittest

from tests.fixtures.key_copy_html import assert_copy_script_policy
from tests.integration import test_admin_own_keys as support


class KeyCopyUITests(unittest.IsolatedAsyncioTestCase):
    _gateway = support.AdminOwnKeyTests._gateway
    _browser = staticmethod(support.AdminOwnKeyTests._browser)
    _request = support.AdminOwnKeyTests._request
    _login = support.AdminOwnKeyTests._login
    _session_csrf = support.AdminOwnKeyTests._session_csrf
    post = support.AdminOwnKeyTests.post
    admin_login = support.AdminOwnKeyTests.admin_login
    page = support.AdminOwnKeyTests.page
    account = support.AdminOwnKeyTests.account

    def parse(self, response):
        self.assertIn("no-store", response.headers.get("Cache-Control", ""))
        return assert_copy_script_policy(self, response.body, response.headers.get("Content-Security-Policy", ""))

    async def test_admin_and_user_create_copy_once_list_escape_and_delete_ui(self):
        async with self._gateway() as gateway, self._browser() as admin, self._browser() as user:
            await gateway.create_user(username="copy-user", password="Copy test password 7!",
                                      must_change_password=False)
            await self.admin_login(admin, gateway)
            await self._login(user, gateway.base_url, "copy-user", "Copy test password 7!",
                              expected_location="/gateway/devices")
            scripts = []
            secrets = []
            label = '</textarea><script>fetch("https://invalid.test")</script><img src=x onerror=alert(1)>&"'
            for role, client in (("admin", admin), ("user", user)):
                with self.subTest(role=role):
                    account = await self.page(client, gateway, "/gateway/account")
                    parsed = self.parse(account)
                    self.assertTrue(any(tag == "form" and attrs.get("action") == "/gateway/keys/create"
                                        and attrs.get("method", "").lower() == "post"
                                        for tag, attrs in parsed.nodes))
                    self.assertFalse(parsed.scripts)
                    created = await self.post(client, gateway, "/gateway/keys/create", {"label": label}, html=True)
                    self.assertEqual(200, created.status)
                    parsed = self.parse(created)
                    self.assertEqual(1, len(parsed.scripts))
                    scripts.append(parsed.scripts[0]["text"])
                    self.assertEqual(1, len(parsed.ids.get("access-key-value", [])))
                    tag, attrs = parsed.ids["access-key-value"][0]
                    self.assertEqual("textarea", tag)
                    self.assertIn("readonly", attrs)
                    secret = parsed.textareas["access-key-value"]
                    self.assertRegex(secret, r"^cgk_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$")
                    self.assertEqual(1, created.body.count(secret))
                    self.assertIsNotNone(gateway.store.verify_access_key(secret))
                    secrets.append(secret)
                    self.assertNotIn(secret, scripts[-1])
                    self.assertNotIn(label, scripts[-1])
                    self.assertTrue(all(secret not in (value or "") for _, attrs in parsed.nodes
                                        for value in attrs.values()))
                    self.assertEqual(1, len(parsed.ids.get("copy-access-key", [])))
                    tag, attrs = parsed.ids["copy-access-key"][0]
                    self.assertEqual(("button", "button"), (tag, attrs.get("type")))
                    self.assertIn("一键复制接入密钥", created.body)
                    self.assertTrue(any(tag == "noscript" for tag, _ in parsed.nodes))
                    self.assertIn("Ctrl+C", created.body)
                    self.assertEqual(1, len(parsed.ids.get("key-copy-status", [])))
                    _, status = parsed.ids["key-copy-status"][0]
                    self.assertEqual(("status", "polite", "true"),
                                     tuple(status.get(key) for key in ("role", "aria-live", "aria-atomic")))
                    for _ in range(2):
                        listing = await self.page(client, gateway, "/gateway/account")
                        listing_dom = self.parse(listing)
                        self.assertFalse(listing_dom.scripts)
                        self.assertNotIn("access-key-value", listing_dom.ids)
                        self.assertNotIn(label, listing.body)
                        self.assertIn(html.escape(label), listing.body)
                        self.assertFalse(any(tag in {"img", "script"} for tag, _ in listing_dom.nodes))
                        self.assertIn("删除并断开", listing.body)
                        data = await self.account(client, gateway)
                        for body in (listing.body, data.body):
                            for token in secrets:
                                self.assertNotIn(token, body)
                                self.assertNotIn(token.split(".", 1)[1], body)
                        key_id = secret.split(".", 1)[0]
                        self.assertTrue(any(tag == "form" and attrs.get("action") == f"/gateway/keys/{key_id}/revoke"
                                            for tag, attrs in listing_dom.nodes))
            self.assertEqual(scripts[0], scripts[1], "Script must not interpolate identity or secrets")


if __name__ == "__main__":
    unittest.main()
