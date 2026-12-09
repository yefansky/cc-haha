"""Unit tests for the Stage 1 command-line interface."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from cc_haha_gateway import __main__ as cli  # noqa: E402
from cc_haha_gateway.app import GatewayApp  # noqa: E402
from cc_haha_gateway.security import parse_access_key  # noqa: E402


class CliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.temporary_directory.name) / "gateway-data"

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_environment_data_dir_and_legacy_server_arguments(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"CC_HAHA_GATEWAY_DATA_DIR": str(self.data_dir)},
            clear=False,
        ):
            _, args = cli._parse_args(["--host", "0.0.0.0", "--port", "9000"])

        self.assertEqual(args.command, "server")
        self.assertEqual(args.data_dir, self.data_dir)
        self.assertEqual(args.host, "0.0.0.0")
        self.assertEqual(args.port, 9000)

    def test_explicit_data_dir_after_subcommand_overrides_environment(self) -> None:
        environment_dir = self.data_dir / "environment"
        explicit_dir = self.data_dir / "explicit"
        with mock.patch.dict(
            os.environ,
            {"CC_HAHA_GATEWAY_DATA_DIR": str(environment_dir)},
            clear=False,
        ):
            _, args = cli._parse_args(
                ["user-add", "alice", "--data-dir", str(explicit_dir)]
            )

        self.assertEqual(args.data_dir, explicit_dir)

    def test_plaintext_password_argument_is_rejected_without_echoing_value(self) -> None:
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as raised:
            cli._parse_args(
                [
                    "user-add",
                    "alice",
                    "--data-dir",
                    str(self.data_dir),
                    "--password",
                    "must-not-appear",
                ]
            )

        self.assertEqual(raised.exception.code, 2)
        self.assertNotIn("must-not-appear", stderr.getvalue())
        self.assertIn("secure prompt", stderr.getvalue())

    def test_user_add_uses_confirmed_getpass_input(self) -> None:
        with mock.patch.object(
            cli.getpass, "getpass", side_effect=["correct password", "correct password"]
        ) as getpass_mock:
            result = cli.main(
                ["user-add", "alice", "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 0)
        self.assertEqual(getpass_mock.call_count, 2)
        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            self.assertTrue(
                gateway.store.authenticate_user("alice", "correct password").success
            )
        finally:
            gateway.store.close()

    def test_generated_password_and_access_key_are_each_shown_once(self) -> None:
        user_output = io.StringIO()
        with redirect_stdout(user_output):
            result = cli.main(
                [
                    "user-add",
                    "alice",
                    "--generate-password",
                    "--data-dir",
                    str(self.data_dir),
                ]
            )
        self.assertEqual(result, 0)
        password_lines = [
            line
            for line in user_output.getvalue().splitlines()
            if line.startswith("Temporary password (shown once): ")
        ]
        self.assertEqual(len(password_lines), 1)
        password = password_lines[0].split(": ", 1)[1]
        self.assertEqual(user_output.getvalue().count(password), 1)

        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            self.assertTrue(gateway.store.authenticate_user("alice", password).success)
        finally:
            gateway.store.close()

        key_output = io.StringIO()
        with redirect_stdout(key_output):
            result = cli.main(
                ["key-create", "alice", "--data-dir", str(self.data_dir)]
            )
        self.assertEqual(result, 0)
        key_lines = [
            line
            for line in key_output.getvalue().splitlines()
            if line.startswith("Access key (shown once): ")
        ]
        self.assertEqual(len(key_lines), 1)
        token = key_lines[0].split(": ", 1)[1]
        self.assertEqual(key_output.getvalue().count(token), 1)
        parse_access_key(token)

        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            self.assertIsNotNone(gateway.store.verify_access_key(token))
        finally:
            gateway.store.close()


if __name__ == "__main__":
    unittest.main()
