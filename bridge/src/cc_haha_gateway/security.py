"""Security primitives for gateway passwords, access keys, and sessions."""

from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import hmac
import re
import secrets
from typing import Final


SCRYPT_N: Final = 1 << 15
SCRYPT_R: Final = 8
SCRYPT_P: Final = 3
SCRYPT_DKLEN: Final = 32
SCRYPT_MAXMEM: Final = 64 * 1024 * 1024
PASSWORD_MAX_CHARS: Final = 128
PASSWORD_MAX_UTF8_BYTES: Final = 256
HMAC_VERSION: Final = 1
HMAC_DIGEST_SIZE: Final = hashlib.sha256().digest_size

_ACCESS_KEY_RE = re.compile(
    r"^(?P<key_id>cgk_[A-Za-z0-9_-]{16,64})\.(?P<secret>[A-Za-z0-9_-]{40,128})$"
)


@dataclass(frozen=True, slots=True)
class PasswordHash:
    salt: bytes
    digest: bytes
    n: int = SCRYPT_N
    r: int = SCRYPT_R
    p: int = SCRYPT_P
    dklen: int = SCRYPT_DKLEN
    maxmem: int = SCRYPT_MAXMEM


@dataclass(frozen=True, slots=True)
class SecretSet:
    key: bytes
    session: bytes
    csrf: bytes

    def __post_init__(self) -> None:
        values = (self.key, self.session, self.csrf)
        if any(not isinstance(value, bytes) or len(value) < 32 for value in values):
            raise ValueError("key, session, and csrf secrets must each be at least 32 bytes")
        if len(set(values)) != 3:
            raise ValueError("key, session, and csrf secrets must be independent")

    @classmethod
    def generate(cls) -> "SecretSet":
        return cls(secrets.token_bytes(32), secrets.token_bytes(32), secrets.token_bytes(32))


@dataclass(frozen=True, slots=True)
class IssuedAccessKey:
    key_id: str
    token: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class IssuedSession:
    token: str = field(repr=False)
    csrf_token: str = field(repr=False)


def _password_bytes(password: str) -> bytes:
    if not isinstance(password, str):
        raise TypeError("password must be a string")
    encoded = password.encode("utf-8")
    if len(password) > PASSWORD_MAX_CHARS or len(encoded) > PASSWORD_MAX_UTF8_BYTES:
        raise ValueError("password exceeds the configured length limit")
    return encoded


def hash_password(password: str, *, salt: bytes | None = None) -> PasswordHash:
    encoded = _password_bytes(password)
    actual_salt = secrets.token_bytes(16) if salt is None else bytes(salt)
    if len(actual_salt) != 16:
        raise ValueError("scrypt salt must be exactly 16 bytes")
    digest = hashlib.scrypt(
        encoded,
        salt=actual_salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        maxmem=SCRYPT_MAXMEM,
        dklen=SCRYPT_DKLEN,
    )
    return PasswordHash(salt=actual_salt, digest=digest)


def verify_password(password: str, stored: PasswordHash) -> bool:
    try:
        encoded = _password_bytes(password)
    except (TypeError, UnicodeError, ValueError):
        return False
    if (
        stored.n != SCRYPT_N
        or stored.r != SCRYPT_R
        or stored.p != SCRYPT_P
        or stored.dklen != SCRYPT_DKLEN
        or stored.maxmem != SCRYPT_MAXMEM
        or len(stored.salt) != 16
        or len(stored.digest) != SCRYPT_DKLEN
    ):
        return False
    candidate = hashlib.scrypt(
        encoded,
        salt=stored.salt,
        n=stored.n,
        r=stored.r,
        p=stored.p,
        maxmem=stored.maxmem,
        dklen=stored.dklen,
    )
    return hmac.compare_digest(candidate, stored.digest)


def issue_access_key() -> IssuedAccessKey:
    key_id = "cgk_" + secrets.token_urlsafe(16)
    token = key_id + "." + secrets.token_urlsafe(32)
    return IssuedAccessKey(key_id=key_id, token=token)


def parse_access_key(token: str) -> tuple[str, str]:
    if not isinstance(token, str):
        raise TypeError("access key must be a string")
    match = _ACCESS_KEY_RE.fullmatch(token)
    if match is None:
        raise ValueError("invalid access key format")
    return match.group("key_id"), match.group("secret")


def issue_session() -> IssuedSession:
    return IssuedSession(
        token=secrets.token_urlsafe(32),
        csrf_token=secrets.token_urlsafe(32),
    )


def _versioned_hmac(secret: bytes, domain: bytes, value: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise ValueError("credential must be a non-empty string")
    payload = domain + b"\x00" + value.encode("utf-8")
    return bytes((HMAC_VERSION,)) + hmac.new(secret, payload, hashlib.sha256).digest()


def access_key_digest(token: str, secret: bytes) -> bytes:
    parse_access_key(token)
    return _versioned_hmac(secret, b"access-key", token)


def session_digest(token: str, secret: bytes) -> bytes:
    return _versioned_hmac(secret, b"session", token)


def csrf_digest(token: str, secret: bytes) -> bytes:
    return _versioned_hmac(secret, b"csrf", token)


def verify_digest(candidate: bytes, stored: bytes) -> bool:
    return (
        len(candidate) == 1 + HMAC_DIGEST_SIZE
        and len(stored) == 1 + HMAC_DIGEST_SIZE
        and candidate[0] == HMAC_VERSION
        and stored[0] == HMAC_VERSION
        and hmac.compare_digest(candidate, stored)
    )
