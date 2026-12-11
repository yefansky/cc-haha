"""Focused web-boundary integration tests for the Stage 1 GatewayApp."""

from __future__ import annotations

import re
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, CookieJar

from cc_haha_gateway.app import GatewayApp


_CSRF_RE = re.compile(r'name="csrf_token" value="([^"]+)"')
_TIMEOUT = ClientTimeout(total=5.0)


class GatewayWebIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_login_select_config_and_offline_boundary(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cc-haha-gateway-web-") as temp:
            data_dir = Path(temp) / "data"
            gateway = GatewayApp(data_dir=data_dir)
            await gateway.create_user(
                username="alice",
                password="Stage1 integration password 7!",
                must_change_password=False,
            )
            access_key = await gateway.create_access_key(
                owner_username="alice", label="offline fixture"
            )
            key_id = access_key.split(".", 1)[0]
            await gateway.start(host="127.0.0.1", port=0)
            self.addAsyncCleanup(gateway.stop)

            secret_values = [
                (data_dir / name).read_bytes()
                for name in ("key.secret", "session.secret", "csrf.secret")
            ]
            self.assertEqual([32, 32, 32], [len(value) for value in secret_values])
            self.assertEqual(3, len(set(secret_values)))

            jar = CookieJar(unsafe=True)
            async with ClientSession(cookie_jar=jar, timeout=_TIMEOUT) as browser:
                async with browser.get(
                    f"{gateway.base_url}/gateway/healthz"
                ) as response:
                    self.assertEqual(200, response.status)
                    self.assertEqual({"status": "ok"}, await response.json())
                    self.assertEqual("nosniff", response.headers["X-Content-Type-Options"])
                    self.assertEqual("DENY", response.headers["X-Frame-Options"])

                async with browser.get(
                    f"{gateway.base_url}/gateway/login"
                ) as response:
                    csrf_match = _CSRF_RE.search(await response.text())
                    self.assertIsNotNone(csrf_match)
                    login_csrf = csrf_match.group(1)

                async with browser.post(
                    f"{gateway.base_url}/gateway/login",
                    data={
                        "username": "alice",
                        "password": "Stage1 integration password 7!",
                        "csrf_token": login_csrf,
                    },
                    headers={"Origin": gateway.base_url},
                    allow_redirects=False,
                ) as response:
                    self.assertEqual(303, response.status)
                    cookies = response.headers.getall("Set-Cookie", [])
                    session_cookie = next(
                        value
                        for value in cookies
                        if value.startswith("cc_haha_session_http=")
                    )
                    self.assertIn("HttpOnly", session_cookie)
                    self.assertIn("SameSite=Lax", session_cookie)
                    self.assertNotIn("Secure", session_cookie)

                async with browser.get(
                    f"{gateway.base_url}/gateway/devices"
                ) as response:
                    self.assertEqual(200, response.status)
                    payload = await response.json()
                    csrf = payload["csrf_token"]
                    self.assertEqual(
                        [
                            {
                                "key_id": key_id,
                                "label": "offline fixture",
                                "online": False,
                                "selected": False,
                            }
                        ],
                        payload["devices"],
                    )

                async with browser.post(
                    f"{gateway.base_url}/gateway/devices/{key_id}/select",
                    json={"csrf_token": csrf},
                    headers={
                        "Origin": "http://attacker.invalid",
                        "X-CSRF-Token": csrf,
                    },
                ) as response:
                    self.assertEqual(403, response.status)
                    self.assertEqual("REQUEST_REJECTED", (await response.json())["error"])

                async with browser.post(
                    f"{gateway.base_url}/gateway/devices/{key_id}/select",
                    json={"csrf_token": csrf},
                    headers={
                        "Origin": gateway.base_url,
                        "X-CSRF-Token": csrf,
                    },
                ) as response:
                    self.assertEqual(200, response.status)
                    self.assertEqual(key_id, (await response.json())["selected_key_id"])

                # 已选设备后，明确标记为跨站的请求不得到达设备 H5（远程控制面）
                async with browser.get(
                    f"{gateway.base_url}/h5-probe",
                    headers={"Sec-Fetch-Site": "cross-site"},
                ) as response:
                    self.assertEqual(403, response.status)
                    self.assertEqual(
                        "REQUEST_REJECTED", (await response.json())["error"]
                    )

                async with browser.get(
                    f"{gateway.base_url}/gateway/client-config"
                ) as response:
                    self.assertEqual(200, response.status)
                    config = await response.json()
                    self.assertEqual(1, config["protocol_version"])
                    self.assertNotIn(access_key, str(config))

                async with browser.get(f"{gateway.base_url}/") as response:
                    self.assertEqual(503, response.status)
                    self.assertEqual("DEVICE_OFFLINE", (await response.json())["error"])

                async with browser.get(
                    f"{gateway.base_url}/gateway/v1/tunnels/connect",
                    headers={"Authorization": "Bearer invalid"},
                ) as response:
                    self.assertEqual(401, response.status)
                    self.assertEqual("KEY_INVALID", (await response.json())["error"])

            await gateway.stop()


if __name__ == "__main__":
    unittest.main()
