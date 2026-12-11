"""Launcher policy tests never touch the user's home, keychain, or credentials."""
from contextlib import redirect_stdout, redirect_stderr
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from cc_haha_gateway import launcher as subject


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="gateway-launcher-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.addCleanup(patch.stopall)
        patch.object(Path, "home", return_value=self.home).start()
        patch.dict(os.environ, {"LOCALAPPDATA": str(self.home / "local"),
                               "XDG_DATA_HOME": str(self.home / "xdg")}).start()

    def invoke(self, arguments):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            result = subject.main(arguments)
        return result, stdout.getvalue(), stderr.getvalue()

    def test_default_windows_directory(self):
        with patch.object(subject.sys, "platform", "win32"):
            self.assertEqual(subject.default_data_dir(), self.home / "local" / "cc-haha-remote-gateway")

    def test_default_xdg_directory(self):
        with patch.object(subject.sys, "platform", "linux"):
            self.assertEqual(subject.default_data_dir(), self.home / "xdg" / "cc-haha-remote-gateway")

    def test_relative_xdg_ignored(self):
        with patch.object(subject.sys, "platform", "linux"), patch.dict(os.environ, {"XDG_DATA_HOME": "relative"}):
            self.assertEqual(subject.default_data_dir(), self.home / ".local/share/cc-haha-remote-gateway")

    def test_source_and_ancestors_rejected(self):
        source = Path(subject.__file__).resolve().parents[2]
        for path in (source, source / "runtime", source.parent, self.home, Path(self.root.anchor)):
            with self.subTest(path=path), self.assertRaises(subject.LauncherError):
                subject._data_dir(path)

    def test_frozen_install_rejected(self):
        install = self.root / "install"
        with patch.object(subject.sys, "frozen", True, create=True), patch.object(subject.sys, "executable", str(install / "gateway.exe")):
            with self.assertRaises(subject.LauncherError):
                subject._data_dir(install / "data")

    @unittest.skipIf(os.name == "nt", "POSIX mode assertion")
    def test_data_directory_private(self):
        directory = subject._data_dir(self.root / "data")
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)

    def test_lock_excludes_second_launcher_and_releases(self):
        directory = subject._data_dir(self.root / "data")
        with subject._lock(directory):
            with self.assertRaises(subject.LauncherError):
                with subject._lock(directory):
                    self.fail("second launcher acquired lock")
        with subject._lock(directory):
            pass

    def test_roundtrip_config_has_only_public_fields(self):
        directory = subject._data_dir(self.root / "data")
        subject._save(directory, dict(subject.DEFAULTS))
        self.assertEqual(subject._load(directory), subject.DEFAULTS)
        self.assertEqual(set(json.loads((directory / subject.CONFIG_NAME).read_text())), {"version", *subject.DEFAULTS})
        self.assertEqual(list(directory.glob("*.tmp")), [])

    def test_corruption_unknown_version_and_secret_fields_not_overwritten(self):
        directory = subject._data_dir(self.root / "data")
        path = directory / subject.CONFIG_NAME
        for content in ("{", "[]", '{"version":2}', '{"version":true}',
                        json.dumps({"version": 1, **subject.DEFAULTS, "password": "DO-NOT-REFLECT"})):
            with self.subTest(content=content):
                path.write_text(content)
                result, _, error = self.invoke(["--data-dir", str(directory), "--save-config", "--port", "9000"])
                self.assertEqual(result, 2)
                self.assertNotIn("DO-NOT-REFLECT", error)
                self.assertEqual(path.read_text(), content)

    def test_cli_errors_do_not_echo_values(self):
        for arguments in (["--password", "DO-NOT-REFLECT"], ["--port", "DO-NOT-REFLECT"],
                          ["--unknown=DO-NOT-REFLECT"]):
            result, out, error = self.invoke(arguments)
            self.assertEqual(result, 2)
            self.assertNotIn("DO-NOT-REFLECT", out + error)

    def test_generic_exception_is_sanitized(self):
        with patch.object(subject, "_data_dir", side_effect=OSError("PRIVATE PATH KEY")):
            result, out, error = self.invoke([])
        self.assertEqual(result, 1)
        self.assertNotIn("PRIVATE PATH KEY", out + error)

    def test_port_zero_only_literal_loopback(self):
        for host in ("127.0.0.1", "::1"):
            subject._validate({**subject.DEFAULTS, "host": host, "port": 0})
        for host in ("0.0.0.0", "192.0.2.1", "localhost", "example.com"):
            with self.assertRaises(subject.LauncherError):
                subject._validate({**subject.DEFAULTS, "host": host, "port": 0})

    def test_nonloopback_plaintext_needs_consent_and_origin(self):
        config = {**subject.DEFAULTS, "host": "0.0.0.0"}
        for additions in ({}, {"allow_insecure_http": True}, {"public_origin": "http://192.0.2.1:8080"}):
            with self.assertRaises(subject.LauncherError):
                subject._validate({**config, **additions})
        subject._validate({**config, "allow_insecure_http": True, "public_origin": "http://192.0.2.1:8080"})

    def test_invalid_types_and_tls_mismatch(self):
        for additions in ({"port": True}, {"port": -1}, {"port": 65536}, {"tls_cert": "cert"},
                          {"allow_insecure_http": "yes"}, {"public_origin": "http://user:secret@example.test"},
                          {"public_origin": "https://example.test"}, {"tls_key": "key"},
                          {"tls_key": "key", "tls_cert": "cert", "public_origin": "http://example.test"}):
            with self.subTest(additions=additions), self.assertRaises(subject.LauncherError):
                subject._validate({**subject.DEFAULTS, **additions})

    def test_first_launch_saves_later_overrides_are_ephemeral(self):
        directory = subject._data_dir(self.root / "data")
        with patch.object(subject, "_serve", new_callable=AsyncMock) as serve:
            self.assertEqual(self.invoke(["--data-dir", str(directory), "--init-admin", "admin"])[0], 0)
            self.assertTrue(serve.call_args.kwargs["save_config"])
        subject._save(directory, dict(subject.DEFAULTS))
        for extra, should_save in (([], False), (["--save-config"], True)):
            with patch.object(subject, "_serve", new_callable=AsyncMock) as serve:
                self.assertEqual(self.invoke(["--data-dir", str(directory), "--port", "9000", *extra])[0], 0)
                self.assertEqual(serve.call_args.args[1]["port"], 9000)
                self.assertEqual(serve.call_args.kwargs["save_config"], should_save)
        self.assertEqual(subject._load(directory)["port"], 8080)

    def test_tty_first_launch_wizard(self):
        with patch.object(subject.sys.stdin, "isatty", return_value=True), \
                patch("builtins.input", side_effect=["", "", "", "", "YES", "first-admin"]), \
                patch.object(subject, "_serve", new_callable=AsyncMock) as serve:
            result, out, _ = self.invoke([])
        self.assertEqual(result, 0)
        self.assertIn("HTTP is unencrypted", out)
        self.assertEqual(serve.call_args.args[2], "first-admin")
        self.assertTrue(serve.call_args.args[1]["allow_insecure_http"])
        self.assertTrue(serve.call_args.kwargs["save_config"])

    def test_wizard_refused_http_does_not_initialize(self):
        with patch.object(subject.sys.stdin, "isatty", return_value=True), \
                patch("builtins.input", side_effect=["", "", "", "", "NO"]), \
                patch.object(subject, "_serve", new_callable=AsyncMock) as serve:
            self.assertEqual(self.invoke([])[0], 2)
            serve.assert_not_called()

    def test_existing_configuration_skips_wizard(self):
        directory = subject._data_dir(subject.default_data_dir())
        subject._save(directory, dict(subject.DEFAULTS))
        with patch.object(subject.sys.stdin, "isatty", return_value=True), \
                patch("builtins.input", side_effect=AssertionError("unexpected prompt")), \
                patch.object(subject, "_serve", new_callable=AsyncMock):
            self.assertEqual(self.invoke([])[0], 0)

    def test_admin_name_not_allowed_to_inject_console(self):
        for value in ("", " \t", "name\npassword", "name\x7f", "x" * 129):
            with self.assertRaises(subject.LauncherError):
                subject._username(value)

    def test_atomic_replace_failure_retains_config(self):
        directory = subject._data_dir(self.root / "data")
        subject._save(directory, dict(subject.DEFAULTS))
        before = (directory / subject.CONFIG_NAME).read_bytes()
        with patch.object(subject.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                subject._save(directory, {**subject.DEFAULTS, "port": 9000})
        self.assertEqual((directory / subject.CONFIG_NAME).read_bytes(), before)
        self.assertEqual(list(directory.glob(".launcher-*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
