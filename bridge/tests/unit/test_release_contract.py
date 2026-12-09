"""Harness safety contracts; not evidence of a working release."""
import importlib.util
import asyncio
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from unittest.mock import AsyncMock, Mock

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "verify_release.py"
spec = importlib.util.spec_from_file_location("verify_release_contract_target", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReleaseContractTests(unittest.TestCase):
    def test_cli_resolves_relative_executables_before_changing_cwd(self):
        runner = AsyncMock(return_value={"result": "PASS"})
        with patch.object(sys, "argv", [str(SCRIPT), "gateway.exe", "tunnel.exe", "--suite"]), \
                patch.object(module, "verify_suite", runner), patch("builtins.print"):
            module.main()
        runner.assert_awaited_once_with(Path("gateway.exe").resolve(), Path("tunnel.exe").resolve())

    def test_child_has_no_python_path_or_credentials(self):
        with patch.dict(os.environ, {"PATH": "private/python", "OPENAI_API_KEY": "secret",
                                    "PYTHONPATH": "inject", "HTTP_PROXY": "private"}):
            env = module.isolated_env(Path("isolated"))
        self.assertEqual(env["PATH"], "")
        for name in ("OPENAI_API_KEY", "PYTHONPATH", "HTTP_PROXY"):
            self.assertNotIn(name, env)
        self.assertEqual(env["HOME"], "isolated")

    def test_snapshot_detects_added_runtime_data(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            before = module.snapshot(root)
            (root / "unexpected.sqlite3").touch()
            self.assertNotEqual(before, module.snapshot(root))

    def test_no_production_imports_or_verification_bypass(self):
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("from cc_haha_gateway", source)
        self.assertNotIn("from cc_haha_tunnel", source)
        self.assertNotIn("ssl=False", source)
        self.assertNotIn("CERT_NONE", source)
        self.assertNotIn("write_text", source)

    def test_public_fixture_reader_does_not_execute_test_modules(self):
        values = module.public_tls_fixtures()
        self.assertEqual(len(values), 5)
        self.assertTrue(values["CA_PEM"].startswith("-----BEGIN CERTIFICATE-----"))


class ReleaseTLSContractTests(unittest.IsolatedAsyncioTestCase):
    async def test_setup_token_readiness_is_one_time_and_not_reported(self):
        token = "t" * 40
        child = Mock(lines=[("Local setup token (valid 15 minutes, shown once): " + token + "\n").encode()])
        with patch.object(module, "launcher_startup", AsyncMock(return_value=("http://127.0.0.1:12345", None))):
            self.assertEqual(await module.launcher_setup_startup(child), ("http://127.0.0.1:12345", token))
            child.lines *= 2
            with self.assertRaisesRegex(AssertionError, "setup token must display exactly once"):
                await module.launcher_setup_startup(child)
            child.lines = []
            with self.assertRaisesRegex(AssertionError, "setup token must display exactly once"):
                await module.launcher_setup_startup(child)

    async def test_no_implicit_admin_rejection_uses_non_loopback(self):
        children = []
        async def start(_exe, arguments, _directory):
            child = Mock(close=AsyncMock(), assert_no_secrets=Mock())
            child.process.wait = AsyncMock(return_value=2)
            is_tls = "--tls-cert" in arguments
            child.lines = [b"TLS_CONFIG_INVALID" if is_tls else b"ADMIN_INIT_REQUIRED"]
            children.append(arguments)
            return child
        with patch.object(module.Child, "start", start):
            await module.verify_launcher_rejections(Path("gateway"))
        negative = children[1]
        self.assertEqual(negative[negative.index("--public-origin") + 1], "http://192.0.2.1:8080")
        host_values = [negative[i + 1] for i, value in enumerate(negative) if value == "--host"]
        self.assertEqual(host_values[-1], "0.0.0.0")
        port_values = [negative[i + 1] for i, value in enumerate(negative) if value == "--port"]
        self.assertGreater(int(port_values[-1]), 0)  # Port zero is loopback-only.
        self.assertNotIn("--init-admin", negative)

    async def test_real_https_wss_fixture_validation(self):
        result = await module.verify_tls_fixture()
        self.assertEqual(result["result"], "PASS")
        self.assertEqual(len(result["tls_cases"]), 4)
        self.assertFalse(result["frozen_client"])
        self.assertFalse(result["system_trust_modified"])

    async def test_launcher_exact_text_contract(self):
        class Output:
            stdout_lines = asyncio.Queue()
        child = Output()
        password = "a" * 32
        child.stdout_lines.put_nowait(f"Administrator password (shown once): {password}\n".encode())
        child.stdout_lines.put_nowait(b"WARNING: HTTP is unencrypted\n")
        child.stdout_lines.put_nowait(b"cc-haha gateway listening on http://127.0.0.1:12345\n")
        self.assertEqual(await module.launcher_startup(child, True), ("http://127.0.0.1:12345", password))

    async def test_launcher_rejects_repeated_password_on_restart(self):
        class Output:
            stdout_lines = asyncio.Queue()
        child = Output()
        child.stdout_lines.put_nowait(b"Administrator password (shown once): " + b"a" * 32 + b"\n")
        with self.assertRaisesRegex(AssertionError, "unexpected password disclosure"):
            await module.launcher_startup(child, False)

    async def test_launcher_does_not_accept_json_readiness(self):
        class Output:
            stdout_lines = asyncio.Queue()
        child = Output()
        child.stdout_lines.put_nowait(b'{"event":"ready","base_url":"http://127.0.0.1:12345"}\n')
        child.stdout_lines.put_nowait(None)
        with self.assertRaisesRegex(AssertionError, "launcher exited before readiness"):
            await module.launcher_startup(child, False)

    async def test_real_child_state_event_and_open_stdin(self):
        with tempfile.TemporaryDirectory() as temp:
            child = await module.Child.start(Path(sys.executable), ["-c",
                "import json,sys; json.loads(sys.stdin.readline()); print(json.dumps({'event':'state','state':'online'}),flush=True); sys.stdin.read()"], Path(temp))
            try:
                child.process.stdin.write(b'{"test_only":true}\n')
                await child.process.stdin.drain()
                event = await child.event({"online"})
                self.assertEqual(event["state"], "online")
                self.assertFalse(child.process.stdin.is_closing())
                self.assertIsNone(child.process.returncode)
            finally:
                await child.close()
            self.assertIsNotNone(child.process.returncode)

    async def test_real_child_secret_output_detection_is_safe(self):
        with tempfile.TemporaryDirectory() as temp:
            child = await module.Child.start(Path(sys.executable), ["-c",
                "print('PUBLIC_TEST_ONLY_SENTINEL')"], Path(temp))
            await child.process.wait()
            await child.close()
            with self.assertRaisesRegex(AssertionError, "^secret leakage$"):
                child.assert_no_secrets(["PUBLIC_TEST_ONLY_SENTINEL"])

    async def test_non_utf8_warning_does_not_change_ascii_startup_contract(self):
        class Output:
            stdout_lines = asyncio.Queue()
        child = Output()
        child.stdout_lines.put_nowait(b"WARNING: \xff\xfe\n")
        child.stdout_lines.put_nowait(b"cc-haha gateway listening on http://127.0.0.1:12345\n")
        self.assertEqual(await module.launcher_startup(child, False), ("http://127.0.0.1:12345", None))

    async def test_forced_cleanup_never_passes(self):
        child = object.__new__(module.Child)
        child.process = Mock(returncode=None)
        child.process.wait = AsyncMock(side_effect=[TimeoutError(), -9])
        child.console_control = False
        child.require_clean_exit = False
        child.forced_cleanup = False
        child.tasks = []
        with self.assertRaisesRegex(AssertionError, "forced cleanup is not graceful acceptance"):
            await child.close()
        child.process.kill.assert_called_once()

    async def test_nonzero_graceful_exit_never_passes(self):
        child = object.__new__(module.Child)
        child.process = Mock(returncode=7)
        child.process.wait = AsyncMock(return_value=7)
        child.console_control = False
        child.require_clean_exit = True
        child.forced_cleanup = False
        child.tasks = []
        with self.assertRaisesRegex(AssertionError, "gateway did not exit cleanly"):
            await child.close()

    async def test_all_children_cleaned_even_if_one_fails(self):
        first = Mock(close=AsyncMock(side_effect=AssertionError("private diagnostic")))
        second = Mock(close=AsyncMock())
        with self.assertRaisesRegex(AssertionError, "^child cleanup failed$"):
            await module.close_children([first, second])
        first.close.assert_awaited_once()
        second.close.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
