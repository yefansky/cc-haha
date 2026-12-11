"""Foreground, standalone gateway launcher. No credentials enter its config file.

The first launch saves configuration. Later command-line overrides are ephemeral
unless --save-config is supplied. Runtime data must live outside the application.
"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import contextmanager
import ipaddress
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import tempfile
from typing import Iterator, Sequence
from urllib.parse import urlsplit

from .app import GatewayApp


CONFIG_NAME = "launcher.json"
DEFAULTS = {"host": "127.0.0.1", "port": 8080, "public_origin": None,
            "tls_cert": None, "tls_key": None, "allow_insecure_http": False}


class LauncherError(Exception):
    """A fixed, secret-free diagnostic suitable for the user's console."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse's default diagnostic reflects unknown arguments and values.
        raise LauncherError("CONFIG_INVALID: invalid arguments; use --help")


def default_data_dir() -> Path:
    if sys.platform == "win32":
        root = os.environ.get("LOCALAPPDATA")
        return (Path(root) if root else Path.home() / "AppData" / "Local") / "cc-haha-remote-gateway"
    root = os.environ.get("XDG_DATA_HOME")
    if root and Path(root).is_absolute():
        return Path(root) / "cc-haha-remote-gateway"
    return Path.home() / ".local" / "share" / "cc-haha-remote-gateway"


def _data_dir(value: Path) -> Path:
    path = value.expanduser().resolve()
    source = Path(__file__).resolve().parents[2]
    roots = [source]
    if getattr(sys, "frozen", False):
        roots.append(Path(sys.executable).resolve().parent)
    if path == Path(path.anchor) or path == Path.home().resolve():
        raise LauncherError("DATA_DIR_INVALID: use a dedicated user data directory")
    if any(path == root or path.is_relative_to(root) or root.is_relative_to(path)
           for root in roots):
        raise LauncherError("DATA_DIR_INVALID: data must be outside source/install directories")
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != "nt":
        path.chmod(0o700)
    return path


@contextmanager
def _lock(directory: Path) -> Iterator[None]:
    """OS-held lock, automatically released on crashes; no stale PID heuristic."""
    path = directory / ".launcher.lock"
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            if handle.seek(0, 2) == 0:
                handle.write(b"\0")
                handle.flush()
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise LauncherError("ALREADY_RUNNING: data directory is in use") from None
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise LauncherError("ALREADY_RUNNING: data directory is in use") from None
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)


def _loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _validate(config: dict) -> dict:
    if set(config) != set(DEFAULTS):
        raise LauncherError("CONFIG_INVALID: unexpected configuration fields")
    host, port = config["host"], config["port"]
    try:
        if not isinstance(host, str):
            raise ValueError()
        ipaddress.ip_address(host)
    except (ValueError, TypeError):
        raise LauncherError("CONFIG_INVALID: host must be a literal IP address") from None
    if type(port) is not int or not 0 <= port <= 65535 or (port == 0 and not _loopback(host)):
        raise LauncherError("CONFIG_INVALID: invalid port (zero is loopback-test only)")
    if type(config["allow_insecure_http"]) is not bool:
        raise LauncherError("CONFIG_INVALID: invalid HTTP consent")
    for name in ("tls_cert", "tls_key"):
        value = config[name]
        if value is not None and (not isinstance(value, str) or not value or
                                  any(ord(c) < 32 for c in value)):
            raise LauncherError("CONFIG_INVALID: invalid TLS file path")
    if bool(config["tls_cert"]) != bool(config["tls_key"]):
        raise LauncherError("CONFIG_INVALID: both TLS certificate and key are required")
    origin = config["public_origin"]
    if origin is not None:
        if not isinstance(origin, str) or GatewayApp._normalized_origin(origin) is None:
            raise LauncherError("CONFIG_INVALID: public origin must be an HTTP(S) origin")
        origin = GatewayApp._normalized_origin(origin)
        if urlsplit(origin).scheme != ("https" if config["tls_cert"] else "http"):
            raise LauncherError("CONFIG_INVALID: public origin scheme does not match TLS")
        config = {**config, "public_origin": origin}
    if not _loopback(host) and not config["tls_cert"]:
        if not config["allow_insecure_http"] or not origin:
            raise LauncherError("HTTP_CONSENT_REQUIRED: non-loopback HTTP needs --allow-insecure-http and --public-origin")
    if not _loopback(host) and not origin:
        raise LauncherError("CONFIG_INVALID: non-loopback binding requires public origin")
    return config


def _load(directory: Path) -> dict | None:
    path = directory / CONFIG_NAME
    if not path.exists():
        return None
    try:
        if path.stat().st_size > 16384:
            raise ValueError()
        document = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(document, dict) or type(document.get("version")) is not int or document["version"] != 1:
            raise ValueError()
        return _validate({key: value for key, value in document.items() if key != "version"})
    except (ValueError, TypeError, OSError, LauncherError):
        raise LauncherError("CONFIG_INVALID: saved configuration is damaged or unsupported; not overwritten") from None


def _save(directory: Path, config: dict) -> None:
    payload = json.dumps({"version": 1, **_validate(config)}, indent=2) + "\n"
    fd, temporary = tempfile.mkstemp(prefix=".launcher-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, directory / CONFIG_NAME)
    finally:
        Path(temporary).unlink(missing_ok=True)


def _parser() -> _Parser:
    parser = _Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--public-origin")
    parser.add_argument("--tls-cert")
    parser.add_argument("--tls-key")
    parser.add_argument("--allow-insecure-http", action="store_true", default=None)
    parser.add_argument("--init-admin", metavar="USER")
    parser.add_argument("--save-config", action="store_true",
                        help="persist overrides; otherwise only first-launch configuration is saved")
    return parser


def _wizard() -> tuple[dict, str]:
    print("First launch / 首次启动. HTTP is unencrypted: trusted LAN experiments only.\n"
          "HTTP 会暴露账号和正文，仅限可信内网；外网请配置 HTTPS 证书。", flush=True)
    host = input("Bind IP [127.0.0.1]: ").strip() or "127.0.0.1"
    port = int(input("Port [8080]: ").strip() or "8080")
    origin = input("Public origin (e.g. https://gateway.example; loopback may leave blank): ").strip() or None
    cert = input("TLS certificate file (blank for HTTP): ").strip() or None
    key = (input("TLS private key file: ").strip() or None) if cert else None
    allow = False
    if not cert:
        allow = input("Accept unencrypted trusted-LAN HTTP? Type YES: ").strip() == "YES"
        if not allow:
            raise LauncherError("HTTP_CONSENT_REQUIRED: HTTP was not accepted")
    username = input("Initial administrator username: ").strip()
    return {"host": host, "port": port, "public_origin": origin, "tls_cert": cert,
            "tls_key": key, "allow_insecure_http": allow}, username


def _username(value: str | None) -> None:
    if value is not None and (not value.strip() or len(value) > 128 or
                              len(value.encode("utf-8")) > 256 or
                              any(ord(c) < 32 or ord(c) == 127 for c in value)):
        raise LauncherError("CONFIG_INVALID: invalid administrator username")


async def _serve(directory: Path, config: dict, username: str | None,
                 *, save_config: bool, shutdown: asyncio.Event | None = None) -> None:
    from .transport_security import build_server_ssl_context, validate_listener_transport
    try:
        context = build_server_ssl_context(config["tls_cert"], config["tls_key"])
        validate_listener_transport(host=config["host"], public_origin=config["public_origin"],
                                    ssl_context=context,
                                    allow_insecure_http=config["allow_insecure_http"])
    except ValueError:
        raise LauncherError("TLS_CONFIG_INVALID: check TLS files and listener configuration") from None
    gateway = GatewayApp(data_dir=directory, public_origin=config["public_origin"])
    try:
        administrators = [user for user in gateway.store.list_users() if user.is_admin]
        web_setup = not administrators and username is None
        if web_setup and (gateway.store.list_users() or not ipaddress.ip_address(config["host"]).is_loopback):
            raise LauncherError("ADMIN_INIT_REQUIRED: first unattended non-loopback launch needs --init-admin USER")
        if not administrators and username is not None and gateway.store.get_user_by_username(username) is not None:
            raise LauncherError("ADMIN_INIT_CONFLICT: existing ordinary account is not promoted")
        kwargs = {"host": config["host"], "port": config["port"]}
        if context is not None:
            kwargs["ssl_context"] = context
        await gateway.start(**kwargs)
        if save_config:
            _save(directory, config)
        if web_setup:
            token = gateway.store.create_registration_invitation(bootstrap=True)
            print(f"Local setup token (valid 15 minutes, shown once): {token}", flush=True)
            print(f"Register the first administrator at {gateway.canonical_origin}/gateway/setup", flush=True)
            del token
        elif not administrators:
            password = secrets.token_urlsafe(24)
            await gateway.create_user(username=username, password=password,
                                      is_admin=True, must_change_password=True)
            print(f"Administrator password (shown once): {password}", flush=True)
            del password
        if not context:
            print("WARNING: HTTP is unencrypted; trusted LAN experiments only.", flush=True)
        print(f"cc-haha gateway listening on {gateway.canonical_origin}", flush=True)
        event = shutdown if shutdown is not None else asyncio.Event()
        loop = asyncio.get_running_loop()
        signals = []
        if shutdown is None and os.name != "nt":
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.add_signal_handler(sig, event.set)
                signals.append(sig)
        try:
            await event.wait()
        finally:
            for sig in signals:
                loop.remove_signal_handler(sig)
    finally:
        await gateway.stop()


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        args = _parser().parse_args(arguments)
        directory = _data_dir(args.data_dir or default_data_dir())
        with _lock(directory):
            saved = _load(directory)
            config = dict(saved or DEFAULTS)
            username = args.init_admin
            if saved is None and not arguments and sys.stdin.isatty():
                config, username = _wizard()
            for field in DEFAULTS:
                value = getattr(args, field)
                if value is not None:
                    config[field] = value
            # Certificate paths are resolved at launch, so subsequent double-click
            # launches do not reinterpret paths relative to a different cwd.
            for field in ("tls_cert", "tls_key"):
                if config[field]:
                    config[field] = str(Path(config[field]).expanduser().resolve())
            config = _validate(config)
            _username(username)
            asyncio.run(_serve(directory, config, username,
                               save_config=saved is None or args.save_config))
        return 0
    except KeyboardInterrupt:
        return 0
    except LauncherError as error:
        print(str(error), file=sys.stderr, flush=True)
        return 2
    except Exception:
        print("START_FAILED: check configuration, certificate files and data permissions; "
              "existing credentials were not reset.", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
