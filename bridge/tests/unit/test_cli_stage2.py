"""Stage 2 tests for local account bootstrap CLI commands."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
import io
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from cc_haha_gateway import __main__ as cli
from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway import store as store_module


@dataclass(frozen=True)
class _FakeUser:
    username: str


@dataclass(frozen=True)
class _FakePasswordReset:
    user: _FakeUser
    temporary_password: str


class _FakeStore:
    def __init__(self, existing: set[str] | None = None) -> None:
        self._existing = {value.casefold() for value in existing or set()}
        self.batch_calls: list[tuple[list[str], int]] = []
        self.batch_passwords: list[str] = []

    def get_user_by_username(self, username: str) -> _FakeUser | None:
        if username.casefold() in self._existing:
            return _FakeUser(username)
        return None

    def create_users_batch(
        self,
        usernames: list[str],
        *,
        temporary_password_ttl_seconds: int,
    ) -> list[_FakePasswordReset]:
        self.batch_calls.append(
            (list(usernames), temporary_password_ttl_seconds)
        )
        return [
            _FakePasswordReset(_FakeUser(username), password)
            for username, password in zip(
                usernames, self.batch_passwords, strict=True
            )
        ]


class _FakeGateway:
    instances: list["_FakeGateway"] = []

    def __init__(self, *, data_dir: Path, existing: set[str] | None = None) -> None:
        self.data_dir = data_dir
        self.store = _FakeStore(existing)
        self.create_calls: list[dict[str, object]] = []
        self.stopped = False
        self.__class__.instances.append(self)

    async def create_user(self, **kwargs: object) -> _FakeUser:
        self.create_calls.append(kwargs)
        return _FakeUser(str(kwargs["username"]))

    async def stop(self) -> None:
        self.stopped = True


class CliStage2Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.data_dir = self.root / "gateway-data"
        _FakeGateway.instances.clear()

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_admin_add_secure_prompt_sets_admin_without_forced_change(self) -> None:
        output = io.StringIO()
        fake = _FakeGateway(data_dir=self.data_dir)
        with (
            mock.patch.object(cli, "GatewayApp", return_value=fake),
            mock.patch.object(
                cli.getpass,
                "getpass",
                side_effect=["secure admin password", "secure admin password"],
            ) as prompt,
            redirect_stdout(output),
        ):
            result = cli.main(
                ["admin-add", "root-admin", "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 0)
        self.assertEqual(prompt.call_count, 2)
        self.assertEqual(
            fake.create_calls,
            [
                {
                    "username": "root-admin",
                    "password": "secure admin password",
                    "is_admin": True,
                    "must_change_password": False,
                }
            ],
        )
        self.assertNotIn("secure admin password", output.getvalue())
        self.assertTrue(fake.stopped)

    def test_admin_generated_password_is_shown_once(self) -> None:
        output = io.StringIO()
        fake = _FakeGateway(data_dir=self.data_dir)
        with (
            mock.patch.object(cli, "GatewayApp", return_value=fake),
            mock.patch.object(
                cli.secrets, "token_urlsafe", return_value="generated-admin-secret"
            ),
            redirect_stdout(output),
        ):
            result = cli.main(
                [
                    "admin-add",
                    "root-admin",
                    "--generate-password",
                    "--data-dir",
                    str(self.data_dir),
                ]
            )

        self.assertEqual(result, 0)
        self.assertEqual(output.getvalue().count("generated-admin-secret"), 1)
        self.assertEqual(
            fake.create_calls[0]["password"], "generated-admin-secret"
        )

    def test_admin_failure_does_not_echo_generated_password_in_error(self) -> None:
        stderr = io.StringIO()
        output = io.StringIO()
        fake = _FakeGateway(data_dir=self.data_dir)

        async def reject_admin(**kwargs: object) -> _FakeUser:
            raise LookupError(f"bad credential: {kwargs['password']}")

        fake.create_user = reject_admin  # type: ignore[method-assign]
        with (
            mock.patch.object(cli, "GatewayApp", return_value=fake),
            mock.patch.object(
                cli.secrets, "token_urlsafe", return_value="must-never-be-echoed"
            ),
            redirect_stdout(output),
            redirect_stderr(stderr),
        ):
            result = cli.main(
                [
                    "admin-add",
                    "root-admin",
                    "--generate-password",
                    "--data-dir",
                    str(self.data_dir),
                ]
            )

        self.assertEqual(result, 1)
        self.assertNotIn("must-never-be-echoed", stderr.getvalue())
        self.assertNotIn("must-never-be-echoed", output.getvalue())
        self.assertIn("failed to create administrator: root-admin", stderr.getvalue())

    def test_users_import_prevalidates_then_creates_forced_change_users(self) -> None:
        username_file = self.root / "users.txt"
        username_file.write_text(
            "# team\n\nAlice\n bob \n# ignored\n张三\n", encoding="utf-8"
        )
        output = io.StringIO()
        fake = _FakeGateway(data_dir=self.data_dir)
        generated = ["secret-alice", "secret-bob", "secret-zhang"]
        fake.store.batch_passwords = generated
        with (
            mock.patch.object(cli, "GatewayApp", return_value=fake),
            redirect_stdout(output),
        ):
            result = cli.main(
                ["users-import", str(username_file), "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 0)
        self.assertEqual(
            fake.store.batch_calls,
            [(["Alice", "bob", "张三"], 24 * 60 * 60)],
        )
        self.assertEqual(fake.create_calls, [])
        for password in generated:
            self.assertEqual(output.getvalue().count(password), 1)
        self.assertTrue(fake.stopped)

    def test_import_rejects_duplicate_or_existing_before_generating_secrets(self) -> None:
        duplicate_file = self.root / "duplicate.txt"
        duplicate_file.write_text("Alice\nalice\n", encoding="utf-8")
        existing_file = self.root / "existing.txt"
        existing_file.write_text("new-user\nexisting\n", encoding="utf-8")

        for path, existing in (
            (duplicate_file, set()),
            (existing_file, {"Existing"}),
        ):
            with self.subTest(path=path.name):
                stderr = io.StringIO()
                fake = _FakeGateway(data_dir=self.data_dir, existing=existing)
                with (
                    mock.patch.object(cli, "GatewayApp", return_value=fake),
                    mock.patch.object(cli.secrets, "token_urlsafe") as generate,
                    redirect_stderr(stderr),
                ):
                    result = cli.main(
                        ["users-import", str(path), "--data-dir", str(self.data_dir)]
                    )
                self.assertEqual(result, 1)
                self.assertEqual(fake.create_calls, [])
                self.assertEqual(fake.store.batch_calls, [])
                generate.assert_not_called()
                self.assertNotIn("password", stderr.getvalue().casefold())

    def test_import_rejects_invalid_username_before_generating_secrets(self) -> None:
        invalid_file = self.root / "invalid.txt"
        invalid_file.write_text("x" * 129 + "\n", encoding="utf-8")
        stderr = io.StringIO()
        with (
            mock.patch.object(cli, "GatewayApp") as gateway_type,
            mock.patch.object(cli.secrets, "token_urlsafe") as generate,
            redirect_stderr(stderr),
        ):
            result = cli.main(
                ["users-import", str(invalid_file), "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 1)
        gateway_type.assert_not_called()
        generate.assert_not_called()
        self.assertIn("invalid username on line 1", stderr.getvalue())

    def test_import_failure_does_not_echo_generated_password_in_error(self) -> None:
        username_file = self.root / "users.txt"
        username_file.write_text("alice\n", encoding="utf-8")
        stderr = io.StringIO()
        output = io.StringIO()
        fake = _FakeGateway(data_dir=self.data_dir)

        def reject_batch(
            usernames: list[str],
            *,
            temporary_password_ttl_seconds: int,
        ) -> list[_FakePasswordReset]:
            del usernames, temporary_password_ttl_seconds
            raise ValueError("bad credential: must-never-be-echoed")

        fake.store.create_users_batch = reject_batch  # type: ignore[method-assign]
        with (
            mock.patch.object(cli, "GatewayApp", return_value=fake),
            redirect_stdout(output),
            redirect_stderr(stderr),
        ):
            result = cli.main(
                ["users-import", str(username_file), "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 1)
        self.assertNotIn("must-never-be-echoed", stderr.getvalue())
        self.assertNotIn("must-never-be-echoed", output.getvalue())
        self.assertIn("failed to import users", stderr.getvalue())

    def test_password_option_remains_rejected_for_new_commands(self) -> None:
        for arguments in (
            ["admin-add", "admin", "--password", "do-not-echo"],
            ["users-import", "users.txt", "--password=do-not-echo"],
        ):
            with self.subTest(arguments=arguments):
                stderr = io.StringIO()
                with redirect_stderr(stderr), self.assertRaises(SystemExit):
                    cli._parse_args(
                        [*arguments, "--data-dir", str(self.data_dir)]
                    )
                self.assertNotIn("do-not-echo", stderr.getvalue())

    def test_help_explains_local_management_and_username_only_file(self) -> None:
        root_help = " ".join(cli._parser().format_help().split())
        import_help = " ".join(
            cli._parser()._subparsers._group_actions[0].choices[
                "users-import"
            ].format_help().split()
        )
        self.assertIn("local bootstrap/recovery tools", root_help)
        self.assertIn("not remote administration APIs", root_help)
        self.assertIn("one username per line", import_help)
        self.assertIn("no password-column syntax", import_help)

    def test_real_data_dir_smoke_creates_admin_and_imported_user(self) -> None:
        admin_output = io.StringIO()
        with redirect_stdout(admin_output):
            admin_result = cli.main(
                [
                    "admin-add",
                    "real-admin",
                    "--generate-password",
                    "--data-dir",
                    str(self.data_dir),
                ]
            )
        self.assertEqual(admin_result, 0)

        username_file = self.root / "real-users.txt"
        username_file.write_text("real-user-a\nreal-user-b\n", encoding="utf-8")
        import_output = io.StringIO()
        with redirect_stdout(import_output):
            import_result = cli.main(
                ["users-import", str(username_file), "--data-dir", str(self.data_dir)]
            )
        self.assertEqual(import_result, 0)

        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            admin = gateway.store.get_user_by_username("real-admin")
            user_a = gateway.store.get_user_by_username("real-user-a")
            user_b = gateway.store.get_user_by_username("real-user-b")
            self.assertIsNotNone(admin)
            self.assertIsNotNone(user_a)
            self.assertIsNotNone(user_b)
            assert admin is not None and user_a is not None and user_b is not None
            self.assertTrue(admin.is_admin)
            self.assertFalse(admin.must_change_password)
            for user in (user_a, user_b):
                self.assertFalse(user.is_admin)
                self.assertTrue(user.must_change_password)
                self.assertIsNotNone(user.temporary_password_expires_at)
        finally:
            gateway.store.close()

    def test_real_batch_failure_rolls_back_all_users_and_prints_no_secret(self) -> None:
        username_file = self.root / "fault-users.txt"
        username_file.write_text("batch-first\nbatch-second\n", encoding="utf-8")

        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            gateway.store._connection.execute(  # noqa: SLF001 - fault injection
                """
                CREATE TRIGGER fail_second_import
                BEFORE INSERT ON users
                WHEN NEW.username_key = 'batch-second'
                BEGIN
                    SELECT RAISE(ABORT, 'injected batch failure');
                END
                """
            )
            gateway.store._connection.commit()  # noqa: SLF001 - fault injection
        finally:
            gateway.store.close()

        output = io.StringIO()
        errors = io.StringIO()
        generated = ["atomic-secret-first", "atomic-secret-second"]
        with (
            mock.patch.object(
                store_module.secrets_module,
                "token_urlsafe",
                side_effect=generated,
            ),
            redirect_stdout(output),
            redirect_stderr(errors),
        ):
            result = cli.main(
                ["users-import", str(username_file), "--data-dir", str(self.data_dir)]
            )

        self.assertEqual(result, 1)
        for password in generated:
            self.assertNotIn(password, output.getvalue())
            self.assertNotIn(password, errors.getvalue())

        gateway = GatewayApp(data_dir=self.data_dir)
        try:
            self.assertIsNone(gateway.store.get_user_by_username("batch-first"))
            self.assertIsNone(gateway.store.get_user_by_username("batch-second"))
        finally:
            gateway.store.close()


if __name__ == "__main__":
    unittest.main()
