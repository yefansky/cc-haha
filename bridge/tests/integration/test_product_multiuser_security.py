"""Product security: real local HTTP/tunnels; fake H5; injected cooldown clock.

No running deployment, external network, model or real user credentials are used.
Assertions deliberately avoid printing response bodies or generated credentials.
"""
from __future__ import annotations

import asyncio
import json
import re
import secrets
import tempfile
import unittest
from pathlib import Path
from typing import Any

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType
from yarl import URL

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient
from tests.fixtures.fake_h5 import FakeH5Server


class ProductMultiuserSecurityTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="product-security-")
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name) / "data"
        self.password = secrets.token_urlsafe(32)
        self.gateway = GatewayApp(data_dir=self.data)
        self.addAsyncCleanup(self.gateway.stop)
        self.users = {}
        for name in ("admin", "alice", "bob"):
            self.users[name] = await self.gateway.create_user(
                username=name, password=self.password, is_admin=name == "admin",
                must_change_password=False,
            )
        await self.gateway.start(host="127.0.0.1", port=0)
        self.base = self.gateway.base_url
        self.assertNotIn(URL(self.base).port, (18080, 3467))
        self.clients = {name: await self.browser() for name in self.users}
        for name, client in self.clients.items():
            self.assertEqual(303, await self.login(client, name, self.password))

    async def browser(self) -> ClientSession:
        client = ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=10))
        self.addAsyncCleanup(client.close)
        return client

    async def login(self, client: ClientSession, name: str, password: str) -> int:
        async with client.get(self.base + "/gateway/login") as response:
            self.assertEqual(200, response.status)
            match = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text())
            self.assertIsNotNone(match)
        async with client.post(self.base + "/gateway/login", data={
            "username": name, "password": password, "csrf_token": match.group(1),
        }, headers={"Origin": self.base}, allow_redirects=False) as response:
            await response.read()
            return response.status

    def csrf(self, client: ClientSession) -> str:
        return client.cookie_jar.filter_cookies(URL(self.base))["cc_haha_csrf_http"].value

    async def request(self, client: ClientSession, path: str, *, payload: dict[str, Any] | None = None,
                      token: str | None = None, origin: str | None = None) -> tuple[int, str, dict[str, str]]:
        kwargs: dict[str, Any] = {"allow_redirects": False}
        if payload is not None:
            csrf = self.csrf(client) if token is None else token
            kwargs.update(json={**payload, "csrf_token": csrf}, headers={
                "Origin": self.base if origin is None else origin, "X-CSRF-Token": csrf,
            })
        async with client.request("POST" if payload is not None else "GET", self.base + path, **kwargs) as response:
            return response.status, await response.text(), dict(response.headers)

    async def key(self, name: str) -> tuple[str, str]:
        status, body, headers = await self.request(self.clients[name], "/gateway/keys/create", payload={"label": name})
        self.assertEqual(201, status)
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        value = json.loads(body)
        return value["key"]["key_id"], value["access_key"]

    async def online(self, name: str) -> tuple[str, str, TunnelClient, FakeH5Server]:
        key_id, secret = await self.key(name)
        upstream = await FakeH5Server().start()
        self.addAsyncCleanup(upstream.stop)
        tunnel = TunnelClient(gateway_url=self.base, access_key=secret, upstream_url=upstream.base_url)
        self.addAsyncCleanup(tunnel.stop)
        await tunnel.start()
        await tunnel.wait_until_ready(timeout=5)
        status, _, _ = await self.request(self.clients[name], f"/gateway/devices/{key_id}/select", payload={})
        self.assertEqual(200, status)
        return key_id, secret, tunnel, upstream

    async def test_device_urls_isolate_two_tunnels_and_require_ownership(self) -> None:
        first, _, _, first_up = await self.online("alice")
        second, _, _, second_up = await self.online("alice")
        alice = self.clients["alice"]
        for device in (first, second, first):
            status, _, _ = await self.request(alice, f"/device/{device}/api/counter/increment", payload={})
            self.assertEqual(200, status)
        self.assertEqual((2, 1), (first_up.counter, second_up.counter))
        for device in (first, second):
            async with alice.ws_connect(self.base + f"/device/{device}/ws/echo", origin=self.base) as socket:
                await socket.send_str(device)
                self.assertEqual(device, (await socket.receive(timeout=3)).data)
        self.assertEqual(404, (await self.request(self.clients["bob"], f"/device/{first}/health"))[0])
        self.assertEqual(404, (await self.request(alice, f"/device/{first}/_gateway/healthz"))[0])
        anonymous = await self.browser()
        async with anonymous.get(self.base + f"/device/{first}/", headers={"Accept": "text/html", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate"}, allow_redirects=False) as response:
            self.assertEqual(303, response.status)
            self.assertIn("next=", response.headers["Location"])
        self.assertEqual(204, (await self.request(alice, f"/gateway/keys/{first}/revoke", payload={}))[0])
        self.assertEqual(404, (await self.request(alice, f"/device/{first}/health"))[0])
        self.assertEqual(200, (await self.request(alice, f"/device/{second}/api/counter/increment", payload={}))[0])

    async def test_secure_device_cookie_keeps_security_attributes(self) -> None:
        from types import SimpleNamespace
        from aiohttp import web
        response = web.Response()
        GatewayApp._set_device_session_cookie(SimpleNamespace(secure=True), response,
                                              "cgk_abcdefghijklmnop", "fixture-token", remembered=True)
        cookie = response.cookies["__Secure-cc_haha_device_cgk_abcdefghijklmnop"]
        self.assertTrue(cookie["secure"])
        self.assertTrue(cookie["httponly"])
        self.assertEqual("Lax", cookie["samesite"])
        self.assertEqual("/", cookie["path"])

    async def test_device_cookie_survives_signing_in_as_another_account(self) -> None:
        alice_id, _, _, _ = await self.online("alice")
        bob_id, _, _, _ = await self.online("bob")
        browser = self.clients["alice"]
        async with browser.get(self.base + f"/device/{alice_id}/", allow_redirects=False) as response:
            self.assertEqual(303, response.status)
        self.assertEqual(303, await self.login(browser, "bob", self.password))
        self.assertEqual(200, (await self.request(browser, f"/device/{alice_id}/api/counter/increment", payload={}))[0])
        self.assertEqual(200, (await self.request(browser, f"/device/{bob_id}/api/counter/increment", payload={}))[0])
        self.assertEqual(200, (await self.request(browser, f"/device/{alice_id}/gateway/client-config"))[0])
        other_browser = await self.browser()
        self.assertEqual(303, await self.login(other_browser, "bob", self.password))
        self.assertEqual(204, (await self.request(browser, "/gateway/logout", payload={}))[0])
        self.assertEqual(200, (await self.request(other_browser, "/gateway/account"))[0])
        self.assertEqual(401, (await self.request(browser, f"/device/{bob_id}/health"))[0])
        self.assertEqual(200, (await self.request(browser, f"/device/{alice_id}/gateway/client-config"))[0])
        self.assertEqual(404, (await self.request(browser, f"/device/{bob_id}/_gateway/healthz"))[0])

    async def test_html_select_has_stable_url_and_root_opens_management(self) -> None:
        device, _, _, _ = await self.online("alice")
        browser = self.clients["alice"]
        for _ in range(2):
            async with browser.post(self.base + f"/gateway/devices/{device}/select",
                    data={"csrf_token": self.csrf(browser)},
                    headers={"Origin": self.base, "Accept": "text/html"}, allow_redirects=False) as response:
                self.assertEqual(303, response.status)
                self.assertEqual(f"/device/{device}/", response.headers["Location"])
                self.assertTrue(any("HttpOnly" in value and f"cc_haha_device_http_{device}=" in value and "Path=/" in value
                                    for value in response.headers.getall("Set-Cookie", [])))
        async with browser.get(self.base + "/", headers={"Accept": "text/html"}, allow_redirects=False) as response:
            self.assertEqual(303, response.status)
            self.assertEqual("/gateway/devices", response.headers["Location"])

    async def test_device_url_login_returns_to_device_and_rejects_open_redirect(self) -> None:
        device, _, _, _ = await self.online("alice")
        browser = await self.browser()
        url = self.base + f"/gateway/login?next=/device/{device}/"
        async with browser.get(url) as response:
            match = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text())
            self.assertIsNotNone(match)
        async with browser.post(self.base + "/gateway/login", data={"username": "alice", "password": self.password, "csrf_token": match.group(1), "next": f"/device/{device}/"}, headers={"Origin": self.base}, allow_redirects=False) as response:
            self.assertEqual(303, response.status)
            self.assertEqual(f"/device/{device}/", response.headers["Location"])
        self.assertEqual(200, (await self.request(browser, f"/device/{device}/gateway/client-config"))[0])
        async with browser.get(self.base + f"/device/{device}/gateway/client-config", headers={"Sec-Fetch-Site": "cross-site"}) as response:
            self.assertEqual(403, response.status)
        async with browser.get(self.base + "/gateway/login?next=//evil.example/") as response:
            body = await response.text()
            self.assertIn('name="next" value=""', body)

    async def test_three_sessions_cannot_escalate_or_cross_select_revoke(self) -> None:
        a_id, _, _, a_up = await self.online("alice")
        b_id, _, _, b_up = await self.online("bob")
        for actor in ("alice", "bob"):
            client = self.clients[actor]
            for path, payload in (
                ("/gateway/admin/users", None),
                ("/gateway/admin/users/create", {"username": "escalated", "is_admin": True}),
                (f"/gateway/admin/users/{self.users['admin'].id}/reset-password", {}),
            ):
                self.assertEqual(403, (await self.request(client, path, payload=payload))[0])
        for actor, foreign in (("alice", b_id), ("bob", a_id), ("admin", a_id)):
            for prefix, action in (("devices", "select"), ("keys", "revoke")):
                status, body, _ = await self.request(self.clients[actor], f"/gateway/{prefix}/{foreign}/{action}", payload={"user_id": self.users['alice'].id, "is_admin": True})
                missing = await self.request(self.clients[actor], f"/gateway/{prefix}/cgk_nonexistent/{action}", payload={})
                self.assertEqual(404, status)
                self.assertEqual((status, body), missing[:2])
        results = await asyncio.gather(*(self.request(self.clients[name], "/api/counter/increment", payload={}) for name in ("alice", "bob") for _ in range(4)))
        self.assertEqual([200] * 8, [item[0] for item in results])
        self.assertEqual((4, 4), (a_up.counter, b_up.counter))
        self.assertEqual(204, (await self.request(self.clients['alice'], f"/gateway/keys/{a_id}/revoke", payload={}))[0])
        self.assertEqual(200, (await self.request(self.clients['bob'], "/api/counter/increment", payload={}))[0])
        self.assertEqual((4, 5), (a_up.counter, b_up.counter))

    async def test_admin_reset_invalidates_all_old_sessions_and_live_socket_only_for_target(self) -> None:
        _, alice_key, _, _ = await self.online("alice")
        await self.online("bob")
        second = await self.browser()
        self.assertEqual(303, await self.login(second, "alice", self.password))
        sockets = {}
        for name in ("alice", "bob"):
            socket = await self.clients[name].ws_connect(self.base + "/ws/echo", origin=self.base)
            self.addAsyncCleanup(socket.close)
            await socket.send_str("before-reset")
            self.assertEqual("before-reset", (await socket.receive(timeout=3)).data)
            sockets[name] = socket
        status, body, headers = await self.request(self.clients['admin'], f"/gateway/admin/users/{self.users['alice'].id}/reset-password", payload={})
        self.assertEqual(200, status)
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        temporary = json.loads(body)["temporary_password"]
        # Password reset revokes browser identity; device keys intentionally remain.
        self.assertIsNotNone(self.gateway.store.verify_access_key(alice_key))
        for client in (self.clients['alice'], second):
            self.assertEqual(401, (await self.request(client, "/gateway/account"))[0])
        message = await sockets['alice'].receive(timeout=3)
        self.assertIn(message.type, (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING))
        await sockets['bob'].send_str("bob-unaffected")
        self.assertEqual("bob-unaffected", (await sockets['bob'].receive(timeout=3)).data)
        self.assertEqual(401, await self.login(await self.browser(), "alice", self.password))
        fresh = await self.browser()
        self.assertEqual(303, await self.login(fresh, "alice", temporary))
        # 新行为：临时密码用户也能直接查看设备/选择设备（不再强制先改密）
        self.assertEqual(200, (await self.request(fresh, "/gateway/devices"))[0])

    async def test_admin_self_reset_can_recover_management_access(self) -> None:
        admin = self.clients['admin']
        status, body, headers = await self.request(admin, f"/gateway/admin/users/{self.users['admin'].id}/reset-password", payload={})
        self.assertEqual(200, status)
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        temporary = json.loads(body)["temporary_password"]
        self.assertEqual(401, (await self.request(admin, "/gateway/admin/users"))[0])
        recovered = await self.browser()
        self.assertEqual(303, await self.login(recovered, "admin", temporary))
        self.assertEqual(403, (await self.request(recovered, "/gateway/admin/users"))[0])
        replacement = secrets.token_urlsafe(32)
        status, _, _ = await self.request(recovered, "/gateway/change-password", payload={
            "current_password": temporary, "new_password": replacement,
        })
        self.assertEqual(204, status)
        self.assertEqual(401, (await self.request(recovered, "/gateway/admin/users"))[0])
        self.assertEqual(303, await self.login(recovered, "admin", replacement))
        self.assertEqual(200, (await self.request(recovered, "/gateway/admin/users"))[0])
        status, body, _ = await self.request(recovered, "/gateway/admin/users/create", payload={"username": "after-recovery"})
        self.assertEqual(201, status)
        self.assertFalse(json.loads(body)["user"]["is_admin"])

    async def test_csrf_tokens_are_session_bound_for_admin_and_user_mutations(self) -> None:
        key_id, _ = await self.key("alice")
        for actor, path, payload in (
            ("admin", "/gateway/admin/users/create", {"username": "csrf-denied"}),
            ("admin", f"/gateway/admin/users/{self.users['alice'].id}/reset-password", {}),
            ("alice", f"/gateway/keys/{key_id}/revoke", {}),
            ("alice", f"/gateway/devices/{key_id}/select", {}),
            ("alice", "/gateway/keys/create", {"label": "csrf-denied"}),
        ):
            for kwargs in ({"token": ""}, {"token": self.csrf(self.clients['bob'])}, {"origin": "null"}, {"origin": "http://127.0.0.1:1"}):
                self.assertEqual(403, (await self.request(self.clients[actor], path, payload=payload, **kwargs))[0])
        self.assertEqual(200, (await self.request(self.clients['alice'], "/gateway/account"))[0])
        self.assertEqual(204, (await self.request(self.clients['alice'], f"/gateway/keys/{key_id}/revoke", payload={}))[0])

    async def test_concurrent_keys_persist_without_plaintext_secrets(self) -> None:
        results = await asyncio.gather(*(self.key(name) for name in ("alice", "bob") for _ in range(3)))
        self.assertEqual(6, len({item[0] for item in results}))
        secrets_to_check = [secret for _, token in results for secret in (token, token.split('.', 1)[1])]
        for name, client in self.clients.items():
            for path in ("/gateway/account", "/gateway/devices", "/gateway/client-config"):
                status, body, _ = await self.request(client, path)
                self.assertEqual(200, status)
                self.assertFalse(any(secret in body for secret in secrets_to_check), "browser response leaked a key secret")
            if name != "admin":
                body = (await self.request(client, "/gateway/account"))[1]
                self.assertEqual(3, len(json.loads(body)["keys"]))
        revoked = results[0][0]
        self.assertEqual(204, (await self.request(self.clients['alice'], f"/gateway/keys/{revoked}/revoke", payload={}))[0])
        await self.gateway.stop()
        for path in self.data.rglob("*"):
            if path.is_file():
                raw = path.read_bytes()
                self.assertFalse(any(value.encode() in raw for value in [self.password, *secrets_to_check]), "persistent file leaked plaintext credentials")
        self.gateway = GatewayApp(data_dir=self.data)
        self.addAsyncCleanup(self.gateway.stop)
        await self.gateway.start(host="127.0.0.1", port=0)
        self.base = self.gateway.base_url
        for key_id, token in results:
            self.assertEqual(key_id != revoked, self.gateway.store.verify_access_key(token) is not None)
        for name, client in self.clients.items():
            self.assertEqual(200, (await self.request(client, "/gateway/account"))[0])
            self.assertEqual(name == "admin", json.loads((await self.request(client, "/gateway/account"))[1])["account"]["is_admin"])

    async def test_real_password_cooldown_survives_restart_then_recovers_with_injected_clock(self) -> None:
        client = await self.browser()
        for _ in range(5):
            self.assertEqual(401, await self.login(client, "alice", "deliberately-wrong"))
        self.assertEqual(401, await self.login(client, "alice", self.password))
        await self.gateway.stop()
        self.gateway = GatewayApp(data_dir=self.data)
        self.addAsyncCleanup(self.gateway.stop)
        await self.gateway.start(host="127.0.0.1", port=0)
        self.base = self.gateway.base_url
        self.assertEqual(401, await self.login(client, "alice", self.password))
        self.assertEqual(303, await self.login(await self.browser(), "bob", self.password))
        now = self.gateway.store._clock()
        self.gateway.store._clock = lambda: now + 301
        self.assertEqual(303, await self.login(client, "alice", self.password))
        self.assertEqual(200, (await self.request(client, "/gateway/account"))[0])

    async def test_real_ip_bucket_blocks_and_refills_with_injected_clock(self) -> None:
        # The real limiter and password verification remain intact; only elapsed
        # time is controlled. Three successful setup logins consumed three tokens.
        limiter = self.gateway._login_ip_limiter
        now = [limiter._clock()]
        limiter._clock = lambda: now[0]
        client = await self.browser()
        for index in range(7):
            self.assertEqual(401, await self.login(client, f"missing-{index}", "incorrect"))
        self.assertEqual(429, await self.login(client, "bob", self.password))
        now[0] += 6.01
        self.assertEqual(303, await self.login(client, "bob", self.password))
        self.assertEqual(200, (await self.request(client, "/gateway/account"))[0])


if __name__ == "__main__":
    unittest.main()
