"""Bounded offline auth audit: real gateway/SQLite/tunnel, instrumented HTTP upstream.

No production handlers are mocked. Raw HTTP preserves duplicate headers and paths.
The upstream is a counter fixture, not the real cc-haha control plane.
"""

import asyncio
import re
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, CookieJar, web
from yarl import URL

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient


SESSION = "cc_haha_session_http"
CSRF = "cc_haha_csrf_http"
PASSWORD = "Offline audit password 7!"


class AuthBypassAuditTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="auth-bypass-audit-")
        self.addCleanup(self.temp.cleanup)
        self.hits = []

        async def upstream(request):
            await request.read()
            self.hits.append((request.method, request.path, dict(request.headers)))
            return web.json_response({"fixture": "authorized-upstream"})

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", upstream)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        self.addAsyncCleanup(self.runner.cleanup)
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.upstream = "http://127.0.0.1:" + str(self.runner.addresses[0][1])
        self.gateway = GatewayApp(data_dir=Path(self.temp.name) / "gateway")
        self.addAsyncCleanup(self.gateway.stop)
        self.user = await self.gateway.create_user(username="audit-user", password=PASSWORD)
        await self.gateway.create_user(username="audit-admin", password=PASSWORD, is_admin=True)
        await self.gateway.start(host="127.0.0.1", port=0)
        self.base = self.gateway.base_url
        self.key = await self.gateway.create_access_key(owner_username="audit-user")
        self.tunnel = TunnelClient(gateway_url=self.base, access_key=self.key,
                                   upstream_url=self.upstream)
        self.addAsyncCleanup(self.tunnel.stop)
        await self.tunnel.start()
        await self.tunnel.wait_until_ready(timeout=5)

    async def browser(self):
        client = ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5))
        self.addAsyncCleanup(client.close)
        return client

    def cookie(self, browser, name):
        return browser.cookie_jar.filter_cookies(URL(self.base))[name].value

    async def login(self, browser, *, remember=False):
        async with browser.get(self.base + "/gateway/login") as response:
            token = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text())[1]
        async with browser.post(self.base + "/gateway/login", headers={"Origin": self.base},
                                data={"username": "audit-user", "password": PASSWORD,
                                      "csrf_token": token, "remember_me": "1" if remember else "0"},
                                allow_redirects=False) as response:
            await response.read()
            self.assertEqual(303, response.status)
        return self.cookie(browser, SESSION)

    async def selected_browser(self):
        browser = await self.browser()
        await self.login(browser)
        async with browser.post(self.base + "/gateway/devices/" + self.key.split(".")[0] + "/select",
                                headers={"Origin": self.base, "X-CSRF-Token": self.cookie(browser, CSRF)}) as response:
            await response.read()
            self.assertIn(response.status, (200, 204))
        async with browser.get(self.base + "/audit-positive") as response:
            self.assertEqual(200, response.status)
            self.assertEqual("authorized-upstream", (await response.json())["fixture"])
        self.assertEqual(1, len(self.hits))
        self.hits.clear()
        return browser

    async def raw(self, method, target, headers=(), body=b""):
        """Send one bounded request; never render Cookie/Authorization in assertions."""
        port = URL(self.base).port
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        try:
            pairs = list(headers)
            if not any(name.lower() == "host" for name, _ in pairs):
                pairs.insert(0, ("Host", URL(self.base).raw_authority))
            pairs.extend((("Connection", "close"), ("Content-Length", str(len(body)))))
            wire = f"{method} {target} HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in pairs) + "\r\n"
            writer.write(wire.encode("ascii") + body)
            await writer.drain()
            result = await asyncio.wait_for(reader.read(65536), timeout=5)
            self.assertTrue(result.startswith(b"HTTP/1."), "expected an HTTP response")
            return int(result.split(b" ", 2)[1])
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_anonymous_route_method_and_credential_transport_matrix(self):
        browser = await self.selected_browser()
        valid = self.cookie(browser, SESSION)
        protected = ("/gateway/account", "/gateway/change-password", "/gateway/devices",
                     "/gateway/client-config", "/gateway/admin/users", "/gateway/logout",
                     "/gateway/keys/create", "/gateway/admin/users/create",
                     "/gateway/admin/invitations/create", "/gateway/admin/users/1/reset-password",
                     "/gateway/devices/unknown/select", "/gateway/keys/unknown/revoke",
                     "/gateway/v1/tunnels/connect", "/audit-negative")
        for path in protected:
            for method in ("GET", "HEAD", "POST", "OPTIONS"):
                with self.subTest(path=path, method=method):
                    status = await self.raw(method, path, (("Origin", self.base),))
                    self.assertIn(status, (400, 401, 403, 404, 405))
        for headers in (
            (("Authorization", "Bearer " + valid),),
            (("Authorization", "Bearer " + self.key),),
            (("X-Forwarded-User", "audit-admin"), ("X-Remote-User", "audit-admin")),
            (("Cookie", "__Host-cc_haha_session=" + valid),),
            (("Cookie", SESSION + "=unknown; " + SESSION + "=also-unknown"),),
            (("Cookie", SESSION + "=unknown"), ("Cookie", SESSION + "=also-unknown")),
        ):
            self.assertEqual(401, await self.raw("GET", "/audit-negative", headers))
        self.assertEqual(401, await self.raw("GET", "/audit-negative?session=" + valid))
        self.assertEqual(0, len(self.hits))

    async def test_duplicate_host_origin_and_forwarding_headers(self):
        browser = await self.selected_browser()
        cookie = ("Cookie", SESSION + "=" + self.cookie(browser, SESSION))
        host = URL(self.base).raw_authority
        for extra in (
            (("Host", host), ("Host", host)),
            (("Host", "attacker.invalid"), ("X-Forwarded-Host", host)),
            (("Origin", self.base), ("Origin", self.base)),
            (("Origin", "null"), ("X-Forwarded-Proto", "http")),
            (("Origin", self.base + "/"),),
            (("Forwarded", "for=127.0.0.1;host=" + host),),
        ):
            self.assertIn(await self.raw("POST", "/audit-negative", (cookie, *extra)), (400, 403))
        self.assertEqual(0, len(self.hits))
        self.assertEqual(200, await self.raw("POST", "/audit-positive", (
            cookie, ("Origin", self.base), ("Authorization", "Bearer fixture-only"),
            ("Forwarded", "for=127.0.0.1"), ("X-Forwarded-For", "127.0.0.1"),
            ("Proxy-Authorization", "fixture-only"))))
        forwarded = {name.lower() for name in self.hits[0][2]}
        self.assertTrue(forwarded.isdisjoint({"authorization", "cookie", "forwarded",
                                             "x-forwarded-for", "proxy-authorization"}))

    async def test_reserved_canonicalization_and_methods_do_not_reach_upstream(self):
        browser = await self.selected_browser()
        headers = (("Cookie", SESSION + "=" + self.cookie(browser, SESSION)), ("Origin", self.base))
        paths = ("/SDK/config", "/API/H5-ACCESS/status", "/_LOCAL/gateway/state",
                 "/a/%2e%2e/%73dk/config", "/a/%252e%252e/%2573dk/config",
                 "/%2573dk/config", "/%252573dk/config", "/api%2fh5-access/status",
                 "/api%252fh5-access/status", "/%255flocal/gateway/state",
                 "/gateway%2fadmin/users", "/gateway/admin/users/",
                 "/sdk/config?path=/audit-positive", "//127.0.0.1:1/audit-negative")
        for path in paths:
            with self.subTest(path=path):
                self.assertIn(await self.raw("GET", path, headers), (400, 403, 404, 502))
        self.assertIn(await self.raw("GET", self.upstream + "/audit-negative", headers), (400, 404))
        self.assertIn(await self.raw("CONNECT", "/audit-negative", headers), (400, 404, 405))
        for method in ("TRACE", "DELETE", "PATCH"):
            self.assertIn(await self.raw(method, "/gateway/admin/users", headers), (400, 404, 405))
        self.assertEqual(0, len(self.hits))

    async def test_login_rotates_injected_and_existing_sessions(self):
        browser = await self.browser()
        browser.cookie_jar.update_cookies({SESSION: "attacker-chosen-not-a-session"}, response_url=URL(self.base))
        first = await self.login(browser)
        self.assertTrue(first != "attacker-chosen-not-a-session", "login must issue a fresh session")
        second = await self.login(browser)
        self.assertTrue(first != second, "login must rotate existing sessions")
        self.assertEqual(43, len(second))
        self.assertEqual(43, len(self.cookie(browser, CSRF)))
        for stale in (first, "attacker-chosen-not-a-session"):
            self.assertEqual(401, await self.raw("GET", "/audit-negative", (("Cookie", SESSION + "=" + stale),)))
        # Duplicate valid user cookies do not become administrator identity.
        for cookie in (f"{SESSION}={second}; {SESSION}=invalid", f"{SESSION}=invalid; {SESSION}={second}"):
            self.assertIn(await self.raw("GET", "/gateway/admin/users", (("Cookie", cookie),)), (401, 403))
        async with browser.get(self.base + "/gateway/account") as response:
            self.assertEqual(200, response.status)
            self.assertFalse((await response.json())["account"]["is_admin"])
        self.assertEqual(0, len(self.hits))

    async def test_remembered_session_absolute_expiry_uses_server_clock(self):
        browser = await self.browser()
        token = await self.login(browser, remember=True)
        session = self.gateway.store.verify_session_read_only(token)
        self.assertIsNotNone(session)
        original = self.gateway.store._clock
        try:
            self.gateway.store._clock = lambda: session.expires_at
            self.assertEqual(401, await self.raw("GET", "/audit-negative", (("Cookie", SESSION + "=" + token),)))
        finally:
            self.gateway.store._clock = original
        self.assertEqual(0, len(self.hits))

    async def test_public_pages_cannot_convert_setup_invitation_into_user_session(self):
        browser = await self.browser()
        before = len(self.gateway.store.list_users())
        for path in ("/gateway/login", "/gateway/register", "/gateway/healthz"):
            async with browser.get(self.base + path) as response:
                self.assertEqual(200, response.status)
                await response.read()
        self.assertNotIn(SESSION, browser.cookie_jar.filter_cookies(URL(self.base)))
        async with browser.get(self.base + "/gateway/setup") as response:
            self.assertEqual(403, response.status)
            await response.read()
        for path in ("/gateway/setup", "/gateway/register"):
            async with browser.get(self.base + "/gateway/register") as response:
                csrf = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text())[1]
            async with browser.post(self.base + path, headers={"Origin": self.base},
                                    json={"csrf_token": csrf, "invitation_token": "unknown-token",
                                          "username": "uninvited", "password": PASSWORD,
                                          "is_admin": True}, allow_redirects=False) as response:
                self.assertEqual(400, response.status)
                await response.read()
        self.assertEqual(before, len(self.gateway.store.list_users()))
        self.assertEqual(0, len(self.hits))

    async def test_bootstrap_invitation_is_bound_to_setup_route(self):
        gateway = GatewayApp(data_dir=Path(self.temp.name) / "fresh-setup")
        self.addAsyncCleanup(gateway.stop)
        invitation = gateway.store.create_registration_invitation(bootstrap=True)
        await gateway.start(host="127.0.0.1", port=0)
        browser = await self.browser()
        for route, expected in (("register", 400), ("setup", 200)):
            async with browser.get(gateway.base_url + "/gateway/" + route) as response:
                self.assertEqual(200, response.status)
                csrf = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text())[1]
            async with browser.post(gateway.base_url + "/gateway/" + route,
                                    headers={"Origin": gateway.base_url},
                                    json={"csrf_token": csrf, "invitation_token": invitation,
                                          "username": "bootstrap-audit", "password": PASSWORD}) as response:
                self.assertEqual(expected, response.status)
                await response.read()
            self.assertEqual(0 if route == "register" else 1, len(gateway.store.list_users()))
        self.assertTrue(gateway.store.list_users()[0].is_admin)
        self.assertNotIn(SESSION, browser.cookie_jar.filter_cookies(URL(gateway.base_url)))
        self.assertEqual(0, len(self.hits))


if __name__ == "__main__":
    unittest.main()
