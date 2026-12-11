"""Local admin initialization: temporary stores only; no credential output."""

from concurrent.futures import ThreadPoolExecutor
import io
import importlib.util
import asyncio
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from cc_haha_gateway import __main__ as cli
from cc_haha_gateway import store as store_module
from cc_haha_gateway.security import SecretSet
from cc_haha_gateway.store import GatewayStore, AuthenticationError


class AdminInitStoreTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="admin-init-store-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.database = self.root / "gateway.sqlite3"
        self.secrets = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
        self.now = [10000.0]
        self.store = GatewayStore(self.database, self.secrets, clock=lambda: self.now[0])
        self.addCleanup(self.store.close)

    def test_new_admin_temporary_password_first_change_expiry_and_no_disk_secret(self):
        initialized = self.store.initialize_admin("local-fixture")
        user, password = initialized.user, initialized.temporary_password
        self.assertTrue(user.is_admin)
        self.assertTrue(user.must_change_password)
        self.assertEqual(self.now[0] + 86400, user.temporary_password_expires_at)
        self.assertTrue(self.store.verify_login("local-fixture", password) is not None)
        for path in self.root.iterdir():
            if path.is_file():
                self.assertTrue(password.encode() not in path.read_bytes(), "Random password must not persist")
        self.assertTrue(password not in repr(initialized), "Result repr must hide the password")
        self.now[0] += 86401
        self.assertIsNone(self.store.verify_login("local-fixture", password))

    def test_repeat_reset_preserves_id_keys_other_account_and_invalidates_old_password_sessions(self):
        original = self.store.initialize_admin("local-fixture")
        user = original.user
        key = self.store.create_access_key(user.id, "existing fixture Key")
        session = self.store.create_session(user.id)
        other = self.store.create_user("other-fixture", "Other fixture password 7!")
        other_key = self.store.create_access_key(other.id, "other Key")
        other_session = self.store.create_session(other.id)
        before_keys = self.store.list_access_keys(user.id)
        result = self.store.initialize_admin("LOCAL-FIXTURE")
        self.assertEqual(user.id, result.user.id)
        self.assertEqual(user.password_version + 1, result.user.password_version)
        self.assertTrue(result.temporary_password != original.temporary_password)
        self.assertIsNone(self.store.verify_login("local-fixture", original.temporary_password))
        self.assertIsNone(self.store.verify_session(session.token))
        self.assertIsNotNone(self.store.verify_login("local-fixture", result.temporary_password))
        self.assertEqual(before_keys, self.store.list_access_keys(user.id))
        self.assertIsNotNone(self.store.verify_access_key(key.token))
        self.assertEqual(other, self.store.get_user_by_username("other-fixture"))
        self.assertIsNotNone(self.store.verify_session(other_session.token))
        self.assertIsNotNone(self.store.verify_access_key(other_key.token))
        self.assertIsNotNone(self.store.verify_login("other-fixture", "Other fixture password 7!"))

    def test_transaction_failure_rolls_back_promotion_password_and_session_revocation(self):
        user = self.store.create_user("promote-fixture", "Original fixture password 7!")
        session = self.store.create_session(user.id)
        key = self.store.create_access_key(user.id)
        original_write = self.store._write_password
        def failing_write(*args, **kwargs):
            original_write(*args, **kwargs)
            raise RuntimeError("injected transaction failure")
        with patch.object(self.store, "_write_password", side_effect=failing_write), self.assertRaises(RuntimeError):
            self.store.initialize_admin("promote-fixture")
        self.assertEqual(user, self.store.get_user_by_username("promote-fixture"))
        self.assertIsNotNone(self.store.verify_login("promote-fixture", "Original fixture password 7!"))
        self.assertIsNotNone(self.store.verify_session(session.token))
        self.assertIsNotNone(self.store.verify_access_key(key.token))

    def test_concurrent_resets_serialize_and_stale_login_cannot_create_new_session(self):
        user = self.store.create_user("parallel-fixture", "Concurrent fixture password 7!")
        key = self.store.create_access_key(user.id)
        session = self.store.create_session(user.id)
        barrier = threading.Barrier(2)
        stores = [GatewayStore(self.database, self.secrets, clock=lambda: self.now[0]) for _ in range(2)]
        for store in stores:
            self.addCleanup(store.close)
        def reset(store):
            barrier.wait(timeout=5)
            return store.initialize_admin("parallel-fixture")
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(reset, stores))
        self.assertTrue(all(result.user.id == user.id for result in results))
        self.assertEqual(user.password_version + 2, self.store.get_user_by_username("parallel-fixture").password_version)
        self.assertEqual(1, sum(self.store.verify_login("parallel-fixture", result.temporary_password) is not None
                                for result in results))
        self.assertIsNone(self.store.verify_session(session.token))
        self.assertIsNotNone(self.store.verify_access_key(key.token))
        with self.assertRaises(AuthenticationError):
            self.store.create_session(user.id, expected_password_version=user.password_version)


class AdminInitCliTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="admin-init-cli-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "not-created-yet"
        self.output = io.StringIO()
        self.enterContext(patch("sys.stdout", self.output))
        self.enterContext(patch("sys.stderr", self.output))

    def test_cancel_eof_or_invalid_username_never_opens_or_creates_store(self):
        for inputs in (EOFError(), ["fixture", EOFError()], ["fixture", "no"],
                       ["fixture", "reset"], ["fixture", " RESET"], ["", "RESET"]):
            with self.subTest(inputs=type(inputs).__name__), patch("builtins.input", side_effect=inputs), \
                 patch.object(cli, "GatewayApp") as gateway:
                result = cli.main(["admin-init", "--data-dir", str(self.data)])
                self.assertEqual(0, result)
                gateway.assert_not_called()
                self.assertFalse(self.data.exists())

    def test_random_password_is_printed_once_only_after_confirmation_and_never_persisted(self):
        password = "RandomFixturePasswordOnlyInMemory7!"
        prompts = []
        def answer(prompt):
            prompts.append(prompt)
            if len(prompts) == 2:
                self.assertFalse(self.data.exists())
                self.assertIn(str(self.data), self.output.getvalue())
            return "fixture-admin" if len(prompts) == 1 else "RESET"
        ini = self.root / "gateway.ini"
        ini.write_text("[web]\nport=8080\n", encoding="utf-8")
        with patch("builtins.input", side_effect=answer), \
             patch.object(store_module.secrets_module, "token_urlsafe", return_value=password):
            self.assertEqual(0, cli.main(["admin-init", "--data-dir", str(self.data)]))
        self.assertEqual(1, self.output.getvalue().count(password))
        for path in self.root.rglob("*"):
            if path.is_file():
                self.assertTrue(password.encode() not in path.read_bytes(), "No password in DB, INI or logs")
        self.assertEqual("[web]\nport=8080\n", ini.read_text(encoding="utf-8"))

    def test_invalid_username_fails_without_writing_or_printing_password(self):
        for username in ("control\x00name", "line\nname", "x" * 129):
            with self.subTest(kind=len(username)), patch("builtins.input", return_value=username), \
                 patch.object(cli, "GatewayApp") as gateway:
                self.assertEqual(1, cli.main(["admin-init", "--data-dir", str(self.data)]))
                gateway.assert_not_called()
                self.assertFalse(self.data.exists())
        self.assertNotIn("随机初始密码（仅显示一次）：", self.output.getvalue())

    def test_source_bootstrap_cancel_never_creates_default_or_explicit_directory(self):
        root = Path(__file__).resolve().parents[2]
        spec = importlib.util.spec_from_file_location("_admin_bootstrap_test", root / "scripts/bootstrap.py")
        boot = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(boot)
        explicit = self.root / "explicit-data"
        def run(command, **kwargs):
            if "-c" in command:
                return subprocess.CompletedProcess(command, 0)
            with patch.dict(os.environ, kwargs["env"]), patch("builtins.input", side_effect=EOFError()):
                result = cli.main(command[3:])
            return subprocess.CompletedProcess(command, result)
        for arguments in (["admin-init"], ["admin-init", "--data-dir", str(explicit)]):
            with patch.object(boot, "gateway_data_directory", return_value=self.data), \
                 patch.object(boot, "os", wraps=os) as system, \
                 patch.object(boot.subprocess, "run", side_effect=run), \
                 patch.object(cli, "GatewayApp") as gateway:
                system.name = "nt"
                self.assertEqual(0, boot.start_gateway(Path(sys.executable), arguments))
                gateway.assert_not_called()
            self.assertFalse(self.data.exists())
            self.assertFalse(explicit.exists())

    def test_promotion_requires_explicit_confirmation_and_cancel_leaves_existing_database_unchanged(self):
        seed = cli.GatewayApp(data_dir=self.data)
        user = seed.store.create_user("ordinary-fixture", "Ordinary fixture password 7!")
        key = seed.store.create_access_key(user.id)
        asyncio.run(seed.stop())
        before = {path.name: path.read_bytes() for path in self.data.iterdir() if path.is_file()}
        for inputs in (["ordinary-fixture", "no"], ["ordinary-fixture", EOFError()]):
            with patch("builtins.input", side_effect=inputs):
                self.assertEqual(0, cli.main(["admin-init", "--data-dir", str(self.data)]))
            self.assertEqual(before, {path.name: path.read_bytes() for path in self.data.iterdir() if path.is_file()})
        def confirm(prompt):
            if "RESET" in prompt:
                self.assertIn("普通用户将提升为管理员", self.output.getvalue())
                return "RESET"
            return "ordinary-fixture"
        with patch("builtins.input", side_effect=confirm):
            self.assertEqual(0, cli.main(["admin-init", "--data-dir", str(self.data)]))
        check = cli.GatewayApp(data_dir=self.data)
        try:
            after = check.store.get_user_by_username("ordinary-fixture")
            self.assertEqual(user.id, after.id)
            self.assertTrue(after.is_admin)
            self.assertTrue(after.must_change_password)
            self.assertIsNotNone(check.store.verify_access_key(key.token))
        finally:
            asyncio.run(check.stop())

    def test_failure_does_not_print_generated_password_or_exception_detail(self):
        hidden = "HiddenFixtureFailureNeverPrint7!"
        with patch("builtins.input", side_effect=["fixture", "RESET"]), \
             patch.object(GatewayStore, "initialize_admin", side_effect=RuntimeError(hidden)):
            self.assertEqual(1, cli.main(["admin-init", "--data-dir", str(self.data)]))
        self.assertNotIn(hidden, self.output.getvalue())


class AdminInitWrapperTests(unittest.TestCase):
    def test_native_wrapper_forwards_arguments_and_exit_code(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory(prefix="admin-init-wrapper-") as temp:
            directory = Path(temp)
            if os.name == "nt":
                target = directory / "admin-init.cmd"
                shutil.copyfile(root / "admin-init.cmd", target)
                (directory / "start.cmd").write_text('@echo off\necho FORWARDED %*\nexit /b 7\n', encoding="ascii")
                command = ["cmd.exe", "/d", "/c", str(target), "--data-dir", "fixture path"]
                process = subprocess.Popen(command, cwd=directory, stdin=subprocess.PIPE,
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    line = process.stdout.readline()
                    self.assertIn(b"FORWARDED admin-init", line)
                    self.assertIn(b"fixture path", line)
                    time.sleep(0.15)
                    self.assertIsNone(process.poll(), "The console must remain open awaiting pause input")
                    process.communicate(input=b"\r\n", timeout=5)
                    self.assertEqual(7, process.returncode, "pause must preserve the command's failure code")
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.communicate(timeout=5)
            else:
                target = directory / "admin-init.sh"
                shutil.copyfile(root / "admin-init.sh", target)
                (directory / "start.sh").write_text(
                    '#!/bin/sh\n[ "$#" = 3 ] && [ "$1" = admin-init ] && [ "$2" = --data-dir ] && '
                    '[ "$3" = "fixture path" ] || exit 9\nprintf "FORWARDED\\n"\nexit 7\n', encoding="utf-8")
                result = subprocess.run(["sh", str(target), "--data-dir", "fixture path"],
                                        cwd=directory, capture_output=True, timeout=5)
                self.assertEqual(7, result.returncode)
                self.assertIn(b"FORWARDED", result.stdout)


if __name__ == "__main__":
    unittest.main()
