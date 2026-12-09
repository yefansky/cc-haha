"""Stdlib-only lifecycle safety and local manager contracts."""

import asyncio
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


life = load("_lifecycle_unit", ROOT / "src/cc_haha_gateway/lifecycle.py")
manage = load("_manage_gateway_unit", ROOT / "scripts/manage_gateway.py")
CONFIG = {"host": "127.0.0.1", "port": 0, "public_origin": None,
          "allow_insecure_http": True, "tls_cert": None, "tls_key": None}


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="gateway-lifecycle-unit-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.data = self.root / "data"

    def instance(self):
        instance = life.InstanceLifecycle(self.data, CONFIG)
        instance.acquire()
        self.addCleanup(instance.close)
        instance.mark_running()
        return instance

    def test_lock_is_exclusive_and_probe_does_not_modify_file(self):
        owner = self.instance()
        path = self.data / life.LOCK_FILE
        before = path.stat()
        probe = life.InstanceLock(self.data, create=False)
        self.addCleanup(probe.close)
        self.assertFalse(probe.acquire())
        owner.close()
        self.assertTrue(probe.acquire())
        after = path.stat()
        self.assertEqual((before.st_size, before.st_mtime_ns), (after.st_size, after.st_mtime_ns))
        probe.close()
        self.assertTrue(path.exists())

    def test_missing_probe_never_creates_data_or_lock(self):
        probe = life.InstanceLock(self.data)
        with self.assertRaises(FileNotFoundError):
            probe.acquire()
        self.assertFalse(self.data.exists())
        self.assertIsNone(life.request_stop(self.data))

    def test_running_and_stopped_state_preserves_only_whitelisted_config(self):
        owner = self.instance()
        running = life.read_state(self.data)
        self.assertEqual({"version", "instance_id", "status", "config"}, set(running))
        self.assertEqual(CONFIG, running["config"])
        self.assertEqual("running", running["status"])
        owner.close()
        stopped = life.read_state(self.data)
        self.assertEqual("stopped", stopped["status"])
        self.assertEqual(running["instance_id"], stopped["instance_id"])
        self.assertEqual(stopped, life.request_stop(self.data))

    def test_stale_running_state_with_free_lock_is_safe_and_replaced_on_next_start(self):
        owner = self.instance()
        old = life.read_state(self.data)
        owner.lock.close()  # Model process death: OS released lock, final state wasn't written.
        self.assertEqual(old, life.request_stop(self.data))
        new = self.instance()
        self.assertNotEqual(old["instance_id"], new.instance_id)

    def test_state_without_lock_is_ambiguous_and_refused(self):
        owner = self.instance()
        owner.close()
        (self.data / life.LOCK_FILE).unlink()
        with self.assertRaises(life.LifecycleError):
            life.request_stop(self.data)

    def test_held_lock_without_state_refused(self):
        lock = life.InstanceLock(self.data, create=True)
        self.addCleanup(lock.close)
        self.assertTrue(lock.acquire())
        with self.assertRaises(life.LifecycleError):
            life.request_stop(self.data)

    def test_bad_status_types_and_extra_config_are_rejected(self):
        owner = self.instance()
        valid = life.read_state(self.data)
        owner.close()
        path = self.data / life.STATE_FILE
        for status in ([], {}, True, None):
            path.write_text(json.dumps({**valid, "status": status}), encoding="utf-8")
            with self.subTest(status=status), self.assertRaises(life.LifecycleError):
                life.read_state(self.data)
        for config in ({**CONFIG, "command": "arbitrary"}, {**CONFIG, "port": True},
                       {**CONFIG, "allow_insecure_http": "yes"}, {**CONFIG, "tls_key": "relative"},
                       {**CONFIG, "public_origin": "https://user:private@host"}):
            with self.subTest(config=list(config)), self.assertRaises(life.LifecycleError):
                life.validate_config(config)

    def test_tls_paths_resolved_at_original_cwd_and_no_extra_args_saved(self):
        args = SimpleNamespace(**{**CONFIG, "tls_cert": Path("server.pem"), "tls_key": Path("server.key"),
                                  "password": "not-to-be-saved", "access_key": "not-to-be-saved"})
        config = life.config_from_args(args)
        self.assertEqual(str(Path("server.pem").absolute()), config["tls_cert"])
        self.assertEqual(life.CONFIG_FIELDS, set(config))
        self.assertNotIn("not-to-be-saved", json.dumps(config))

    def test_runtime_permissions_are_private(self):
        owner = self.instance()
        owner.close()
        if os.name != "nt":
            for path in self.data.iterdir():
                self.assertEqual(0o600, path.stat().st_mode & 0o777)

    def test_hardlink_runtime_is_rejected_before_write(self):
        owner = self.instance()
        owner.close()
        outside = self.root / "outside"
        os.link(self.data / life.STATE_FILE, outside)
        before = outside.read_bytes()
        with self.assertRaises(life.LifecycleError):
            life.InstanceLifecycle(self.data, CONFIG).acquire()
        self.assertEqual(before, outside.read_bytes())

    def test_runtime_and_ancestor_symlink_rejected(self):
        owner = self.instance()
        owner.close()
        alias = self.root / "alias"
        try:
            alias.symlink_to(self.data, target_is_directory=True)
        except OSError:
            self.skipTest("Symlink creation not allowed on this host")
        with self.assertRaises(life.LifecycleError):
            life.read_state(alias)
        target = self.data / life.STATE_FILE
        target.unlink()
        target.symlink_to(self.root / "missing")
        with self.assertRaises(life.LifecycleError):
            life.InstanceLifecycle(self.data, CONFIG).acquire()

    def test_stale_temp_and_request_are_cleaned_only_by_new_lock_owner(self):
        owner = self.instance()
        owner.close()
        for name in (life.STATE_TEMP_FILE, life.STOP_FILE):
            path = self.data / name
            path.write_bytes(b"interrupted fixture")
            path.chmod(0o600)
        new = life.InstanceLifecycle(self.data, CONFIG)
        new.acquire()
        self.addCleanup(new.close)
        self.assertFalse((self.data / life.STATE_TEMP_FILE).exists())
        self.assertFalse((self.data / life.STOP_FILE).exists())
        new.mark_running()
        self.assertEqual(new.instance_id, life.read_state(self.data)["instance_id"])

    def test_stop_timeout_never_releases_owner_lock(self):
        self.instance()
        with self.assertRaisesRegex(life.LifecycleError, "timed out"):
            life.request_stop(self.data, timeout=0.03)
        probe = life.InstanceLock(self.data)
        self.assertFalse(probe.acquire())
        probe.close()


class WatcherTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_current_instance_request_sets_original_event(self):
        with tempfile.TemporaryDirectory(prefix="gateway-watcher-") as temp:
            owner = life.InstanceLifecycle(Path(temp) / "data", CONFIG)
            owner.acquire()
            owner.mark_running()
            event = asyncio.Event()
            task = asyncio.create_task(owner.watch_stop(event))
            try:
                request = owner.data_dir / life.STOP_FILE
                request.write_text(json.dumps({"version": 1, "instance_id": "0" * 32}), encoding="utf-8")
                request.chmod(0o600)
                await asyncio.sleep(0.15)
                self.assertFalse(event.is_set())
                request.write_text(json.dumps({"version": 1, "instance_id": owner.instance_id}), encoding="utf-8")
                await asyncio.wait_for(event.wait(), timeout=2)
                await task
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                owner.close()


class ManagerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="gateway-manager-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.data = self.root / "data"
        self.enterContext(patch("sys.stdout", new_callable=io.StringIO))
        self.enterContext(patch("sys.stderr", new_callable=io.StringIO))

    def test_missing_configuration_does_not_guess_or_spawn(self):
        with patch.object(manage, "launch_foreground") as launch, patch.object(manage, "existing_python") as python:
            self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
        launch.assert_not_called()
        python.assert_not_called()

    def saved(self):
        owner = manage.lifecycle.InstanceLifecycle(self.data, CONFIG)
        owner.acquire()
        owner.mark_running()
        owner.close()
        return manage.lifecycle.read_state(self.data)

    def test_missing_venv_and_unreadable_tls_fail_before_stop(self):
        saved = self.saved()
        with patch.object(manage, "existing_python", side_effect=manage.lifecycle.LifecycleError("missing venv")), \
             patch.object(manage.lifecycle, "request_stop") as stop:
            self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
        stop.assert_not_called()
        saved["config"] = {**CONFIG, "tls_cert": str(self.root / "missing.pem"), "tls_key": str(self.root / "missing.key")}
        with patch.object(manage.lifecycle, "read_state", return_value=saved), \
             patch.object(manage.lifecycle, "request_stop") as stop:
            self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
        stop.assert_not_called()

    def test_timeout_or_changed_instance_never_launches(self):
        saved = self.saved()
        for result in (manage.lifecycle.LifecycleError("timed out"), {**saved, "instance_id": "f" * 32}):
            with patch.object(manage, "existing_python", return_value=Path(sys.executable)), \
                 patch.object(manage.lifecycle, "request_stop", **({"side_effect": result} if isinstance(result, Exception) else {"return_value": result})), \
                 patch.object(manage, "launch_foreground") as launch:
                self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
            launch.assert_not_called()

    def test_replacement_during_preflight_is_never_sent_stop_request(self):
        saved = self.saved()
        replacement = None
        def preflight(_):
            nonlocal replacement
            replacement = manage.lifecycle.InstanceLifecycle(self.data, CONFIG)
            replacement.acquire()
            replacement.mark_running()
            self.addCleanup(replacement.close)
            return Path(sys.executable)
        with patch.object(manage, "existing_python", side_effect=preflight), \
             patch.object(manage, "launch_foreground") as launch:
            self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data), "--timeout=0.1"]))
        launch.assert_not_called()
        self.assertNotEqual(saved["instance_id"], replacement.instance_id)
        self.assertFalse((self.data / life.STOP_FILE).exists())
        self.assertEqual("running", manage.lifecycle.read_state(self.data)["status"])

    def test_arguments_use_equals_and_never_accept_arbitrary_commands(self):
        args = manage.server_arguments(self.data, {**CONFIG, "host": "--help"})
        self.assertIn("--host=--help", args)
        self.assertNotIn("--help", args)
        with self.assertRaises(manage.lifecycle.LifecycleError):
            manage.server_arguments(self.data, {**CONFIG, "python": "untrusted"})

    def test_existing_python_validates_os_prefix_and_dependencies_before_start(self):
        with patch.object(manage, "REPOSITORY_ROOT", self.root):
            with self.assertRaises(manage.lifecycle.LifecycleError):
                manage.existing_python(self.data)
            python = self.root / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            python.parent.mkdir(parents=True)
            python.touch()
            with patch.object(manage.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
                with self.assertRaises(manage.lifecycle.LifecycleError):
                    manage.existing_python(self.data)
            with patch.object(manage.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
                self.assertEqual(python, manage.existing_python(self.data))
            probe = run.call_args.args[0][2]
            for check in ("sys.prefix != sys.base_prefix", "os.name ==", "import aiohttp"):
                self.assertIn(check, probe)

    def test_posix_restart_execs_foreground_with_saved_config(self):
        class Executed(BaseException):
            pass
        with patch.object(manage, "os", wraps=os) as system, \
             patch.object(manage, "REPOSITORY_ROOT", self.root):
            system.name = "posix"
            system.chdir.side_effect = lambda _: None
            system.execve.side_effect = Executed
            with self.assertRaises(Executed):
                manage.launch_foreground(Path(sys.executable), self.data, CONFIG)
            system.chdir.assert_called_once_with(self.root)
            command = system.execve.call_args.args[1]
            self.assertEqual([sys.executable, "-m", "cc_haha_gateway", "server"], command[:4])
            self.assertIn("--port=0", command)

    def test_stdlib_help_and_platform_wrappers(self):
        for action in ("stop", "restart"):
            command = [sys.executable, "-S", str(ROOT / "scripts/manage_gateway.py"), action, "--help"]
            result = subprocess.run(command, capture_output=True, timeout=15)
            self.assertEqual(0, result.returncode)
            if os.name == "nt":
                command = ["cmd.exe", "/d", "/c", str(ROOT / f"{action}.cmd"), "--help"]
            else:
                command = ["sh", str(ROOT / f"{action}.sh"), "--help"]
            result = subprocess.run(command, capture_output=True, timeout=15)
            self.assertEqual(0, result.returncode)


if __name__ == "__main__":
    unittest.main()
