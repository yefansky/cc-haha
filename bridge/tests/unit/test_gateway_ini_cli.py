"""CLI/restart configuration contracts; no server or process is launched."""

import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from cc_haha_gateway import __main__ as cli
from cc_haha_gateway.configuration import load_ini
from tests.unit.test_gateway_ini import INI, ROOT


SPEC = importlib.util.spec_from_file_location("_ini_manager_tests", ROOT / "scripts/manage_gateway.py")
manage = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = manage
SPEC.loader.exec_module(manage)
BOOT_SPEC = importlib.util.spec_from_file_location("_ini_bootstrap_tests", ROOT / "scripts/bootstrap.py")
bootstrap = importlib.util.module_from_spec(BOOT_SPEC)
sys.modules[BOOT_SPEC.name] = bootstrap
BOOT_SPEC.loader.exec_module(bootstrap)


class GatewayIniCliTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gateway-ini-cli-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "editable.ini"
        self.path.write_text(INI, encoding="utf-8")
        self.data = self.root / "unused-data"
        self.enterContext(patch("sys.stderr", new_callable=io.StringIO))

    def parse(self, *arguments):
        return cli._parse_args(["--data-dir", str(self.data), *arguments])[1]

    def test_automatic_repository_ini_is_independent_of_cwd(self):
        with tempfile.TemporaryDirectory(prefix="unrelated-cwd-") as other, patch("os.getcwd", return_value=other):
            args = self.parse("server")
        self.assertEqual((8080, 8081), (args.port, args.device_port))
        self.assertEqual(str(ROOT / "gateway.ini"), args.config_file)

    def test_explicit_ini_and_cli_precedence_before_after_server(self):
        options = ["--config", str(self.path), "--port", "0", "--device-port", "0"]
        for arguments in (options, ["server", *options], [*options, "server"]):
            with self.subTest(arguments=arguments):
                args = self.parse(*arguments)
                self.assertEqual((0, 0), (args.port, args.device_port))
                saved = cli.config_from_args(args)
                self.assertEqual(str(self.path), saved["config_file"])
                self.assertEqual({"port": 0, "device_port": 0}, saved["config_overrides"])

    def test_old_explicit_port_and_single_port_preserve_legacy(self):
        for arguments in (["server", "--port", "0"],
                          ["--config", str(self.path), "server", "--single-port"]):
            args = self.parse(*arguments)
            self.assertIsNone(args.device_port)
        self.assertEqual(0, self.parse("server", "--port", "0").port)

    def test_invalid_ini_or_unknown_cli_option_never_reaches_serve(self):
        for text in (INI.replace("8080", "65536"), INI + "\n[unexpected]\nx=1\n"):
            self.path.write_text(text, encoding="utf-8")
            with patch.object(cli, "_serve") as serve, self.assertRaises(SystemExit) as error:
                cli.main(["server", "--data-dir", str(self.data), "--config", str(self.path)])
            self.assertEqual(2, error.exception.code)
            serve.assert_not_called()
        with self.assertRaises(SystemExit) as error:
            self.parse("server", "--unknown-listener-option", "1")
        self.assertEqual(2, error.exception.code)
        self.assertFalse(self.data.exists())


class SourceStartIniTests(unittest.TestCase):
    def test_windows_and_posix_source_start_always_use_ini_even_with_explicit_web_port(self):
        with tempfile.TemporaryDirectory(prefix="gateway-source-ini-") as temp:
            repository = Path(temp) / "source with spaces"
            repository.mkdir()
            path = repository / "gateway.ini"
            path.write_text(INI.replace("8080", "19080").replace("8081", "19081"), encoding="utf-8")
            data = Path(temp) / "temporary-data"
            for platform in ("nt", "posix"):
                for arguments in ([], ["server", "--port", "0"]):
                    with self.subTest(platform=platform, arguments=arguments), \
                         patch.object(bootstrap, "REPOSITORY_ROOT", repository), \
                         patch.object(bootstrap, "gateway_data_directory", return_value=data), \
                         patch.object(bootstrap, "os", wraps=os) as system, \
                         patch.object(bootstrap.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
                        system.name = platform
                        system.chdir.return_value = None
                        system.umask.return_value = 0
                        class Replaced(BaseException):
                            pass
                        system.execve.side_effect = Replaced
                        if platform == "posix":
                            with self.assertRaises(Replaced):
                                bootstrap.start_gateway(Path(sys.executable), arguments)
                            command = system.execve.call_args.args[1]
                        else:
                            self.assertEqual(0, bootstrap.start_gateway(Path(sys.executable), arguments))
                            command = run.call_args.args[0]
                        self.assertEqual([sys.executable, "-m", "cc_haha_gateway"], command[:3])
                        effective = cli._parse_args(["--data-dir", str(data), *command[3:]])[1]
                        self.assertEqual(str(path), effective.config_file)
                        self.assertEqual((0 if arguments else 19080, 19081),
                                         (effective.port, effective.device_port))


class RestartIniTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gateway-ini-restart-")
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "gateway.ini"
        self.path.write_text(INI, encoding="utf-8")
        self.data = Path(temp.name) / "no-real-service"
        self.saved = {"version": 1, "instance_id": "a" * 32, "status": "running",
                      "config": load_ini(self.path)}
        self.enterContext(patch("sys.stdout", new_callable=io.StringIO))
        self.enterContext(patch("sys.stderr", new_callable=io.StringIO))
        self.enterContext(patch.object(manage.lifecycle, "read_state", return_value=self.saved))

    def test_restart_rereads_hand_edited_ini_before_stop_and_launches_new_values(self):
        self.path.write_text(INI.replace("8080", "19080").replace("8081", "19081"), encoding="utf-8")
        order = []
        original = manage.preflight_config
        def preflight(config):
            self.assertEqual((19080, 19081), (config["port"], config["device_port"]))
            order.append("preflight-new")
            original(config)
        def stop(*args, **kwargs):
            self.assertEqual(["preflight-new"], order)
            self.assertEqual(self.saved["instance_id"], kwargs.get("expected_instance_id"))
            order.append("stop")
            return self.saved
        with patch.object(manage, "preflight_config", side_effect=preflight), \
             patch.object(manage, "existing_python", return_value=Path(sys.executable)), \
             patch.object(manage.lifecycle, "request_stop", side_effect=stop), \
             patch.object(manage, "launch_foreground", return_value=0) as launch:
            self.assertEqual(0, manage.main(["restart", "--data-dir", str(self.data)]))
        effective = launch.call_args.args[2]
        self.assertEqual((19080, 19081), (effective["port"], effective["device_port"]))
        self.assertEqual(["preflight-new", "stop"], order)
        self.assertFalse(self.data.exists())

    def test_restart_preserves_explicit_overrides_but_reloads_other_fields(self):
        self.saved["config"] = load_ini(self.path, {"port": 0})
        self.path.write_text(INI.replace("8080", "19080").replace("8081", "19081"), encoding="utf-8")
        with patch.object(manage, "existing_python", return_value=Path(sys.executable)), \
             patch.object(manage.lifecycle, "request_stop", return_value=self.saved), \
             patch.object(manage, "launch_foreground", return_value=0) as launch:
            self.assertEqual(0, manage.main(["restart", "--data-dir", str(self.data)]))
        effective = launch.call_args.args[2]
        self.assertEqual((0, 19081), (effective["port"], effective["device_port"]))
        self.assertEqual({"port": 0}, effective["config_overrides"])

    def test_invalid_or_missing_new_ini_never_stops_or_launches(self):
        for text in (INI.replace("8081", "65536"), INI + "\n[unknown]\nx=1\n", None):
            if text is None:
                self.path.unlink()
            else:
                self.path.write_text(text, encoding="utf-8")
            with self.subTest(text=text), patch.object(manage.lifecycle, "request_stop") as stop, \
                 patch.object(manage, "launch_foreground") as launch, \
                 patch.object(manage, "existing_python") as python:
                self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
                stop.assert_not_called()
                launch.assert_not_called()
                python.assert_not_called()

    def test_restart_launch_arguments_reparse_to_same_effective_configuration(self):
        expected = load_ini(self.path, {"port": 0, "device_port": 0})
        command = manage.server_arguments(self.data, expected)
        self.assertEqual(["-m", "cc_haha_gateway"], command[:2])
        parsed = cli._parse_args(command[2:])[1]
        actual = cli.config_from_args(parsed)
        self.assertEqual(expected, actual)

    def test_preflight_edit_valid_invalid_or_missing_ini_never_stops_service(self):
        for edited in (INI.replace("8080", "19080"), "[web]\nport=invalid\n", None):
            self.path.write_text(INI, encoding="utf-8")
            def probe(_):
                if edited is None:
                    self.path.unlink()
                else:
                    self.path.write_text(edited, encoding="utf-8")
                return Path(sys.executable)
            with self.subTest(edited=edited), \
                 patch.object(manage, "existing_python", side_effect=probe), \
                 patch.object(manage.lifecycle, "request_stop") as stop, \
                 patch.object(manage, "launch_foreground") as launch:
                self.assertEqual(1, manage.main(["restart", "--data-dir", str(self.data)]))
                stop.assert_not_called()
                launch.assert_not_called()

    def test_edit_during_stop_cannot_change_validated_child_settings_or_original_overrides(self):
        self.saved["config"] = load_ini(self.path, {"port": 0})
        for edited in (INI.replace("8081", "19081"), "[web]\nport=invalid\n", None):
            self.path.write_text(INI, encoding="utf-8")
            expected = load_ini(self.path, {"port": 0})
            def stop(*args, **kwargs):
                if edited is None:
                    self.path.unlink()
                else:
                    self.path.write_text(edited, encoding="utf-8")
                return self.saved
            def launch(python, data, effective):
                command = manage.server_arguments(data, effective)
                # Use the real child CLI parser, not a mocked snapshot decoder.
                args = cli._parse_args(command[2:])[1]
                self.assertEqual(expected, cli.config_from_args(args))
                self.assertEqual(str(self.path), args.config_file)
                self.assertEqual({"port": 0}, args.config_overrides)
                return 0
            with self.subTest(edited=edited), \
                 patch.object(manage, "existing_python", return_value=Path(sys.executable)), \
                 patch.object(manage.lifecycle, "request_stop", side_effect=stop), \
                 patch.object(manage, "launch_foreground", side_effect=launch) as launched:
                self.assertEqual(0, manage.main(["restart", "--data-dir", str(self.data)]))
                launched.assert_called_once()

    def test_internal_snapshot_rejects_malformed_extra_fields_and_cli_mixing(self):
        valid = self.saved["config"]
        for payload in ("not-json", "[]", json.dumps({**valid, "command": "unexpected"}),
                        json.dumps({**valid, "device_port": True})):
            with self.subTest(payload=payload), self.assertRaises(SystemExit) as rejected:
                cli._parse_args(["server", "--data-dir", str(self.data), "--validated-config=" + payload])
            self.assertEqual(2, rejected.exception.code)
        for extra in (["--port", "0"], ["--config", str(self.path)], ["--single-port"]):
            with self.subTest(extra=extra), self.assertRaises(SystemExit) as rejected:
                cli._parse_args(["server", "--data-dir", str(self.data),
                                 "--validated-config=" + json.dumps(valid), *extra])
            self.assertEqual(2, rejected.exception.code)


if __name__ == "__main__":
    unittest.main()
