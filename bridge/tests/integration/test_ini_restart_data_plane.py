"""Real managed restart and full data plane before/after editing temporary INI.

Only temporary accounts, data and OS-selected loopback ports are used. The sole
result payload contains port numbers and checks, never credentials or logs.
"""

import asyncio
from contextlib import AsyncExitStack
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import unittest

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.lifecycle import read_state
from cc_haha_tunnel.client import TunnelClient
from tests.fixtures.fake_h5 import FakeH5Server, FAKE_H5_MARKER


ROOT = Path(__file__).resolve().parents[2]
PYTHON = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
MANAGE = ROOT / "scripts/manage_gateway.py"
CSRF = re.compile(r'name="csrf_token" value="([^"]+)"')


@unittest.skipUnless(PYTHON.is_file(), "Requires this OS's prepared repository venv")
class IniRestartDataPlaneTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def ports():
        with socket.socket() as web, socket.socket() as device:
            web.bind(("127.0.0.1", 0))
            device.bind(("127.0.0.1", 0))
            return web.getsockname()[1], device.getsockname()[1]

    async def command(self, *arguments):
        process = await asyncio.create_subprocess_exec(
            str(PYTHON), "-B", *arguments, cwd=ROOT, env=self.environment,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            return await asyncio.wait_for(process.wait(), timeout=15)
        finally:
            if process.returncode is None:
                process.kill()  # Only this exact test-created management process.
                await process.wait()

    async def spawn(self, *arguments):
        process = await asyncio.create_subprocess_exec(
            str(PYTHON), "-B", *arguments, cwd=ROOT, env=self.environment,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.processes.append(process)
        return process

    async def cleanup_processes(self):
        await self.command(str(MANAGE), "stop", "--data-dir", str(self.data), "--timeout", "5")
        for process in self.processes:
            try:
                await asyncio.wait_for(process.wait(), timeout=8)
            except asyncio.TimeoutError:
                process.kill()  # Only a process spawned by this test, never a discovered PID.
                await process.wait()

    async def ready(self, process, ports, old_id=None):
        deadline = asyncio.get_running_loop().time() + 15
        async with ClientSession(timeout=ClientTimeout(total=2)) as client:
            while asyncio.get_running_loop().time() < deadline:
                self.assertIsNone(process.returncode, "Isolated gateway exited before readiness")
                try:
                    state = await asyncio.to_thread(read_state, self.data)
                except FileNotFoundError:
                    state = None
                if state and state["status"] == "running" and state["instance_id"] != old_id:
                    self.assertEqual(ports, (state["config"]["port"], state["config"]["device_port"]))
                    for port in ports:
                        async with client.get(f"http://127.0.0.1:{port}/gateway/healthz") as response:
                            self.assertEqual(200, response.status)
                    return state
                await asyncio.sleep(0.05)
        self.fail("Isolated gateway readiness timed out")

    async def exercise(self, stack, ports, upstream, username, password, secret, expected_counter):
        web, device = (f"http://127.0.0.1:{port}" for port in ports)
        tunnel = TunnelClient(gateway_url=device, access_key=secret, upstream_url=upstream.base_url)
        stack.push_async_callback(tunnel.stop)
        await tunnel.start()
        await tunnel.wait_until_ready(timeout=5)
        browser = await stack.enter_async_context(ClientSession(
            cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5)))
        async with browser.get(web + "/gateway/login") as response:
            self.assertEqual(200, response.status)
            match = CSRF.search(await response.text())
            self.assertIsNotNone(match, "Login must issue CSRF token")
        async with browser.post(web + "/gateway/login", allow_redirects=False,
                headers={"Origin": web}, data={"username": username, "password": password,
                                             "csrf_token": match.group(1)}) as response:
            self.assertEqual(303, response.status)
        async with browser.get(web + "/gateway/account", headers={"Accept": "application/json"}) as response:
            self.assertEqual(200, response.status)
            account = await response.json()
            self.assertTrue(account["account"]["username"] == username, "Same account must log in")
            self.assertTrue([key["key_id"] for key in account["keys"]] == [secret.split(".", 1)[0]],
                            "Same single Key must survive restart")
            self.assertTrue(secret not in json.dumps(account), "Account listing must not expose the secret")
        async with browser.get(web + "/gateway/client-config") as response:
            self.assertEqual(200, response.status)
            self.assertEqual(device, (await response.json())["gateway_url"])
        async with browser.get(web + "/gateway/devices", headers={"Accept": "application/json"}) as response:
            self.assertEqual(200, response.status)
            devices = await response.json()
            self.assertTrue(any(item["key_id"] == secret.split(".", 1)[0] and item["online"]
                                for item in devices["devices"]), "Same Key's real tunnel must be online")
        async with browser.post(web + f"/gateway/devices/{secret.split('.', 1)[0]}/select",
                headers={"Origin": web}, json={"csrf_token": devices["csrf_token"]}) as response:
            self.assertEqual(200, response.status)
        async with browser.get(web + "/") as response:
            self.assertEqual(200, response.status)
            self.assertIn(FAKE_H5_MARKER, await response.text())
        echo = await browser.ws_connect(web + "/ws/echo", origin=web)
        stack.push_async_callback(echo.close)
        await echo.send_str("ini-restart-echo")
        message = await echo.receive(timeout=3)
        self.assertEqual((WSMsgType.TEXT, "ini-restart-echo"), (message.type, message.data))
        await echo.send_bytes(b"\x00ini-restart\xff")
        message = await echo.receive(timeout=3)
        self.assertEqual((WSMsgType.BINARY, b"\x00ini-restart\xff"), (message.type, message.data))
        async with browser.ws_connect(web + "/ws/events", origin=web) as events:
            async with browser.post(web + "/api/counter/increment", headers={"Origin": web}) as response:
                self.assertEqual(200, response.status)
                self.assertEqual({"counter": expected_counter}, await response.json())
            event = await events.receive(timeout=3)
            self.assertEqual(WSMsgType.TEXT, event.type)
            self.assertEqual({"type": "counter_changed", "value": expected_counter}, json.loads(event.data))
        return tunnel, echo, account["account"]["id"]

    async def test_login_same_key_http_ws_before_and_after_real_ini_port_restart(self):
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="ini-restart-data-plane-"))
            self.data = Path(temp) / "private data"
            config = Path(temp) / "gateway.ini"
            self.environment = {**os.environ, "PYTHONPATH": str(ROOT / "src"), "PYTHONDONTWRITEBYTECODE": "1"}
            self.processes = []
            upstream = await stack.enter_async_context(FakeH5Server())
            username, password = "ini-port-user", secrets.token_urlsafe(32)
            seed = GatewayApp(data_dir=self.data)
            try:
                await seed.create_user(username=username, password=password, must_change_password=False)
                secret = await seed.create_access_key(owner_username=username, label="temporary port test")
            finally:
                await seed.stop()
            stack.push_async_callback(self.cleanup_processes)
            before_ports = self.ports()
            config.write_text(f"[web]\nport={before_ports[0]}\n[device]\nport={before_ports[1]}\n", encoding="utf-8")
            original = await self.spawn("-m", "cc_haha_gateway", "server", "--data-dir", str(self.data),
                                        "--config", str(config))
            before = await self.ready(original, before_ports)
            old_tunnel, old_socket, account_id = await self.exercise(
                stack, before_ports, upstream, username, password, secret, 1)

            after_ports = self.ports()  # The old ports are still bound, so these must differ.
            self.assertFalse(set(before_ports) & set(after_ports))
            config.write_text(f"[web]\nport={after_ports[0]}\n[device]\nport={after_ports[1]}\n", encoding="utf-8")
            restarted = await self.spawn(str(MANAGE), "restart", "--data-dir", str(self.data), "--timeout", "8")
            after = await self.ready(restarted, after_ports, before["instance_id"])
            self.assertEqual(0, await asyncio.wait_for(original.wait(), timeout=5))
            await asyncio.wait_for(old_tunnel.wait_closed(), timeout=5)
            self.assertIn((await old_socket.receive(timeout=3)).type,
                          {WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED})
            for port in before_ports:
                try:
                    _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), timeout=3)
                except ConnectionRefusedError:
                    continue
                writer.close()
                await writer.wait_closed()
                self.fail("An old listener still accepts connections after restart")
            _, _, after_account_id = await self.exercise(
                stack, after_ports, upstream, username, password, secret, 2)
            self.assertEqual(account_id, after_account_id)
            self.assertNotEqual(before["instance_id"], after["instance_id"])
            self.assertEqual(str(config), after["config"]["config_file"])
            result = {"before": dict(zip(("web", "device"), before_ports)),
                      "after": dict(zip(("web", "device"), after_ports)),
                      "checks": {"login_both": True, "same_account_and_key": True,
                                 "real_tunnel_both": True, "http_both": True, "websocket_both": True,
                                 "operation_event_both": True, "old_ports_closed": True,
                                 "old_tunnel_and_ws_closed": True, "real_restart": True}}
        print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
