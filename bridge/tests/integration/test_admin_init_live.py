"""Real local CLI mutates a running temporary GatewayApp; no existing accounts."""

import asyncio
from contextlib import AsyncExitStack
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient
from tests.fixtures.fake_h5 import FakeH5Server


ROOT = Path(__file__).resolve().parents[2]
PASSWORD = "Admin fixture initial password 7!"
CSRF = re.compile(r'name="csrf_token" value="([^"]+)"')


class AdminInitLiveTests(unittest.IsolatedAsyncioTestCase):
    async def login(self, browser, base, username, password, location=None):
        async with browser.get(base + "/gateway/login") as response:
            token = CSRF.search(await response.text()).group(1)
        async with browser.post(base + "/gateway/login", allow_redirects=False,
                headers={"Origin": base}, data={"username": username, "password": password,
                                               "csrf_token": token}) as response:
            if location is None:
                self.assertEqual(401, response.status)
            else:
                self.assertEqual(303, response.status)
                self.assertEqual(location, response.headers.get("Location"))

    async def browser(self, stack):
        return await stack.enter_async_context(ClientSession(
            cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5)))

    async def test_cli_reset_running_gateway_invalidates_session_ws_but_preserves_keys_and_other_user(self):
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="admin-init-live-"))
            data = Path(temp) / "private-data"
            gateway = GatewayApp(data_dir=data)
            stack.push_async_callback(gateway.stop)
            admin = await gateway.create_user(username="reset-fixture", password=PASSWORD,
                                              is_admin=True, must_change_password=False)
            other = await gateway.create_user(username="other-fixture", password=PASSWORD,
                                              must_change_password=False)
            keys = {name: await gateway.create_access_key(owner_username=name, label="live fixture")
                    for name in ("reset-fixture", "other-fixture")}
            upstream = await stack.enter_async_context(FakeH5Server())
            await gateway.start(host="127.0.0.1", port=0)
            base = gateway.base_url
            clients, sockets = {}, {}
            for name, key in keys.items():
                tunnel = TunnelClient(gateway_url=base, access_key=key, upstream_url=upstream.base_url)
                stack.push_async_callback(tunnel.stop)
                await tunnel.start()
                await tunnel.wait_until_ready(timeout=5)
                client = await self.browser(stack)
                clients[name] = client
                await self.login(client, base, name, PASSWORD, "/gateway/devices")
                async with client.get(base + "/gateway/devices") as response:
                    listing = await response.json()
                async with client.post(base + f"/gateway/devices/{key.split('.', 1)[0]}/select",
                        headers={"Origin": base}, json={"csrf_token": listing["csrf_token"]}) as response:
                    self.assertEqual(200, response.status)
                socket = await client.ws_connect(base + "/ws/echo", origin=base)
                stack.push_async_callback(socket.close)
                sockets[name] = socket
                await socket.send_str("alive-before-reset")
                self.assertEqual("alive-before-reset", (await socket.receive(timeout=2)).data)

            process = await asyncio.create_subprocess_exec(
                sys.executable, "-B", "-m", "cc_haha_gateway", "admin-init", "--data-dir", str(data),
                cwd=ROOT, env={**os.environ, "PYTHONPATH": str(ROOT / "src"), "PYTHONUTF8": "1",
                               "PYTHONDONTWRITEBYTECODE": "1"},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                stdout, stderr = await asyncio.wait_for(process.communicate(b"reset-fixture\nRESET\n"), timeout=10)
            finally:
                if process.returncode is None:
                    process.kill()
                    await process.wait()
            self.assertEqual(0, process.returncode, "Local CLI must reset the running fixture's admin")
            text = stdout.decode("utf-8")
            match = re.search(r"随机初始密码（仅显示一次）：([^\r\n]+)", text)
            self.assertIsNotNone(match, "CLI must return a one-time password to its local terminal")
            temporary = match.group(1)
            self.assertEqual(1, text.count(temporary))
            self.assertTrue(temporary.encode() not in stderr)
            started = asyncio.get_running_loop().time()
            async with clients["reset-fixture"].get(base + "/gateway/account") as response:
                self.assertEqual(401, response.status, "Old session must fail on the next request")
            closed = await sockets["reset-fixture"].receive(timeout=2)
            self.assertIn(closed.type, {WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED})
            self.assertLess(asyncio.get_running_loop().time() - started, 2.5)
            current = gateway.store.get_user_by_username("reset-fixture")
            self.assertEqual(admin.id, current.id)
            self.assertEqual(admin.password_version + 1, current.password_version)
            self.assertTrue(current.must_change_password)
            self.assertEqual(other, gateway.store.get_user_by_username("other-fixture"))
            for key in keys.values():
                self.assertIsNotNone(gateway.store.verify_access_key(key))
                self.assertTrue(await gateway.tunnels.is_online(key.split(".", 1)[0]))
            async with clients["other-fixture"].get(base + "/gateway/account") as response:
                self.assertEqual(200, response.status)
            await sockets["other-fixture"].send_str("other-still-connected")
            self.assertEqual("other-still-connected", (await sockets["other-fixture"].receive(timeout=2)).data)
            invalid = await self.browser(stack)
            await self.login(invalid, base, "reset-fixture", PASSWORD)
            fresh = await self.browser(stack)
            await self.login(fresh, base, "reset-fixture", temporary, "/gateway/change-password")
            for path in ("/gateway/account", "/gateway/devices"):
                async with fresh.get(base + path) as response:
                    self.assertEqual(200, response.status, await response.text())
            async with fresh.get(base + "/gateway/admin/users") as response:
                self.assertEqual(403, response.status)
                self.assertEqual({"error": "PASSWORD_CHANGE_REQUIRED"}, await response.json())
            async with fresh.get(base + "/gateway/change-password", headers={"Accept": "text/html"}) as response:
                self.assertEqual(200, response.status)
                token = CSRF.search(await response.text()).group(1)
            permanent = "Admin fixture permanent password 8!"
            async with fresh.post(base + "/gateway/change-password", headers={"Origin": base},
                    json={"csrf_token": token, "current_password": temporary, "new_password": permanent}) as response:
                self.assertEqual(204, response.status)
            await self.login(fresh, base, "reset-fixture", permanent, "/gateway/devices")
            async with fresh.get(base + "/gateway/admin/users") as response:
                self.assertEqual(200, response.status)
            for path in data.iterdir():
                if path.is_file():
                    self.assertTrue(temporary.encode() not in path.read_bytes(), "Random password must not persist")


if __name__ == "__main__":
    unittest.main()
