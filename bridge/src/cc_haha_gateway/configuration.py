"""Strict, dependency-free INI listener configuration (no interpolation or secrets)."""

from __future__ import annotations

import configparser
import ipaddress
from pathlib import Path
from urllib.parse import urlsplit


FIELDS = {"web": {"host", "port", "public_origin"},
          "device": {"enabled", "host", "port", "public_origin"},
          "security": {"allow_insecure_http", "tls_cert", "tls_key"}}
OVERRIDES = {"host", "port", "public_origin", "allow_insecure_http", "tls_cert", "tls_key",
             "device_host", "device_port", "device_public_origin", "single_port"}


def _valid_origin(value: str) -> bool:
    """Match GatewayApp._normalized_origin acceptance without importing aiohttp.

    Keep this stdlib preflight aligned with the application; parity is tested.
    """
    if not isinstance(value, str) or not value or any(
        ord(character) <= 32 or ord(character) >= 127 for character in value
    ) or any(character in value for character in "\\?#"):
        return False
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        return False
    if (parsed.scheme not in {"http", "https"} or parsed.hostname is None
            or parsed.username is not None or parsed.password is not None
            or parsed.path != "" or parsed.netloc.endswith(":") or port == 0
            or parsed.query or parsed.fragment):
        return False
    host = parsed.hostname.lower()
    return not ("%" in host or (":" not in host and any(
        not (character.isalnum() or character in ".-") for character in host
    )))


def validate_listeners(settings: dict) -> None:
    for prefix in ("", "device_"):
        host, port = settings.get(prefix + "host"), settings.get(prefix + "port")
        if prefix and port is None:
            if host is not None or settings.get("device_public_origin") is not None:
                raise ValueError("Disabled device listener must not have an address.")
            continue
        if not isinstance(host, str) or not host or len(host) > 253 or host.startswith("-"):
            raise ValueError("Invalid listener host.")
        if any(c.isspace() or ord(c) < 32 for c in host) or any(c in host for c in "/\\?#@"):
            raise ValueError("Invalid listener host.")
        if type(port) is not int or not 0 <= port <= 65535:
            raise ValueError("Listener port must be an integer from 0 to 65535.")
        origin = settings.get(prefix + "public_origin")
        if origin is not None:
            if not _valid_origin(origin):
                raise ValueError("Public origin must be HTTP(S), without credentials or URL suffixes.")
        if origin and urlsplit(origin).scheme != ("https" if settings.get("tls_cert") else "http"):
            raise ValueError("Public origin scheme does not match TLS configuration.")
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            loopback = host.lower() == "localhost"
        if not settings.get("tls_cert") and not loopback:
            if not settings.get("allow_insecure_http") or not origin:
                raise ValueError("Non-loopback HTTP requires allow_insecure_http and that listener's public_origin.")
    if type(settings.get("allow_insecure_http")) is not bool:
        raise ValueError("allow_insecure_http must be boolean.")
    if bool(settings.get("tls_cert")) != bool(settings.get("tls_key")):
        raise ValueError("TLS certificate and key must be supplied together.")
    if settings.get("device_port") and settings["port"] == settings["device_port"]:
        hosts = {settings["host"], settings["device_host"]}
        if len(hosts) == 1 or hosts & {"0.0.0.0", "::", "localhost"}:
            raise ValueError("Web and device listeners overlap; use different ports or single-port mode.")


def load_ini(path: Path, overrides: dict | None = None) -> dict:
    path = Path(path).absolute()
    parser = configparser.ConfigParser(interpolation=None, strict=True, inline_comment_prefixes=None)
    parser.optionxform = str
    try:
        with path.open("r", encoding="utf-8-sig") as source:
            parser.read_file(source)
    except (OSError, UnicodeError, configparser.Error):
        raise ValueError("Cannot read valid UTF-8 gateway INI configuration.") from None
    if parser.defaults() or set(parser.sections()) - set(FIELDS):
        raise ValueError("Unsupported INI section or DEFAULT values.")
    for section in parser.sections():
        if set(parser[section]) - FIELDS[section]:
            raise ValueError("Unsupported INI option in " + section + ".")
    def value(section, key, default):
        return parser.get(section, key, fallback=default)
    def boolean(section, key, default):
        text = value(section, key, str(default).lower())
        if text not in {"true", "false"}:
            raise ValueError(section + "." + key + " must be true or false.")
        return text == "true"
    def port(section, default):
        text = value(section, "port", str(default))
        if not text.isascii() or not text.isdecimal():
            raise ValueError(section + ".port must be an integer.")
        return int(text)
    def tls(key):
        text = value("security", key, "")
        if not text:
            return None
        candidate = Path(text)
        return str((candidate if candidate.is_absolute() else path.parent / candidate).resolve())
    settings = {
        "host": value("web", "host", "127.0.0.1"), "port": port("web", 8080),
        "public_origin": value("web", "public_origin", "") or None,
        "allow_insecure_http": boolean("security", "allow_insecure_http", False),
        "tls_cert": tls("tls_cert"), "tls_key": tls("tls_key"),
        "device_host": value("device", "host", "127.0.0.1"), "device_port": port("device", 8081),
        "device_public_origin": value("device", "public_origin", "") or None,
    }
    enabled = boolean("device", "enabled", True)
    overrides = dict(overrides or {})
    if set(overrides) - OVERRIDES:
        raise ValueError("Unsupported configuration override.")
    if "single_port" in overrides and type(overrides["single_port"]) is not bool:
        raise ValueError("single_port override must be boolean.")
    settings.update({k: v for k, v in overrides.items() if k != "single_port"})
    if not enabled or overrides.get("single_port"):
        settings.update(device_host=None, device_port=None, device_public_origin=None)
    validate_listeners(settings)
    return {**settings, "config_file": str(path), "config_overrides": overrides}
