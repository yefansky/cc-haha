from __future__ import annotations

from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from cc_haha_gateway.security import (  # noqa: E402
    HMAC_VERSION,
    SCRYPT_DKLEN,
    SCRYPT_MAXMEM,
    SCRYPT_N,
    SCRYPT_P,
    SCRYPT_R,
    SecretSet,
    access_key_digest,
    csrf_digest,
    hash_password,
    issue_access_key,
    issue_session,
    parse_access_key,
    session_digest,
    verify_digest,
    verify_password,
)
from cc_haha_gateway.store import (  # noqa: E402
    GatewayStore,
    OwnershipError,
)


class SecurityTests(unittest.TestCase):
    def test_password_hash_uses_required_scrypt_parameters(self) -> None:
        stored = hash_password("correct horse battery staple", salt=b"s" * 16)
        self.assertEqual(SCRYPT_N, 1 << 15)
        self.assertEqual(SCRYPT_R, 8)
        self.assertEqual(SCRYPT_P, 3)
        self.assertEqual(SCRYPT_MAXMEM, 64 * 1024 * 1024)
        self.assertEqual(SCRYPT_DKLEN, 32)
        self.assertEqual(len(stored.salt), 16)
        self.assertEqual(len(stored.digest), 32)
        self.assertTrue(verify_password("correct horse battery staple", stored))
        self.assertFalse(verify_password("wrong", stored))

    def test_password_limits_are_enforced_without_truncation(self) -> None:
        with self.assertRaises(ValueError):
            hash_password("x" * 129)
        with self.assertRaises(ValueError):
            hash_password("界" * 86)

    def test_access_key_format_and_hmac_digest(self) -> None:
        issued = issue_access_key()
        key_id, raw_secret = parse_access_key(issued.token)
        self.assertEqual(key_id, issued.key_id)
        self.assertGreaterEqual(len(raw_secret), 40)
        digest = access_key_digest(issued.token, b"k" * 32)
        self.assertEqual(digest[0], HMAC_VERSION)
        self.assertEqual(len(digest), 33)
        self.assertTrue(verify_digest(digest, digest))
        self.assertNotIn(issued.token.encode(), digest)

    def test_session_and_csrf_use_independent_secrets_and_domains(self) -> None:
        configured = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
        issued = issue_session()
        session_hmac = session_digest(issued.token, configured.session)
        csrf_hmac = csrf_digest(issued.csrf_token, configured.csrf)
        self.assertNotEqual(session_hmac, csrf_hmac)
        self.assertNotIn(issued.token.encode(), session_hmac)
        self.assertNotIn(issued.csrf_token.encode(), csrf_hmac)

    def test_secret_set_rejects_reuse(self) -> None:
        with self.assertRaises(ValueError):
            SecretSet(b"x" * 32, b"x" * 32, b"z" * 32)


class StoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.database = Path(self.temporary_directory.name) / "gateway.sqlite3"
        self.secret_set = SecretSet(b"k" * 32, b"s" * 32, b"c" * 32)
        self.now = [1_000.0]
        self.store = GatewayStore(
            self.database,
            self.secret_set,
            login_cooldown_seconds=60,
            clock=lambda: self.now[0],
        )

    def tearDown(self) -> None:
        self.store.close()
        self.temporary_directory.cleanup()

    def test_user_login_and_persistent_five_failure_cooldown(self) -> None:
        user = self.store.create_user("Alice", "good-password")
        self.assertEqual(self.store.verify_login("alice", "good-password"), user)
        for attempt in range(1, 6):
            result = self.store.authenticate_user("Alice", "x" * 129)
            self.assertFalse(result)
            self.assertEqual(result.failed_attempts, attempt)
        self.assertEqual(result.cooldown_until, 1_060.0)
        self.store.close()
        self.store = GatewayStore(
            self.database,
            self.secret_set,
            login_cooldown_seconds=60,
            clock=lambda: self.now[0],
        )
        self.assertIsNone(self.store.verify_login("Alice", "good-password"))
        self.now[0] = 1_061.0
        self.assertEqual(self.store.verify_login("Alice", "good-password"), user)

    def test_access_key_is_hmac_only_and_can_be_revoked(self) -> None:
        user = self.store.create_user("owner", "password")
        created = self.store.create_access_key(user.id, "laptop")
        self.assertEqual(self.store.verify_access_key(created.token), created.access_key)
        with closing(sqlite3.connect(self.database)) as connection:
            row = connection.execute(
                "SELECT digest FROM access_keys WHERE key_id = ?", (created.key_id,)
            ).fetchone()
        self.assertIsNotNone(row)
        self.assertNotIn(created.token.encode(), row[0])
        self.assertTrue(self.store.revoke_access_key(created.key_id, user_id=user.id))
        self.assertIsNone(self.store.verify_access_key(created.token))

    def test_session_csrf_revocation_and_device_ownership(self) -> None:
        alice = self.store.create_user("alice", "password")
        bob = self.store.create_user("bob", "password")
        alice_key = self.store.create_access_key(alice.id)
        bob_key = self.store.create_access_key(bob.id)
        created = self.store.create_session(alice.id, ttl_seconds=120)
        self.assertEqual(self.store.verify_session(created.token), created.session)
        self.assertTrue(self.store.verify_csrf(created.token, created.csrf_token))
        self.assertFalse(self.store.verify_csrf(created.token, "wrong"))
        with self.assertRaises(OwnershipError):
            self.store.select_device(created.token, bob_key.key_id)
        selected = self.store.select_device(created.token, alice_key.key_id)
        self.assertEqual(selected.selected_key_id, alice_key.key_id)
        self.assertTrue(self.store.revoke_session(created.token))
        self.assertIsNone(self.store.verify_session(created.token))
        self.assertFalse(self.store.verify_csrf(created.token, created.csrf_token))

    def test_database_never_contains_plaintext_session_or_csrf(self) -> None:
        user = self.store.create_user("private", "password")
        created = self.store.create_session(user.id)
        with closing(sqlite3.connect(self.database)) as connection:
            digest, csrf_hmac = connection.execute(
                "SELECT digest, csrf_digest FROM sessions WHERE id = ?",
                (created.session.id,),
            ).fetchone()
        self.assertNotIn(created.token.encode(), digest)
        self.assertNotIn(created.csrf_token.encode(), csrf_hmac)


if __name__ == "__main__":
    unittest.main()
