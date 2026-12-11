"""Standard TLS configuration and explicit plaintext listener policy."""
from __future__ import annotations

import ipaddress
import os
import ssl
from urllib.parse import urlsplit


def build_server_ssl_context(
    cert_file: str | os.PathLike[str] | None, key_file: str | os.PathLike[str] | None,
) -> ssl.SSLContext | None:
    """Load a certificate without interactive password prompts or path disclosure."""
    if cert_file is None and key_file is None:
        return None
    try:
        if not cert_file or not key_file:
            raise ValueError
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert_file, key_file, password=lambda: "")
        return context
    except (OSError, ValueError, TypeError):
        raise ValueError("TLS_CONFIG_INVALID") from None


def validate_transport_scheme(
    public_origin: str | None, ssl_context: ssl.SSLContext | None,
) -> None:
    """Validate TLS configuration and origin consistency, without CLI policy."""
    if ssl_context is not None and (
        not isinstance(ssl_context, ssl.SSLContext)
        or ssl_context.protocol != ssl.PROTOCOL_TLS_SERVER
        or ssl_context.minimum_version < ssl.TLSVersion.TLSv1_2
    ):
        raise ValueError("TLS_CONFIG_INVALID")
    expected_scheme = "https" if ssl_context is not None else "http"
    if public_origin:
        try:
            parsed = urlsplit(public_origin)
            if (parsed.scheme != expected_scheme or not parsed.hostname
                    or parsed.username is not None or parsed.password is not None
                    or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
                raise ValueError
            parsed.port
        except (TypeError, ValueError):
            raise ValueError("TRANSPORT_CONFIG_INVALID") from None


def validate_listener_transport(
    host: str, public_origin: str | None, ssl_context: ssl.SSLContext | None,
    allow_insecure_http: bool = False,
) -> None:
    """Enforce CLI consent and explicit public origin for non-loopback HTTP.

    Does not resolve DNS, modify trust stores, or support TLS termination proxies.
    Application APIs use validate_transport_scheme instead of this CLI policy.
    """
    validate_transport_scheme(public_origin, ssl_context)
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except (TypeError, ValueError):
        loopback = isinstance(host, str) and host.lower() == "localhost"
    if ssl_context is None and not loopback and not allow_insecure_http:
        raise ValueError("INSECURE_HTTP_NOT_ALLOWED")
    if ssl_context is None and not loopback and not public_origin:
        raise ValueError("TRANSPORT_CONFIG_INVALID")
