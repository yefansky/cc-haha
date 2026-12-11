"""Administrator self-service keys over isolated, loopback HTTP only."""

from html.parser import HTMLParser
import unittest

from tests.integration import test_product_accounts as support


class _Controls(HTMLParser):
    def __init__(self, document: str) -> None:
        super().__init__()
        self.links: list[str] = []
        self.posts: list[str] = []
        self.feed(document)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if tag == "a" and values.get("href"):
            self.links.append(values["href"])
        if tag == "form" and values.get("method", "get").lower() == "post":
            self.posts.append(values.get("action", ""))


class AdminOwnKeyTests(unittest.IsolatedAsyncioTestCase):
    _gateway = support.ProductAccountTests._gateway
    _browser = staticmethod(support.ProductAccountTests._browser)
    _request = support.ProductAccountTests._request
    _login = support.ProductAccountTests._login
    _session_csrf = support.ProductAccountTests._session_csrf
    post = support.ProductAccountTests.post
    admin_login = support.ProductAccountTests.admin_login

    async def page(self, browser, gateway, path):
        result = await self._request(
            browser, "GET", gateway.base_url + path,
            headers={"Accept": "text/html"},
        )
        self.assertEqual(200, result.status)
        self.assertIn("text/html", result.headers.get("Content-Type", ""))
        return result

    async def account(self, browser, gateway, suffix=""):
        result = await self._request(
            browser, "GET", gateway.base_url + "/gateway/account" + suffix,
            headers={"Accept": "application/json"},
        )
        self.assertEqual(200, result.status)
        return result

    async def test_admin_landing_exposes_own_keys_and_html_lifecycle(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin:
            await self.admin_login(admin, gateway)
            entry = await self._request(admin, "GET", gateway.base_url + "/gateway")
            self.assertEqual(303, entry.status)
            self.assertEqual("/gateway/devices", entry.headers.get("Location"))
            landing = await self.page(admin, gateway, "/gateway/admin/users")
            self.assertIn("/gateway/account", _Controls(landing.body).links,
                          "Administrator landing page must link to self-service keys")
            self.assertIn("/gateway/devices", _Controls(landing.body).links)
            own = await self.page(admin, gateway, "/gateway/account")
            self.assertIn("/gateway/keys/create", _Controls(own.body).posts)
            created = await self.post(admin, gateway, "/gateway/keys/create",
                                      {"label": "admin HTML laptop"}, html=True)
            self.assertEqual(200, created.status)
            self.assertIn("no-store", created.headers.get("Cache-Control", ""))
            listing = await self.account(admin, gateway)
            keys = listing.json()["keys"]
            self.assertEqual(1, len(keys))
            self.assertEqual("admin HTML laptop", keys[0]["label"])
            key_id = keys[0]["key_id"]
            own = await self.page(admin, gateway, "/gateway/account")
            revoke_path = f"/gateway/keys/{key_id}/revoke"
            self.assertIn(revoke_path, _Controls(own.body).posts)
            revoked = await self.post(admin, gateway, revoke_path, {}, html=True)
            self.assertEqual(303, revoked.status)
            self.assertEqual("/gateway/account", revoked.headers.get("Location"))
            refreshed = await self.page(admin, gateway, revoked.headers["Location"])
            self.assertNotIn(revoke_path, _Controls(refreshed.body).posts)

    async def test_admin_and_user_keys_are_isolated_in_both_directions(self) -> None:
        async with self._gateway() as gateway, self._browser() as admin, self._browser() as user:
            await gateway.create_user(username="key-owner", password="Own keys password 8!",
                                      must_change_password=False)
            await self.admin_login(admin, gateway)
            await self._login(user, gateway.base_url, "key-owner", "Own keys password 8!",
                              expected_location="/gateway/devices")
            clients = {"admin": admin, "user": user}
            owners = {name: (await self.account(client, gateway)).json()["account"]["id"]
                      for name, client in clients.items()}
            keys = {}
            secrets = {}
            for name, client in clients.items():
                foreign = "user" if name == "admin" else "admin"
                # Submitted ownership/role fields must not override the session owner.
                created = await self.post(client, gateway, "/gateway/keys/create", {
                    "label": f"{name} private laptop", "user_id": owners[foreign],
                    "owner_id": owners[foreign], "is_admin": True,
                })
                self.assertEqual(201, created.status)
                self.assertIn("no-store", created.headers.get("Cache-Control", ""))
                keys[name] = created.json()["key"]["key_id"]
                secrets[name] = created.json()["access_key"]
                self.assertTrue(gateway.store.verify_access_key(secrets[name]) is not None)

            for name, client in clients.items():
                foreign = "user" if name == "admin" else "admin"
                with self.subTest(actor=name, operation="read"):
                    for suffix in ("", f"?user_id={owners[foreign]}&owner_id={owners[foreign]}"):
                        listing = await self.account(client, gateway, suffix)
                        self.assertEqual([keys[name]], [key["key_id"] for key in listing.json()["keys"]])
                        html = await self.page(client, gateway, "/gateway/account" + suffix)
                        for body in (listing.body, html.body):
                            self.assertNotIn(keys[foreign], body)
                            self.assertNotIn(f"{foreign} private laptop", body)
                            self.assertTrue(all(secret not in body for secret in secrets.values()),
                                            "Account pages must not redisplay key secrets")
                with self.subTest(actor=name, operation="foreign-revoke"):
                    rejected = await self.post(client, gateway,
                        f"/gateway/keys/{keys[foreign]}/revoke",
                        {"user_id": owners[foreign], "owner_id": owners[foreign], "is_admin": True})
                    missing = await self.post(client, gateway,
                                              "/gateway/keys/cgk_nonexistent/revoke", {})
                    self.assertEqual(404, rejected.status)
                    self.assertEqual((missing.status, missing.json()),
                                     (rejected.status, rejected.json()))
                    self.assertTrue(all(gateway.store.verify_access_key(secret) is not None
                                        for secret in secrets.values()),
                                    "Rejected cross-account writes must leave both keys usable")

            for name, client in clients.items():
                with self.subTest(actor=name, operation="own-revoke"):
                    revoked = await self.post(client, gateway,
                                              f"/gateway/keys/{keys[name]}/revoke", {})
                    self.assertEqual(204, revoked.status)
                    self.assertTrue(gateway.store.verify_access_key(secrets[name]) is None)
                    if name == "admin":
                        self.assertTrue(gateway.store.verify_access_key(secrets["user"]) is not None)


if __name__ == "__main__":
    unittest.main()
