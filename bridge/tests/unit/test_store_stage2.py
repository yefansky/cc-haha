"""Stage 2 account/key persistence contract tests."""

from __future__ import annotations

from contextlib import closing
from pathlib import Path
import sqlite3
import hashlib
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from cc_haha_gateway.security import (  # noqa: E402
    SecretSet,
    csrf_digest,
    hash_password,
    issue_session,
    session_digest,
)
from cc_haha_gateway.store import AuthenticationError, GatewayStore  # noqa: E402


def _create_stage1_database(
    database: Path,
    secrets: SecretSet,
    *,
    partial_v2_columns: bool = False,
):
    stored = hash_password("legacy-password")
    issued_session = issue_session()
    with closing(sqlite3.connect(database)) as connection:
        connection.executescript(
            """
            CREATE TABLE users (
                id INTEGER PRIMARY KEY, username TEXT NOT NULL,
                username_key TEXT NOT NULL UNIQUE,
                password_salt BLOB NOT NULL, password_digest BLOB NOT NULL,
                scrypt_n INTEGER NOT NULL, scrypt_r INTEGER NOT NULL,
                scrypt_p INTEGER NOT NULL, scrypt_dklen INTEGER NOT NULL,
                scrypt_maxmem INTEGER NOT NULL, created_at REAL NOT NULL
            );
            CREATE TABLE access_keys (
                key_id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                digest BLOB NOT NULL UNIQUE, label TEXT, created_at REAL NOT NULL,
                revoked_at REAL, UNIQUE (key_id, user_id)
            );
            CREATE TABLE sessions (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                digest BLOB NOT NULL UNIQUE, csrf_digest BLOB NOT NULL,
                selected_key_id TEXT, created_at REAL NOT NULL,
                expires_at REAL NOT NULL, revoked_at REAL,
                FOREIGN KEY (selected_key_id, user_id)
                    REFERENCES access_keys(key_id, user_id)
            );
            CREATE TABLE login_failures (
                username_key TEXT PRIMARY KEY, failed_attempts INTEGER NOT NULL,
                cooldown_until REAL, updated_at REAL NOT NULL
            );
            """
        )
        if partial_v2_columns:
            for statement in (
                "ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE users ADD COLUMN password_version INTEGER NOT NULL DEFAULT 1",
                "ALTER TABLE users ADD COLUMN password_changed_at REAL",
                "ALTER TABLE users ADD COLUMN temporary_password_expires_at REAL",
                "ALTER TABLE sessions ADD COLUMN last_seen_at REAL",
                "ALTER TABLE sessions ADD COLUMN idle_expires_at REAL",
                "ALTER TABLE sessions ADD COLUMN password_version INTEGER NOT NULL DEFAULT 1",
            ):
                connection.execute(statement)
        connection.execute("PRAGMA user_version = 1")
        connection.execute(
            "INSERT INTO users "
            "(id, username, username_key, password_salt, password_digest, "
            "scrypt_n, scrypt_r, scrypt_p, scrypt_dklen, scrypt_maxmem, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                1,
                "legacy",
                "legacy",
                stored.salt,
                stored.digest,
                stored.n,
                stored.r,
                stored.p,
                stored.dklen,
                stored.maxmem,
                123.0,
            ),
        )
        connection.execute(
            "INSERT INTO sessions "
            "(id, user_id, digest, csrf_digest, selected_key_id, "
            "created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                1,
                1,
                session_digest(issued_session.token, secrets.session),
                csrf_digest(issued_session.csrf_token, secrets.csrf),
                None,
                100.0,
                1_000.0,
                None,
            ),
        )
        connection.commit()
    return issued_session


class Stage2StoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.database = Path(self.temp.name) / "gateway.sqlite3"
        self.secrets = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
        self.now = [10_000.0]
        self.store = self._open_store()

    def _open_store(self) -> GatewayStore:
        return GatewayStore(
            self.database,
            self.secrets,
            login_cooldown_seconds=10,
            max_login_cooldown_seconds=40,
            session_idle_seconds=100,
            admin_session_idle_seconds=20,
            clock=lambda: self.now[0],
        )

    def tearDown(self) -> None:
        self.store.close()
        self.temp.cleanup()

    def test_user_metadata_create_list_and_read(self) -> None:
        admin = self.store.create_user("Admin", "admin-pass", is_admin=True)
        alice = self.store.create_user(
            "Alice",
            "initial-pass",
            must_change_password=True,
            temporary_password_expires_at=10_300.0,
        )
        self.assertTrue(admin.is_admin)
        self.assertTrue(alice.must_change_password)
        self.assertEqual(1, alice.password_version)
        self.assertEqual(10_000.0, alice.password_changed_at)
        self.assertEqual(alice, self.store.get_user(alice.id))
        self.assertEqual(alice, self.store.get_user_by_username("ALICE"))
        self.assertEqual([admin, alice], self.store.list_users())

    def test_v2_to_v4_schema_migration_preserves_live_sessions(self) -> None:
        user = self.store.create_user("schema-user", "password")
        session = self.store.create_session(user.id)
        self.store.close()
        with closing(sqlite3.connect(self.database)) as connection:
            connection.execute("PRAGMA user_version = 2")
            connection.commit()
        self.store = self._open_store()
        self.assertIsNotNone(self.store.verify_session(session.token))
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(4, connection.execute("PRAGMA user_version").fetchone()[0])
            self.assertIsNotNone(connection.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='provisioning_codes'"
            ).fetchone())

    def test_change_and_random_reset_revoke_all_sessions(self) -> None:
        alice = self.store.create_user("alice", "old-password")
        session_a = self.store.create_session(alice.id)
        session_b = self.store.create_session(alice.id)
        changed = self.store.change_password(
            alice.id, "old-password", "new-password"
        )
        self.assertEqual(2, changed.password_version)
        self.assertFalse(changed.must_change_password)
        self.assertIsNone(self.store.verify_session(session_a.token))
        self.assertIsNone(self.store.verify_session(session_b.token))
        self.assertIsNone(self.store.verify_login("alice", "old-password"))
        self.assertEqual(changed, self.store.verify_login("alice", "new-password"))

        session_c = self.store.create_session(alice.id)
        reset = self.store.reset_password(
            alice.id, temporary_password_ttl_seconds=30
        )
        self.assertNotIn(reset.temporary_password, repr(reset))
        self.assertEqual(3, reset.user.password_version)
        self.assertTrue(reset.user.must_change_password)
        self.assertEqual(10_030.0, reset.user.temporary_password_expires_at)
        self.assertIsNone(self.store.verify_session(session_c.token))
        self.assertEqual(
            reset.user,
            self.store.verify_login("alice", reset.temporary_password),
        )

    def test_expired_temporary_password_is_generic_failure(self) -> None:
        alice = self.store.create_user("alice", "permanent")
        reset = self.store.reset_password(
            alice.id, temporary_password_ttl_seconds=10
        )
        self.now[0] += 11
        expired = self.store.authenticate_user("alice", reset.temporary_password)
        missing = self.store.authenticate_user("missing", reset.temporary_password)
        self.assertFalse(expired.success)
        self.assertIsNone(expired.user)
        self.assertFalse(missing.success)
        self.assertIsNone(missing.user)
        with self.assertRaisesRegex(AuthenticationError, "credentials are invalid"):
            self.store.change_password(
                alice.id, reset.temporary_password, "replacement"
            )

    def test_user_admin_idle_and_absolute_expiry(self) -> None:
        user = self.store.create_user("user", "password")
        admin = self.store.create_user("admin", "password", is_admin=True)
        user_session = self.store.create_session(user.id, ttl_seconds=150)
        admin_session = self.store.create_session(admin.id, ttl_seconds=150)
        self.now[0] += 19
        self.assertIsNotNone(self.store.verify_session(admin_session.token))
        self.now[0] += 21
        self.assertIsNone(self.store.verify_session(admin_session.token))
        self.assertIsNotNone(self.store.verify_session(user_session.token))
        self.now[0] = 10_139.0
        active = self.store.verify_session(user_session.token)
        self.assertIsNotNone(active)
        self.assertEqual(10_150.0, active.idle_expires_at)
        self.now[0] = 10_150.0
        self.assertIsNone(self.store.verify_session(user_session.token))

    def test_read_only_session_verification_does_not_extend_idle_expiry(self) -> None:
        user = self.store.create_user("idle-user", "password")
        created = self.store.create_session(user.id, ttl_seconds=150)

        self.now[0] = 10_090.0
        observed = self.store.verify_session_read_only(created.token)
        self.assertIsNotNone(observed)
        self.assertEqual(10_000.0, observed.last_seen_at)
        self.assertEqual(10_100.0, observed.idle_expires_at)

        self.now[0] = 10_101.0
        self.assertIsNone(self.store.verify_session_read_only(created.token))

    def test_five_failure_exponential_cooldown_is_capped(self) -> None:
        self.store.create_user("alice", "correct")
        for expected in range(1, 6):
            result = self.store.authenticate_user("alice", "wrong")
            self.assertEqual(expected, result.failed_attempts)
        self.assertEqual(10_010.0, result.cooldown_until)
        self.assertFalse(self.store.authenticate_user("alice", "correct").success)
        self.now[0] = 10_011.0
        sixth = self.store.authenticate_user("alice", "wrong")
        self.assertEqual(10_031.0, sixth.cooldown_until)
        self.now[0] = 10_032.0
        seventh = self.store.authenticate_user("alice", "wrong")
        self.assertEqual(10_072.0, seventh.cooldown_until)
        self.now[0] = 10_073.0
        eighth = self.store.authenticate_user("alice", "wrong")
        self.assertEqual(10_113.0, eighth.cooldown_until)

    def test_key_read_list_and_revoke_are_owner_scoped(self) -> None:
        alice = self.store.create_user("alice", "password")
        bob = self.store.create_user("bob", "password")
        alice_key = self.store.create_access_key(alice.id, "alice-device")
        bob_key = self.store.create_access_key(bob.id, "bob-device")
        self.assertEqual(
            alice_key.access_key,
            self.store.get_access_key(alice_key.key_id, user_id=alice.id),
        )
        self.assertIsNone(
            self.store.get_access_key(alice_key.key_id, user_id=bob.id)
        )
        self.assertEqual([alice_key.access_key], self.store.list_access_keys(alice.id))
        self.assertEqual([bob_key.access_key], self.store.list_access_keys(bob.id))
        self.assertFalse(
            self.store.revoke_access_key(alice_key.key_id, user_id=bob.id)
        )
        self.assertIsNotNone(self.store.verify_access_key(alice_key.token))
        self.assertTrue(
            self.store.revoke_access_key(alice_key.key_id, user_id=alice.id)
        )
        with self.assertRaises(TypeError):
            self.store.revoke_access_key(alice_key.key_id)  # type: ignore[call-arg]

    def test_forced_change_session_cannot_select_device(self) -> None:
        alice = self.store.create_user(
            "alice", "temporary", must_change_password=True
        )
        key = self.store.create_access_key(alice.id)
        session = self.store.create_session(alice.id)
        with self.assertRaisesRegex(AuthenticationError, "password change is required"):
            self.store.select_device(session.token, key.key_id)

    def test_session_creation_rejects_stale_authenticated_password_version(self) -> None:
        alice = self.store.create_user("alice", "old-password")
        authenticated = self.store.authenticate_user("alice", "old-password")
        self.assertTrue(authenticated.success)
        self.assertIsNotNone(authenticated.user)

        changed = self.store.change_password(
            alice.id, "old-password", "new-password"
        )
        with self.assertRaisesRegex(AuthenticationError, "password changed"):
            self.store.create_session(
                alice.id,
                expected_password_version=authenticated.user.password_version,
            )
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(
                0, connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
            )

        current = self.store.create_session(
            alice.id, expected_password_version=changed.password_version
        )
        self.assertIsNotNone(self.store.verify_session(current.token))

    def test_batch_users_are_temporary_and_secrets_are_returned_after_commit(self) -> None:
        created = self.store.create_users_batch(["Alice", "Bob"], 60)
        self.assertEqual(["Alice", "Bob"], [item.user.username for item in created])
        self.assertTrue(all(item.user.must_change_password for item in created))
        self.assertTrue(all(not item.user.is_admin for item in created))
        self.assertTrue(
            all(item.user.temporary_password_expires_at == 10_060.0 for item in created)
        )
        for item in created:
            self.assertEqual(
                item.user,
                self.store.verify_login(item.user.username, item.temporary_password),
            )
            self.assertNotIn(item.temporary_password, repr(item))

    def test_batch_duplicate_or_second_insert_failure_rolls_back_every_user(self) -> None:
        with self.assertRaisesRegex(ValueError, "unique"):
            self.store.create_users_batch(["Alice", "alice"], 60)
        self.assertEqual([], self.store.list_users())

        with closing(sqlite3.connect(self.database)) as connection:
            connection.execute(
                """
                CREATE TRIGGER fail_second_batch_user
                BEFORE INSERT ON users
                WHEN NEW.username_key = 'bob'
                BEGIN
                    SELECT RAISE(ABORT, 'injected second insert failure');
                END
                """
            )
            connection.commit()
        with self.assertRaisesRegex(ValueError, "already exist"):
            self.store.create_users_batch(["alice", "bob", "charlie"], 60)
        self.assertEqual([], self.store.list_users())

    def test_concurrent_batch_unique_conflict_leaves_only_complete_winner(self) -> None:
        second_store = self._open_store()
        fixture_hash = hash_password("fixture-password")
        barrier = threading.Barrier(2)
        outcomes: list[tuple[str, object]] = []

        def create_batch(
            store: GatewayStore, marker: str, usernames: list[str]
        ) -> None:
            barrier.wait()
            try:
                result = store.create_users_batch(usernames, 60)
            except Exception as exc:  # Captured for deterministic cross-thread checks.
                outcomes.append((marker, exc))
            else:
                outcomes.append((marker, result))

        try:
            with patch(
                "cc_haha_gateway.store.hash_password", return_value=fixture_hash
            ):
                threads = (
                    threading.Thread(
                        target=create_batch,
                        args=(self.store, "left", ["left-only", "shared"]),
                    ),
                    threading.Thread(
                        target=create_batch,
                        args=(second_store, "right", ["right-only", "shared"]),
                    ),
                )
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(10)
                self.assertTrue(all(not thread.is_alive() for thread in threads))
        finally:
            second_store.close()

        successes = [marker for marker, value in outcomes if isinstance(value, list)]
        failures = [value for _, value in outcomes if isinstance(value, Exception)]
        self.assertEqual(1, len(successes), outcomes)
        self.assertEqual(1, len(failures), outcomes)
        self.assertIsInstance(failures[0], ValueError)
        usernames = {user.username for user in self.store.list_users()}
        expected = {"shared", f"{successes[0]}-only"}
        self.assertEqual(expected, usernames)

    def test_provisioning_code_can_be_consumed_once_and_reissue_revokes_old_key(self) -> None:
        user = self.store.create_user("provision-user", "password")
        first = self.store.create_access_key(user.id, "first")
        first_code = b"signed-first-code"
        self.store.register_provisioning_code("first", user.id, first.access_key.key_id,
            hashlib.sha256(first_code).digest(), expires_at=self.now[0] + 1_800)

        second = self.store.create_access_key(user.id, "second")
        second_code = b"signed-second-code"
        self.store.register_provisioning_code("second", user.id, second.access_key.key_id,
            hashlib.sha256(second_code).digest(), expires_at=self.now[0] + 1_800)

        self.assertIsNone(self.store.verify_access_key(first.token))
        self.assertFalse(self.store.consume_provisioning_code("first", hashlib.sha256(first_code).digest()))
        self.assertTrue(self.store.consume_provisioning_code("second", hashlib.sha256(second_code).digest()))
        self.assertFalse(self.store.consume_provisioning_code("second", hashlib.sha256(second_code).digest()))
        self.assertIsNotNone(self.store.verify_access_key(second.token))

    def test_audit_is_minimal_and_ip_is_coarsened(self) -> None:
        admin = self.store.create_user("admin", "password", is_admin=True)
        event = self.store.record_audit_event(
            actor_user_id=admin.id,
            action="user.reset_password",
            target_type="user",
            target_id="42",
            result="success",
            source_ip="192.0.2.129",
        )
        self.assertEqual("192.0.2.0/24", event.source_network)
        self.assertEqual([event], self.store.list_audit_events(actor_user_id=admin.id))
        allowed_events = (
            ("session.login", "session", "1", "success"),
            ("session.logout", "session", "1", "failure"),
            ("user.create", "user", "1", "denied"),
            ("user.change_password", "user", "1", "success"),
            ("user.reset_password", "user", "1", "failure"),
            ("key.create", "key", "cgk_ABCDEFGHIJKLMNOP", "success"),
            ("key.revoke", "key", "cgk_ABCDEFGHIJKLMNOP", "denied"),
            ("binding.issue", "key", "cgk_ABCDEFGHIJKLMNOP", "success"),
            ("binding.redeem", "key", "cgk_ABCDEFGHIJKLMNOP", "success"),
            ("binding.revoke", "key", "cgk_ABCDEFGHIJKLMNOP", "success"),
        )
        for action, target_type, target_id, result in allowed_events:
            with self.subTest(action=action):
                self.store.record_audit_event(
                    actor_user_id=admin.id,
                    action=action,
                    target_type=target_type,
                    target_id=target_id,
                    result=result,
                )
        rejected = (
            {"action": "custom.action"},
            {"target_type": "request"},
            {"result": "maybe"},
            {"target_type": "user", "target_id": "plaintext-password"},
            {"target_type": "session", "target_id": "session-secret-token"},
            {
                "target_type": "key",
                "target_id": "cgk_ABCDEFGHIJKLMNOP.full-secret-material",
            },
        )
        base = {
            "actor_user_id": admin.id,
            "action": "session.login",
            "target_type": "user",
            "target_id": "1",
            "result": "success",
        }
        for replacement in rejected:
            with self.subTest(rejected=replacement):
                with self.assertRaises((TypeError, ValueError)):
                    self.store.record_audit_event(**(base | replacement))
        with closing(sqlite3.connect(self.database)) as connection:
            columns = {
                row[1] for row in connection.execute("PRAGMA table_info(audit_events)")
            }
        self.assertTrue(
            columns.isdisjoint(
                {"password", "key", "session", "csrf", "request_body", "content"}
            )
        )

    def test_database_bytes_exclude_all_plaintext_credentials(self) -> None:
        password = "db-scan-password-unique"
        alice = self.store.create_user("private-user", password)
        key = self.store.create_access_key(alice.id)
        session = self.store.create_session(alice.id)
        reset = self.store.reset_password(alice.id, temporary_password_ttl_seconds=60)
        self.store.close()
        raw = self.database.read_bytes()
        for plaintext in (
            password,
            key.token,
            session.token,
            session.csrf_token,
            reset.temporary_password,
        ):
            self.assertNotIn(plaintext.encode(), raw)
        self.store = self._open_store()


class Stage1MigrationTests(unittest.TestCase):
    def test_migration_failure_rolls_back_every_change_and_releases_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            database = Path(temporary_directory) / "fault.sqlite3"
            secrets = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
            issued_session = _create_stage1_database(database, secrets)
            original = GatewayStore._add_column_if_missing
            calls = [0]

            def fail_after_first_alter(
                store: GatewayStore, table: str, column: str, definition: str
            ) -> None:
                original(store, table, column, definition)
                calls[0] += 1
                if calls[0] == 1:
                    raise RuntimeError("injected migration failure")

            with patch.object(
                GatewayStore, "_add_column_if_missing", new=fail_after_first_alter
            ):
                with self.assertRaisesRegex(RuntimeError, "injected migration"):
                    GatewayStore(database, secrets, clock=lambda: 500.0)

            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    1, connection.execute("PRAGMA user_version").fetchone()[0]
                )
                user_columns = {
                    row[1] for row in connection.execute("PRAGMA table_info(users)")
                }
                self.assertNotIn("is_admin", user_columns)
                self.assertIsNone(
                    connection.execute(
                        "SELECT revoked_at FROM sessions WHERE id = 1"
                    ).fetchone()[0]
                )

            # On Windows this immediately fails with WinError 32 if the failed
            # constructor leaked its sqlite handle.
            renamed = database.with_name("fault-renamed.sqlite3")
            database.rename(renamed)
            renamed.rename(database)

            with GatewayStore(database, secrets, clock=lambda: 500.0) as store:
                self.assertIsNone(store.verify_session(issued_session.token))
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    4, connection.execute("PRAGMA user_version").fetchone()[0]
                )

    def test_v1_with_partially_present_v2_columns_still_revokes_sessions(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            database = Path(temporary_directory) / "partial.sqlite3"
            secrets = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
            issued_session = _create_stage1_database(
                database, secrets, partial_v2_columns=True
            )

            with GatewayStore(database, secrets, clock=lambda: 500.0) as store:
                self.assertIsNone(store.verify_session(issued_session.token))
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    4, connection.execute("PRAGMA user_version").fetchone()[0]
                )
                self.assertEqual(
                    500.0,
                    connection.execute(
                        "SELECT revoked_at FROM sessions WHERE id = 1"
                    ).fetchone()[0],
                )

    def test_legacy_user_migrates_non_admin_without_forced_change(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            database = Path(temporary_directory) / "legacy.sqlite3"
            stored = hash_password("legacy-password")
            issued_session = issue_session()
            secrets = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
            with closing(sqlite3.connect(database)) as connection:
                connection.executescript(
                    """
                    CREATE TABLE users (
                        id INTEGER PRIMARY KEY, username TEXT NOT NULL,
                        username_key TEXT NOT NULL UNIQUE,
                        password_salt BLOB NOT NULL, password_digest BLOB NOT NULL,
                        scrypt_n INTEGER NOT NULL, scrypt_r INTEGER NOT NULL,
                        scrypt_p INTEGER NOT NULL, scrypt_dklen INTEGER NOT NULL,
                        scrypt_maxmem INTEGER NOT NULL, created_at REAL NOT NULL
                    );
                    CREATE TABLE access_keys (
                        key_id TEXT PRIMARY KEY,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        digest BLOB NOT NULL UNIQUE, label TEXT, created_at REAL NOT NULL,
                        revoked_at REAL, UNIQUE (key_id, user_id)
                    );
                    CREATE TABLE sessions (
                        id INTEGER PRIMARY KEY,
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        digest BLOB NOT NULL UNIQUE, csrf_digest BLOB NOT NULL,
                        selected_key_id TEXT, created_at REAL NOT NULL,
                        expires_at REAL NOT NULL, revoked_at REAL,
                        FOREIGN KEY (selected_key_id, user_id)
                            REFERENCES access_keys(key_id, user_id)
                    );
                    CREATE TABLE login_failures (
                        username_key TEXT PRIMARY KEY, failed_attempts INTEGER NOT NULL,
                        cooldown_until REAL, updated_at REAL NOT NULL
                    );
                    """
                )
                connection.execute("PRAGMA user_version = 1")
                connection.execute(
                    """
                    INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        1, "legacy", "legacy", stored.salt, stored.digest,
                        stored.n, stored.r, stored.p, stored.dklen, stored.maxmem,
                        123.0,
                    ),
                )
                connection.execute(
                    """
                    INSERT INTO sessions (
                        id, user_id, digest, csrf_digest, selected_key_id,
                        created_at, expires_at, revoked_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        1,
                        1,
                        session_digest(issued_session.token, secrets.session),
                        csrf_digest(issued_session.csrf_token, secrets.csrf),
                        None,
                        100.0,
                        1_000.0,
                        None,
                    ),
                )
                connection.commit()
            with GatewayStore(database, secrets, clock=lambda: 500.0) as store:
                user = store.get_user_by_username("legacy")
                self.assertIsNotNone(user)
                self.assertFalse(user.is_admin)
                self.assertFalse(user.must_change_password)
                self.assertEqual(1, user.password_version)
                self.assertEqual(123.0, user.password_changed_at)
                self.assertTrue(
                    store.authenticate_user("legacy", "legacy-password").success
                )
                self.assertIsNone(store.verify_session(issued_session.token))
            with closing(sqlite3.connect(database)) as connection:
                user_columns = {
                    row[1] for row in connection.execute("PRAGMA table_info(users)")
                }
                session_columns = {
                    row[1] for row in connection.execute("PRAGMA table_info(sessions)")
                }
                user_version = connection.execute("PRAGMA user_version").fetchone()[0]
                revoked_at = connection.execute(
                    "SELECT revoked_at FROM sessions WHERE id = 1"
                ).fetchone()[0]
            self.assertEqual(4, user_version)
            self.assertEqual(500.0, revoked_at)
            self.assertTrue(
                {"is_admin", "must_change_password", "password_version",
                 "password_changed_at", "temporary_password_expires_at"}
                <= user_columns
            )
            self.assertTrue(
                {"last_seen_at", "idle_expires_at", "password_version"}
                <= session_columns
            )

            # Opening an already migrated database is idempotent and does not
            # rewrite the original revocation timestamp.
            with GatewayStore(database, secrets, clock=lambda: 700.0):
                pass
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    4, connection.execute("PRAGMA user_version").fetchone()[0]
                )
                self.assertEqual(
                    500.0,
                    connection.execute(
                        "SELECT revoked_at FROM sessions WHERE id = 1"
                    ).fetchone()[0],
                )


if __name__ == "__main__":
    unittest.main()
