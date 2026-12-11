"""No real service changes: temporary files, mocked process inventories, stdlib only."""

from contextlib import redirect_stderr, redirect_stdout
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
SPEC = importlib.util.spec_from_file_location("reset_environment", ROOT / "scripts/reset_environment.py")
reset = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reset)


class ResetEnvironmentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="gateway-reset-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.data = self.root / "data with spaces"
        self.data.mkdir()
        # Keep the baseline fixture representative of releases without runtime locks.
        for name in reset.ALLOWED_FILES - reset.RUNTIME_FILES:
            (self.data / name).write_bytes(b"private fixture bytes")
        self.output = io.StringIO()
        self.enterContext(redirect_stdout(self.output))
        self.enterContext(redirect_stderr(self.output))

    def invoke(self, answer="RESET", *, dry_run=False, scan=None) -> int:
        with patch.object(reset, "require_stopped", side_effect=scan), \
             patch("builtins.input", return_value=answer):
            return reset.main(["--data-dir", str(self.data), *(["--dry-run"] if dry_run else [])])

    def test_confirm_moves_entire_directory_to_unique_timestamped_sibling(self):
        expected = {p.name: p.read_bytes() for p in self.data.iterdir()}
        with patch.object(reset, "require_stopped") as stopped, patch("builtins.input", return_value="RESET"):
            self.assertEqual(0, reset.main(["--data-dir", str(self.data)]))
        self.assertEqual(2, stopped.call_count)
        self.assertFalse(self.data.exists())
        backups = list(self.root.iterdir())
        self.assertEqual(1, len(backups))
        self.assertRegex(backups[0].name, r"^data with spaces\.backup-\d{8}T\d{6}Z-[0-9a-f]{32}$")
        self.assertEqual(expected, {p.name: p.read_bytes() for p in backups[0].iterdir()})
        self.assertNotIn("private fixture bytes", self.output.getvalue())

    def test_dry_run_never_prompts_or_renames(self):
        with patch.object(reset, "require_stopped"), patch("builtins.input") as prompt, \
             patch.object(reset, "rename_without_replace") as rename:
            self.assertEqual(0, reset.main(["--data-dir", str(self.data), "--dry-run"]))
        prompt.assert_not_called()
        rename.assert_not_called()
        self.assertEqual([self.data], list(self.root.iterdir()))

    def add_runtime_files(self):
        lock = reset.load_lifecycle().InstanceLock(self.data, create=True)
        self.assertTrue(lock.acquire())
        lock.close()
        for name in ("gateway.runtime.json", "gateway.runtime.tmp", "gateway.stop.json"):
            (self.data / name).write_text('{"fixture": "private runtime bytes"}', encoding="utf-8")

    def test_exact_runtime_whitelist_and_stopped_files_are_backed_up_unchanged(self):
        self.assertEqual({"gateway.runtime.lock", "gateway.runtime.json", "gateway.runtime.tmp",
                          "gateway.stop.json"},
                         reset.RUNTIME_FILES)
        self.add_runtime_files()
        expected = {p.name: p.read_bytes() for p in self.data.iterdir()}
        self.assertEqual(0, self.invoke())
        backup, = self.root.iterdir()
        self.assertEqual(expected, {p.name: p.read_bytes() for p in backup.iterdir()})
        self.assertNotIn("private runtime bytes", self.output.getvalue())
        self.assertIn("do not make reset atomic", self.output.getvalue())

    def test_runtime_lookalikes_and_temp_files_still_refused(self):
        for name in ("gateway.runtime.other", "gateway.runtime.json.tmp", "gateway.stop.json.bak",
                     "gateway.runtime.lock.extra", ".gateway.runtime.json.tmp"):
            with self.subTest(name=name):
                path = self.data / name
                path.touch()
                with self.assertRaises(reset.ResetRefused):
                    reset.validate_directory(self.data)
                path.unlink()

    def test_held_os_lock_refuses_dry_run_and_reset_then_release_allows_backup(self):
        self.add_runtime_files()
        lock = reset.load_lifecycle().InstanceLock(self.data, create=False)
        self.assertTrue(lock.acquire())
        try:
            for flags in ([], ["--dry-run"]):
                with patch.object(reset, "require_stopped"), patch("builtins.input") as prompt, \
                     patch.object(reset, "rename_without_replace") as rename:
                    self.assertEqual(1, reset.main(["--data-dir", str(self.data), *flags]))
                prompt.assert_not_called()
                rename.assert_not_called()
                self.assertTrue(self.data.exists())
            self.assertIn("runtime lock is held", self.output.getvalue())
        finally:
            lock.close()
        self.assertEqual(0, self.invoke())
        self.assertFalse(self.data.exists())

    def test_lock_acquired_after_confirmation_refuses_even_with_clear_process_scan(self):
        self.add_runtime_files()
        lock = reset.load_lifecycle().InstanceLock(self.data, create=False)
        def confirm(_):
            self.assertTrue(lock.acquire())
            return "RESET"
        try:
            with patch.object(reset, "require_stopped"), patch("builtins.input", side_effect=confirm), \
                 patch.object(reset, "rename_without_replace") as rename:
                self.assertEqual(1, reset.main(["--data-dir", str(self.data)]))
            rename.assert_not_called()
            self.assertIn("runtime lock is held", self.output.getvalue())
        finally:
            lock.close()

    def test_runtime_probe_preserves_snapshot_and_never_creates_missing_lock(self):
        before = reset.validate_directory(self.data)
        with patch.object(reset, "load_lifecycle") as load:
            reset.require_runtime_unlocked(self.data)
        load.assert_not_called()
        self.assertEqual(before, reset.validate_directory(self.data))
        self.add_runtime_files()
        before = reset.validate_directory(self.data)
        for _ in range(2):
            reset.require_runtime_unlocked(self.data)
        self.assertEqual(before, reset.validate_directory(self.data))

    def test_runtime_probe_failure_refuses_without_exposing_error_details(self):
        self.add_runtime_files()
        with patch.object(reset, "load_lifecycle", side_effect=OSError("private fixture secret")):
            self.assertEqual(1, self.invoke())
        self.assertTrue(self.data.exists())
        self.assertNotIn("private fixture secret", self.output.getvalue())

    def test_existing_runtime_files_do_not_bypass_conservative_process_scan(self):
        self.add_runtime_files()
        self.assertEqual(1, self.invoke(scan=reset.ResetRefused("legacy gateway running")))
        self.assertTrue(self.data.exists())

    def test_lock_probe_in_separate_stdlib_only_process(self):
        self.add_runtime_files()
        code = """
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('reset_test', sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
try:
    module.require_runtime_unlocked(pathlib.Path(sys.argv[2]))
except module.ResetRefused:
    result = 7
else:
    result = 0
assert 'aiohttp' not in sys.modules
assert 'cc_haha_gateway' not in sys.modules
sys.exit(result)
"""
        command = [sys.executable, "-S", "-c", code, str(ROOT / "scripts/reset_environment.py"),
                   str(self.data)]
        lock = reset.load_lifecycle().InstanceLock(self.data, create=False)
        self.assertTrue(lock.acquire())
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=15)
            self.assertEqual(7, result.returncode, result.stderr)
        finally:
            lock.close()
        result = subprocess.run(command, capture_output=True, text=True, timeout=15)
        self.assertEqual(0, result.returncode, result.stderr)

    def test_exact_confirmation_required(self):
        for answer in ("reset", "yes", "", " RESET", "RESET "):
            with self.subTest(answer=answer):
                self.assertEqual(1, self.invoke(answer))
                self.assertTrue(self.data.exists())

    def test_eof_and_interrupt_cancel(self):
        for error in (EOFError, KeyboardInterrupt):
            with patch.object(reset, "require_stopped"), patch("builtins.input", side_effect=error):
                self.assertEqual(1, reset.main(["--data-dir", str(self.data)]))
            self.assertTrue(self.data.exists())

    def test_missing_directory_is_noop(self):
        missing = self.root / "missing" / "data"
        with patch.object(reset, "require_stopped") as scan, patch("builtins.input") as prompt:
            self.assertEqual(0, reset.main(["--data-dir", str(missing)]))
        scan.assert_not_called()
        prompt.assert_not_called()
        self.assertFalse(missing.exists())

    def test_no_yes_delete_or_abbreviated_flags(self):
        for flag in ("--yes", "--delete", "--dry"):
            with self.subTest(flag=flag), self.assertRaises(SystemExit) as raised:
                reset.main([flag])
            self.assertEqual(2, raised.exception.code)

    def test_roots_home_source_and_ancestors_refused(self):
        for target in (Path(self.root.anchor), Path.home(), ROOT, ROOT.parent, ROOT / "src",
                       self.data / ".." / self.data.name):
            with self.subTest(target=target), self.assertRaises(reset.ResetRefused):
                reset.validate_directory(target)

    def test_unknown_files_subdirectories_and_secrets_without_database_refused(self):
        for name, directory in (("notes.txt", False), ("gateway.sqlite3-extra", False), ("nested", True)):
            path = self.data / name
            path.mkdir() if directory else path.touch()
            with self.subTest(name=name), self.assertRaises(reset.ResetRefused):
                reset.validate_directory(self.data)
            path.rmdir() if directory else path.unlink()
        (self.data / "gateway.sqlite3").unlink()
        with self.assertRaises(reset.ResetRefused):
            reset.validate_directory(self.data)

    def test_empty_directory_is_repeatable_noop_without_scan_prompt_or_rename(self):
        empty = self.root / "empty"
        empty.mkdir()
        with patch.object(reset, "require_stopped") as scan, patch("builtins.input") as prompt, \
             patch.object(reset, "rename_without_replace") as rename:
            for flags in ([], ["--dry-run"], []):
                self.assertEqual(0, reset.main(["--data-dir", str(empty), *flags]))
        scan.assert_not_called()
        prompt.assert_not_called()
        rename.assert_not_called()
        self.assertEqual([], list(empty.iterdir()))

    def test_dry_run_running_gateway_refuses_after_printing_validated_path(self):
        records = [(os.getpid() + 1, "cc-haha-gateway.exe", None)]
        with patch.object(reset, "running_processes", return_value=records), \
             patch("builtins.input") as prompt, patch.object(reset, "rename_without_replace") as rename:
            self.assertEqual(1, reset.main(["--data-dir", str(self.data), "--dry-run"]))
        prompt.assert_not_called()
        rename.assert_not_called()
        output = self.output.getvalue()
        self.assertLess(output.index(f"Data directory: {self.data}"), output.index("A gateway process"))
        self.assertTrue(self.data.exists())

    def test_hardlinked_allowed_file_refused(self):
        target = self.data / "key.secret"
        target.unlink()
        os.link(self.data / "session.secret", target)
        with self.assertRaises(reset.ResetRefused):
            reset.validate_directory(self.data)

    def test_file_directory_and_ancestor_symlinks_refused(self):
        link = self.root / "linked"
        try:
            link.symlink_to(self.data, target_is_directory=True)
        except OSError:
            self.skipTest("Creating symlinks requires platform permission; covered on Linux")
        for path in (link, link / "missing"):
            with self.subTest(path=path), self.assertRaises(reset.ResetRefused):
                reset.validate_directory(path)
        secret = self.data / "key.secret"
        secret.unlink()
        secret.symlink_to(self.root / "absent-secret")
        with self.assertRaises(reset.ResetRefused):
            reset.validate_directory(self.data)

    def test_reparse_attribute_is_rejected_even_without_symlink_mode(self):
        self.assertTrue(reset.is_link(SimpleNamespace(st_mode=0o040700, st_file_attributes=0x400)))

    @unittest.skipUnless(os.name == "nt", "Windows junction")
    def test_windows_junction_and_ancestor_junction_refused(self):
        junction = self.root / "junction"
        result = subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(junction), str(self.data)],
                                capture_output=True, timeout=10)
        self.assertEqual(0, result.returncode)
        try:
            for path in (junction, junction / "missing"):
                with self.subTest(path=path), self.assertRaises(reset.ResetRefused):
                    reset.validate_directory(path)
        finally:
            junction.rmdir()

    def test_data_changes_after_confirmation_refused(self):
        def confirm(_):
            (self.data / "key.secret").write_bytes(b"changed fixture")
            return "RESET"
        with patch.object(reset, "require_stopped"), patch("builtins.input", side_effect=confirm):
            self.assertEqual(1, reset.main(["--data-dir", str(self.data)]))
        self.assertTrue(self.data.exists())

    def test_new_unknown_file_after_confirmation_refused(self):
        def confirm(_):
            (self.data / "new.txt").touch()
            return "RESET"
        with patch.object(reset, "require_stopped"), patch("builtins.input", side_effect=confirm):
            self.assertEqual(1, reset.main(["--data-dir", str(self.data)]))
        self.assertTrue(self.data.exists())

    def test_scan_failure_or_service_start_after_confirmation_refused(self):
        for failures in ((reset.ResetRefused("scan failed"),), (None, reset.ResetRefused("running"))):
            self.assertEqual(1, self.invoke(scan=failures))
            self.assertTrue(self.data.exists())

    def test_files_changed_during_second_scan_refused(self):
        calls = 0
        def scan():
            nonlocal calls
            calls += 1
            if calls == 2:
                (self.data / "csrf.secret").write_bytes(b"new fixture")
        self.assertEqual(1, self.invoke(scan=scan))
        self.assertTrue(self.data.exists())

    def test_rename_never_overwrites_existing_backup_even_if_empty(self):
        destination = self.root / "backup"
        destination.mkdir()
        with self.assertRaises(FileExistsError):
            reset.rename_without_replace(self.data, destination)
        self.assertTrue(self.data.exists())
        self.assertEqual([], list(destination.iterdir()))

    def test_default_directory_matches_bootstrap_rules(self):
        cases = [
            ("nt", {"LOCALAPPDATA": str(self.root)}, self.root / "cc-haha-remote-gateway"),
            ("posix", {"XDG_DATA_HOME": str(self.root)}, self.root / "cc-haha-remote-gateway"),
            ("posix", {"HOME": str(self.root)}, self.root / ".local/share/cc-haha-remote-gateway"),
        ]
        for name, environment, expected in cases:
            with patch.object(reset, "os", SimpleNamespace(name=name, environ=environment)):
                self.assertEqual(expected, reset.default_data_directory())
        for name in ("nt", "posix"):
            with patch.object(reset, "os", SimpleNamespace(name=name, environ={})), \
                 self.assertRaises(reset.ResetRefused):
                reset.default_data_directory()


class ProcessDetectionTests(unittest.TestCase):
    def test_module_and_native_names(self):
        for name, command in (
            ("python3.11", "python3.11 -m cc_haha_gateway server --secret hidden"),
            ("python.exe", '"C:\\Python\\python.exe" -m "cc_haha_gateway" server'),
            ("python3", "python3 -mcc_haha_gateway.__main__ server"),
            ("cc-haha-gateway.exe", None), ("cc-haha-gateway", "unavailable"),
            ("python3", "python3 /tmp/standalone_gateway_entry.py server"),
        ):
            with self.subTest(name=name):
                self.assertTrue(reset.process_is_gateway(name, command))

    def test_reset_tunnel_and_module_name_substrings_not_gateway(self):
        for name, command in (
            ("python3", "python3 scripts/reset_environment.py --data-dir /tmp/cc_haha_gateway"),
            ("python.exe", "python.exe -m unittest tests.unit.test_reset_environment"),
            ("python3", "python3 -m cc_haha_tunnel"),
            ("python3", "python3 -m cc_haha_gateway_other"),
            ("powershell.exe", "inspect cc_haha_gateway processes"),
        ):
            self.assertFalse(reset.process_is_gateway(name, command))

    def test_current_reset_pid_excluded_but_other_instance_refused(self):
        records = [(os.getpid(), "python3", "python3 -m cc_haha_gateway")]
        with patch.object(reset, "running_processes", return_value=records):
            reset.require_stopped()
        records.append((os.getpid() + 1, "python3", "python3 -m cc_haha_gateway --secret hidden"))
        with patch.object(reset, "running_processes", return_value=records), \
             self.assertRaises(reset.ResetRefused) as error:
            reset.require_stopped()
        self.assertNotIn("hidden", str(error.exception))

    def test_invisible_python_command_refused(self):
        with self.assertRaises(reset.ResetRefused):
            reset.process_is_gateway("python.exe", None)

    def test_windows_and_linux_inventory_parsers(self):
        for platform, output in (
            ("win32", json.dumps([{"ProcessId": os.getpid(), "Name": "python.exe", "CommandLine": "reset"}])),
            ("linux", f" {os.getpid()} python3 python3 scripts/reset_environment.py\n"),
        ):
            result = subprocess.CompletedProcess([], 0, output, "")
            with patch.object(reset.sys, "platform", platform), \
                 patch.object(reset.subprocess, "run", return_value=result) as run:
                self.assertEqual(os.getpid(), reset.running_processes()[0][0])
            self.assertTrue(run.call_args.kwargs["capture_output"])
            self.assertEqual(20, run.call_args.kwargs["timeout"])

    def test_scan_errors_empty_malformed_or_incomplete_inventory_refused(self):
        for platform, output, error, code in (
            ("linux", "", "", 0), ("linux", "bad", "", 0),
            ("linux", "123 python3 python3 reset", "", 0),
            ("win32", "{}", "", 0), ("win32", "not-json-secret", "", 0),
            ("win32", "[]", "", 0), ("linux", "", "private command", 1),
        ):
            result = subprocess.CompletedProcess([], code, output, error)
            with patch.object(reset.sys, "platform", platform), \
                 patch.object(reset.subprocess, "run", return_value=result), \
                 self.assertRaises(reset.ResetRefused) as raised:
                reset.running_processes()
            self.assertEqual(reset.SCAN_ERROR, str(raised.exception))
        for error in (OSError("private command"), subprocess.TimeoutExpired("private command", 20)):
            with patch.object(reset.subprocess, "run", side_effect=error), \
                 self.assertRaises(reset.ResetRefused) as raised:
                reset.running_processes()
            self.assertEqual(reset.SCAN_ERROR, str(raised.exception))


class ResetLauncherTests(unittest.TestCase):
    def test_python_help_without_site_packages(self):
        result = subprocess.run([sys.executable, "-S", str(ROOT / "scripts/reset_environment.py"), "--help"],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(0, result.returncode)
        self.assertIn("--dry-run", result.stdout)

    def test_platform_launcher_help(self):
        if os.name == "nt":
            command = ["cmd.exe", "/d", "/c", str(ROOT / "reset.cmd"), "--help"]
        else:
            command = ["sh", str(ROOT / "reset.sh"), "--help"]
        result = subprocess.run(command, capture_output=True, text=True, timeout=15)
        self.assertEqual(0, result.returncode)
        self.assertIn("--data-dir", result.stdout)
        self.assertIn("--dry-run", result.stdout)


if __name__ == "__main__":
    unittest.main()
