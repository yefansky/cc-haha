"""Real loopback startup and upgrade continuity using isolated temporary data."""
import asyncio
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import aiohttp
from cc_haha_gateway import launcher as subject
from cc_haha_gateway.app import GatewayApp


class LauncherIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="gateway-launcher-int-")
        self.root = Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)
        self.config = {**subject.DEFAULTS, "port": 0}

    async def run_once(self, username=None, save=True):
        out = io.StringIO()
        stop = asyncio.Event()
        with redirect_stdout(out):
            task = asyncio.create_task(subject._serve(self.root, self.config, username,
                                                      save_config=save, shutdown=stop))
            try:
                for _ in range(300):
                    if "cc-haha gateway listening on " in out.getvalue():
                        break
                    if task.done():
                        await task
                    await asyncio.sleep(.01)
                else:
                    self.fail("startup did not become ready")
                lines = out.getvalue().splitlines()
                url = next(line.split(" on ", 1)[1] for line in lines if line.startswith("cc-haha gateway listening on "))
                self.assertNotEqual(url.rsplit(":", 1)[-1], "0")
                async with aiohttp.ClientSession() as client:
                    async with client.get(url + "/gateway/healthz") as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(await response.json(), {"status": "ok"})
            finally:
                stop.set()
                await task
        return out.getvalue()

    async def test_first_random_admin_and_upgrade_keeps_user_key_and_secrets(self):
        output = await self.run_once("first-admin")
        prefix = "Administrator password (shown once): "
        self.assertEqual(output.count(prefix), 1)
        password = next(line[len(prefix):] for line in output.splitlines() if line.startswith(prefix))
        self.assertGreaterEqual(len(password), 32)
        self.assertIn("HTTP is unencrypted", output)
        gateway = GatewayApp(data_dir=self.root)
        try:
            admin = gateway.store.verify_login("first-admin", password)
            self.assertTrue(admin.is_admin)
            self.assertTrue(admin.must_change_password)
            user = await gateway.create_user(username="ordinary", password="Temporary-test-password-123!")
            key = await gateway.create_access_key(owner_username="ordinary")
            user_id = user.id
        finally:
            await gateway.stop()
        before = {path.name: path.read_bytes() for path in self.root.glob("*.secret")}
        config_before = (self.root / subject.CONFIG_NAME).read_bytes()
        # A replacement program sees the same independent data directory. Even
        # --init-admin with another username must not create/reset an account.
        second = await self.run_once("ignored-new-admin", save=False)
        self.assertNotIn(prefix, second)
        self.assertNotIn(password, second)
        self.assertEqual(before, {path.name: path.read_bytes() for path in self.root.glob("*.secret")})
        self.assertEqual(config_before, (self.root / subject.CONFIG_NAME).read_bytes())
        gateway = GatewayApp(data_dir=self.root)
        try:
            self.assertIsNotNone(gateway.store.verify_login("first-admin", password))
            self.assertIsNone(gateway.store.get_user_by_username("ignored-new-admin"))
            self.assertEqual(gateway.store.verify_access_key(key).user_id, user_id)
            self.assertIsNotNone(gateway.store.verify_login("ordinary", "Temporary-test-password-123!"))
        finally:
            await gateway.stop()
        for path in self.root.iterdir():
            if path.is_file():
                self.assertNotIn(password.encode(), path.read_bytes())
                self.assertNotIn(key.encode(), path.read_bytes())

    async def test_no_default_administrator_without_explicit_init(self):
        output = await self.run_once()
        self.assertIn("Local setup token (valid 15 minutes, shown once): ", output)
        gateway = GatewayApp(data_dir=self.root)
        try:
            self.assertEqual(gateway.store.list_users(), [])
        finally:
            await gateway.stop()
        self.assertTrue((self.root / subject.CONFIG_NAME).exists())

    async def test_old_source_data_without_launcher_json_is_reused_without_reset(self):
        # The legacy source bootstrap used exactly this directory suffix. Seed
        # actual database and secrets, not mocked users, before invoking launcher.
        with patch.dict(os.environ, {"LOCALAPPDATA": str(self.root / "local"),
                                     "XDG_DATA_HOME": str(self.root / "xdg")}):
            old_directory = subject.default_data_dir()
        self.assertEqual(old_directory.name, "cc-haha-remote-gateway")
        gateway = GatewayApp(data_dir=old_directory)
        try:
            await gateway.create_user(username="legacy-admin", password="Legacy-admin-password-123!",
                                      is_admin=True, must_change_password=False)
            await gateway.create_user(username="legacy-user", password="Legacy-user-password-123!")
            token = await gateway.create_access_key(owner_username="legacy-user", label="old-device")
        finally:
            await gateway.stop()
        self.assertFalse((old_directory / subject.CONFIG_NAME).exists())
        secret_snapshot = {path.name: path.read_bytes() for path in old_directory.glob("*.secret")}
        self.root = old_directory
        output = await self.run_once(username=None, save=True)
        self.assertNotIn("Administrator password", output)
        self.assertEqual(secret_snapshot, {path.name: path.read_bytes() for path in old_directory.glob("*.secret")})
        self.assertEqual(json.loads((old_directory / subject.CONFIG_NAME).read_text())["version"], 1)
        gateway = GatewayApp(data_dir=old_directory)
        try:
            administrator = gateway.store.verify_login("legacy-admin", "Legacy-admin-password-123!")
            self.assertTrue(administrator.is_admin)
            self.assertFalse(administrator.must_change_password)
            self.assertIsNotNone(gateway.store.verify_login("legacy-user", "Legacy-user-password-123!"))
            self.assertIsNotNone(gateway.store.verify_access_key(token))
            self.assertEqual(len(gateway.store.list_users()), 2)
        finally:
            await gateway.stop()

    async def test_existing_ordinary_user_is_never_promoted_or_reset(self):
        gateway = GatewayApp(data_dir=self.root)
        try:
            await gateway.create_user(username="ordinary", password="Ordinary-password-12345!")
        finally:
            await gateway.stop()
        with self.assertRaisesRegex(subject.LauncherError, "ADMIN_INIT_CONFLICT"):
            await subject._serve(self.root, self.config, "ordinary", save_config=True)
        gateway = GatewayApp(data_dir=self.root)
        try:
            self.assertFalse(gateway.store.verify_login("ordinary", "Ordinary-password-12345!").is_admin)
        finally:
            await gateway.stop()

    async def test_tls_helpers_receive_exact_contract(self):
        from cc_haha_gateway import transport_security
        with patch.object(transport_security, "build_server_ssl_context", wraps=transport_security.build_server_ssl_context) as build, \
                patch.object(transport_security, "validate_listener_transport", wraps=transport_security.validate_listener_transport) as validate:
            await self.run_once("admin")
        build.assert_called_once_with(None, None)
        self.assertIn(unittest.mock.call(host="127.0.0.1", public_origin=None, ssl_context=None,
                                        allow_insecure_http=False), validate.call_args_list)

    async def test_bad_tls_does_not_bootstrap_or_expose_path(self):
        config = {**self.config, "tls_cert": str(self.root / "PRIVATE-CERT"),
                  "tls_key": str(self.root / "PRIVATE-KEY")}
        with self.assertRaises(subject.LauncherError) as caught:
            await subject._serve(self.root, config, "admin", save_config=True)
        self.assertNotIn("PRIVATE", str(caught.exception))
        self.assertFalse((self.root / "gateway.sqlite3").exists())

    async def test_bind_failure_does_not_create_admin_or_print_password(self):
        import socket
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            config = {**self.config, "port": occupied.getsockname()[1]}
            output = io.StringIO()
            with redirect_stdout(output), self.assertRaises(OSError):
                await subject._serve(self.root, config, "admin", save_config=True)
        self.assertNotIn("password", output.getvalue())
        gateway = GatewayApp(data_dir=self.root)
        try:
            self.assertEqual(gateway.store.list_users(), [])
        finally:
            await gateway.stop()
        self.assertFalse((self.root / subject.CONFIG_NAME).exists())

    async def test_save_failure_does_not_create_admin(self):
        with patch.object(subject, "_save", side_effect=OSError("disk unavailable")):
            with self.assertRaises(OSError):
                await subject._serve(self.root, self.config, "admin", save_config=True)
        gateway = GatewayApp(data_dir=self.root)
        try:
            self.assertEqual(gateway.store.list_users(), [])
        finally:
            await gateway.stop()

    async def test_cancellation_closes_listener_and_store(self):
        output = io.StringIO()
        with redirect_stdout(output):
            task = asyncio.create_task(subject._serve(self.root, self.config, "admin", save_config=True))
            try:
                for _ in range(300):
                    if "cc-haha gateway listening on " in output.getvalue():
                        break
                    if task.done():
                        await task
                    await asyncio.sleep(.01)
                else:
                    self.fail("launcher did not start")
                address = next(line.removeprefix("cc-haha gateway listening on ")
                               for line in output.getvalue().splitlines()
                               if line.startswith("cc-haha gateway listening on "))
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
        async with aiohttp.ClientSession() as client:
            with self.assertRaises(aiohttp.ClientConnectorError):
                await client.get(address + "/gateway/healthz")
        # Windows file rename also detects a leaked SQLite handle.
        database = self.root / "gateway.sqlite3"
        backup = self.root / "gateway.backup.sqlite3"
        database.rename(backup)
        backup.rename(database)


class LauncherProcessTests(unittest.TestCase):
    def test_real_process_init_flush_restart_and_no_reset(self):
        import subprocess
        import sys
        import threading
        import queue
        from urllib.request import urlopen

        with tempfile.TemporaryDirectory(prefix="gateway-launcher-restart-") as temporary:
            directory = Path(temporary)
            data = directory / "data"
            env = {name: value for name, value in os.environ.items()
                   if name.upper() in {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH"}}
            env.update(HOME=temporary, USERPROFILE=temporary, LOCALAPPDATA=temporary,
                       XDG_DATA_HOME=temporary, PYTHONPATH=str(Path(subject.__file__).resolve().parents[1]),
                       PYTHONIOENCODING="utf-8")
            entry = Path(subject.__file__).resolve().parents[2] / "scripts/standalone_gateway_entry.py"

            def launch(extra):
                # Do not use -u: receiving READY while still running proves flush.
                process = subprocess.Popen([sys.executable, str(entry), "--data-dir", str(data), *extra],
                                           env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                           stderr=subprocess.PIPE, text=True, encoding="utf-8")
                lines = queue.Queue()

                def read_stdout():
                    for line in process.stdout:
                        lines.put(line.rstrip("\r\n"))
                    lines.put(None)

                reader = threading.Thread(target=read_stdout, daemon=True)
                reader.start()
                captured = []
                try:
                    while True:
                        line = lines.get(timeout=15)
                        self.assertIsNotNone(line, "launcher exited before readiness")
                        captured.append(line)
                        if line.startswith("cc-haha gateway listening on "):
                            address = line.removeprefix("cc-haha gateway listening on ")
                            self.assertNotEqual(address.rsplit(":", 1)[-1], "0")
                            with urlopen(address + "/gateway/healthz", timeout=5) as response:
                                self.assertEqual(json.loads(response.read()), {"status": "ok"})
                            break
                finally:
                    # Windows terminate is intentionally crash-style here. This
                    # verifies on-disk continuity, not graceful Ctrl-C handling.
                    if process.poll() is None:
                        process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                    reader.join(timeout=5)
                    stderr = process.stderr.read()
                    process.stdout.close()
                    process.stderr.close()
                    self.assertNotIn("Traceback", stderr)
                    self.assertFalse(reader.is_alive())
                return captured

            first = launch(["--port", "0", "--init-admin", "admin"])
            prefix = "Administrator password (shown once): "
            passwords = [line[len(prefix):] for line in first if line.startswith(prefix)]
            self.assertEqual(len(passwords), 1)
            snapshots = {path.name: path.read_bytes() for path in data.glob("*.secret")}
            saved = (data / subject.CONFIG_NAME).read_bytes()
            second = launch(["--init-admin", "another-admin"])
            self.assertFalse(any(line.startswith(prefix) for line in second))
            self.assertEqual(saved, (data / subject.CONFIG_NAME).read_bytes())
            self.assertEqual(snapshots, {path.name: path.read_bytes() for path in data.glob("*.secret")})
            gateway = GatewayApp(data_dir=data)
            try:
                self.assertTrue(gateway.store.verify_login("admin", passwords[0]).is_admin)
                self.assertIsNone(gateway.store.get_user_by_username("another-admin"))
            finally:
                asyncio.run(gateway.stop())

    def test_unattended_entry_refuses_implicit_admin_without_secret_output(self):
        import subprocess
        import sys
        with tempfile.TemporaryDirectory(prefix="gateway-launcher-child-") as temporary:
            directory = Path(temporary)
            env = {name: value for name, value in os.environ.items()
                   if name.upper() in {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH"}}
            env.update(HOME=temporary, USERPROFILE=temporary, LOCALAPPDATA=temporary,
                       XDG_DATA_HOME=temporary, PYTHONPATH=str(Path(subject.__file__).resolve().parents[1]),
                       PYTHONIOENCODING="utf-8")
            process = subprocess.run([sys.executable, "-m", "cc_haha_gateway.launcher",
                                      "--data-dir", str(directory / "data"), "--port", "18089",
                                      "--host", "0.0.0.0", "--public-origin", "http://192.0.2.1:8080", "--allow-insecure-http"],
                                     env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                     timeout=15, text=True, encoding="utf-8")
            self.assertEqual(process.returncode, 2)
            self.assertIn("ADMIN_INIT_REQUIRED", process.stderr)
            self.assertNotIn("password", process.stdout)
            self.assertNotIn("Traceback", process.stderr)


if __name__ == "__main__":
    unittest.main()
