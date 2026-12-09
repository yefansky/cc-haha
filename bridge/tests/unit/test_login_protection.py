from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from aiohttp import ClientSession, ClientTimeout, CookieJar


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from cc_haha_gateway.app import (  # noqa: E402
    GatewayApp,
    _LoginIpRateLimiter,
    _LoginVerificationBusy,
    _LoginVerificationGate,
)
from cc_haha_gateway.store import LoginResult  # noqa: E402


_CSRF_RE = re.compile(r'name="csrf_token" value="([^"]+)"')
_TIMEOUT = ClientTimeout(total=5.0)


class LoginIpRateLimiterTests(unittest.TestCase):
    def test_default_budget_is_ten_and_refills_one_token_per_six_seconds(self) -> None:
        now = [500.0]
        limiter = _LoginIpRateLimiter(clock=lambda: now[0])

        for _ in range(10):
            self.assertEqual((True, 0), limiter.consume("198.51.100.20"))
        self.assertEqual((False, 6), limiter.consume("198.51.100.20"))
        now[0] += 6.0
        self.assertEqual((True, 0), limiter.consume("198.51.100.20"))

    def test_token_bucket_has_independent_burst_and_deterministic_refill(self) -> None:
        now = [100.0]
        limiter = _LoginIpRateLimiter(
            burst=2,
            refill_seconds=6.0,
            max_buckets=4,
            clock=lambda: now[0],
        )

        self.assertEqual((True, 0), limiter.consume("192.0.2.10"))
        self.assertEqual((True, 0), limiter.consume("192.0.2.10"))
        self.assertEqual((False, 6), limiter.consume("192.0.2.10"))
        self.assertEqual((True, 0), limiter.consume("192.0.2.11"))

        now[0] += 5.0
        self.assertEqual((False, 1), limiter.consume("192.0.2.10"))
        now[0] += 1.0
        self.assertEqual((True, 0), limiter.consume("192.0.2.10"))


class LoginVerificationGateTests(unittest.IsolatedAsyncioTestCase):
    async def test_two_active_eight_waiting_and_eleventh_rejected(self) -> None:
        gate = _LoginVerificationGate(max_active=2, max_waiting=8)
        release = asyncio.Event()
        inside = 0
        maximum_inside = 0

        async def worker() -> bool:
            nonlocal inside, maximum_inside
            admitted = await gate.acquire()
            if not admitted:
                return False
            inside += 1
            maximum_inside = max(maximum_inside, inside)
            try:
                await release.wait()
            finally:
                inside -= 1
                await gate.release()
            return True

        tasks = [asyncio.create_task(worker()) for _ in range(10)]
        for _ in range(100):
            if gate.active == 2 and gate.waiting == 8:
                break
            await asyncio.sleep(0)
        self.assertEqual(2, gate.active)
        self.assertEqual(8, gate.waiting)
        self.assertFalse(await gate.acquire())

        release.set()
        self.assertEqual([True] * 10, await asyncio.gather(*tasks))
        self.assertLessEqual(maximum_inside, 2)
        self.assertEqual(0, gate.active)
        self.assertEqual(0, gate.waiting)


class LoginProtectionIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_username_runs_dummy_and_keeps_persistent_failures(self) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(
                tempfile.TemporaryDirectory(prefix="cc-haha-login-protection-")
            )
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            stack.push_async_callback(gateway.stop)

            with patch(
                "cc_haha_gateway.app.verify_password", return_value=False
            ) as dummy_verify:
                results = [
                    await gateway._authenticate_login("missing-user", "candidate")
                    for _ in range(5)
                ]

            self.assertEqual([1, 2, 3, 4, 5], [item.failed_attempts for item in results])
            self.assertIsNotNone(results[-1].cooldown_until)
            self.assertEqual(5, dummy_verify.call_count)
            for call in dummy_verify.call_args_list:
                self.assertEqual("candidate", call.args[0])

    async def test_login_endpoint_returns_429_with_retry_after_by_remote(self) -> None:
        class RecordingLimiter:
            def __init__(self) -> None:
                self.remotes: list[str | None] = []

            def consume(self, remote: str | None) -> tuple[bool, int]:
                self.remotes.append(remote)
                return (len(self.remotes) == 1, 7)

        async with AsyncExitStack() as stack:
            temp = stack.enter_context(
                tempfile.TemporaryDirectory(prefix="cc-haha-login-rate-")
            )
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            limiter = RecordingLimiter()
            gateway._login_ip_limiter = limiter  # type: ignore[assignment]
            gateway._authenticate_login = AsyncMock(  # type: ignore[method-assign]
                return_value=LoginResult(False, None, 1, None)
            )
            await gateway.start(host="127.0.0.1", port=0)
            stack.push_async_callback(gateway.stop)

            jar = CookieJar(unsafe=True)
            async with ClientSession(cookie_jar=jar, timeout=_TIMEOUT) as browser:
                async with browser.get(
                    f"{gateway.base_url}/gateway/login"
                ) as response:
                    match = _CSRF_RE.search(await response.text())
                    self.assertIsNotNone(match)
                    csrf = match.group(1)

                form = {
                    "username": "somebody",
                    "password": "candidate",
                    "csrf_token": csrf,
                }
                async with browser.post(
                    f"{gateway.base_url}/gateway/login",
                    data=form,
                    headers={"Origin": gateway.base_url},
                ) as response:
                    self.assertEqual(401, response.status)
                async with browser.post(
                    f"{gateway.base_url}/gateway/login",
                    data=form,
                    headers={"Origin": gateway.base_url},
                ) as response:
                    self.assertEqual(429, response.status)
                    self.assertEqual("7", response.headers["Retry-After"])
                    self.assertEqual(
                        {"error": "LOGIN_RATE_LIMITED"}, await response.json()
                    )

            self.assertEqual(2, len(limiter.remotes))
            self.assertTrue(all(remote == "127.0.0.1" for remote in limiter.remotes))
            self.assertEqual(1, gateway._authenticate_login.await_count)

    async def test_full_verification_queue_maps_to_503(self) -> None:
        async with AsyncExitStack() as stack:
            temp = stack.enter_context(
                tempfile.TemporaryDirectory(prefix="cc-haha-login-busy-")
            )
            gateway = GatewayApp(data_dir=Path(temp) / "data")
            gateway._authenticate_login = AsyncMock(  # type: ignore[method-assign]
                side_effect=_LoginVerificationBusy
            )
            await gateway.start(host="127.0.0.1", port=0)
            stack.push_async_callback(gateway.stop)

            async with ClientSession(
                timeout=_TIMEOUT, cookie_jar=CookieJar(unsafe=True)
            ) as browser:
                async with browser.get(
                    f"{gateway.base_url}/gateway/login"
                ) as response:
                    match = _CSRF_RE.search(await response.text())
                    self.assertIsNotNone(match)
                    csrf = match.group(1)
                async with browser.post(
                    f"{gateway.base_url}/gateway/login",
                    data={
                        "username": "somebody",
                        "password": "candidate",
                        "csrf_token": csrf,
                    },
                    headers={"Origin": gateway.base_url},
                ) as response:
                    self.assertEqual(503, response.status)
                    self.assertEqual("1", response.headers["Retry-After"])
                    self.assertEqual({"error": "LOGIN_BUSY"}, await response.json())


if __name__ == "__main__":
    unittest.main()
