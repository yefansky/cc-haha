"""Local, data-directory-scoped lifecycle control. No HTTP, PID killing or dependencies.

The lock file must never be unlinked while any instance/controller can run.
Windows chmod uses inherited directory ACLs; 0600 is enforced as POSIX mode
where supported. Same-user hostile path replacement is outside this protocol.
"""

from __future__ import annotations

import asyncio
import errno
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import stat
import time
import uuid
from urllib.parse import urlsplit


LOCK_FILE = "gateway.runtime.lock"
STATE_FILE = "gateway.runtime.json"
STATE_TEMP_FILE = "gateway.runtime.tmp"
STOP_FILE = "gateway.stop.json"
RUNTIME_FILES = frozenset({LOCK_FILE, STATE_FILE, STATE_TEMP_FILE, STOP_FILE})
CONFIG_FIELDS = frozenset({"host", "port", "public_origin", "allow_insecure_http", "tls_cert", "tls_key"})
EXTRA_CONFIG_FIELDS = frozenset({"device_host", "device_port", "device_public_origin", "config_file", "config_overrides"})
REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
MAX_JSON_BYTES = 16384


class LifecycleError(RuntimeError):
    """Safe diagnostic; never include file contents or arbitrary command lines."""


def _linked(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def validate_data_dir(raw: Path, *, create: bool = False) -> Path:
    raw = Path(raw)
    if ".." in raw.parts:
        raise LifecycleError("Use an explicit data directory without parent traversal.")
    path = raw.absolute()
    repository, home = REPOSITORY_ROOT.resolve(), Path.home().resolve()
    if (path == Path(path.anchor) or path == home or path in home.parents
            or path == repository or path in repository.parents or repository in path.parents):
        raise LifecycleError("Lifecycle data must be outside roots, home and the source/install tree.")
    for component in [*reversed(path.parents), path]:
        try:
            info = component.lstat()
        except FileNotFoundError:
            if not create:
                raise
            component.mkdir(mode=0o700)
            info = component.lstat()
        if _linked(info) or not stat.S_ISDIR(info.st_mode):
            raise LifecycleError("Data path components must be ordinary directories, without links or junctions.")
    if create:
        path.chmod(0o700)
    return path


def _check_file(path: Path, *, missing: bool = False) -> os.stat_result | None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        if missing:
            return None
        raise
    if _linked(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise LifecycleError("Lifecycle files must be ordinary files without links.")
    if os.name != "nt" and info.st_mode & 0o077:
        raise LifecycleError("Lifecycle files must have private permissions (0600).")
    return info


def _open(path: Path, flags: int) -> int:
    _check_file(path, missing=bool(flags & os.O_CREAT))
    descriptor = os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0), 0o600)
    try:
        current = _check_file(path)
        opened = os.fstat(descriptor)
        if (current.st_dev, current.st_ino) != (opened.st_dev, opened.st_ino):
            raise LifecycleError("Lifecycle file changed during open.")
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _read_json(path: Path) -> dict | None:
    try:
        descriptor = _open(path, os.O_RDONLY)
    except FileNotFoundError:
        return None
    try:
        with os.fdopen(descriptor, "rb") as source:
            content = source.read(MAX_JSON_BYTES + 1)
        if len(content) > MAX_JSON_BYTES:
            raise ValueError
        result = json.loads(content)
        if not isinstance(result, dict):
            raise ValueError
        return result
    except (ValueError, UnicodeError):
        raise LifecycleError("Lifecycle JSON is incomplete or invalid; refusing unsafe control.") from None


def _write_exclusive(path: Path, value: dict) -> None:
    content = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(content) > MAX_JSON_BYTES:
        raise LifecycleError("Lifecycle state exceeds its size limit.")
    descriptor = _open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    with os.fdopen(descriptor, "wb") as target:
        target.write(content)
        target.flush()
        os.fsync(target.fileno())


def _unlink(path: Path) -> None:
    if _check_file(path, missing=True) is not None:
        path.unlink()


def validate_config(value: dict) -> dict:
    if not isinstance(value, dict) or set(value) not in (CONFIG_FIELDS, CONFIG_FIELDS | EXTRA_CONFIG_FIELDS):
        raise LifecycleError("Saved startup configuration has unsupported fields.")
    value = dict(value)
    if not isinstance(value["host"], str) or not value["host"] or len(value["host"]) > 253:
        raise LifecycleError("Invalid saved listener host.")
    if any(c.isspace() or ord(c) < 32 for c in value["host"]):
        raise LifecycleError("Invalid saved listener host.")
    if type(value["port"]) is not int or not 0 <= value["port"] <= 65535:
        raise LifecycleError("Invalid saved listener port.")
    if type(value["allow_insecure_http"]) is not bool:
        raise LifecycleError("Invalid saved transport setting.")
    origin = value["public_origin"]
    if origin is not None:
        if not isinstance(origin, str) or len(origin) > 2048:
            raise LifecycleError("Invalid saved public origin.")
        try:
            parts = urlsplit(origin)
            valid = (parts.scheme in {"http", "https"} and parts.hostname and parts.username is None
                     and parts.password is None and not parts.query and not parts.fragment
                     and parts.path in {"", "/"})
            parts.port
        except ValueError:
            valid = False
        if not valid:
            raise LifecycleError("Invalid saved public origin.")
    for field in ("tls_cert", "tls_key"):
        path = value[field]
        if path is not None and (not isinstance(path, str) or not Path(path).is_absolute()
                                 or "\x00" in path or len(path) > 4096):
            raise LifecycleError("Saved TLS paths must be absolute local paths.")
    if (value["tls_cert"] is None) != (value["tls_key"] is None):
        raise LifecycleError("Saved TLS certificate and key must be paired.")
    if "config_file" in value:
        path = value["config_file"]
        if path is not None and (not isinstance(path, str) or not Path(path).is_absolute() or "\x00" in path):
            raise LifecycleError("Saved INI path must be an absolute path.")
        spec = importlib.util.spec_from_file_location("_lifecycle_configuration", Path(__file__).with_name("configuration.py"))
        configuration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(configuration)
        overrides = value["config_overrides"]
        if not isinstance(overrides, dict) or set(overrides) - configuration.OVERRIDES:
            raise LifecycleError("Invalid saved INI overrides.")
        for field, item in overrides.items():
            expected = bool if field in {"single_port", "allow_insecure_http"} else int if field.endswith("port") else str
            if type(item) is not expected:
                raise LifecycleError("Invalid saved override type.")
        try:
            configuration.validate_listeners(value)
        except ValueError:
            raise LifecycleError("Invalid saved listener configuration.") from None
    return value


def config_from_args(args) -> dict:
    settings = {
        "host": args.host, "port": args.port, "public_origin": args.public_origin,
        "allow_insecure_http": args.allow_insecure_http,
        "tls_cert": str(args.tls_cert.absolute()) if args.tls_cert is not None else None,
        "tls_key": str(args.tls_key.absolute()) if args.tls_key is not None else None,
    }
    if getattr(args, "config_file", None) is not None or getattr(args, "device_port", None) is not None:
        settings.update(device_host=getattr(args, "device_host", None),
                        device_port=getattr(args, "device_port", None),
                        device_public_origin=getattr(args, "device_public_origin", None),
                        config_file=getattr(args, "config_file", None),
                        config_overrides=getattr(args, "config_overrides", {}))
    return validate_config(settings)


def read_state(data_dir: Path) -> dict | None:
    path = validate_data_dir(data_dir)
    state = _read_json(path / STATE_FILE)
    if state is None:
        return None
    if (set(state) != {"version", "instance_id", "status", "config"}
            or type(state["version"]) is not int or state["version"] != 1
            or not isinstance(state["instance_id"], str)
            or not re.fullmatch(r"[0-9a-f]{32}", state["instance_id"])
            or not isinstance(state["status"], str) or state["status"] not in {"running", "stopped"}):
        raise LifecycleError("Invalid lifecycle state; refusing unsafe control.")
    state["config"] = validate_config(state["config"])
    return state


class InstanceLock:
    """An OS lock held on a persistent file. Missing lock raises FileNotFoundError."""

    def __init__(self, data_dir: Path, *, create: bool = False) -> None:
        self.data_dir = Path(data_dir)
        self.create = create
        self.descriptor: int | None = None

    def acquire(self) -> bool:
        if self.descriptor is not None:
            raise LifecycleError("Lock is already held by this controller.")
        path = validate_data_dir(self.data_dir, create=self.create)
        descriptor = _open(path / LOCK_FILE, os.O_RDWR | (os.O_CREAT if self.create else 0))
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            os.close(descriptor)
            if error.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                return False
            raise
        self.descriptor = descriptor
        try:
            if self.create and os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"\0")
                os.fsync(descriptor)
        except BaseException:
            self.close()
            raise
        return True

    def close(self) -> None:
        if self.descriptor is not None:
            descriptor, self.descriptor = self.descriptor, None
            os.close(descriptor)  # Closing releases both flock and Windows region locks.


class InstanceLifecycle:
    def __init__(self, data_dir: Path, config: dict) -> None:
        self.data_dir = Path(data_dir).absolute()
        self.config = validate_config(config)
        self.instance_id = uuid.uuid4().hex
        self.lock = InstanceLock(self.data_dir, create=True)
        self.published = False

    def acquire(self) -> None:
        if not self.lock.acquire():
            raise LifecycleError("A gateway already holds this data directory's instance lock.")
        try:
            for name in RUNTIME_FILES:
                _check_file(self.data_dir / name, missing=True)
            # Only the lock owner recovers interrupted writes and stale requests.
            _unlink(self.data_dir / STATE_TEMP_FILE)
            _unlink(self.data_dir / STOP_FILE)
        except BaseException:
            self.lock.close()
            raise

    def _publish(self, status: str) -> None:
        validate_data_dir(self.data_dir)
        _check_file(self.data_dir / STATE_FILE, missing=True)
        _unlink(self.data_dir / STATE_TEMP_FILE)
        _write_exclusive(self.data_dir / STATE_TEMP_FILE, {
            "version": 1, "instance_id": self.instance_id, "status": status, "config": self.config,
        })
        _check_file(self.data_dir / STATE_FILE, missing=True)
        os.replace(self.data_dir / STATE_TEMP_FILE, self.data_dir / STATE_FILE)

    def mark_running(self) -> None:
        if self.lock.descriptor is None:
            raise LifecycleError("Cannot publish an instance without its lock.")
        self._publish("running")
        self.published = True

    async def watch_stop(self, event: asyncio.Event) -> None:
        while not event.is_set():
            validate_data_dir(self.data_dir)
            try:
                request = _read_json(self.data_dir / STOP_FILE)
            except LifecycleError:
                # An interrupted/in-flight request never grants stop authorization.
                request = None
            if request == {"version": 1, "instance_id": self.instance_id}:
                event.set()
                return
            await asyncio.sleep(0.1)

    def close(self) -> None:
        if self.lock.descriptor is None:
            return
        try:
            if self.published:
                self._publish("stopped")
            _unlink(self.data_dir / STOP_FILE)
        finally:
            self.lock.close()


def request_stop(data_dir: Path, timeout: float = 15.0, *, expected_instance_id: str | None = None) -> dict | None:
    """Request only the observed instance; return saved state after acquiring its lock.

    No state/lock means no managed instance. A free lock makes stale running state
    safe to restart. Missing lock with state is ambiguous and is refused.
    """
    if not math.isfinite(timeout) or timeout <= 0:
        raise LifecycleError("Stop timeout must be a finite positive number.")
    try:
        path = validate_data_dir(data_dir)
    except FileNotFoundError:
        return None
    lock = InstanceLock(path)
    try:
        try:
            available = lock.acquire()
        except FileNotFoundError:
            if read_state(path) is not None:
                raise LifecycleError("Saved state has no instance lock; inspect this directory before restarting.")
            return None
        state = read_state(path)
        if expected_instance_id is not None and (state is None or state["instance_id"] != expected_instance_id):
            raise LifecycleError("Instance changed before stop; no stop request was written.")
        if available:
            return state
        if state is None or state["status"] != "running":
            raise LifecycleError("Instance is starting or has no valid running state; retry after startup.")
        request = {"version": 1, "instance_id": state["instance_id"]}
        existing = _read_json(path / STOP_FILE)
        if existing is not None and existing != request:
            raise LifecycleError("A stale or invalid stop request exists; refusing to replace another request.")
        if existing is None:
            try:
                _write_exclusive(path / STOP_FILE, request)
            except FileExistsError:
                if _read_json(path / STOP_FILE) != request:
                    raise LifecycleError("Stop request changed concurrently; retry safely.") from None
        deadline = time.monotonic() + timeout
        while True:
            if lock.acquire():
                latest = read_state(path)
                if latest is None or latest["instance_id"] != state["instance_id"]:
                    raise LifecycleError("Instance changed while stopping; restart refused.")
                return latest
            latest = read_state(path)
            if latest is None or latest["instance_id"] != state["instance_id"]:
                raise LifecycleError("Instance changed while stopping; restart refused.")
            if time.monotonic() >= deadline:
                raise LifecycleError("Stop timed out; restart refused. No process was killed.")
            time.sleep(min(0.1, max(0, deadline - time.monotonic())))
    finally:
        lock.close()
