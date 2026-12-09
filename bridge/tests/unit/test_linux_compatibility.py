"""Offline bootstrap regressions; subprocess/network effects are explicitly mocked."""

import hashlib
import asyncio
from contextlib import ExitStack
import importlib
import io
from pathlib import Path
import subprocess
import signal
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch


SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
with patch.object(sys, "path", [str(SCRIPTS), *sys.path]):
    bootstrap = importlib.import_module("bootstrap")
    builder = importlib.import_module("build_standalone")
    locks = importlib.import_module("generate_requirements_lock")


class LinuxBootstrapCompatibilityTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="linux-bootstrap-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.venv = self.root / "venv with spaces"
        self.python = self.venv / "bin" / "python"
        self.requirement = self.root / "requirements" / "runtime.txt"
        for name, value in (("REPOSITORY_ROOT", self.root), ("VENV_ROOT", self.venv),
                            ("REQUIREMENTS_FILE", self.requirement)):
            patcher = patch.object(bootstrap, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.object(bootstrap, "venv_python", return_value=self.python)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_bootstrap(self, *, ensurepip, pip_present, broken_version=False, corrupt=False):
        content = b"offline verified wheel fixture"
        version = locks.BUILD["pip"][0]
        digest = hashlib.sha256(content).hexdigest()
        (self.root / "requirements-build.txt").write_text(
            f"pip=={version} " + "\\" + "\n" + f"    --hash=sha256:{digest}\n", encoding="utf-8")
        wheel = self.venv / ".pip-bootstrap" / "bootstrap" / f"pip-{version}-py3-none-any.whl"
        wheel.parent.mkdir(parents=True, exist_ok=True)
        wheel.write_bytes(b"tampered" if corrupt else content)
        calls = []

        def run(command, **kwargs):
            calls.append((command, kwargs))
            is_probe = command[1:4] == ["-m", "pip", "--version"]
            is_version = command[1:2] == ["-c"] and "sys.version_info" in command[2]
            return subprocess.CompletedProcess(command, int((is_probe and not pip_present)
                                                             or (is_version and broken_version)))

        with patch.object(bootstrap.importlib.util, "find_spec", return_value=object() if ensurepip else None), \
             patch.object(builder.subprocess, "run", side_effect=run), \
             patch.object(builder.urllib.request, "urlopen", side_effect=OSError("offline audit")) as network, \
             patch("sys.stdout", new_callable=io.StringIO):
            if corrupt:
                with self.assertRaises(OSError):
                    bootstrap.ensure_virtual_environment()
                self.assertEqual(1, network.call_count)
            elif broken_version:
                with self.assertRaisesRegex(RuntimeError, "virtual environment"):
                    bootstrap.ensure_virtual_environment()
                network.assert_not_called()
            else:
                self.assertEqual(self.python, bootstrap.ensure_virtual_environment())
                network.assert_not_called()
        return calls, wheel

    def test_missing_ensurepip_reuses_verified_wheel_then_normal_module_pip(self):
        calls, wheel = self.run_bootstrap(ensurepip=False, pip_present=False)
        self.assertIn("--without-pip", calls[0][0])
        installs = [command for command, _ in calls if "install" in command]
        self.assertEqual(2, len(installs))
        self.assertIn("run_module('pip'", installs[0][2])
        self.assertIn("--no-index", installs[0])
        self.assertIn("--no-deps", installs[0])
        self.assertEqual(str(wheel), installs[0][-1])
        self.assertEqual([str(self.python), "-m", "pip"], installs[1][:3])
        for flag in ("--isolated", "--require-hashes", "--only-binary=:all:"):
            self.assertIn(flag, installs[1])

    def test_ensurepip_available_preserves_existing_creation_and_pip_path(self):
        calls, _ = self.run_bootstrap(ensurepip=True, pip_present=True)
        self.assertNotIn("--without-pip", calls[0][0])
        installs = [command for command, _ in calls if "install" in command]
        self.assertEqual(1, len(installs))
        self.assertEqual([str(self.python), "-m", "pip"], installs[0][:3])

    def test_existing_partial_venv_repairs_pip_without_recreating_environment(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        calls, _ = self.run_bootstrap(ensurepip=False, pip_present=False)
        self.assertFalse(any(command[1:3] == ["-m", "venv"] for command, _ in calls))
        self.assertEqual(2, sum("install" in command for command, _ in calls))

    def test_invalid_environment_fails_before_pip_install(self):
        calls, _ = self.run_bootstrap(ensurepip=False, pip_present=False, broken_version=True)
        self.assertFalse(any("install" in command for command, _ in calls))

    def test_corrupt_cached_wheel_never_executes(self):
        calls, _ = self.run_bootstrap(ensurepip=False, pip_present=False, corrupt=True)
        self.assertFalse(any("install" in command for command, _ in calls))

    def test_foreign_venv_rejected_before_any_subprocess_or_mutation(self):
        for native, foreign in (("posix", "Scripts/python.exe"), ("nt", "bin/python")):
            with self.subTest(platform=native):
                platform_root = self.root / native
                foreign_python = platform_root / foreign
                foreign_python.parent.mkdir(parents=True, exist_ok=True)
                foreign_python.write_bytes(b"foreign interpreter fixture")
                local_python = platform_root / ("bin/python" if native == "posix" else "Scripts/python.exe")
                # Each subtest has a separate directory to avoid mixed fixtures.
                with patch.object(bootstrap.os, "name", native), \
                     patch.object(bootstrap, "VENV_ROOT", platform_root), \
                     patch.object(bootstrap, "venv_python", return_value=local_python), \
                     patch.object(bootstrap.subprocess, "run") as run:
                    with self.assertRaisesRegex(RuntimeError, "another platform"):
                        bootstrap.ensure_virtual_environment()
                    run.assert_not_called()
                self.assertEqual(b"foreign interpreter fixture", foreign_python.read_bytes())


class SourceLauncherProcessTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="source-launch-process-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.repository = root / "source with spaces"
        self.repository.mkdir()
        self.data = root / "private data"
        self.python = self.repository / ".venv" / "bin" / "python"
        self.arguments = ["server", "--data-dir", str(self.data), "--port", "0"]

    def patches(self, platform):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(bootstrap, "REPOSITORY_ROOT", self.repository))
        stack.enter_context(patch.object(bootstrap, "gateway_data_directory", return_value=self.data))
        stack.enter_context(patch.object(bootstrap, "source_environment", return_value={"PYTHONPATH": "fixture-src"}))
        stack.enter_context(patch.object(bootstrap.os, "name", platform))
        stack.enter_context(patch.object(bootstrap.os, "umask"))
        stack.enter_context(patch.object(type(self.data), "chmod"))
        return stack

    def test_posix_exec_replaces_bootstrap_with_exact_arguments_and_environment(self):
        stack = self.patches("posix")
        run = stack.enter_context(patch.object(bootstrap.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)))
        chdir = stack.enter_context(patch.object(bootstrap.os, "chdir"))
        class ReplacedProcess(BaseException):
            pass
        execute = stack.enter_context(patch.object(bootstrap.os, "execve", side_effect=ReplacedProcess))
        with self.assertRaises(ReplacedProcess):
            bootstrap.start_gateway(self.python, self.arguments)
        self.assertEqual(1, run.call_count, "only the module availability probe may spawn")
        chdir.assert_called_once_with(self.repository)
        execute.assert_called_once_with(
            str(self.python), [str(self.python), "-m", "cc_haha_gateway",
                               "--config=" + str(self.repository / "gateway.ini"), *self.arguments],
            {"PYTHONPATH": "fixture-src", "CC_HAHA_GATEWAY_DATA_DIR": str(self.data.resolve())})

    def test_windows_keeps_subprocess_return_code_and_does_not_exec_or_chdir(self):
        stack = self.patches("nt")
        run = stack.enter_context(patch.object(bootstrap.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0), subprocess.CompletedProcess([], 17)]))
        execute = stack.enter_context(patch.object(bootstrap.os, "execve"))
        chdir = stack.enter_context(patch.object(bootstrap.os, "chdir"))
        self.assertEqual(17, bootstrap.start_gateway(self.python, self.arguments))
        self.assertEqual(2, run.call_count)
        self.assertEqual([str(self.python), "-m", "cc_haha_gateway",
                          "--config=" + str(self.repository / "gateway.ini"), *self.arguments], run.call_args.args[0])
        self.assertEqual(self.repository, run.call_args.kwargs["cwd"])
        execute.assert_not_called()
        chdir.assert_not_called()

    def test_failed_probe_does_not_replace_process_or_change_directory(self):
        stack = self.patches("posix")
        stack.enter_context(patch.object(bootstrap.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)))
        stack.enter_context(patch("sys.stderr", new_callable=io.StringIO))
        execute = stack.enter_context(patch.object(bootstrap.os, "execve"))
        chdir = stack.enter_context(patch.object(bootstrap.os, "chdir"))
        self.assertEqual(3, bootstrap.start_gateway(self.python, self.arguments))
        execute.assert_not_called()
        chdir.assert_not_called()


class SourceServerSignalTests(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, platform, signal_to_send=None):
        from cc_haha_gateway import __main__ as cli
        from cc_haha_gateway import transport_security

        args = SimpleNamespace(tls_cert=None, tls_key=None, host="127.0.0.1",
                               port=0, public_origin=None, allow_insecure_http=True,
                               data_dir=Path("unused-mocked-data"))
        gateway = Mock(base_url="http://127.0.0.1:0", start=AsyncMock(), stop=AsyncMock())
        loop = asyncio.get_running_loop()
        registered = {}
        event = asyncio.Event()
        if platform == "nt":
            event.set()

        def register(sig, callback):
            registered[sig] = callback
            if len(registered) == 2:
                loop.call_soon(registered[signal_to_send])

        async def watch_stop(event):
            await event.wait()

        with patch.object(cli.os, "name", platform), \
             patch.object(cli, "InstanceLifecycle", return_value=Mock(
                 data_dir=args.data_dir, watch_stop=AsyncMock(side_effect=watch_stop)
             )), \
             patch.object(cli, "GatewayApp", return_value=gateway), \
             patch.object(transport_security, "build_server_ssl_context", return_value=None), \
             patch.object(transport_security, "validate_listener_transport"), \
             patch.object(cli.asyncio, "Event", return_value=event), \
             patch.object(loop, "add_signal_handler", side_effect=register) as add, \
             patch.object(loop, "remove_signal_handler") as remove, \
             patch("sys.stdout", new_callable=io.StringIO):
            await asyncio.wait_for(cli._serve(args), timeout=2)
        gateway.start.assert_awaited_once()
        gateway.stop.assert_awaited_once()
        if platform == "nt":
            add.assert_not_called()
            remove.assert_not_called()
        else:
            self.assertEqual({signal.SIGTERM, signal.SIGINT}, set(registered))
            self.assertEqual([signal.SIGTERM, signal.SIGINT], [call.args[0] for call in remove.call_args_list])

    async def test_posix_sigterm_callback_stops_gateway_and_removes_handlers(self):
        await self.exercise("posix", signal.SIGTERM)

    async def test_posix_sigint_callback_stops_gateway_and_removes_handlers(self):
        await self.exercise("posix", signal.SIGINT)

    async def test_windows_does_not_register_posix_signal_handlers(self):
        await self.exercise("nt")


if __name__ == "__main__":
    unittest.main()
