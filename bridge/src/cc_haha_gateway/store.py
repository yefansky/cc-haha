"""Synchronous SQLite persistence for gateway identities and credentials."""

from __future__ import annotations

from dataclasses import dataclass, field
import ipaddress
import hashlib
import hmac
import os
import re
import secrets as secrets_module
import sqlite3
import threading
import time
from typing import Callable, Mapping

from .security import (
    PASSWORD_MAX_CHARS,
    PASSWORD_MAX_UTF8_BYTES,
    PasswordHash,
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


LOGIN_FAILURE_LIMIT = 5
DEFAULT_LOGIN_COOLDOWN_SECONDS = 300
DEFAULT_MAX_LOGIN_COOLDOWN_SECONDS = 60 * 60
DEFAULT_SESSION_TTL_SECONDS = 24 * 60 * 60
DEFAULT_SESSION_IDLE_SECONDS = 30 * 60
DEFAULT_ADMIN_SESSION_IDLE_SECONDS = 15 * 60
DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS = 24 * 60 * 60
SCHEMA_VERSION = 4

AUDIT_ACTIONS = frozenset(
    {
        "session.login",
        "session.logout",
        "user.create",
        "invitation.create",
        "invitation.revoke",
        "user.change_password",
        "user.reset_password",
        "key.create",
        "key.revoke",
        "binding.issue",
        "binding.redeem",
        "binding.revoke",
    }
)
AUDIT_TARGET_TYPES = frozenset({"user", "key", "session", "invitation"})
AUDIT_RESULTS = frozenset({"success", "failure", "denied"})
_AUDIT_KEY_ID_RE = re.compile(r"^cgk_[A-Za-z0-9_-]{16,64}$")
_AUDIT_INVITATION_ID_RE = re.compile(r"^inv_[A-Za-z0-9_-]{8,32}$")


class StoreError(Exception):
    pass


class AuthenticationError(StoreError):
    pass


class OwnershipError(StoreError):
    pass


@dataclass(frozen=True, slots=True)
class User:
    id: int
    username: str
    created_at: float
    is_admin: bool = False
    must_change_password: bool = False
    password_version: int = 1
    password_changed_at: float | None = None
    temporary_password_expires_at: float | None = None


@dataclass(frozen=True, slots=True)
class AccessKey:
    key_id: str
    user_id: int
    label: str | None
    created_at: float
    revoked_at: float | None


@dataclass(frozen=True, slots=True)
class RegistrationInvitation:
    invitation_id: str
    alias: str
    created_at: float
    expires_at: float
    used_at: float | None
    used_by: int | None
    revoked_at: float | None


@dataclass(frozen=True, slots=True)
class CreatedAccessKey:
    access_key: AccessKey
    token: str = field(repr=False)

    @property
    def key_id(self) -> str:
        return self.access_key.key_id


@dataclass(frozen=True, slots=True)
class Session:
    id: int
    user_id: int
    selected_key_id: str | None
    created_at: float
    expires_at: float
    revoked_at: float | None
    last_seen_at: float | None = None
    idle_expires_at: float | None = None
    password_version: int = 1


@dataclass(frozen=True, slots=True)
class CreatedSession:
    session: Session
    token: str = field(repr=False)
    csrf_token: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class LoginResult:
    success: bool
    user: User | None
    failed_attempts: int
    cooldown_until: float | None

    def __bool__(self) -> bool:
        return self.success


@dataclass(frozen=True, slots=True)
class PasswordReset:
    user: User
    temporary_password: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class AuditEvent:
    id: int
    created_at: float
    actor_user_id: int | None
    action: str
    target_type: str
    target_id: str | None
    result: str
    source_network: str | None


class GatewayStore:
    """A small thread-safe synchronous store intended for ``asyncio.to_thread``."""

    def __init__(
        self,
        database: str | os.PathLike[str],
        secrets: SecretSet,
        *,
        login_cooldown_seconds: int = DEFAULT_LOGIN_COOLDOWN_SECONDS,
        max_login_cooldown_seconds: int = DEFAULT_MAX_LOGIN_COOLDOWN_SECONDS,
        session_idle_seconds: int = DEFAULT_SESSION_IDLE_SECONDS,
        admin_session_idle_seconds: int = DEFAULT_ADMIN_SESSION_IDLE_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if login_cooldown_seconds <= 0:
            raise ValueError("login cooldown must be positive")
        if max_login_cooldown_seconds < login_cooldown_seconds:
            raise ValueError("maximum login cooldown must not be shorter than the base")
        if session_idle_seconds <= 0 or admin_session_idle_seconds <= 0:
            raise ValueError("session idle limits must be positive")
        if admin_session_idle_seconds > session_idle_seconds:
            raise ValueError("administrator idle limit must not exceed the user limit")
        self._secrets = secrets
        self._cooldown = login_cooldown_seconds
        self._max_cooldown = max_login_cooldown_seconds
        self._session_idle = session_idle_seconds
        self._admin_session_idle = admin_session_idle_seconds
        self._clock = clock
        self._lock = threading.RLock()
        self._closed = False
        self._connection = sqlite3.connect(
            os.fspath(database), check_same_thread=False, timeout=30
        )
        self._connection.row_factory = sqlite3.Row
        try:
            self._connection.execute("PRAGMA foreign_keys = ON")
            self._connection.execute("PRAGMA busy_timeout = 30000")
            self._initialize_schema()
        except BaseException:
            # A failed constructor gives the caller no object on which to call
            # close(). Release the handle here, particularly for Windows where
            # it would otherwise keep the database file locked.
            self._connection.close()
            self._closed = True
            raise

    def _initialize_schema(self) -> None:
        with self._lock:
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                self._initialize_schema_transaction()
                self._connection.commit()
            except BaseException:
                self._connection.rollback()
                raise

    def _initialize_schema_transaction(self) -> None:
        """Create or migrate the schema inside one explicit write transaction."""

        previous_version = int(
            self._connection.execute("PRAGMA user_version").fetchone()[0]
        )
        if previous_version > SCHEMA_VERSION:
            raise StoreError("database schema is newer than this gateway")

        # Snapshot this before any DDL. A failed migration from an older build
        # may already have added some v2 columns while leaving user_version at 1;
        # column shape must never cause its unverifiable Stage 1 sessions to be
        # treated as new sessions.
        had_sessions_table = bool(self._table_columns("sessions"))
        migrating_stage1_sessions = previous_version < 2 and had_sessions_table

        statements = (
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY,
                username TEXT NOT NULL,
                username_key TEXT NOT NULL UNIQUE,
                password_salt BLOB NOT NULL,
                password_digest BLOB NOT NULL,
                scrypt_n INTEGER NOT NULL,
                scrypt_r INTEGER NOT NULL,
                scrypt_p INTEGER NOT NULL,
                scrypt_dklen INTEGER NOT NULL,
                scrypt_maxmem INTEGER NOT NULL,
                created_at REAL NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                must_change_password INTEGER NOT NULL DEFAULT 0,
                password_version INTEGER NOT NULL DEFAULT 1,
                password_changed_at REAL,
                temporary_password_expires_at REAL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS access_keys (
                key_id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                digest BLOB NOT NULL UNIQUE,
                label TEXT,
                created_at REAL NOT NULL,
                revoked_at REAL,
                UNIQUE (key_id, user_id)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS provisioning_codes (
                code_id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                key_id TEXT NOT NULL REFERENCES access_keys(key_id) ON DELETE CASCADE,
                digest BLOB NOT NULL UNIQUE,
                created_at REAL NOT NULL,
                expires_at REAL NOT NULL,
                consumed_at REAL,
                revoked_at REAL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                digest BLOB NOT NULL UNIQUE,
                csrf_digest BLOB NOT NULL,
                selected_key_id TEXT,
                created_at REAL NOT NULL,
                expires_at REAL NOT NULL,
                revoked_at REAL,
                last_seen_at REAL,
                idle_expires_at REAL,
                password_version INTEGER NOT NULL DEFAULT 1,
                FOREIGN KEY (selected_key_id, user_id)
                    REFERENCES access_keys(key_id, user_id)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS login_failures (
                username_key TEXT PRIMARY KEY,
                failed_attempts INTEGER NOT NULL,
                cooldown_until REAL,
                updated_at REAL NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS audit_events (
                id INTEGER PRIMARY KEY,
                created_at REAL NOT NULL,
                actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                action TEXT NOT NULL,
                target_type TEXT NOT NULL,
                target_id TEXT,
                result TEXT NOT NULL,
                source_network TEXT
            )
            """,
            "CREATE INDEX IF NOT EXISTS access_keys_user_idx ON access_keys(user_id)",
            "CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id)",
            """
            CREATE INDEX IF NOT EXISTS audit_events_created_idx
                ON audit_events(created_at, id)
            """,
        )
        for statement in statements:
            self._connection.execute(statement)

        self._connection.execute("""CREATE TABLE IF NOT EXISTS registration_invitations (
            digest TEXT PRIMARY KEY, created_by INTEGER, expires_at REAL NOT NULL,
            used_at REAL, bootstrap INTEGER NOT NULL DEFAULT 0)""")
        self._add_column_if_missing("registration_invitations", "alias", "TEXT NOT NULL DEFAULT ''")
        self._add_column_if_missing("registration_invitations", "created_at", "REAL NOT NULL DEFAULT 0")
        self._add_column_if_missing("registration_invitations", "used_by", "INTEGER")
        self._add_column_if_missing("registration_invitations", "revoked_at", "REAL")
        self._add_column_if_missing("registration_invitations", "invitation_id", "TEXT")
        missing_invites = self._connection.execute(
            "SELECT digest FROM registration_invitations WHERE invitation_id IS NULL"
        ).fetchall()
        for row in missing_invites:
            self._connection.execute(
                "UPDATE registration_invitations SET invitation_id = ? WHERE digest = ?",
                ("inv_" + secrets_module.token_urlsafe(12), row["digest"]),
            )
        self._add_column_if_missing("sessions", "remembered", "INTEGER NOT NULL DEFAULT 0")
        # CREATE TABLE IF NOT EXISTS does not migrate a Stage 1 database.
        self._add_column_if_missing(
            "users", "is_admin", "INTEGER NOT NULL DEFAULT 0"
        )
        self._add_column_if_missing(
            "users", "must_change_password", "INTEGER NOT NULL DEFAULT 0"
        )
        self._add_column_if_missing(
            "users", "password_version", "INTEGER NOT NULL DEFAULT 1"
        )
        self._add_column_if_missing("users", "password_changed_at", "REAL")
        self._add_column_if_missing(
            "users", "temporary_password_expires_at", "REAL"
        )
        self._add_column_if_missing("sessions", "last_seen_at", "REAL")
        self._add_column_if_missing("sessions", "idle_expires_at", "REAL")
        self._add_column_if_missing(
            "sessions", "password_version", "INTEGER NOT NULL DEFAULT 1"
        )
        self._connection.execute(
            "UPDATE users SET password_changed_at = created_at "
            "WHERE password_changed_at IS NULL"
        )
        self._connection.execute(
            "UPDATE sessions SET last_seen_at = created_at WHERE last_seen_at IS NULL"
        )
        self._connection.execute(
            "UPDATE sessions SET idle_expires_at = expires_at "
            "WHERE idle_expires_at IS NULL"
        )
        self._connection.execute(
            """
            UPDATE sessions
            SET password_version = COALESCE(
                (SELECT users.password_version
                 FROM users WHERE users.id = sessions.user_id), 1
            )
            WHERE password_version IS NULL OR password_version < 1
            """
        )

        if migrating_stage1_sessions:
            self._connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL",
                (self._clock(),),
            )
        self._connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")

    def _table_columns(self, table: str) -> set[str]:
        return {
            str(row["name"])
            for row in self._connection.execute(f"PRAGMA table_info({table})")
        }

    def _add_column_if_missing(self, table: str, column: str, definition: str) -> None:
        if column not in self._table_columns(table):
            self._connection.execute(
                f"ALTER TABLE {table} ADD COLUMN {column} {definition}"
            )

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._connection.close()
                self._closed = True

    def __enter__(self) -> "GatewayStore":
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.close()

    def _ensure_open(self) -> None:
        if self._closed:
            raise RuntimeError("store is closed")

    @staticmethod
    def _username_parts(username: str) -> tuple[str, str]:
        if not isinstance(username, str):
            raise TypeError("username must be a string")
        display = username.strip()
        if not display or len(display) > 128 or len(display.encode("utf-8")) > 256:
            raise ValueError("invalid username")
        return display, display.casefold()

    @staticmethod
    def _user_from_row(row: Mapping[str, object]) -> User:
        return User(
            id=int(row["id"]),
            username=str(row["username"]),
            created_at=float(row["created_at"]),
            is_admin=bool(row["is_admin"]),
            must_change_password=bool(row["must_change_password"]),
            password_version=int(row["password_version"]),
            password_changed_at=(
                None
                if row["password_changed_at"] is None
                else float(row["password_changed_at"])
            ),
            temporary_password_expires_at=(
                None
                if row["temporary_password_expires_at"] is None
                else float(row["temporary_password_expires_at"])
            ),
        )

    @staticmethod
    def _key_from_row(row: Mapping[str, object]) -> AccessKey:
        return AccessKey(
            key_id=str(row["key_id"]),
            user_id=int(row["user_id"]),
            label=None if row["label"] is None else str(row["label"]),
            created_at=float(row["created_at"]),
            revoked_at=(
                None if row["revoked_at"] is None else float(row["revoked_at"])
            ),
        )

    @staticmethod
    def _session_from_row(row: Mapping[str, object]) -> Session:
        return Session(
            id=int(row["id"]),
            user_id=int(row["user_id"]),
            selected_key_id=(
                None
                if row["selected_key_id"] is None
                else str(row["selected_key_id"])
            ),
            created_at=float(row["created_at"]),
            expires_at=float(row["expires_at"]),
            revoked_at=(
                None if row["revoked_at"] is None else float(row["revoked_at"])
            ),
            last_seen_at=(
                None if row["last_seen_at"] is None else float(row["last_seen_at"])
            ),
            idle_expires_at=(
                None
                if row["idle_expires_at"] is None
                else float(row["idle_expires_at"])
            ),
            password_version=int(row["password_version"]),
        )

    @staticmethod
    def _password_hash_from_row(row: Mapping[str, object]) -> PasswordHash:
        return PasswordHash(
            salt=bytes(row["password_salt"]),  # type: ignore[arg-type]
            digest=bytes(row["password_digest"]),  # type: ignore[arg-type]
            n=int(row["scrypt_n"]),
            r=int(row["scrypt_r"]),
            p=int(row["scrypt_p"]),
            dklen=int(row["scrypt_dklen"]),
            maxmem=int(row["scrypt_maxmem"]),
        )

    @staticmethod
    def _audit_from_row(row: Mapping[str, object]) -> AuditEvent:
        return AuditEvent(
            id=int(row["id"]),
            created_at=float(row["created_at"]),
            actor_user_id=(
                None if row["actor_user_id"] is None else int(row["actor_user_id"])
            ),
            action=str(row["action"]),
            target_type=str(row["target_type"]),
            target_id=None if row["target_id"] is None else str(row["target_id"]),
            result=str(row["result"]),
            source_network=(
                None if row["source_network"] is None else str(row["source_network"])
            ),
        )

    def create_user(
        self,
        username: str,
        password: str,
        *,
        is_admin: bool = False,
        must_change_password: bool = False,
        temporary_password_expires_at: float | None = None,
    ) -> User:
        display, username_key = self._username_parts(username)
        password_hash = hash_password(password)
        now = self._clock()
        if temporary_password_expires_at is not None:
            if not must_change_password:
                raise ValueError("temporary expiry requires forced password change")
            if temporary_password_expires_at <= now:
                raise ValueError("temporary password expiry must be in the future")
        with self._lock, self._connection:
            self._ensure_open()
            try:
                cursor = self._connection.execute(
                    """
                    INSERT INTO users (
                        username, username_key, password_salt, password_digest,
                        scrypt_n, scrypt_r, scrypt_p, scrypt_dklen,
                        scrypt_maxmem, created_at, is_admin,
                        must_change_password, password_version,
                        password_changed_at, temporary_password_expires_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                    """,
                    (
                        display, username_key, password_hash.salt,
                        password_hash.digest, password_hash.n, password_hash.r,
                        password_hash.p, password_hash.dklen, password_hash.maxmem,
                        now, int(bool(is_admin)), int(bool(must_change_password)),
                        now, temporary_password_expires_at,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError("username already exists") from exc
            return User(
                cursor.lastrowid, display, now, bool(is_admin),
                bool(must_change_password), 1, now,
                temporary_password_expires_at,
            )

    def create_registration_invitation(
        self,
        actor_id: int | None = None,
        *,
        bootstrap: bool = False,
        alias: str = "",
        expires_in: int = 86400,
    ) -> str:
        if not isinstance(alias, str) or len(alias.strip()) > 120:
            raise ValueError("invalid invitation alias")
        if not bootstrap and expires_in not in (86400, 172800, 259200):
            raise ValueError("invalid invitation expiry")
        token = secrets_module.token_urlsafe(32)
        digest = hmac.new(self._secrets.key, token.encode(), hashlib.sha256).hexdigest()
        now = self._clock()
        with self._lock, self._connection:
            if bootstrap:
                if self._connection.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                    raise OwnershipError("setup already completed")
                self._connection.execute("DELETE FROM registration_invitations WHERE bootstrap = 1")
            else:
                actor = self.get_user(actor_id)
                if actor is None or not actor.is_admin or actor.must_change_password:
                    raise OwnershipError("administrator required")
            self._connection.execute(
                "INSERT INTO registration_invitations "
                "(digest, created_by, expires_at, used_at, bootstrap, alias, created_at, used_by, revoked_at, invitation_id) "
                "VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?)",
                (digest, actor_id, now + (900 if bootstrap else expires_in), int(bootstrap),
                 "初始化" if bootstrap else alias.strip(), now, "inv_" + secrets_module.token_urlsafe(12)))
        return token

    def registration_invitation_id(self, token: str) -> str | None:
        if not isinstance(token, str) or len(token) > 128:
            return None
        digest = hmac.new(self._secrets.key, token.encode(), hashlib.sha256).hexdigest()
        with self._lock:
            row = self._connection.execute(
                "SELECT invitation_id FROM registration_invitations WHERE digest = ?",
                (digest,),
            ).fetchone()
        return row["invitation_id"] if row is not None else None

    def list_registration_invitations(self, actor_id: int) -> list[RegistrationInvitation]:
        with self._lock:
            actor = self.get_user(actor_id)
            if actor is None or not actor.is_admin or actor.must_change_password:
                raise OwnershipError("administrator required")
            rows = self._connection.execute(
                "SELECT invitation_id, alias, created_at, expires_at, used_at, used_by, revoked_at "
                "FROM registration_invitations WHERE bootstrap = 0 "
                "ORDER BY created_at DESC, digest"
            ).fetchall()
            return [RegistrationInvitation(
                row["invitation_id"], row["alias"], row["created_at"], row["expires_at"], row["used_at"],
                row["used_by"], row["revoked_at"]
            ) for row in rows]

    def registration_invitation_state(self, token: str) -> str:
        if not isinstance(token, str) or len(token) > 128:
            return "invalid"
        digest = hmac.new(self._secrets.key, token.encode(), hashlib.sha256).hexdigest()
        with self._lock:
            row = self._connection.execute(
                "SELECT expires_at, used_at, revoked_at, bootstrap "
                "FROM registration_invitations WHERE digest = ?", (digest,)
            ).fetchone()
        if row is None or row["bootstrap"]:
            return "invalid"
        if row["revoked_at"] is not None:
            return "revoked"
        if row["used_at"] is not None:
            return "used"
        if row["expires_at"] <= self._clock():
            return "expired"
        return "available"

    def revoke_registration_invitation(self, invitation_id: str, actor_id: int) -> bool:
        if not isinstance(invitation_id, str) or not invitation_id.startswith("inv_") or len(invitation_id) > 64:
            return False
        now = self._clock()
        with self._lock, self._connection:
            actor = self.get_user(actor_id)
            if actor is None or not actor.is_admin or actor.must_change_password:
                raise OwnershipError("administrator required")
            cursor = self._connection.execute(
                "UPDATE registration_invitations SET revoked_at = ? "
                "WHERE invitation_id = ? AND bootstrap = 0 AND used_at IS NULL "
                "AND revoked_at IS NULL AND expires_at > ?",
                (now, invitation_id, now),
            )
            return cursor.rowcount == 1

    def register_invited_user(self, token: str, username: str, password: str, *, bootstrap: bool = False) -> User:
        if not isinstance(password, str) or len(password) < 12:
            raise ValueError("password must contain at least 12 characters")
        if not isinstance(token, str) or len(token) > 128:
            raise ValueError("invalid invitation")
        digest = hmac.new(self._secrets.key, token.encode(), hashlib.sha256).hexdigest()
        with self._lock:
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                row = self._connection.execute(
                    "SELECT * FROM registration_invitations WHERE digest = ?", (digest,)).fetchone()
                if row is None or row["used_at"] is not None or row["revoked_at"] is not None or row["expires_at"] <= self._clock() or bool(row["bootstrap"]) != bootstrap:
                    raise ValueError("invalid invitation")
                if bootstrap and self._connection.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                    raise ValueError("setup already completed")
                if not bootstrap:
                    actor = self.get_user(row["created_by"])
                    if actor is None or not actor.is_admin or actor.must_change_password:
                        raise ValueError("invalid invitation")
                self._connection.execute("UPDATE registration_invitations SET used_at = ?, used_by = -1 WHERE digest = ?", (self._clock(), digest))
                # create_user uses this same locked connection; its transaction commits
                # both the consumed invitation and the new user, or rolls both back.
                user = self.create_user(username, password, is_admin=bootstrap)
                self._connection.execute(
                    "UPDATE registration_invitations SET used_by = ? WHERE digest = ?",
                    (user.id, digest),
                )
                self._connection.commit()
                return user
            except BaseException:
                self._connection.rollback()
                raise

    def create_users_batch(
        self,
        usernames: list[str] | tuple[str, ...],
        temporary_password_ttl_seconds: int = DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS,
    ) -> list[PasswordReset]:
        """Atomically create ordinary users with one-time temporary passwords."""

        if temporary_password_ttl_seconds <= 0:
            raise ValueError("temporary password TTL must be positive")
        if isinstance(usernames, (str, bytes)):
            raise TypeError("usernames must be a sequence of strings")

        normalized = [self._username_parts(username) for username in usernames]
        if not normalized:
            raise ValueError("at least one username is required")
        username_keys = [username_key for _, username_key in normalized]
        if len(set(username_keys)) != len(username_keys):
            raise ValueError("usernames must be unique")

        # Secret generation and expensive scrypt work happen before the write
        # transaction. No caller-visible result is returned until every INSERT
        # and the final COMMIT have succeeded.
        prepared: list[tuple[str, str, str, PasswordHash]] = []
        for display, username_key in normalized:
            temporary_password = secrets_module.token_urlsafe(24)
            prepared.append(
                (
                    display,
                    username_key,
                    temporary_password,
                    hash_password(temporary_password),
                )
            )

        now = self._clock()
        temporary_expiry = now + temporary_password_ttl_seconds
        created: list[PasswordReset] = []
        with self._lock:
            self._ensure_open()
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                for display, username_key, temporary_password, password_hash in prepared:
                    cursor = self._connection.execute(
                        """
                        INSERT INTO users (
                            username, username_key, password_salt, password_digest,
                            scrypt_n, scrypt_r, scrypt_p, scrypt_dklen,
                            scrypt_maxmem, created_at, is_admin,
                            must_change_password, password_version,
                            password_changed_at, temporary_password_expires_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?)
                        """,
                        (
                            display,
                            username_key,
                            password_hash.salt,
                            password_hash.digest,
                            password_hash.n,
                            password_hash.r,
                            password_hash.p,
                            password_hash.dklen,
                            password_hash.maxmem,
                            now,
                            now,
                            temporary_expiry,
                        ),
                    )
                    user = User(
                        cursor.lastrowid,
                        display,
                        now,
                        False,
                        True,
                        1,
                        now,
                        temporary_expiry,
                    )
                    created.append(PasswordReset(user, temporary_password))
                self._connection.commit()
            except sqlite3.IntegrityError as exc:
                self._connection.rollback()
                raise ValueError("one or more usernames already exist") from exc
            except BaseException:
                self._connection.rollback()
                raise
        return created

    def get_user(self, user_id: int) -> User | None:
        with self._lock:
            self._ensure_open()
            row = self._connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            return None if row is None else self._user_from_row(row)

    def get_user_by_username(self, username: str) -> User | None:
        try:
            _, username_key = self._username_parts(username)
        except (TypeError, UnicodeError, ValueError):
            return None
        with self._lock:
            self._ensure_open()
            row = self._connection.execute(
                "SELECT * FROM users WHERE username_key = ?", (username_key,)
            ).fetchone()
            return None if row is None else self._user_from_row(row)

    def list_users(self) -> list[User]:
        with self._lock:
            self._ensure_open()
            rows = self._connection.execute(
                "SELECT * FROM users ORDER BY username_key, id"
            ).fetchall()
            return [self._user_from_row(row) for row in rows]

    def delete_user(self, user_id: int, *, actor_user_id: int) -> list[str]:
        """删除一个普通用户及其接入 Key 与会话；返回被删的 key_id 供上层关隧道。
        安全约束：不能删自己、不能删管理员账号。"""
        with self._lock:
            self._ensure_open()
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                row = self._connection.execute(
                    "SELECT * FROM users WHERE id = ?", (user_id,)
                ).fetchone()
                if row is None:
                    self._connection.rollback()
                    raise KeyError("user not found")
                if int(row["id"]) == actor_user_id:
                    self._connection.rollback()
                    raise ValueError("cannot delete your own account")
                if bool(row["is_admin"]):
                    self._connection.rollback()
                    raise ValueError("cannot delete an administrator account")
                key_rows = self._connection.execute(
                    "SELECT key_id FROM access_keys WHERE user_id = ?", (user_id,)
                ).fetchall()
                key_ids = [str(r["key_id"]) for r in key_rows]
                self._connection.execute(
                    "DELETE FROM access_keys WHERE user_id = ?", (user_id,)
                )
                self._connection.execute(
                    "DELETE FROM sessions WHERE user_id = ?", (user_id,)
                )
                self._connection.execute(
                    "DELETE FROM users WHERE id = ?", (user_id,)
                )
            except Exception:
                self._connection.rollback()
                raise
            else:
                self._connection.commit()
        return key_ids

    def _cooldown_seconds(self, failed_attempts: int) -> int:
        exponent = max(0, failed_attempts - LOGIN_FAILURE_LIMIT)
        if exponent >= 30:
            return self._max_cooldown
        return min(self._max_cooldown, self._cooldown * (1 << exponent))

    def authenticate_user(self, username: str, password: str) -> LoginResult:
        try:
            _, username_key = self._username_parts(username)
        except (TypeError, UnicodeError, ValueError):
            return LoginResult(False, None, 0, None)
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            failure = self._connection.execute(
                "SELECT failed_attempts, cooldown_until FROM login_failures "
                "WHERE username_key = ?", (username_key,)
            ).fetchone()
            if (
                failure is not None
                and failure["cooldown_until"] is not None
                and failure["cooldown_until"] > now
            ):
                return LoginResult(
                    False, None, failure["failed_attempts"], failure["cooldown_until"]
                )

            row = self._connection.execute(
                "SELECT * FROM users WHERE username_key = ?", (username_key,)
            ).fetchone()
            valid = False
            if row is not None:
                valid = verify_password(password, self._password_hash_from_row(row))
                temporary_expiry = row["temporary_password_expires_at"]
                if temporary_expiry is not None and temporary_expiry <= now:
                    valid = False
            if valid:
                self._connection.execute(
                    "DELETE FROM login_failures WHERE username_key = ?", (username_key,)
                )
                return LoginResult(True, self._user_from_row(row), 0, None)

            attempts = 1 if failure is None else failure["failed_attempts"] + 1
            cooldown_until = None
            if attempts >= LOGIN_FAILURE_LIMIT:
                cooldown_until = now + self._cooldown_seconds(attempts)
            self._connection.execute(
                """
                INSERT INTO login_failures (
                    username_key, failed_attempts, cooldown_until, updated_at
                ) VALUES (?, ?, ?, ?)
                ON CONFLICT(username_key) DO UPDATE SET
                    failed_attempts = excluded.failed_attempts,
                    cooldown_until = excluded.cooldown_until,
                    updated_at = excluded.updated_at
                """,
                (username_key, attempts, cooldown_until, now),
            )
            return LoginResult(False, None, attempts, cooldown_until)

    def verify_login(self, username: str, password: str) -> User | None:
        return self.authenticate_user(username, password).user

    def _write_password(
        self,
        user_id: int,
        password_hash: PasswordHash,
        *,
        must_change_password: bool,
        temporary_password_expires_at: float | None,
        now: float,
    ) -> User:
        cursor = self._connection.execute(
            """
            UPDATE users
            SET password_salt = ?, password_digest = ?, scrypt_n = ?,
                scrypt_r = ?, scrypt_p = ?, scrypt_dklen = ?,
                scrypt_maxmem = ?, must_change_password = ?,
                temporary_password_expires_at = ?, password_changed_at = ?,
                password_version = password_version + 1
            WHERE id = ?
            """,
            (
                password_hash.salt, password_hash.digest, password_hash.n,
                password_hash.r, password_hash.p, password_hash.dklen,
                password_hash.maxmem, int(must_change_password),
                temporary_password_expires_at, now, user_id,
            ),
        )
        if cursor.rowcount != 1:
            raise KeyError("user does not exist")
        self._connection.execute(
            "UPDATE sessions SET revoked_at = ? "
            "WHERE user_id = ? AND revoked_at IS NULL", (now, user_id)
        )
        self._connection.execute(
            "DELETE FROM login_failures WHERE username_key = "
            "(SELECT username_key FROM users WHERE id = ?)", (user_id,)
        )
        row = self._connection.execute(
            "SELECT * FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        return self._user_from_row(row)

    @staticmethod
    def validate_new_password(password: str) -> None:
        """Validate passwords chosen through account management, before hashing."""
        if not isinstance(password, str):
            raise TypeError("password must be a string")
        if (len(password) < 12 or len(password) > PASSWORD_MAX_CHARS
                or len(password.encode("utf-8")) > PASSWORD_MAX_UTF8_BYTES):
            raise ValueError("invalid new password length")
        if password.isspace():
            raise ValueError("password must not be blank")

    def change_password(
        self, user_id: int, current_password: str, new_password: str
    ) -> User:
        """Verify and replace a password while atomically revoking all sessions."""

        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            row = self._connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            if row is None:
                raise AuthenticationError("current credentials are invalid")
            temporary_expiry = row["temporary_password_expires_at"]
            expired = temporary_expiry is not None and temporary_expiry <= now
            if expired or not verify_password(
                current_password, self._password_hash_from_row(row)
            ):
                raise AuthenticationError("current credentials are invalid")
            self.validate_new_password(new_password)
            if new_password == current_password:
                raise ValueError("new password must differ from current password")
            replacement = hash_password(new_password)
            return self._write_password(
                user_id, replacement, must_change_password=False,
                temporary_password_expires_at=None, now=now
            )

    def reset_password(
        self,
        user_id: int,
        *,
        temporary_password_ttl_seconds: int = DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS,
    ) -> PasswordReset:
        """Issue a one-time visible random password and revoke all user sessions."""

        if temporary_password_ttl_seconds <= 0:
            raise ValueError("temporary password TTL must be positive")
        temporary_password = secrets_module.token_urlsafe(24)
        replacement = hash_password(temporary_password)
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            user = self._write_password(
                user_id, replacement, must_change_password=True,
                temporary_password_expires_at=(
                    now + temporary_password_ttl_seconds
                ),
                now=now,
            )
            return PasswordReset(user=user, temporary_password=temporary_password)

    def initialize_admin(
        self, username: str, *,
        temporary_password_ttl_seconds: int = DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS,
    ) -> PasswordReset:
        """Local recovery only: atomically create/promote/reset, preserving identity and keys."""
        display, username_key = self._username_parts(username)
        if not display.isprintable():
            raise ValueError("invalid username")
        if temporary_password_ttl_seconds <= 0:
            raise ValueError("temporary password TTL must be positive")
        temporary_password = secrets_module.token_urlsafe(24)
        replacement = hash_password(temporary_password)
        now = self._clock()
        expiry = now + temporary_password_ttl_seconds
        with self._lock:
            self._ensure_open()
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                row = self._connection.execute(
                    "SELECT id FROM users WHERE username_key = ?", (username_key,)
                ).fetchone()
                if row is None:
                    cursor = self._connection.execute(
                        """INSERT INTO users (
                            username, username_key, password_salt, password_digest,
                            scrypt_n, scrypt_r, scrypt_p, scrypt_dklen, scrypt_maxmem,
                            created_at, is_admin, must_change_password, password_version,
                            password_changed_at, temporary_password_expires_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?)""",
                        (display, username_key, replacement.salt, replacement.digest,
                         replacement.n, replacement.r, replacement.p, replacement.dklen,
                         replacement.maxmem, now, now, expiry),
                    )
                    row = self._connection.execute(
                        "SELECT * FROM users WHERE id = ?", (cursor.lastrowid,)
                    ).fetchone()
                    user = self._user_from_row(row)
                else:
                    self._connection.execute("UPDATE users SET is_admin = 1 WHERE id = ?", (row["id"],))
                    user = self._write_password(
                        row["id"], replacement, must_change_password=True,
                        temporary_password_expires_at=expiry, now=now,
                    )
                self._connection.commit()
            except BaseException:
                self._connection.rollback()
                raise
        return PasswordReset(user=user, temporary_password=temporary_password)

    def create_access_key(self, user_id: int, label: str | None = None) -> CreatedAccessKey:
        if label is not None and len(label) > 200:
            raise ValueError("access key label is too long")
        issued = issue_access_key()
        digest = access_key_digest(issued.token, self._secrets.key)
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            try:
                self._connection.execute(
                    "INSERT INTO access_keys "
                    "(key_id, user_id, digest, label, created_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (issued.key_id, user_id, digest, label, now),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError("user does not exist") from exc
        return CreatedAccessKey(
            AccessKey(issued.key_id, user_id, label, now, None), issued.token
        )

    def register_provisioning_code(
        self, code_id: str, user_id: int, key_id: str, code_digest: bytes,
        *, expires_at: float,
    ) -> list[str]:
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            old_keys = [str(row["key_id"]) for row in self._connection.execute(
                "SELECT key_id FROM provisioning_codes WHERE user_id = ? "
                "AND consumed_at IS NULL AND revoked_at IS NULL", (user_id,)
            ).fetchall()]
            self._connection.execute(
                "UPDATE access_keys SET revoked_at = ? WHERE key_id IN "
                "(SELECT key_id FROM provisioning_codes WHERE user_id = ? "
                "AND consumed_at IS NULL AND revoked_at IS NULL) AND revoked_at IS NULL",
                (now, user_id),
            )
            self._connection.execute(
                "UPDATE sessions SET selected_key_id = NULL WHERE selected_key_id IN "
                "(SELECT key_id FROM provisioning_codes WHERE user_id = ? "
                "AND consumed_at IS NULL AND revoked_at IS NULL)",
                (user_id,),
            )
            self._connection.execute(
                "UPDATE provisioning_codes SET revoked_at = ? "
                "WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL",
                (now, user_id),
            )
            self._connection.execute(
                "INSERT INTO provisioning_codes "
                "(code_id, user_id, key_id, digest, created_at, expires_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (code_id, user_id, key_id, code_digest, now, expires_at),
            )
        return old_keys

    def revoke_provisioning_codes(self, key_id: str, *, user_id: int) -> bool:
        with self._lock, self._connection:
            self._ensure_open()
            cursor = self._connection.execute(
                "UPDATE provisioning_codes SET revoked_at = ? WHERE key_id = ? "
                "AND user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL",
                (self._clock(), key_id, user_id),
            )
            return cursor.rowcount > 0

    def consume_provisioning_code(self, code_id: str, code_digest: bytes) -> bool:
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            cursor = self._connection.execute(
                "UPDATE provisioning_codes SET consumed_at = ? "
                "WHERE code_id = ? AND digest = ? AND expires_at > ? "
                "AND consumed_at IS NULL AND revoked_at IS NULL "
                "AND EXISTS (SELECT 1 FROM access_keys k WHERE k.key_id = provisioning_codes.key_id "
                "AND k.revoked_at IS NULL)",
                (now, code_id, code_digest, now),
            )
            return cursor.rowcount == 1

    def verify_access_key(self, token: str) -> AccessKey | None:
        # 容忍粘贴带来的首尾空白/换行（textarea 复制可能带末尾换行）
        if not isinstance(token, str):
            return None
        token = token.strip()
        try:
            key_id, _ = parse_access_key(token)
            candidate = access_key_digest(token, self._secrets.key)
        except (TypeError, UnicodeError, ValueError):
            return None
        with self._lock:
            self._ensure_open()
            row = self._connection.execute(
                "SELECT * FROM access_keys WHERE key_id = ?", (key_id,)
            ).fetchone()
            if row is None or row["revoked_at"] is not None:
                return None
            if not verify_digest(candidate, row["digest"]):
                return None
            return self._key_from_row(row)

    def get_access_key(self, key_id: str, *, user_id: int) -> AccessKey | None:
        """Read key metadata only when it belongs to the supplied owner."""

        with self._lock:
            self._ensure_open()
            row = self._connection.execute(
                "SELECT * FROM access_keys WHERE key_id = ? AND user_id = ?",
                (key_id, user_id),
            ).fetchone()
            return None if row is None else self._key_from_row(row)

    def list_access_keys(self, user_id: int) -> list[AccessKey]:
        with self._lock:
            self._ensure_open()
            rows = self._connection.execute(
                "SELECT key_id, user_id, label, created_at, revoked_at "
                "FROM access_keys WHERE user_id = ? ORDER BY created_at, key_id",
                (user_id,),
            ).fetchall()
            return [self._key_from_row(row) for row in rows]

    def revoke_access_key(self, key_id: str, *, user_id: int) -> bool:
        """Irreversibly revoke a key only for its owning user."""

        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            cursor = self._connection.execute(
                "UPDATE access_keys SET revoked_at = ? "
                "WHERE key_id = ? AND user_id = ? AND revoked_at IS NULL",
                (now, key_id, user_id),
            )
            if cursor.rowcount:
                self._connection.execute(
                    "UPDATE sessions SET selected_key_id = NULL "
                    "WHERE selected_key_id = ?", (key_id,)
                )
            return cursor.rowcount == 1

    def create_session(
        self,
        user_id: int,
        *,
        ttl_seconds: int = DEFAULT_SESSION_TTL_SECONDS,
        expected_password_version: int | None = None,
        remembered: bool = False,
    ) -> CreatedSession:
        if ttl_seconds <= 0:
            raise ValueError("session TTL must be positive")
        issued = issue_session()
        digest = session_digest(issued.token, self._secrets.session)
        csrf_hmac = csrf_digest(issued.csrf_token, self._secrets.csrf)
        now = self._clock()
        expires_at = now + ttl_seconds
        with self._lock:
            self._ensure_open()
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                user_row = self._connection.execute(
                    "SELECT is_admin, password_version FROM users WHERE id = ?",
                    (user_id,),
                ).fetchone()
                if user_row is None:
                    raise ValueError("user does not exist")
                current_password_version = int(user_row["password_version"])
                if (
                    expected_password_version is not None
                    and current_password_version != expected_password_version
                ):
                    raise AuthenticationError(
                        "password changed while login was completing"
                    )
                idle_seconds = (
                    self._admin_session_idle
                    if user_row["is_admin"] else self._session_idle
                )
                if remembered:
                    idle_seconds = ttl_seconds
                idle_expires_at = min(expires_at, now + idle_seconds)
                cursor = self._connection.execute(
                    """
                    INSERT INTO sessions (
                        user_id, digest, csrf_digest, created_at, expires_at,
                        last_seen_at, idle_expires_at, password_version, remembered
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        user_id,
                        digest,
                        csrf_hmac,
                        now,
                        expires_at,
                        now,
                        idle_expires_at,
                        current_password_version,
                        int(remembered),
                    ),
                )
                self._connection.commit()
            except BaseException:
                self._connection.rollback()
                raise
        record = Session(
            cursor.lastrowid, user_id, None, now, expires_at, None, now,
            idle_expires_at, current_password_version
        )
        return CreatedSession(record, issued.token, issued.csrf_token)

    def _active_session_row(
        self, digest: bytes, now: float, *, refresh_idle: bool = True
    ) -> Mapping[str, object] | None:
        row = self._connection.execute(
            """
            SELECT sessions.*, users.is_admin, users.must_change_password,
                   users.password_version AS current_password_version
            FROM sessions JOIN users ON users.id = sessions.user_id
            WHERE sessions.digest = ?
            """, (digest,)
        ).fetchone()
        if (
            row is None
            or row["revoked_at"] is not None
            or row["expires_at"] <= now
            or row["idle_expires_at"] <= now
            or row["password_version"] != row["current_password_version"]
            or not verify_digest(digest, row["digest"])
        ):
            return None
        if not refresh_idle:
            return row
        idle_seconds = (
            self._admin_session_idle if row["is_admin"] else self._session_idle
        )
        if row["remembered"]:
            idle_seconds = max(0, row["expires_at"] - now)
        idle_expires_at = min(row["expires_at"], now + idle_seconds)
        self._connection.execute(
            "UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?",
            (now, idle_expires_at, row["id"]),
        )
        updated = dict(row)
        updated["last_seen_at"] = now
        updated["idle_expires_at"] = idle_expires_at
        return updated

    def verify_session(self, token: str) -> Session | None:
        try:
            candidate = session_digest(token, self._secrets.session)
        except (TypeError, UnicodeError, ValueError):
            return None
        with self._lock, self._connection:
            self._ensure_open()
            row = self._active_session_row(candidate, self._clock())
            return None if row is None else self._session_from_row(row)

    def verify_session_read_only(self, token: str) -> Session | None:
        """Validate a Session without extending its idle lifetime.

        This is intended for revocation/expiry watchers.  A passive open
        transport is not user activity and must not keep an otherwise idle
        browser Session alive.
        """

        try:
            candidate = session_digest(token, self._secrets.session)
        except (TypeError, UnicodeError, ValueError):
            return None
        with self._lock:
            self._ensure_open()
            row = self._active_session_row(
                candidate, self._clock(), refresh_idle=False
            )
            return None if row is None else self._session_from_row(row)

    def verify_csrf(self, session_token: str, csrf_token: str) -> bool:
        try:
            session_hmac = session_digest(session_token, self._secrets.session)
            csrf_hmac = csrf_digest(csrf_token, self._secrets.csrf)
        except (TypeError, UnicodeError, ValueError):
            return False
        with self._lock, self._connection:
            self._ensure_open()
            row = self._active_session_row(session_hmac, self._clock())
            return bool(
                row is not None and verify_digest(csrf_hmac, row["csrf_digest"])
            )

    def revoke_session(self, token: str) -> bool:
        try:
            digest = session_digest(token, self._secrets.session)
        except (TypeError, UnicodeError, ValueError):
            return False
        with self._lock, self._connection:
            self._ensure_open()
            cursor = self._connection.execute(
                "UPDATE sessions SET revoked_at = ? "
                "WHERE digest = ? AND revoked_at IS NULL", (self._clock(), digest)
            )
            return cursor.rowcount == 1

    def revoke_user_sessions(self, user_id: int) -> int:
        with self._lock, self._connection:
            self._ensure_open()
            cursor = self._connection.execute(
                "UPDATE sessions SET revoked_at = ? "
                "WHERE user_id = ? AND revoked_at IS NULL",
                (self._clock(), user_id),
            )
            return cursor.rowcount

    def select_device(self, session_token: str, key_id: str) -> Session:
        session_hmac = session_digest(session_token, self._secrets.session)
        with self._lock, self._connection:
            self._ensure_open()
            session_row = self._active_session_row(session_hmac, self._clock())
            if session_row is None:
                raise AuthenticationError("session is not active")
            if session_row["must_change_password"]:
                raise AuthenticationError("password change is required")
            key_row = self._connection.execute(
                "SELECT * FROM access_keys WHERE key_id = ?", (key_id,)
            ).fetchone()
            if key_row is None or key_row["revoked_at"] is not None:
                raise KeyError("access key is missing or revoked")
            if key_row["user_id"] != session_row["user_id"]:
                raise OwnershipError("access key is not owned by the session user")
            self._connection.execute(
                "UPDATE sessions SET selected_key_id = ? WHERE id = ?",
                (key_id, session_row["id"]),
            )
            updated = dict(session_row)
            updated["selected_key_id"] = key_id
            return self._session_from_row(updated)

    @staticmethod
    def _audit_choice(
        value: str, field_name: str, allowed: frozenset[str]
    ) -> str:
        if not isinstance(value, str):
            raise TypeError(f"{field_name} must be a string")
        if value not in allowed:
            raise ValueError(f"invalid audit {field_name}")
        return value

    @staticmethod
    def _audit_target_id(target_type: str, target_id: str | None) -> str | None:
        if target_id is None:
            return None
        if not isinstance(target_id, str):
            raise TypeError("target_id must be a string")
        if target_type in {"user", "session"}:
            if not target_id.isascii() or not target_id.isdecimal() or int(target_id) < 1:
                raise ValueError("invalid audit target_id")
        elif target_type == "key" and _AUDIT_KEY_ID_RE.fullmatch(target_id) is None:
            raise ValueError("invalid audit target_id")
        elif target_type == "invitation" and _AUDIT_INVITATION_ID_RE.fullmatch(target_id) is None:
            raise ValueError("invalid audit target_id")
        return target_id

    @staticmethod
    def _minimize_source_ip(source_ip: str | None) -> str | None:
        if source_ip is None:
            return None
        address = ipaddress.ip_address(source_ip)
        prefix = 24 if address.version == 4 else 64
        return str(ipaddress.ip_network(f"{address}/{prefix}", strict=False))

    def record_audit_event(
        self,
        *,
        actor_user_id: int | None,
        action: str,
        target_type: str,
        target_id: str | None,
        result: str,
        source_ip: str | None = None,
    ) -> AuditEvent:
        """Store only fixed event metadata; this API accepts no secret payload."""

        action = self._audit_choice(action, "action", AUDIT_ACTIONS)
        target_type = self._audit_choice(
            target_type, "target_type", AUDIT_TARGET_TYPES
        )
        target_id = self._audit_target_id(target_type, target_id)
        result = self._audit_choice(result, "result", AUDIT_RESULTS)
        source_network = self._minimize_source_ip(source_ip)
        now = self._clock()
        with self._lock, self._connection:
            self._ensure_open()
            try:
                cursor = self._connection.execute(
                    """
                    INSERT INTO audit_events (
                        created_at, actor_user_id, action, target_type,
                        target_id, result, source_network
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        now, actor_user_id, action, target_type, target_id,
                        result, source_network,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError("audit actor does not exist") from exc
        return AuditEvent(
            cursor.lastrowid, now, actor_user_id, action, target_type,
            target_id, result, source_network
        )

    def list_audit_events(
        self, *, actor_user_id: int | None = None, limit: int = 100
    ) -> list[AuditEvent]:
        if limit <= 0 or limit > 500:
            raise ValueError("audit event limit must be between 1 and 500")
        with self._lock:
            self._ensure_open()
            if actor_user_id is None:
                rows = self._connection.execute(
                    "SELECT * FROM audit_events "
                    "ORDER BY created_at DESC, id DESC LIMIT ?", (limit,)
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT * FROM audit_events WHERE actor_user_id = ? "
                    "ORDER BY created_at DESC, id DESC LIMIT ?",
                    (actor_user_id, limit),
                ).fetchall()
            return [self._audit_from_row(row) for row in rows]


Store = GatewayStore
