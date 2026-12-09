"""Stage 1 aiohttp gateway application.

The browser-facing service keeps authentication at the gateway and delegates
only sanitized HTTP and WebSocket traffic to an authenticated outbound tunnel.
"""

from __future__ import annotations

import asyncio
import base64
from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable, Iterable
import contextlib
import hashlib
import hmac
import html
import json
import inspect
import ipaddress
import logging
import math
import os
import re
from pathlib import Path
import secrets
import ssl
import time
from typing import Any
from urllib.parse import quote, urlsplit

from aiohttp import WSMsgType, web

from .protocol import MAX_WS_MESSAGE, MAX_CONTROL_FRAME, ProtocolLimits
from .security import PasswordHash, SecretSet, verify_password
from .transport_security import validate_transport_scheme
from .ui import KEY_COPY_SCRIPT, KEY_COPY_SCRIPT_HASH, CONFIRM_SCRIPT, CONFIRM_SCRIPT_HASH
from .store import (
    AccessKey,
    AuthenticationError,
    GatewayStore,
    LoginResult,
    OwnershipError,
    Session,
    User,
)
from .tunnel import GatewayTunnel, GatewayWebSocket, TunnelError, TunnelRegistry, TunnelHTTPBusyError


_REQUEST_BODY_LIMIT = 2 * 1024 * 1024
_LOGIN_CSRF_TTL_SECONDS = 10 * 60
_SECRET_BYTES = 32
_SESSION_COOKIE_SECURE = "__Host-cc_haha_session"
_SESSION_COOKIE_HTTP = "cc_haha_session_http"
_CSRF_COOKIE_SECURE = "__Host-cc_haha_csrf"
_CSRF_COOKIE_HTTP = "cc_haha_csrf_http"
_LOGIN_CSRF_COOKIE_SECURE = "__Host-cc_haha_login_csrf"
_LOGIN_CSRF_COOKIE_HTTP = "cc_haha_login_csrf_http"
_TEMPORARY_PASSWORD_TTL_SECONDS = 24 * 60 * 60
_BINDING_CODE_TTL_SECONDS = 30 * 60
_BINDING_REDEEM_WINDOW_SECONDS = 60
_BINDING_REDEEM_LIMIT = 10
_AUDIT_ACTION_TARGETS = {
    "session.login": "user",
    "session.logout": "user",
    "user.create": "user",
    "invitation.create": "invitation",
    "invitation.revoke": "invitation",
    "user.change_password": "user",
    "user.reset_password": "user",
    "key.create": "key",
    "key.revoke": "key",
    "binding.issue": "key",
    "binding.redeem": "key",
    "binding.revoke": "key",
}
_HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}
_REQUEST_BLOCKED_HEADERS = _HOP_BY_HOP_HEADERS | {
    "authorization",
    "cookie",
    "forwarded",
    "host",
    "via",
}
_RESPONSE_BLOCKED_HEADERS = _HOP_BY_HOP_HEADERS | {
    "content-length",
    "set-cookie",
}
_FORBIDDEN_PROXY_PREFIXES = ("/gateway", "/_gateway", "/_local", "/api/h5-access", "/sdk")
_LOGIN_IP_BURST = 10
_LOGIN_IP_REFILL_SECONDS = 6.0
_LOGIN_IP_BUCKET_LIMIT = 4096
_LOGIN_VERIFY_CONCURRENCY = 2
_LOGIN_VERIFY_QUEUE_LIMIT = 8
_LOGIN_BUSY_RETRY_SECONDS = 1
_SESSION_WATCH_INTERVAL_SECONDS = 0.5

_PAGE_CSS = """*{box-sizing:border-box}body{margin:0;background:#f3f6fb;color:#17243c;font:16px/1.65 system-ui,'Microsoft YaHei',sans-serif}main{max-width:900px;margin:48px auto;padding:36px 42px;background:white;border:1px solid #dce4ef;border-radius:18px;box-shadow:0 12px 40px #2436550b}h1{margin:0 0 20px;font-size:28px}p{color:#52647d}a{color:#245dce;text-decoration:none}a:hover{text-decoration:underline}form{margin:20px 0;padding:20px;background:#f8faff;border:1px solid #e4ebf5;border-radius:12px}label{display:block;margin:12px 0}input:not([type=hidden]):not([type=checkbox]){display:block;width:100%;max-width:600px;padding:10px 12px;border:1px solid #b9c8dc;border-radius:7px;font:inherit}input[type=checkbox]{accent-color:#245dce}button{background:#245dce;color:white;border:0;border-radius:7px;padding:10px 18px;font:inherit;cursor:pointer}button:hover{background:#194ba9}code{display:inline-block;max-width:100%;overflow-wrap:anywhere;background:#edf3fd;padding:8px 12px;border-radius:6px}li{margin:16px 0}li form{display:inline-block;margin:4px 10px;padding:8px}@media(max-width:650px){main{margin:12px;padding:22px}h1{font-size:23px}}"""
_PAGE_CSS += "textarea{display:block;width:100%;padding:12px;border:1px solid #b9c8dc;border-radius:7px;font:16px/1.5 monospace;overflow-wrap:anywhere;resize:vertical}button:disabled{opacity:.65;cursor:wait}:focus-visible{outline:3px solid #245dce;outline-offset:3px}"
_PAGE_CSS += "button.danger{background:#b3372d}button.danger:hover{background:#8f2a20}"
_PAGE_CSS += """ :root{--bg:#F6F0E1;--surface:#FFFCF5;--ink:#2A2418;--ink-soft:#6B6254;--ink-faint:#9A9080;--line:rgba(42,36,24,.12);--brand:#C45C26;--brand-ink:#FFF8F0;--ok:#2F6B4F;--ok-soft:#E5F0E9;--danger:#B42318;--danger-soft:#F8E8E6;--radius:18px;--ease:cubic-bezier(.22,1,.36,1)}
html{min-height:100%;background:var(--bg)}
body{min-height:100vh;margin:0;padding:0;background:var(--bg);color:var(--ink);font:16px/1.6 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{width:100%;max-width:390px;height:100vh;height:100dvh;min-height:0;margin:0 auto;padding:0 18px 20px;background:var(--bg);border:0;border-radius:0;box-shadow:none;display:flex;flex-direction:column;overflow:hidden;animation:page-rise .42s var(--ease) both}
@keyframes page-rise{from{opacity:0;transform:translateY(10px) scale(.99)}to{opacity:1;transform:none}}
h1{height:52px;flex:0 0 auto;display:flex;align-items:center;margin:0 -2px 4px;font-size:16px;line-height:1.25;letter-spacing:0;font-weight:700}
h2{margin:2px 0 0;font-size:28px;line-height:1.15;letter-spacing:-.03em;font-weight:750}
p{margin:0;color:var(--ink-soft)}
.screen-content{display:flex;min-height:0;flex:1 1 auto;flex-direction:column;gap:14px;padding:4px 0 12px;overflow-y:auto;overscroll-behavior:contain}.eyebrow{margin:0;color:var(--ink-faint);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}.hero{margin:0;font-size:28px;line-height:1.15;letter-spacing:-.03em;font-weight:750}.lede{margin:0;color:var(--ink-soft);font-size:14px;line-height:1.6}.muted{color:var(--ink-soft);font-size:13px}
a{color:#8A4B24;text-decoration:none;text-underline-offset:3px}a:hover{text-decoration:underline}
.user-nav{margin:4px 0 4px}.user-nav ul{display:flex;flex-wrap:wrap;gap:8px;list-style:none;padding:0;margin:0}.user-nav li{margin:0}
.user-nav a{display:inline-flex;min-height:40px;align-items:center;padding:7px 12px;border:1px solid var(--line);border-radius:999px;background:rgba(255,252,245,.72);color:var(--ink-soft);font-size:14px;font-weight:650;transition:background .18s var(--ease),transform .18s var(--ease)}
.user-nav a:hover{background:var(--surface);text-decoration:none;transform:translateY(-1px)}.user-nav li[aria-current="page"] a{background:#efe6d4;color:var(--ink)}
form{margin:0;padding:0;background:transparent;border:0;border-radius:0;box-shadow:none}
form.card,.card{padding:16px;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);box-shadow:0 1px 0 rgba(255,255,255,.6) inset}
form.logout-form{padding:8px 0;margin:18px 0 0;background:transparent;border:0;box-shadow:none}
label{display:flex;flex-direction:column;gap:6px;margin:0 0 12px;color:var(--ink-soft);font-size:13px;font-weight:650}
input:not([type=hidden]):not([type=checkbox]),textarea{display:block;width:100%;max-width:none;padding:0 14px;border:1px solid var(--line);border-radius:14px;background:#fff;color:var(--ink);font:inherit;outline:none;transition:border-color .18s var(--ease),box-shadow .18s var(--ease)}
input:not([type=hidden]):not([type=checkbox]){height:48px}textarea{min-height:112px;padding:10px 12px;line-height:1.45;resize:vertical;font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere}
input:focus-visible,textarea:focus-visible{border-color:rgba(196,92,38,.6);box-shadow:0 0 0 3px rgba(196,92,38,.12)}input[type=checkbox]{accent-color:var(--brand)}
button{display:inline-flex;min-height:48px;align-items:center;justify-content:center;gap:8px;padding:0 16px;border:0;border-radius:14px;background:var(--brand);color:var(--brand-ink);font:inherit;font-weight:700;cursor:pointer;box-shadow:0 8px 20px rgba(196,92,38,.2);transition:transform .18s var(--ease),box-shadow .18s var(--ease),background .18s var(--ease)}
button:hover{background:#AD4D1D;box-shadow:0 10px 24px rgba(196,92,38,.26);transform:translateY(-1px)}button:active{transform:scale(.97)}
button:focus-visible,a:focus-visible{outline:3px solid rgba(196,92,38,.45);outline-offset:3px}button:disabled{opacity:.6;cursor:wait;transform:none}
button.danger{background:var(--danger-soft);color:var(--danger);box-shadow:none}button.danger:hover{background:#f2d8d5}form.logout-form button{background:#efe6d4;color:var(--ink-soft);box-shadow:none}
code{display:inline-block;max-width:100%;overflow-wrap:anywhere;background:#efe6d4;padding:7px 10px;border-radius:10px;color:var(--ink);font:13px/1.5 ui-monospace,Consolas,monospace}
ul:not(.user-nav ul),ol{padding-left:22px}ul:not(.user-nav ul) li,ol li{margin:10px 0}ul:not(.user-nav ul) li{padding:12px 14px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
.invite-history{margin:0;padding:0!important;list-style:none}.invite-history>li{margin:10px 0;padding:12px 14px;list-style:none}
li form{margin:8px 8px 4px 0;padding:0;border:0;background:transparent;box-shadow:none}hr{height:1px;margin:20px 0;border:0;background:var(--line)}
.device-list{display:grid;gap:10px;padding:0!important;list-style:none}.device-list>.device-swipe{position:relative;overflow:hidden;margin:0;padding:0!important;border:0;background:var(--danger-soft);border-radius:16px}
.device-swipe-actions{position:absolute;inset:0 0 0 auto;display:flex;align-items:stretch;width:108px}.device-swipe-actions form{width:100%;margin:0;padding:0;border:0;background:transparent;box-shadow:none;pointer-events:none}
.device-swipe.is-open .device-swipe-actions form{pointer-events:auto}.device-swipe-button{width:100%!important;height:100%;min-height:100%;padding:8px;border-radius:0!important;background:var(--danger-soft)!important;color:var(--danger)!important;box-shadow:none!important;font-size:14px}
.device-swipe-front{position:relative;z-index:1;width:calc(100% - 12px);min-height:66px;padding:14px 16px;border-radius:16px;background:var(--surface);box-shadow:0 0 0 1px var(--line);transform:translateX(0);transition:transform .2s var(--ease);touch-action:pan-y;user-select:none;-webkit-user-select:none}
.device-swipe.is-hold .device-swipe-front{transform:translateX(-32px)}.device-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}.device-head strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:17px;font-weight:750}
.device-state,.device-selected{display:inline-flex;align-items:center;min-height:26px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap}.device-state.online{background:var(--ok-soft);color:var(--ok)}.device-state.offline{background:#F4EBDA;color:#8A6A2F}.device-selected{background:#E5F0E9;color:#2F6B4F}
.device-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}.device-enter{width:100%;margin-top:12px;background:#efe6d4;color:var(--ink);box-shadow:none}.device-offline-hint{margin:10px 0 0;font-size:14px}
.device-refresh{display:inline-flex;width:36px;height:36px;align-items:center;justify-content:center;border-radius:50%;background:var(--brand);color:var(--brand-ink);vertical-align:middle;transition:transform .2s var(--ease)}.device-refresh svg{width:20px;height:20px}.device-refresh:hover{transform:rotate(-24deg);text-decoration:none}.device-refresh:active{transform:rotate(-45deg) scale(.94)}.refresh-caption{color:var(--ink-soft);font-size:14px}
.empty-device{padding:16px!important;border:1px solid var(--line);border-radius:16px;background:var(--surface)}
.stack{display:flex;flex-direction:column;gap:10px;margin-top:auto;padding-top:8px}.btn.primary{width:100%;box-shadow:0 10px 24px rgba(196,92,38,.28)}.btn.secondary,a.btn.secondary{background:#efe6d4;color:var(--ink);box-shadow:none}.btn.ghost{background:transparent;color:var(--ink-soft);box-shadow:none}a.btn{display:inline-flex;min-height:48px;align-items:center;justify-content:center;padding:0 16px;border-radius:14px;font-size:15px;font-weight:700;text-decoration:none}.sticky-actions{position:relative;z-index:2;display:flex;flex:0 0 auto;flex-direction:column;gap:10px;margin:0 -18px;padding:12px 18px max(8px,env(safe-area-inset-bottom));background:var(--bg)}
.screen-content>form[action="/gateway/login"],.screen-content>form[action="/gateway/bindings/create"]{display:flex;flex:1;flex-direction:column;gap:14px}.hero-row{display:flex;align-items:center;justify-content:space-between;gap:12px}.admin-entry{color:var(--ink-soft);font-size:13px;font-weight:650}
.icon-bar{flex-direction:row;justify-content:center;gap:14px;margin-top:auto;padding-top:16px}.icon-action{display:inline-flex;width:48px;height:48px;min-height:48px;align-items:center;justify-content:center;border-radius:16px;background:#efe6d4;color:var(--ink-soft);box-shadow:none}.icon-action svg{width:22px;height:22px}.icon-action.add{background:var(--brand);color:var(--brand-ink);box-shadow:0 10px 24px rgba(196,92,38,.25)}.icon-bar .logout-form{margin:0;padding:0}.icon-bar .logout-form button{width:48px;height:48px;min-height:48px;padding:0;border-radius:16px;background:#efe6d4;color:var(--ink-soft);box-shadow:none}.icon-bar .logout-form svg{width:22px;height:22px}
.field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}.field:last-child{margin-bottom:0}.field label{margin:0;font-size:13px}.check{display:flex;flex-direction:row;align-items:flex-start;gap:10px;padding:12px 4px 4px;color:var(--ink);font-size:14px;font-weight:400}.check input{width:18px;height:18px;flex:0 0 auto;margin:2px 0 0;accent-color:var(--brand)}
.top-nav{display:flex;align-items:center;gap:8px;min-height:44px;flex:0 0 auto}.top-nav>a{display:inline-flex;align-items:center;min-width:44px;min-height:44px;padding:0 8px 0 2px;color:var(--ink);font-size:14px;font-weight:600}.top-nav h1{height:44px;flex:1;min-width:0;margin:0}.copy-card{display:flex;flex-direction:column;gap:12px}.copy-card textarea{background:rgba(42,36,24,.04);border:0;border-radius:10px;font-size:12.5px}.copy-card .ep-big{overflow-wrap:anywhere;font-size:15px;font-weight:750;color:var(--ink)}.ep-card{border-color:rgba(196,92,38,.35);background:#fff8ef}.ep-big{margin:6px 0 0;overflow-wrap:anywhere;font-size:15px;font-weight:750;line-height:1.4;color:var(--ink)}.device-name{margin:0 0 4px;font-size:17px;font-weight:750}
@media(max-width:650px){main{padding:0 18px 20px}h1{height:48px}h2{font-size:26px}.screen-content{gap:12px}.user-nav ul{gap:6px}.user-nav a{min-height:38px;padding:6px 10px;font-size:13px}button{max-width:100%}li form{display:block;margin:8px 0}textarea{font-size:13px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{scroll-behavior:auto!important;animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}"""
_PAGE_CSS_HASH = base64.b64encode(hashlib.sha256(_PAGE_CSS.encode()).digest()).decode()
_DEVICE_LIST_SCRIPT = """(() => {
  "use strict";
  const rows = [...document.querySelectorAll(".device-swipe")];
  const PEEK = 12;
  const OPEN = 96;
  let active = null;
  let holdTimer = null;
  const focusActions = (row, shown) => {
    const actions = row.querySelector(".device-swipe-actions");
    const button = actions && actions.querySelector("button");
    if (actions) actions.setAttribute("aria-hidden", shown ? "false" : "true");
    if (button) button.tabIndex = shown ? 0 : -1;
  };
  const close = (row) => {
    if (!row) return;
    row.classList.remove("is-open", "is-hold");
    focusActions(row, false);
    const front = row.querySelector(".device-swipe-front");
    if (front) front.style.transform = "translateX(0)";
  };
  const setOffset = (row, value) => {
    const front = row.querySelector(".device-swipe-front");
    if (!front) return;
    const bounded = Math.max(-OPEN, Math.min(0, value));
    front.style.transform = `translateX(${Math.round(bounded)}px)`;
    row.classList.toggle("is-open", bounded <= -(OPEN - PEEK));
    focusActions(row, row.classList.contains("is-open"));
  };
  const clearHold = () => { if (holdTimer) clearTimeout(holdTimer); holdTimer = null; };
  document.addEventListener("pointerdown", (event) => {
    const row = event.target.closest(".device-swipe");
    if (!row || event.target.closest("button, input, textarea, select, a")) return;
    if (event.pointerType === "mouse" && event.buttons !== 1) return;
    rows.forEach((item) => { if (item !== row) close(item); });
    active = { row, x: event.clientX, y: event.clientY, start: row.classList.contains("is-open") ? -OPEN : 0, axis: null, moved: false };
    holdTimer = setTimeout(() => {
      if (!active || active.row !== row || active.moved || active.axis === "y") return;
      row.classList.add("is-hold");
      setOffset(row, -32);
    }, 320);
  });
  document.addEventListener("pointermove", (event) => {
    if (!active) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    if (!active.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 6) active.axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? "x" : "y";
    if (active.axis !== "x") { clearHold(); return; }
    clearHold(); active.moved = true;
    if (event.cancelable) event.preventDefault();
    setOffset(active.row, active.start + dx);
  }, { passive: false });
  const finish = () => {
    if (!active) return;
    clearHold();
    const row = active.row;
    const front = row.querySelector(".device-swipe-front");
    const match = front && /-?[0-9]+(?:[.][0-9]+)?/.exec(front.style.transform);
    const offset = match ? Number(match[0]) : 0;
    if (active.moved) {
      if (offset < -OPEN / 2) setOffset(row, -OPEN);
      else close(row);
      row._ignoreClick = true;
      setTimeout(() => { row._ignoreClick = false; }, 280);
    } else if (row.classList.contains("is-hold")) {
      row.classList.remove("is-hold");
      row._ignoreClick = true;
      setTimeout(() => { row._ignoreClick = false; }, 280);
    }
    active = null;
  };
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
  document.addEventListener("click", (event) => {
    const row = event.target.closest(".device-swipe");
    if (!row) { rows.forEach((item) => close(item)); return; }
    if (row._ignoreClick) { event.preventDefault(); event.stopPropagation(); return; }
    if (row.classList.contains("is-open") && !event.target.closest(".device-swipe-actions")) {
      event.preventDefault(); event.stopPropagation(); close(row);
    }
  }, true);
  rows.forEach((row) => focusActions(row, false));
})();"""
_DEVICE_LIST_SCRIPT_HASH = base64.b64encode(hashlib.sha256(_DEVICE_LIST_SCRIPT.encode()).digest()).decode()
_LOGGER = logging.getLogger(__name__)

# This fixed record deliberately is not a real account credential. Verifying a
# submitted password against it still executes the same bounded scrypt work as
# a normal account, removing the obvious "unknown username skipped scrypt"
# timing signal without storing another secret.
_DUMMY_PASSWORD_HASH = PasswordHash(
    salt=b"cc-haha-dummy-v1",
    digest=hashlib.sha256(b"cc-haha gateway dummy digest v1").digest(),
)


class _LoginVerificationBusy(Exception):
    """The bounded scrypt admission queue has no capacity left."""


class _LoginIpRateLimiter:
    """Bounded in-memory token buckets for pre-scrypt source-IP admission."""

    def __init__(
        self,
        *,
        burst: int = _LOGIN_IP_BURST,
        refill_seconds: float = _LOGIN_IP_REFILL_SECONDS,
        max_buckets: int = _LOGIN_IP_BUCKET_LIMIT,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if burst <= 0 or refill_seconds <= 0 or max_buckets <= 0:
            raise ValueError("login IP limiter values must be positive")
        self._burst = burst
        self._refill_seconds = refill_seconds
        self._max_buckets = max_buckets
        self._clock = clock
        self._buckets: OrderedDict[str, tuple[float, float]] = OrderedDict()

    def consume(self, source_ip: str | None) -> tuple[bool, int]:
        """Consume one attempt and return ``(allowed, retry_after_seconds)``."""

        key = source_ip or "<unknown>"
        now = self._clock()
        previous = self._buckets.pop(key, None)
        if previous is None:
            tokens = float(self._burst)
            updated_at = now
        else:
            previous_tokens, updated_at = previous
            elapsed = max(0.0, now - updated_at)
            tokens = min(
                float(self._burst),
                previous_tokens + elapsed / self._refill_seconds,
            )

        if tokens >= 1.0:
            tokens -= 1.0
            allowed = True
            retry_after = 0
        else:
            allowed = False
            retry_after = max(
                1, math.ceil((1.0 - tokens) * self._refill_seconds)
            )
        self._buckets[key] = (tokens, now)
        while len(self._buckets) > self._max_buckets:
            self._buckets.popitem(last=False)
        return allowed, retry_after


class _LoginVerificationGate:
    """Server-wide scrypt gate: two active jobs plus eight FIFO waiters.

    Saturation is a temporary server-capacity condition, so callers map a full
    queue to HTTP 503 rather than conflating it with IP throttling (HTTP 429).
    """

    def __init__(
        self,
        *,
        max_active: int = _LOGIN_VERIFY_CONCURRENCY,
        max_waiting: int = _LOGIN_VERIFY_QUEUE_LIMIT,
    ) -> None:
        if max_active <= 0 or max_waiting < 0:
            raise ValueError("login verification gate values are invalid")
        self._max_active = max_active
        self._max_waiting = max_waiting
        self._active = 0
        self._waiters: deque[asyncio.Future[None]] = deque()
        self._lock = asyncio.Lock()

    @property
    def active(self) -> int:
        return self._active

    @property
    def waiting(self) -> int:
        return sum(not waiter.done() for waiter in self._waiters)

    async def acquire(self) -> bool:
        waiter: asyncio.Future[None] | None = None
        async with self._lock:
            self._discard_cancelled_waiters()
            if self._active < self._max_active:
                self._active += 1
                return True
            if len(self._waiters) >= self._max_waiting:
                return False
            waiter = asyncio.get_running_loop().create_future()
            self._waiters.append(waiter)

        try:
            await waiter
            return True
        except asyncio.CancelledError:
            async with self._lock:
                try:
                    self._waiters.remove(waiter)
                except ValueError:
                    # The waiter already received an active slot. Transfer that
                    # slot onward (or release it) when its task is cancelled.
                    if not waiter.cancelled():
                        self._release_locked()
            raise

    async def release(self) -> None:
        async with self._lock:
            if self._active <= 0:
                raise RuntimeError("login verification gate released without a slot")
            self._release_locked()

    def _discard_cancelled_waiters(self) -> None:
        self._waiters = deque(
            waiter for waiter in self._waiters if not waiter.cancelled()
        )

    def _release_locked(self) -> None:
        while self._waiters:
            waiter = self._waiters.popleft()
            if waiter.cancelled():
                continue
            waiter.set_result(None)
            return
        self._active -= 1


def _urlsafe(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _error_code(error: TunnelError) -> str:
    value = getattr(error, "code", "PROTOCOL_ERROR")
    return str(getattr(value, "value", value))


def _selected_browser_protocols(
    requested: Iterable[str], selected: str | None
) -> tuple[str, ...]:
    """Expose only the subprotocol that the real upstream selected."""

    requested_tuple = tuple(requested)
    if selected is None:
        return ()
    if selected not in requested_tuple:
        raise TunnelError(
            "UPSTREAM_REJECTED",
            "upstream selected an unrequested WebSocket subprotocol",
        )
    return (selected,)


async def _security_headers(
    request: web.Request, response: web.StreamResponse
) -> None:
    """Apply on prepare, before headers of streaming/WS responses hit the wire."""
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    # Suppress external referrers without turning Chromium form Origin into null.
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Permissions-Policy"] = (
        "camera=(), microphone=(), geolocation=(), payment=()"
    )
    response.headers["Cache-Control"] = "no-store"
    if request.path == "/gateway" or request.path.startswith("/gateway/"):
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; form-action 'self'; frame-ancestors 'none'; "
            f"base-uri 'none'; style-src 'sha256-{_PAGE_CSS_HASH}'"
        )
        script_hashes = []
        if response.get("gateway_key_copy_script", False):
            script_hashes.append(KEY_COPY_SCRIPT_HASH)
        if response.get("gateway_confirm_script", False):
            script_hashes.append(CONFIRM_SCRIPT_HASH)
        if response.get("gateway_device_list_script", False):
            script_hashes.append(_DEVICE_LIST_SCRIPT_HASH)
        if script_hashes:
            sources = " ".join(f"'sha256-{value}'" for value in script_hashes)
            response.headers["Content-Security-Policy"] += f"; script-src {sources}"
    if request.secure:
        response.headers["Strict-Transport-Security"] = (
            "max-age=31536000; includeSubDomains"
        )


class GatewayApp:
    """Own the Stage 1 store, tunnel registry, and aiohttp lifecycle."""

    def __init__(
        self, *, data_dir: str | os.PathLike[str],
        public_origin: str | None = None, limits: ProtocolLimits | None = None,
    ) -> None:
        self.canonical_origin = ""
        if public_origin is not None:
            normalized = self._normalized_origin(public_origin)
            if normalized is None:
                raise ValueError("public_origin must be an HTTP(S) origin without credentials or URL suffixes")
            self.canonical_origin = normalized
        self.limits = limits if limits is not None else ProtocolLimits()
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        key_secret = self._load_or_create_secret("key.secret")
        session_secret = self._load_or_create_secret("session.secret")
        csrf_secret = self._load_or_create_secret("csrf.secret")
        if len({key_secret, session_secret, csrf_secret}) != 3:
            raise RuntimeError("gateway secret files must contain distinct values")

        self._csrf_secret = csrf_secret
        self.store = GatewayStore(
            self.data_dir / "gateway.sqlite3",
            SecretSet(key=key_secret, session=session_secret, csrf=csrf_secret),
        )
        self.tunnels = TunnelRegistry()
        self.base_url = ""
        self.device_base_url = ""
        self.device_origin = ""
        self._separate_device = False
        self._binding_redeem_attempts: dict[str, deque[float]] = {}
        self._device_runner: web.AppRunner | None = None
        self._runner: web.AppRunner | None = None
        self._site: web.TCPSite | None = None
        self._active_tunnels: set[GatewayTunnel] = set()
        self._stopped = False
        self._login_ip_limiter = _LoginIpRateLimiter()
        self._password_change_ip_limiter = _LoginIpRateLimiter()
        self._login_verification_gate = _LoginVerificationGate()

        @web.middleware
        async def validate_host(request: web.Request, handler: Any) -> web.StreamResponse:
            expected = self.device_origin if request.app is self.device_app else self.canonical_origin
            hosts = request.headers.getall("Host", [])
            if not expected or len(hosts) != 1:
                return self._error("REQUEST_REJECTED", 403)
            actual = self._normalized_origin(f"{urlsplit(expected).scheme}://{hosts[0]}")
            if actual != expected:
                return self._error("REQUEST_REJECTED", 403)
            return await handler(request)

        @web.middleware
        async def management_errors(request: web.Request, handler: Any) -> web.StreamResponse:
            response = await handler(request)
            if (
                request.path.startswith("/gateway/")
                and self._wants_html(request)
                and request.content_type != "application/json"
                and not request.headers.get("Upgrade")
                and isinstance(response, web.Response)
                and response.status >= 400
            ):
                code = "REQUEST_REJECTED"
                if response.content_type == "application/json":
                    try:
                        code = json.loads(response.text or "{}").get("error", code)
                    except (ValueError, AttributeError):
                        pass
                messages = {
                    "UNAUTHENTICATED": "登录已失效，请重新登录。",
                    "FORBIDDEN": "当前账号没有管理员权限。",
                    "PASSWORD_CHANGE_REQUIRED": "请先修改临时密码，再使用账号功能。",
                    "INVALID_CURRENT_PASSWORD": "当前密码不正确，请返回修改密码页面重试。",
                    "PASSWORD_CONFIRMATION_MISMATCH": "两次输入的新密码不一致，请返回修改密码页面重试。",
                    "INVALID_PASSWORD": "密码需要 12 至 128 个字符且最多 256 个 UTF-8 字节，不能全为空白；新密码不能与当前密码相同。",
                    "USER_CREATE_REJECTED": "创建失败：用户名可能已存在或格式无效，请检查后重试。",
                    "INVALID_KEY_LABEL": "Key 备注最多 200 个字符。",
                    "USER_NOT_FOUND": "未找到该用户，请返回用户管理刷新列表。",
                    "KEY_NOT_FOUND": "未找到可操作的 Key，请返回账号页刷新列表。",
                    "PASSWORD_CHANGE_RATE_LIMITED": "修改密码尝试过于频繁，请稍后重试。",
                    "PASSWORD_CHANGE_BUSY": "服务繁忙，请稍后重试。",
                }
                message = messages.get(code, "请求未完成。请检查输入，或重新登录后重试。")
                result = self._html_document(
                    "操作未完成",
                    f'<p role="alert">{html.escape(message)}</p>'
                    '<p><a href="/gateway/login">返回登录</a> · '
                    '<a href="/gateway/account">返回账号</a> · '
                    '<a href="/gateway/change-password">修改密码</a></p>'
                    '<p><a href="/gateway/admin/users">返回用户管理</a></p>',
                )
                result.set_status(response.status)
                for name in ("Retry-After", "WWW-Authenticate"):
                    if name in response.headers:
                        result.headers[name] = response.headers[name]
                return result
            return response

        self.web_app = web.Application(
            client_max_size=_REQUEST_BODY_LIMIT,
            middlewares=[management_errors, validate_host],
        )
        self.web_app.on_response_prepare.append(_security_headers)
        self.web_app = web.Application(
            client_max_size=_REQUEST_BODY_LIMIT,
            middlewares=[management_errors, validate_host],
        )
        self.web_app.on_response_prepare.append(_security_headers)

        # Web 界面可挂载的前缀：默认根路径与 /gateway 都可用；CC_HAHA_GATEWAY_WEB_PATH
        # 可额外挂到指定前缀（例如 /manage）。隧道与健康检查固定在 /gateway。
        ui_prefixes = ["/gateway"]
        env_path = os.environ.get("CC_HAHA_GATEWAY_WEB_PATH", "").strip("/")
        if env_path and f"/{env_path}" not in ui_prefixes:
            ui_prefixes.append(f"/{env_path}")

        ui_routes: list[web.AbstractResource] = []
        for prefix in ui_prefixes:
            if prefix:
                ui_routes.append(web.get(prefix, self._gateway_entry))
                ui_routes.append(web.get(f"{prefix}/", self._gateway_entry))
            ui_routes.extend([
                    web.get(f"{prefix}/healthz", self._healthz),
                    web.get(f"{prefix}/login", self._login_get),
                    web.post(f"{prefix}/login", self._login_post),
                    web.get(f"{prefix}/setup", self._registration_get),
                    web.post(f"{prefix}/setup", self._registration_post),
                    web.get(f"{prefix}/register", self._registration_get),
                    web.post(f"{prefix}/register", self._registration_post),
                    web.get(f"{prefix}/invite/{{token}}", self._registration_get),
                    web.post(f"{prefix}/invite/{{token}}", self._registration_post),
                    web.post(f"{prefix}/invite/{{token}}/switch", self._invite_switch),
                    web.get(f"{prefix}/forgot-password", self._forgot_password),
                    web.post(f"{prefix}/logout", self._logout),
                    web.get(f"{prefix}/change-password", self._change_password_get),
                    web.post(f"{prefix}/change-password", self._change_password_post),
                    web.get(f"{prefix}/account", self._account),
                    web.get(f"{prefix}/new-device", self._new_device_get),
                    web.post(f"{prefix}/keys/create", self._key_create),
                    web.post(f"{prefix}/bindings/create", self._binding_create),
                    web.post(f"{prefix}/bindings/redeem", self._binding_redeem),
                    web.post(f"{prefix}/keys/self/revoke", self._key_self_revoke),
                    web.post(f"{prefix}/keys/{{key_id}}/revoke", self._key_revoke),
                    web.get(f"{prefix}/admin/users", self._admin_users),
                    web.post(f"{prefix}/admin/users/create", self._admin_user_create),
                    web.post(
                        f"{prefix}/admin/invitations/create",
                        self._invitation_create,
                    ),
                    web.get(f"{prefix}/admin/invitations", self._admin_invitations),
                    web.post(
                        f"{prefix}/admin/invitations/{{invitation_id}}/revoke",
                        self._invitation_revoke,
                    ),
                    web.post(
                        f"{prefix}/admin/users/{{user_id}}/reset-password",
                        self._admin_user_reset_password,
                    ),
                    web.post(
                        f"{prefix}/admin/users/{{user_id}}/delete",
                        self._admin_user_delete,
                    ),
                    web.get(f"{prefix}/devices", self._devices),
                    web.post(f"{prefix}/devices/{{key_id}}/select", self._select_device),
                    web.get(f"{prefix}/client-config", self._client_config),
                ]
            )

        self.web_app.add_routes(
            ui_routes
            + [
                # 隧道端点固定在 /gateway 与旧版 /_gateway 均可（兼容旧客户端）
                web.get("/gateway/v1/tunnels/connect", self._tunnel_connect),
                web.get("/_gateway/v1/tunnels/connect", self._tunnel_connect),
                web.get("/_gateway/healthz", self._healthz),
                web.route("*", "/{tail:.*}", self._proxy),
            ]
        )

        self.device_app = web.Application(client_max_size=_REQUEST_BODY_LIMIT, middlewares=[validate_host])
        self.device_app.on_response_prepare.append(_security_headers)
        self.device_app.add_routes([
            web.get("/gateway/healthz", self._healthz),
            web.get("/_gateway/healthz", self._healthz),
            # Provisioning endpoints live on the device origin too, since the
            # desktop tunnel client connects there when ports are separated.
            web.post("/gateway/bindings/redeem", self._binding_redeem),
            web.post("/gateway/keys/self/revoke", self._key_self_revoke),
            web.get("/gateway/v1/tunnels/connect", self._tunnel_connect),
            web.get("/_gateway/v1/tunnels/connect", self._tunnel_connect),
            web.route("*", "/{tail:.*}", self._device_not_found),
        ])

    def _load_or_create_secret(self, filename: str) -> bytes:
        path = self.data_dir / filename
        try:
            descriptor = os.open(
                path,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                0o600,
            )
        except FileExistsError:
            value = path.read_bytes()
        else:
            value = secrets.token_bytes(_SECRET_BYTES)
            try:
                with os.fdopen(descriptor, "wb") as stream:
                    stream.write(value)
                    stream.flush()
                    os.fsync(stream.fileno())
            except BaseException:
                path.unlink(missing_ok=True)
                raise
        if len(value) != _SECRET_BYTES:
            raise RuntimeError(f"invalid gateway secret file: {filename}")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return value

    async def create_user(
        self,
        *,
        username: str,
        password: str,
        is_admin: bool = False,
        must_change_password: bool = False,
        temporary_password_expires_at: float | None = None,
    ) -> User:
        return await asyncio.to_thread(
            self.store.create_user,
            username,
            password,
            is_admin=is_admin,
            must_change_password=must_change_password,
            temporary_password_expires_at=temporary_password_expires_at,
        )

    async def create_access_key(
        self, *, owner_username: str, label: str | None = None
    ) -> str:
        user = await asyncio.to_thread(
            self.store.get_user_by_username, owner_username
        )
        if user is None:
            raise ValueError("owner does not exist")
        created = await asyncio.to_thread(
            self.store.create_access_key, user.id, label
        )
        return created.token

    async def start(
        self, *, host: str = "127.0.0.1", port: int = 0,
        ssl_context: ssl.SSLContext | None = None,
        device_host: str = "127.0.0.1", device_port: int | None = None,
        device_public_origin: str | None = None,
    ) -> None:
        if self._stopped:
            raise RuntimeError("GatewayApp cannot be restarted after stop()")
        if self._runner is not None:
            raise RuntimeError("GatewayApp is already running")
        validate_transport_scheme(self.canonical_origin, ssl_context)
        self._separate_device = device_port is not None
        if device_public_origin:
            self.device_origin = self._normalized_origin(device_public_origin) or ""
            if not self.device_origin:
                raise ValueError("Invalid device public origin")
        validate_transport_scheme(self.device_origin, ssl_context)
        # The proxy forwards Content-Encoding/Length with the original representation.
        runner = web.AppRunner(
            self.web_app, access_log=None, handler_cancellation=True,
            auto_decompress=False,
        )
        await runner.setup()
        site = web.TCPSite(runner, host=host, port=port, ssl_context=ssl_context)
        try:
            await site.start()
        except BaseException:
            await runner.cleanup()
            raise
        addresses = runner.addresses
        if not addresses:
            await runner.cleanup()
            raise RuntimeError("gateway did not bind a listening address")
        bound_host, bound_port = addresses[0][:2]
        display_host = f"[{bound_host}]" if ":" in bound_host else bound_host
        self._runner = runner
        self._site = site
        scheme = "https" if ssl_context is not None else "http"
        self.base_url = f"{scheme}://{display_host}:{bound_port}"
        if not self.canonical_origin:
            self.canonical_origin = self._normalized_origin(self.base_url) or ""

        self.device_base_url = self.base_url
        if not self._separate_device:
            self.device_origin = self.canonical_origin
            return
        device_runner = web.AppRunner(self.device_app, access_log=None, handler_cancellation=True,
                                     auto_decompress=False)
        self._device_runner = device_runner
        try:
            await device_runner.setup()
            device_site = web.TCPSite(device_runner, host=device_host, port=device_port, ssl_context=ssl_context)
            await device_site.start()
            bound_host, bound_port = device_runner.addresses[0][:2]
            display_host = f"[{bound_host}]" if ":" in bound_host else bound_host
            self.device_base_url = f"{scheme}://{display_host}:{bound_port}"
            if not self.device_origin:
                self.device_origin = self._normalized_origin(self.device_base_url) or ""
        except BaseException:
            await self.stop()
            raise

    async def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        tunnels = tuple(self._active_tunnels)
        if tunnels:
            await asyncio.gather(
                *(tunnel.close() for tunnel in tunnels), return_exceptions=True
            )
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None
            self._site = None
        if self._device_runner is not None:
            await self._device_runner.cleanup()
            self._device_runner = None
        await asyncio.to_thread(self.store.close)

    async def _device_not_found(self, request: web.Request) -> web.StreamResponse:
        # The public device origin is also used for the desktop card's browser
        # login URL and QR code. Redirect browser navigations to the canonical
        # web origin while keeping other unknown device/API paths as NOT_FOUND.
        if request.path in {"/", "/gateway/login"} and request.method in {"GET", "HEAD"}:
            return web.Response(
                status=303,
                headers={"Location": f"{self.canonical_origin}/gateway/login"},
            )
        return self._error("NOT_FOUND", 404)

    async def _healthz(self, request: web.Request) -> web.Response:
        return web.json_response({"status": "ok"})

    def _issue_login_csrf(self) -> str:
        timestamp = str(int(time.time()))
        nonce = _urlsafe(secrets.token_bytes(24))
        payload = f"v1.{timestamp}.{nonce}"
        signature = _urlsafe(
            hmac.new(
                self._csrf_secret, payload.encode("ascii"), hashlib.sha256
            ).digest()
        )
        return f"{payload}.{signature}"

    def _verify_login_csrf(self, token: object) -> bool:
        if not isinstance(token, str) or len(token) > 256:
            return False
        try:
            version, timestamp_text, nonce, signature = token.split(".", 3)
            timestamp = int(timestamp_text)
        except (TypeError, ValueError):
            return False
        if version != "v1" or not nonce:
            return False
        age = int(time.time()) - timestamp
        if age < 0 or age > _LOGIN_CSRF_TTL_SECONDS:
            return False
        payload = f"{version}.{timestamp_text}.{nonce}"
        expected = _urlsafe(
            hmac.new(
                self._csrf_secret, payload.encode("ascii"), hashlib.sha256
            ).digest()
        )
        return hmac.compare_digest(signature, expected)

    def _local_setup_request(self, request: web.Request) -> bool:
        try:
            local = request.transport.get_extra_info("sockname")[0]
            return ipaddress.ip_address(request.remote).is_loopback and ipaddress.ip_address(local).is_loopback and ipaddress.ip_address(urlsplit(self.canonical_origin).hostname).is_loopback
        except (ValueError, TypeError, AttributeError):
            return False

    async def _registration_get(self, request: web.Request) -> web.Response:
        bootstrap = request.path.endswith("/setup")
        if bootstrap and (not self._local_setup_request(request) or await asyncio.to_thread(self.store.list_users)):
            return self._error("SETUP_CLOSED", 403)
        invitation = request.match_info.get("token") or request.query.get("invitation", "")
        if not bootstrap and invitation:
            state = await asyncio.to_thread(
                self.store.registration_invitation_state, invitation
            )
            if state != "available":
                labels = {
                    "used": ("邀请已被使用", "请向管理员再要一条新的邀请链接。"),
                    "expired": ("邀请已过期", "请向管理员再要一条新的邀请链接。"),
                    "revoked": ("邀请已注销", "请向管理员再要一条新的邀请链接。"),
                }
                title, detail = labels.get(
                    state, ("邀请链接无效", "请检查链接，或向管理员再要一条新的邀请链接。")
                )
                return self._html_document(
                    title,
                    f'<p>{detail}</p><p><a href="/gateway/login">返回登录</a></p>',
                    back_href="/gateway/login",
                )
            authenticated = await self._authenticated_user(request)
            if authenticated is not None:
                _, session, user = authenticated
                csrf = await self._session_csrf_for_page(request, authenticated[0])
                if csrf is None:
                    return self._error("UNAUTHENTICATED", 401)
                safe_user = html.escape(user.username)
                safe_token = html.escape(invitation, quote=True)
                return self._html_document(
                    "打开注册邀请",
                    f'<p class="eyebrow">当前账号：{safe_user}</p>'
                    '<h2 class="hero">这条邀请用于新建账号</h2>'
                    '<p class="lede">继续注册前需要退出当前账号。邀请链接此时不会被消耗。</p>'
                    f'<form method="post" action="/gateway/invite/{safe_token}/switch">'
                    f'<input type="hidden" name="csrf_token" value="{html.escape(csrf, quote=True)}">'
                    '<button class="btn primary" type="submit">退出并注册</button></form>'
                    f'<a class="btn secondary" href="/gateway/{"admin/invitations" if user.is_admin else "devices"}">留在当前账号</a>',
                    back_href="/gateway/devices",
                )
        issued = self._issue_login_csrf()
        title = "首次管理员注册" if bootstrap else ("创建你的账号" if invitation else "邀请注册")
        hint = "输入本机启动窗口显示的初始化令牌（15 分钟内有效）。" if bootstrap else (
            "创建你的新账号。邀请链接只能新建账号，不能登录或覆盖已有账号。"
            if invitation else "请输入管理员提供的一次性邀请码。"
        )
        safe_invitation = html.escape(invitation, quote=True)
        invitation_field = (
            f'<input type="hidden" name="invitation_token" value="{safe_invitation}">'
            if invitation else '<label>邀请码 <input name="invitation_token" autocomplete="off" required></label>'
        )
        response = self._html_document(title, f'''<p>{hint}</p><form method="post" action="{request.path}">
<input type="hidden" name="csrf_token" value="{html.escape(issued, quote=True)}">
{('<label>初始化令牌 <input name="invitation_token" autocomplete="off" required></label>' if bootstrap else invitation_field)}
<label>用户名 <input name="username" autocomplete="username" maxlength="128" required></label>
<label>密码 <input type="password" name="password" autocomplete="new-password" minlength="12" required></label>
<label>确认密码 <input type="password" name="password_confirm" autocomplete="new-password" minlength="12" required></label>
<p>密码至少 12 个字符。注册信息在服务端校验。</p><button type="submit">注册账号</button></form><p><a href="/gateway/login">返回登录</a></p>''')
        self._set_login_csrf_cookie(request, response, issued)
        return response

    async def _registration_post(self, request: web.Request) -> web.Response:
        bootstrap = request.path.endswith("/setup")
        if bootstrap and not self._local_setup_request(request):
            return self._error("SETUP_CLOSED", 403)
        if not self._same_origin(request):
            return self._error("REQUEST_REJECTED", 403)
        payload = await self._request_payload(request)
        token = payload.get("csrf_token") if payload else None
        cookie = request.cookies.get(self._login_csrf_cookie_name(request))
        if not isinstance(token, str) or not isinstance(cookie, str) or not hmac.compare_digest(token, cookie) or not self._verify_login_csrf(token):
            return self._error("REQUEST_REJECTED", 403)
        allowed, retry = self._login_ip_limiter.consume(request.remote)
        if not allowed:
            return self._error("LOGIN_RATE_LIMITED", 429, headers={"Retry-After": str(retry)})
        if not await self._login_verification_gate.acquire():
            return self._error("LOGIN_BUSY", 503)
        try:
            username, password = (payload.get(k) for k in ("username", "password"))
            password_confirm = payload.get("password_confirm")
            invitation = request.match_info.get("token") or payload.get("invitation_token")
            if not all(isinstance(v, str) for v in (username, password, invitation)):
                return self._error("REGISTRATION_REJECTED", 400)
            if password_confirm is not None and password != password_confirm:
                raise ValueError("password confirmation mismatch")
            user = await asyncio.to_thread(self.store.register_invited_user, invitation, username, password, bootstrap=bootstrap)
        except (ValueError, TypeError, UnicodeError, OwnershipError) as registration_error:
            if self._wants_html(request):
                state = await asyncio.to_thread(self.store.registration_invitation_state, invitation or "")
                title, detail = {
                    "used": ("邀请已被使用", "请向管理员再要一条新的邀请链接。"),
                    "expired": ("邀请已过期", "请向管理员再要一条新的邀请链接。"),
                    "revoked": ("邀请已注销", "请向管理员再要一条新的邀请链接。"),
                }.get(state, ("注册未完成", "用户名可能已被占用，或密码不符合要求。请换一个新用户名；本次失败不会消耗邀请。"))
                if state == "available" and str(registration_error) == "username already exists":
                    title, detail = "用户名已被占用", "邀请码只能用来创建新账号，不能登录或覆盖已有账号。请换一个新用户名；本次失败不会消耗邀请。"
                elif state == "available" and str(registration_error) == "password confirmation mismatch":
                    title, detail = "两次密码不一致", "请重新输入相同的密码。本次失败不会消耗邀请。"
                password_hint = " 密码至少 12 个字符。" if title == "注册未完成" else ""
                return self._html_document(title, f'<p>{detail}{password_hint}</p><p><a href="{html.escape(request.path, quote=True)}">返回注册</a></p>')
            return self._error("REGISTRATION_REJECTED", 400)
        finally:
            await self._login_verification_gate.release()
        await self._record_audit(actor_user_id=user.id, action="user.create", target_id=str(user.id), source_ip=request.remote)
        response = self._html_document("账号已创建", '<p>欢迎加入。下次请使用你刚设置的账号和密码登录。</p><p><a href="/gateway/login">前往登录</a></p>')
        self._clear_login_csrf_cookie(request, response)
        return response

    async def _invite_switch(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(request)
        if error is not None:
            return error
        assert authenticated is not None
        token = request.match_info.get("token", "")
        state = await asyncio.to_thread(self.store.registration_invitation_state, token)
        if state != "available":
            return web.Response(status=303, headers={"Location": "/gateway/invite/" + quote(token, safe="")})
        await asyncio.to_thread(self.store.revoke_session, authenticated[0])
        await self._record_audit(
            actor_user_id=authenticated[2].id, action="session.logout",
            target_id=str(authenticated[2].id), source_ip=request.remote,
        )
        response = web.Response(status=303, headers={"Location": "/gateway/invite/" + quote(token, safe="")})
        self._clear_auth_cookies(request, response)
        return response

    async def _forgot_password(self, request: web.Request) -> web.Response:
        return self._html_document(
            "忘记密码",
            '<h2 class="hero">请联系管理员重置密码</h2><p class="lede">管理员无法查看旧密码，只能为你生成一次性临时密码。</p>'
            '<p><a href="/gateway/login">返回登录</a></p>',
            back_href="/gateway/login",
        )

    async def _invitation_create(self, request: web.Request) -> web.Response:
        authenticated, payload, error = await self._mutation_context(request, require_admin=True)
        if error is not None:
            return error
        assert authenticated is not None and payload is not None
        alias = payload.get("alias", "邀请")
        duration = payload.get("duration_hours", "24")
        try:
            if not isinstance(alias, str) or not alias.strip() or len(alias.strip()) > 120:
                raise ValueError
            if duration not in ("24", "48", "72", 24, 48, 72):
                raise ValueError
            expires_in = int(duration) * 3600
        except (ValueError, TypeError):
            return self._error("INVALID_INVITATION", 400)
        if not self.canonical_origin:
            return self._error("PUBLIC_ORIGIN_REQUIRED", 503)
        token = await asyncio.to_thread(
            self.store.create_registration_invitation,
            authenticated[2].id, alias=alias, expires_in=expires_in,
        )
        invitation_id = await asyncio.to_thread(self.store.registration_invitation_id, token)
        link = f"{self.canonical_origin}/gateway/invite/{quote(token, safe='')}"
        await self._record_audit(
            actor_user_id=authenticated[2].id, action="invitation.create",
            target_id=invitation_id, source_ip=request.remote,
        )
        if not self._wants_html(request):
            return web.json_response(
                {"invitation_token": token, "invitation_url": link,
                 "alias": alias.strip(), "expires_in": expires_in},
                status=201, headers={"Cache-Control": "no-store"},
            )
        return self._html_document(
            "邀请链接已创建",
            f'<p>邀请对象：{html.escape(alias.strip())} · {int(duration)} 小时内有效。链接仅显示这一次。</p>'
            + self._one_time_copyable(link, "邀请链接")
            + f'<p><a href="{html.escape(link, quote=True)}">打开预览</a>。打开预览不会消耗邀请。</p>'
            '<p>请复制后安全发给对方。注册链接令牌只保存为摘要，离开此页后不能再次查看。</p>'
            '<p><a href="/gateway/admin/invitations">查看邀请管理</a></p>',
            key_copy=True,
        )

    async def _admin_invitations(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        if user.must_change_password:
            return self._error("PASSWORD_CHANGE_REQUIRED", 403)
        if not user.is_admin:
            return self._error("FORBIDDEN", 403)
        csrf = await self._session_csrf_for_page(request, session_token)
        if csrf is None:
            return self._error("UNAUTHENTICATED", 401)
        invitations = await asyncio.to_thread(self.store.list_registration_invitations, user.id)
        if not self._wants_html(request):
            rows = []
            for row in invitations:
                used_user = await asyncio.to_thread(self.store.get_user, row.used_by) if row.used_by else None
                rows.append({
                    "id": row.invitation_id, "alias": row.alias,
                    "created_at": row.created_at, "expires_at": row.expires_at,
                    "used_at": row.used_at, "used_by": used_user.username if used_user else None,
                    "revoked_at": row.revoked_at,
                })
            return web.json_response(
                {"invitations": rows, "csrf_token": csrf},
                headers={"X-CSRF-Token": csrf, "Cache-Control": "no-store"},
            )
        safe_csrf = html.escape(csrf, quote=True)
        rows = []
        now = time.time()
        for row in invitations:
            created_at = time.strftime("%Y-%m-%d %H:%M", time.localtime(row.created_at))
            expires_at = time.strftime("%Y-%m-%d %H:%M", time.localtime(row.expires_at))
            used_user = await asyncio.to_thread(self.store.get_user, row.used_by) if row.used_by else None
            if row.used_at is not None:
                status = "已使用" + (f" · {html.escape(used_user.username)}" if used_user else "")
            elif row.revoked_at is not None:
                status = "已注销"
            elif row.expires_at <= now:
                status = "已过期"
            else:
                status = "待使用"
            revoke = ""
            if status == "待使用":
                safe_id = html.escape(row.invitation_id, quote=True)
                revoke = (
                    f'<form method="post" action="/gateway/admin/invitations/{safe_id}/revoke" '
                    'data-confirm="注销后此邀请链接将立即失效。确定继续吗？">'
                    f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                    '<button class="danger" type="submit">注销邀请</button></form>'
                )
            rows.append(
                f'<li><strong>{html.escape(row.alias or "未命名邀请")}</strong> — {status}'
                f'<p>创建于 {created_at} · 有效至 {expires_at}</p>{revoke}</li>'
            )
        return self._html_document(
            "邀请码管理",
            '<p>链接只在创建后显示一次。这里保留别名、状态与使用账号，不保存可恢复的链接令牌。</p>'
            '<p><a href="/gateway/admin/users">返回用户管理</a> · <a href="/gateway/devices">我的设备</a></p>'
            f'<ul class="invite-history">{"".join(rows) or "<li>还没有邀请记录。</li>"}</ul>',
            confirm_revoke=True, back_href="/gateway/admin/users",
        )

    async def _invitation_revoke(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(request, require_admin=True)
        if error is not None:
            return error
        assert authenticated is not None
        invitation_id = request.match_info.get("invitation_id", "")
        revoked = await asyncio.to_thread(
            self.store.revoke_registration_invitation, invitation_id, authenticated[2].id
        )
        if revoked:
            await self._record_audit(
                actor_user_id=authenticated[2].id, action="invitation.revoke",
                target_id=invitation_id, source_ip=request.remote,
            )
        if self._wants_html(request):
            return web.Response(status=303, headers={"Location": "/gateway/admin/invitations"})
        return web.Response(status=204 if revoked else 404)

    async def _login_get(self, request: web.Request) -> web.Response:
        issued_token = self._issue_login_csrf()
        token = html.escape(issued_token, quote=True)
        next_path = request.query.get("next", "")
        if not re.fullmatch(r"/device/cgk_[A-Za-z0-9_-]{16,64}/", next_path):
            next_path = ""
        safe_next = html.escape(next_path, quote=True)
        response = self._html_document("登录", f'''<p class="eyebrow">账号</p>
<h2 class="hero">进入你的远程电脑</h2><p class="lede">登录后选择一台在线电脑，直接进入 cc-haha。</p>
<form method="post" action="/gateway/login">
<input type="hidden" name="csrf_token" value="{token}">
<input type="hidden" name="next" value="{safe_next}">
<div class="card">
<label>用户名<input name="username" autocomplete="username" required></label>
<label>密码<input type="password" name="password" autocomplete="current-password" required></label>
<label class="check"><input type="checkbox" name="remember_me" value="1" checked><span>记住本机登录<br><span class="muted">此浏览器保持登录 7 天。退出、改密或管理员重置后立即失效；公用设备请取消勾选。</span></span></label>
</div><div class="stack"><button class="btn primary" type="submit">登录</button>
<a class="btn secondary" href="/gateway/register">使用邀请码注册账号</a></div>
<p class="muted"><a href="/gateway/forgot-password">忘记密码</a> · <a href="/gateway/setup">首次管理员注册</a></p></form>''')
        self._set_login_csrf_cookie(request, response, issued_token)
        return response

    async def _login_post(self, request: web.Request) -> web.Response:
        if not self._same_origin(request):
            return self._error("REQUEST_REJECTED", 403)
        try:
            form = await request.post()
        except (ValueError, web.HTTPRequestEntityTooLarge):
            return self._error("REQUEST_REJECTED", 403)
        submitted_csrf = form.get("csrf_token")
        login_csrf_name = self._login_csrf_cookie_name(request)
        cookie_csrf = request.cookies.get(login_csrf_name)
        cookie_matches = (
            isinstance(submitted_csrf, str)
            and isinstance(cookie_csrf, str)
            and hmac.compare_digest(submitted_csrf, cookie_csrf)
        )
        if not cookie_matches or not self._verify_login_csrf(submitted_csrf):
            return self._error("REQUEST_REJECTED", 403)
        allowed, retry_after = self._login_ip_limiter.consume(request.remote)
        if not allowed:
            return self._error(
                "LOGIN_RATE_LIMITED",
                429,
                headers={"Retry-After": str(retry_after)},
            )
        username = form.get("username")
        password = form.get("password")
        if not isinstance(username, str) or not isinstance(password, str):
            return self._login_failed()
        try:
            result = await self._authenticate_login(username, password)
        except _LoginVerificationBusy:
            return self._error(
                "LOGIN_BUSY",
                503,
                headers={"Retry-After": str(_LOGIN_BUSY_RETRY_SECONDS)},
            )
        if not result.success or result.user is None:
            return self._login_failed()
        try:
            created = await asyncio.to_thread(
                self._create_session_after_authentication, result.user, form.get("remember_me") == "1"
            )
        except AuthenticationError:
            return self._login_failed()
        session_name, _ = self._cookie_names(request)
        previous_session = request.cookies.get(session_name)
        if previous_session:
            await asyncio.to_thread(self.store.revoke_session, previous_session)
        if result.user.must_change_password:
            destination = "/gateway/change-password"
        else:
            next_path = form.get("next", "")
            destination = next_path if isinstance(next_path, str) and re.fullmatch(r"/device/cgk_[A-Za-z0-9_-]{16,64}/", next_path) else "/gateway/devices"
        response = web.Response(
            status=303, headers={"Location": destination}
        )
        self._set_auth_cookies(
            request, response, created.token, created.csrf_token,
            max_age=604800 if form.get("remember_me") == "1" else None
        )
        if destination.startswith("/device/"):
            device_session = await asyncio.to_thread(self._create_device_session, created.token)
            self._set_device_session_cookie(request, response, destination.split("/")[2], device_session.token,
                                            remembered=form.get("remember_me") == "1")
        self._clear_login_csrf_cookie(request, response)
        await self._record_audit(
            actor_user_id=result.user.id,
            action="session.login",
            target_id=str(result.user.id),
            source_ip=request.remote,
        )
        return response

    def _create_session_after_authentication(self, user: User, remembered: bool = False) -> object:
        """Create a session only for the password version just authenticated.

        Stage 2 stores accept ``expected_password_version`` and enforce the
        comparison in their transaction.  The lock-based branch keeps this app
        compatible with a Stage 1 store while preserving the same atomic
        version-check property.
        """

        create_session = self.store.create_session
        if "expected_password_version" in inspect.signature(create_session).parameters:
            return create_session(
                user.id,
                expected_password_version=user.password_version,
                **({"remembered": True, "ttl_seconds": 604800} if remembered else {}),
            )

        store_lock = getattr(self.store, "_lock", None)
        if store_lock is None:
            raise AuthenticationError("credentials changed during login")
        with store_lock:
            current = self.store.get_user(user.id)
            if (
                current is None
                or current.password_version != user.password_version
            ):
                raise AuthenticationError("credentials changed during login")
            return create_session(user.id)

    async def _authenticate_login(
        self, username: str, password: str
    ) -> LoginResult:
        """Run one real or dummy password check through bounded admission.

        ``GatewayStore.authenticate_user`` remains authoritative and is always
        called, preserving its persistent per-account failure count/cooldown.
        """

        known_user = await asyncio.to_thread(
            self.store.get_user_by_username, username
        )
        if not await self._login_verification_gate.acquire():
            raise _LoginVerificationBusy
        try:
            if known_user is None:
                await asyncio.to_thread(
                    verify_password, password, _DUMMY_PASSWORD_HASH
                )
            return await asyncio.to_thread(
                self.store.authenticate_user, username, password
            )
        finally:
            await self._login_verification_gate.release()

    @staticmethod
    def _login_failed() -> web.Response:
        return web.Response(
            status=401,
            text="Invalid username or password",
            content_type="text/plain",
        )

    @staticmethod
    def _cookie_names(request: web.Request) -> tuple[str, str]:
        if request.secure:
            return _SESSION_COOKIE_SECURE, _CSRF_COOKIE_SECURE
        return _SESSION_COOKIE_HTTP, _CSRF_COOKIE_HTTP

    @staticmethod
    def _login_csrf_cookie_name(request: web.Request) -> str:
        if request.secure:
            return _LOGIN_CSRF_COOKIE_SECURE
        return _LOGIN_CSRF_COOKIE_HTTP

    def _set_login_csrf_cookie(
        self,
        request: web.Request,
        response: web.StreamResponse,
        token: str,
    ) -> None:
        response.set_cookie(
            self._login_csrf_cookie_name(request),
            token,
            path="/",
            secure=request.secure,
            httponly=True,
            samesite="Strict",
            max_age=_LOGIN_CSRF_TTL_SECONDS,
        )

    def _clear_login_csrf_cookie(
        self, request: web.Request, response: web.StreamResponse
    ) -> None:
        response.set_cookie(
            self._login_csrf_cookie_name(request),
            "",
            max_age=0,
            expires="Thu, 01 Jan 1970 00:00:00 GMT",
            path="/",
            secure=request.secure,
            httponly=True,
            samesite="Strict",
        )

    def _set_auth_cookies(
        self,
        request: web.Request,
        response: web.StreamResponse,
        session_token: str,
        csrf_token: str,
        *, max_age: int | None = None,
    ) -> None:
        session_name, csrf_name = self._cookie_names(request)
        common = {
            "path": "/",
            "secure": request.secure,
            "samesite": "Lax",
            "max_age": max_age,
        }
        response.set_cookie(
            session_name, session_token, httponly=True, **common
        )
        response.set_cookie(
            csrf_name, csrf_token, httponly=False, **common
        )

    def _clear_auth_cookies(
        self, request: web.Request, response: web.StreamResponse
    ) -> None:
        session_name, csrf_name = self._cookie_names(request)
        response.set_cookie(
            session_name,
            "",
            max_age=0,
            expires="Thu, 01 Jan 1970 00:00:00 GMT",
            path="/",
            secure=request.secure,
            httponly=True,
            samesite="Lax",
        )
        response.set_cookie(
            csrf_name,
            "",
            max_age=0,
            expires="Thu, 01 Jan 1970 00:00:00 GMT",
            path="/",
            secure=request.secure,
            httponly=False,
            samesite="Lax",
        )

    def _create_device_session(self, token: str) -> object:
        # Derive a separately revocable browser session without extending its
        # parent's absolute or idle lifetime. Password resets still revoke it.
        with self.store._lock:
            parent = self.store.verify_session(token)
            if parent is None:
                raise AuthenticationError("session is not active")
            deadline = min(parent.expires_at, parent.idle_expires_at or parent.expires_at)
            ttl = max(1, int(deadline - self.store._clock()))
            return self.store.create_session(parent.user_id, ttl_seconds=ttl,
                                             expected_password_version=parent.password_version,
                                             remembered=True)

    @staticmethod
    def _set_device_session_cookie(request: web.Request, response: web.StreamResponse,
                                   device_id: str, token: str, *, remembered: bool) -> None:
        response.set_cookie(GatewayApp._device_cookie_name(request, device_id), token, path="/",
                            secure=request.secure, httponly=True, samesite="Lax",
                            max_age=604800 if remembered else None)

    @staticmethod
    def _device_cookie_name(request: web.Request, device_id: str) -> str:
        prefix = "__Secure-cc_haha_device_" if request.secure else "cc_haha_device_http_"
        return prefix + device_id

    async def _authenticated_session(
        self, request: web.Request
    ) -> tuple[str, Session] | None:
        session_name, _ = self._cookie_names(request)
        device_path = re.match(r"^/device/(cgk_[A-Za-z0-9_-]{16,64})/", request.path)
        device_cookie = self._device_cookie_name(request, device_path.group(1)) if device_path else None
        token = request.cookies.get(device_cookie) if device_cookie and device_cookie in request.cookies else request.cookies.get(session_name)
        if not token:
            return None
        session = await asyncio.to_thread(self.store.verify_session, token)
        if session is None:
            return None
        return token, session

    async def _authenticated_user(
        self, request: web.Request
    ) -> tuple[str, Session, User] | None:
        authenticated = await self._authenticated_session(request)
        if authenticated is None:
            return None
        session_token, session = authenticated
        user = await asyncio.to_thread(self.store.get_user, session.user_id)
        if user is None:
            return None
        return session_token, session, user

    @staticmethod
    def _wants_html(request: web.Request) -> bool:
        html_quality = 0.0
        json_quality = 0.0
        for item in request.headers.get("Accept", "").lower().split(","):
            parts = [part.strip() for part in item.split(";")]
            media_type = parts[0]
            quality = 1.0
            for parameter in parts[1:]:
                name, separator, value = parameter.partition("=")
                if separator and name.strip() == "q":
                    try:
                        quality = float(value.strip())
                    except ValueError:
                        quality = 0.0
                    quality = min(1.0, max(0.0, quality))
                    break
            if media_type == "text/html":
                html_quality = max(html_quality, quality)
            elif media_type == "application/json":
                json_quality = max(json_quality, quality)
        # Wildcards and ties keep the API-safe JSON default. Browsers explicitly
        # preferring text/html still receive the minimal management pages.
        return html_quality > 0.0 and html_quality > json_quality

    @staticmethod
    def _user_payload(user: User) -> dict[str, object]:
        return {
            "id": user.id,
            "username": user.username,
            "is_admin": user.is_admin,
            "must_change_password": user.must_change_password,
            "created_at": user.created_at,
        }

    @staticmethod
    def _key_payload(key: AccessKey) -> dict[str, object]:
        return {
            "key_id": key.key_id,
            "label": key.label,
            "created_at": key.created_at,
            "revoked_at": key.revoked_at,
        }

    @staticmethod
    def _one_time_secret(secret: str) -> str:
        return (
            '<p>仅显示本次，离开本页后无法再次查看。请主动展开并安全保存。</p>'
            '<details><summary>展开查看一次性凭据</summary>'
            f'<p><code>{html.escape(secret)}</code></p></details>'
        )

    @staticmethod
    def _one_time_key(secret: str) -> str:
        return (
            '<p>仅显示本次，离开本页后无法再次查看完整密钥。请现在复制并安全保存，不要发给他人。</p>'
            '<label for="access-key-value">接入密钥(Key)</label>'
            '<textarea id="access-key-value" readonly rows="3" spellcheck="false" '
            'autocomplete="off" autocapitalize="off" aria-describedby="key-copy-help key-copy-status">'
            f'{html.escape(secret)}</textarea>'
            '<p id="key-copy-help">将完整密钥粘贴到需要连接的电脑上的 cc-haha 连接配置中。</p>'
            '<button type="button" id="copy-access-key" aria-describedby="key-copy-status">一键复制接入密钥</button>'
            '<p id="key-copy-status" role="status" aria-live="polite" aria-atomic="true"></p>'
            '<noscript><p>浏览器未启用脚本，请选中完整密钥，按 Ctrl+C（Mac 按 Command+C）；手机请长按复制。</p></noscript>'
        )

    @staticmethod
    def _one_time_copyable(secret: str, label: str = "一次性凭据") -> str:
        """带一键复制的通用一次性凭据展示（邀请码、临时密码等）。"""
        safe_label = html.escape(label)
        return (
            '<label for="access-key-value">' + safe_label + '</label>'
            '<textarea id="access-key-value" readonly rows="3" spellcheck="false" '
            'autocomplete="off" autocapitalize="off" aria-describedby="key-copy-status">'
            f'{html.escape(secret)}</textarea>'
            '<p id="key-copy-help">仅显示本次，离开本页后无法再次查看。请现在复制并安全保存，不要发给他人。</p>'
            '<button type="button" id="copy-access-key" aria-describedby="key-copy-status">一键复制</button>'
            '<p id="key-copy-status" role="status" aria-live="polite" aria-atomic="true"></p>'
        )

    @staticmethod
    def _html_document(
        title: str, body: str, *, key_copy: bool = False, confirm_revoke: bool = False,
        device_list: bool = False, back_href: str | None = None,
        sticky_footer: str = "",
    ) -> web.Response:
        safe_title = html.escape(title)
        page_header = (
            f'<nav class="top-nav" aria-label="页面导航"><a href="{html.escape(back_href, quote=True)}">← 返回</a>'
            f'<h1>{safe_title}</h1></nav>'
            if back_href else f"<h1>{safe_title}</h1>"
        )
        scripts = ""
        if key_copy:
            scripts += f"<script>{KEY_COPY_SCRIPT}</script>"
        if confirm_revoke:
            scripts += f"<script>{CONFIRM_SCRIPT}</script>"
        if device_list:
            scripts += f"<script>{_DEVICE_LIST_SCRIPT}</script>"
        document = (
            "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            f"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            f"<title>{safe_title}</title><style>{_PAGE_CSS}</style></head><body><main>{page_header}"
            f'<section class="screen-content">{body}</section>{sticky_footer}</main>'
            + scripts
            + "</body></html>"
        )
        response = web.Response(text=document, content_type="text/html")
        if key_copy:
            response["gateway_key_copy_script"] = True
        if confirm_revoke:
            response["gateway_confirm_script"] = True
        if device_list:
            response["gateway_device_list_script"] = True
        return response

    @staticmethod
    async def _request_payload(request: web.Request) -> dict[str, object] | None:
        try:
            if request.content_type == "application/json":
                payload = await request.json()
                return payload if isinstance(payload, dict) else None
            form = await request.post()
        except (ValueError, TypeError, web.HTTPRequestEntityTooLarge):
            return None
        return {str(key): value for key, value in form.items()}

    async def _session_csrf_for_page(
        self, request: web.Request, session_token: str
    ) -> str | None:
        _, csrf_name = self._cookie_names(request)
        csrf_token = request.cookies.get(csrf_name)
        if not csrf_token:
            return None
        valid = await asyncio.to_thread(
            self.store.verify_csrf, session_token, csrf_token
        )
        return csrf_token if valid else None

    async def _mutation_context(
        self,
        request: web.Request,
        *,
        allow_password_change: bool = False,
        require_admin: bool = False,
        allow_must_change: bool = False,
    ) -> tuple[
        tuple[str, Session, User] | None,
        dict[str, object] | None,
        web.Response | None,
    ]:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return None, None, self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        if user.must_change_password and not (
            allow_password_change or allow_must_change
        ):
            return None, None, self._error("PASSWORD_CHANGE_REQUIRED", 403)
        if require_admin and not user.is_admin:
            return None, None, self._error("FORBIDDEN", 403)
        if not self._same_origin(request):
            return None, None, self._error("REQUEST_REJECTED", 403)
        payload = await self._request_payload(request)
        if payload is None:
            return None, None, self._error("REQUEST_REJECTED", 403)
        header_csrf = request.headers.get("X-CSRF-Token")
        body_csrf = payload.get("csrf_token")
        if header_csrf and isinstance(body_csrf, str) and not hmac.compare_digest(
            header_csrf, body_csrf
        ):
            return None, None, self._error("REQUEST_REJECTED", 403)
        csrf_token = header_csrf or body_csrf
        if not isinstance(csrf_token, str) or not await asyncio.to_thread(
            self.store.verify_csrf, session_token, csrf_token
        ):
            return None, None, self._error("REQUEST_REJECTED", 403)
        return authenticated, payload, None

    async def _record_audit(
        self,
        *,
        actor_user_id: int | None,
        action: str,
        target_id: str | None,
        source_ip: str | None,
    ) -> None:
        target_type = _AUDIT_ACTION_TARGETS.get(action)
        if target_type is None:
            _LOGGER.error(
                "audit write failed action=unsupported exception=ValueError"
            )
            return
        try:
            await asyncio.to_thread(
                self.store.record_audit_event,
                actor_user_id=actor_user_id,
                action=action,
                target_type=target_type,
                target_id=target_id,
                result="success",
                source_ip=source_ip,
            )
        except Exception as error:
            # Never log the exception message, target, source address, request
            # body, or credentials: storage exceptions may echo their inputs.
            _LOGGER.error(
                "audit write failed action=%s exception=%s",
                action,
                type(error).__name__,
            )

    def _user_nav(self, active: str, is_admin: bool = False) -> str:
        """业务导航：生成绑定码 / 修改密码；管理员还有「用户管理」。
        设备列表是默认首页，直接展示，不放进这个菜单。"""
        items = {
            "bind": ("/gateway/new-device", "＋ 生成绑定码"),
            "account": ("/gateway/change-password", "⚙ 修改密码"),
        }
        if is_admin:
            items["admin"] = ("/gateway/admin/users", "👥 用户管理")
        html_items = []
        for name, (href, label) in items.items():
            if name == active:
                html_items.append(f'<li aria-current="page"><strong><a href="{href}">{label}</a></strong></li>')
            else:
                html_items.append(f'<li><a href="{href}">{label}</a></li>')
        return '<nav class="user-nav" aria-label="主要导航"><ul>' + "".join(html_items) + "</ul></nav>"

    def _logout_form(self, csrf_token: str) -> str:
        """带 CSRF 的退出登录表单，供各页面复用。"""
        safe = html.escape(csrf_token, quote=True)
        return (
            '<form class="logout-form" method="post" action="/gateway/logout">'
            f'<input type="hidden" name="csrf_token" value="{safe}">'
            '<button type="submit">退出登录</button></form>'
        )

    async def _gateway_entry(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            destination = "/gateway/login"
        else:
            _, _, user = authenticated
            if user.must_change_password:
                destination = "/gateway/change-password"
            else:
                destination = "/gateway/devices"
        return web.Response(status=303, headers={"Location": destination})

    async def _change_password_get(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        csrf_token = await self._session_csrf_for_page(request, session_token)
        if csrf_token is None:
            return self._error("UNAUTHENTICATED", 401)
        if not self._wants_html(request):
            return web.json_response(
                {"account": self._user_payload(user), "csrf_token": csrf_token},
                headers={"X-CSRF-Token": csrf_token},
            )
        safe_csrf = html.escape(csrf_token, quote=True)
        return self._html_document(
            "修改密码",
            self._user_nav("account", user.is_admin)
            + '<p><a href="/gateway/account">接入密钥与账户</a> · 修改当前密码</p>'
            + "<p>完成修改后，所有旧会话都会失效，请重新登录。</p>"
            '<form method="post" action="/gateway/change-password">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<label>当前密码 <input type="password" name="current_password" autocomplete="current-password" required></label><br>'
            '<p>新密码至少 12 个字符，不能与当前密码相同。</p>'
            '<label>新密码 <input type="password" name="new_password" autocomplete="new-password" minlength="12" required></label><br>'
            '<label>确认新密码 <input type="password" name="confirm_password" autocomplete="new-password" minlength="12" required></label><br>'
            '<button type="submit">修改密码</button></form>',
        )

    async def _change_password_post(self, request: web.Request) -> web.Response:
        authenticated, payload, error = await self._mutation_context(
            request, allow_password_change=True
        )
        if error is not None:
            return error
        assert authenticated is not None and payload is not None
        _, _, user = authenticated
        current_password = payload.get("current_password")
        new_password = payload.get("new_password")
        if not isinstance(current_password, str) or not isinstance(new_password, str):
            return self._error("REQUEST_REJECTED", 403)
        if "confirm_password" in payload and payload["confirm_password"] != new_password:
            return self._error("PASSWORD_CONFIRMATION_MISMATCH", 400)
        allowed, retry_after = self._password_change_ip_limiter.consume(
            request.remote
        )
        if not allowed:
            return self._error(
                "PASSWORD_CHANGE_RATE_LIMITED",
                429,
                headers={"Retry-After": str(retry_after)},
            )
        if not await self._login_verification_gate.acquire():
            return self._error(
                "PASSWORD_CHANGE_BUSY",
                503,
                headers={"Retry-After": str(_LOGIN_BUSY_RETRY_SECONDS)},
            )
        try:
            try:
                await asyncio.to_thread(
                    self.store.change_password,
                    user.id,
                    current_password,
                    new_password,
                )
            except AuthenticationError:
                return self._error("INVALID_CURRENT_PASSWORD", 401)
            except (TypeError, UnicodeError, ValueError):
                return self._error("INVALID_PASSWORD", 400)
        finally:
            await self._login_verification_gate.release()
        await self._record_audit(
            actor_user_id=user.id,
            action="user.change_password",
            target_id=str(user.id),
            source_ip=request.remote,
        )
        if self._wants_html(request):
            response = self._html_document(
                "密码已修改",
                '<p>旧会话已全部退出。</p><p><a href="/gateway/login">重新登录</a></p>',
            )
        else:
            response = web.Response(status=204)
        self._clear_auth_cookies(request, response)
        return response

    async def _account(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        csrf_token = await self._session_csrf_for_page(request, session_token)
        if csrf_token is None:
            return self._error("UNAUTHENTICATED", 401)
        keys = await asyncio.to_thread(self.store.list_access_keys, user.id)
        key_payloads = [self._key_payload(key) for key in keys]
        if not self._wants_html(request):
            return web.json_response(
                {
                    "account": self._user_payload(user),
                    "keys": key_payloads,
                    "csrf_token": csrf_token,
                },
                headers={"X-CSRF-Token": csrf_token},
            )
        safe_csrf = html.escape(csrf_token, quote=True)
        rows = []
        for key in keys:
            # 已作废(失效)的 Key 直接不展示，避免挂着无操作的死记录
            if key.revoked_at is not None:
                continue
            safe_id = html.escape(key.key_id, quote=True)
            safe_label = html.escape(key.label or "未命名")
            state = "可用"
            action = ""
            if key.revoked_at is None:
                action = (
                    f'<form method="post" action="/gateway/keys/{safe_id}/revoke" '
                    'data-confirm="确定要删除并断开该接入密钥/设备吗？会立即断开其所有连接，且不可恢复。">'
                    f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                    '<button type="submit">删除并断开</button></form>'
                )
            rows.append(f"<li><strong>{safe_label}</strong> — {state}<br>Key ID：<code>{safe_id}</code>{action}</li>")
        return self._html_document(
            "我的账号与接入密钥(Key)",
            self._user_nav("account", user.is_admin)
            + f"<p>当前用户：{html.escape(user.username)}（{'管理员' if user.is_admin else '普通用户'}）</p>"
            '<p>这里管理你自己的接入密钥(Key)和电脑。管理员与普通用户的连接方法相同。</p>'
            '<h2>连接一台电脑</h2>'
            '<ol><li>生成绑定码并复制。</li>'
            '<li>在电脑 cc-haha 的“设置 → H5 访问 → 远程网关”粘贴绑定码并绑定。</li>'
            '<li>回到“我的设备”，选择在线电脑即可使用。</li></ol>'
            '<p><a href="/gateway/devices">我的设备</a> · '
            '<a href="/gateway/change-password">修改密码</a></p>'
            + ('<p><a href="/gateway/admin/users">管理员入口：用户管理</a>（创建用户、重置密码、邀请注册）</p>' if user.is_admin else '') +
            '<h2>生成绑定码</h2>'
            '<form method="post" action="/gateway/bindings/create">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<label>电脑名称（备注，可不填）<input name="label" maxlength="200" placeholder="例如：办公室电脑" aria-describedby="key-label-help"></label>'
            '<p id="key-label-help">备注用来帮你认出对应电脑，不是密码，也不是密钥。</p>'
            '<button type="submit">生成绑定码</button></form>'
            '<h2>已绑定设备</h2>'
            '<p>绑定码 30 分钟内有效，只能兑换一次；重新生成会让尚未使用的旧码和对应凭据失效。</p>'
            '<p>点击“删除并断开”后，密钥立即失效，对应绑定连接自动断开，旧密钥不能再连接，并从列表移除。</p>'
            f"<ul>{''.join(rows) or '<li>还没有接入密钥，请先在上方生成。</li>'}</ul>"
            '<form class="logout-form" method="post" action="/gateway/logout">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<button type="submit">退出登录</button></form>',
            confirm_revoke=True,
        )

    async def _new_device_get(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        csrf_token = await self._session_csrf_for_page(request, session_token)
        if csrf_token is None:
            return self._error("UNAUTHENTICATED", 401)
        if not self._wants_html(request):
            return web.json_response(
                {
                    "bind_url": self.device_origin or self.canonical_origin,
                    "csrf_token": csrf_token,
                },
                headers={"X-CSRF-Token": csrf_token},
            )
        safe_csrf = html.escape(csrf_token, quote=True)
        connect_url = html.escape(
            self.device_origin or self.canonical_origin, quote=True
        )
        return self._html_document(
            "添加电脑",
            '<p class="eyebrow">添加电脑</p><h2 class="hero">添加一台电脑</h2>'
            '<p class="lede">先起个电脑名称，再生成绑定码，到那台电脑的 cc-haha 里粘贴。</p>'
            '<form method="post" action="/gateway/bindings/create">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<div class="card"><label>电脑名称（可不填）<input name="label" maxlength="200" '
            'placeholder="例如：办公室电脑" aria-describedby="key-label-help"></label>'
            '<p class="muted" id="key-label-help">用一个容易认出的名字区分这台电脑。</p></div>'
            '<div class="stack"><button class="btn primary" type="submit">生成绑定码</button></div></form>',
            back_href="/gateway/devices",
        )

    async def _key_create(self, request: web.Request) -> web.Response:
        authenticated, payload, error = await self._mutation_context(
            request, allow_must_change=True
        )
        if error is not None:
            return error
        assert authenticated is not None and payload is not None
        _, _, user = authenticated
        label = payload.get("label")
        if label is not None and not isinstance(label, str):
            return self._error("REQUEST_REJECTED", 403)
        label = label.strip() if isinstance(label, str) else None
        if label == "":
            label = None
        try:
            created = await asyncio.to_thread(
                self.store.create_access_key, user.id, label
            )
        except (TypeError, UnicodeError, ValueError):
            return self._error("INVALID_KEY_LABEL", 400)
        await self._record_audit(
            actor_user_id=user.id,
            action="key.create",
            target_id=created.access_key.key_id,
            source_ip=request.remote,
        )
        if self._wants_html(request):
            connect_url = html.escape(
                self.device_origin or self.canonical_origin, quote=True
            )
            return self._html_document(
                "接入密钥(Key)已生成",
                self._one_time_key(created.token) +
                '<h2>接下来：在 cc-haha 里对接</h2>'
                '<p>与当前绑定的监听端口一致，<strong>在 cc-haha 的“网关地址”一栏一次性填入这一整条</strong>'
                '（这一条里已含端口，不要拆开、也不要另填端口）：</p>'
                f'<p><code>{connect_url}</code></p>'
                '<p>再把上面复制到的完整密钥粘贴到“接入密钥(Key)”栏，然后启动连接；'
                '打开“我的设备”查看在线状态。</p>'
                '<p><a href="/gateway/devices">我的设备</a> · <a href="/gateway/account">返回账号页</a></p>',
                key_copy=True,
            )
        return web.json_response(
            {
                "access_key": created.token,
                "key": self._key_payload(created.access_key),
            },
            status=201,
        )

    async def _key_revoke(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(
            request, allow_must_change=True
        )
        if error is not None:
            return error
        assert authenticated is not None
        _, _, user = authenticated
        key_id = request.match_info["key_id"]
        revoked = await asyncio.to_thread(
            self.store.revoke_access_key, key_id, user_id=user.id
        )
        if not revoked:
            return self._error("KEY_NOT_FOUND", 404)
        await self.tunnels.close_key(key_id)
        await self._record_audit(
            actor_user_id=user.id,
            action="key.revoke",
            target_id=key_id,
            source_ip=request.remote,
        )
        had_code = await asyncio.to_thread(self.store.revoke_provisioning_codes, key_id, user_id=user.id)
        if had_code:
            await self._record_audit(actor_user_id=user.id, action="binding.revoke", target_id=key_id,
                source_ip=request.remote)
        if self._wants_html(request):
            return web.Response(status=303, headers={"Location": "/gateway/account"})
        return web.Response(status=204)

    def _sign_binding_payload(self, payload: dict[str, object]) -> str:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        encoded = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
        signature = hmac.new(self._csrf_secret, b"binding-v1:" + raw, hashlib.sha256).digest()
        signature_text = base64.urlsafe_b64encode(signature).rstrip(b"=").decode("ascii")
        return f"cgb1.{encoded}.{signature_text}"

    def _parse_binding_code(self, code: object) -> dict[str, object] | None:
        if not isinstance(code, str) or len(code) > 8192 or not code.startswith("cgb1."):
            return None
        try:
            _, encoded, signature_text = code.split(".", 2)
            raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
            signature = base64.urlsafe_b64decode(signature_text + "=" * (-len(signature_text) % 4))
            expected = hmac.new(self._csrf_secret, b"binding-v1:" + raw, hashlib.sha256).digest()
            if not hmac.compare_digest(signature, expected):
                return None
            payload = json.loads(raw)
            if not isinstance(payload, dict) or set(payload) != {"v", "code_id", "origin", "key_id", "access_key", "expires_at"}:
                return None
            if payload.get("v") != 1 or not isinstance(payload.get("code_id"), str):
                return None
            if not isinstance(payload.get("origin"), str) or not isinstance(payload.get("key_id"), str):
                return None
            if not isinstance(payload.get("access_key"), str) or not isinstance(payload.get("expires_at"), int):
                return None
            return payload
        except (ValueError, TypeError, UnicodeError, json.JSONDecodeError):
            return None

    async def _binding_create(self, request: web.Request) -> web.Response:
        authenticated, payload, error = await self._mutation_context(request, allow_must_change=True)
        if error is not None:
            return error
        assert authenticated is not None and payload is not None
        _, _, user = authenticated
        label = payload.get("label")
        if label is not None and not isinstance(label, str):
            return self._error("REQUEST_REJECTED", 403)
        label = label.strip() if isinstance(label, str) else None
        if label == "":
            label = None
        try:
            created = await asyncio.to_thread(self.store.create_access_key, user.id, label)
        except (TypeError, UnicodeError, ValueError):
            return self._error("INVALID_KEY_LABEL", 400)
        now = int(time.time())
        code_id = secrets.token_urlsafe(18)
        expires_at = now + _BINDING_CODE_TTL_SECONDS
        binding_code = self._sign_binding_payload({
            "v": 1, "code_id": code_id,
            "origin": self.device_origin or self.canonical_origin,
            "key_id": created.access_key.key_id,
            "access_key": created.token,
            "expires_at": expires_at,
        })
        revoked_keys = await asyncio.to_thread(
            self.store.register_provisioning_code,
            code_id, user.id, created.access_key.key_id,
            hashlib.sha256(binding_code.encode("ascii")).digest(),
            expires_at=expires_at,
        )
        await self._record_audit(actor_user_id=user.id, action="binding.issue",
            target_id=created.access_key.key_id, source_ip=request.remote)
        for revoked_key_id in revoked_keys:
            await self._record_audit(actor_user_id=user.id, action="binding.revoke",
                target_id=revoked_key_id, source_ip=request.remote)
        if self._wants_html(request):
            safe_code = html.escape(binding_code, quote=True)
            return self._html_document(
                "绑定码",
                '<p class="eyebrow">添加电脑</p><h2 class="hero">复制绑定码</h2>'
                '<p class="lede">到电脑 cc-haha 的“远程网关”设置里粘贴这一串。绑定码 30 分钟内有效，只能使用一次。</p>'
                f'<div class="card ep-card"><p class="muted">绑定地址</p><p class="ep-big">{html.escape(self.device_origin or self.canonical_origin)}</p><p class="muted">地址已包含在绑定码中</p></div>'
                f'<div class="card copy-card"><p class="muted">要绑定的电脑</p><p class="device-name">{html.escape(created.access_key.label or "未命名电脑")}</p><p class="muted">绑定码</p>'
                f'<textarea id="access-key-value" readonly rows="4" spellcheck="false" aria-label="绑定码">{safe_code}</textarea>'
                '<p class="muted">请勿转发给他人。重新生成时，旧绑定码会立即失效。</p>'
                '<p id="key-copy-status" class="muted" role="status" aria-live="polite">尚未复制</p></div>',
                key_copy=True,
                back_href="/gateway/devices",
                sticky_footer='<div class="sticky-actions"><button class="btn primary" id="copy-access-key" type="button">复制绑定码</button>'
                '<a class="btn secondary" href="/gateway/new-device">重新生成绑定码</a></div>',
            )
        return web.json_response({"binding_code": binding_code, "expires_at": expires_at}, status=201,
            headers={"Cache-Control": "no-store"})

    def _allow_binding_redeem(self, remote: str | None) -> bool:
        now = time.monotonic()
        identity = hashlib.sha256((remote or "unknown").encode("utf-8", "replace")).hexdigest()
        attempts = self._binding_redeem_attempts.setdefault(identity, deque())
        while attempts and now - attempts[0] >= _BINDING_REDEEM_WINDOW_SECONDS:
            attempts.popleft()
        if len(attempts) >= _BINDING_REDEEM_LIMIT:
            return False
        attempts.append(now)
        if len(self._binding_redeem_attempts) > 4096:
            self._binding_redeem_attempts = {key: values for key, values in self._binding_redeem_attempts.items()
                if values and now - values[-1] < _BINDING_REDEEM_WINDOW_SECONDS}
        return True

    async def _binding_redeem(self, request: web.Request) -> web.Response:
        if not self._allow_binding_redeem(request.remote):
            return self._error("RATE_LIMITED", 429)
        try:
            payload = await request.json()
        except (ValueError, TypeError, web.HTTPRequestEntityTooLarge):
            return self._error("REQUEST_REJECTED", 400)
        code = payload.get("binding_code") if isinstance(payload, dict) else None
        parsed = self._parse_binding_code(code)
        if parsed is None or int(parsed["expires_at"]) <= int(time.time()):
            return self._error("BINDING_CODE_INVALID", 400)
        try:
            key = await asyncio.to_thread(self.store.verify_access_key, str(parsed["access_key"]))
            if key is None or key.key_id != parsed["key_id"]:
                return self._error("BINDING_CODE_INVALID", 400)
            consumed = await asyncio.to_thread(self.store.consume_provisioning_code,
                str(parsed["code_id"]), hashlib.sha256(str(code).encode("ascii")).digest())
        except (UnicodeError, ValueError):
            return self._error("BINDING_CODE_INVALID", 400)
        if not consumed:
            return self._error("BINDING_CODE_INVALID", 400)
        await self._record_audit(actor_user_id=key.user_id, action="binding.redeem",
            target_id=key.key_id, source_ip=request.remote)
        return web.json_response({"gateway_url": parsed["origin"], "access_key": parsed["access_key"]},
            headers={"Cache-Control": "no-store"})

    async def _key_self_revoke(self, request: web.Request) -> web.Response:
        authorization = request.headers.get("Authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            return self._error("KEY_NOT_FOUND", 404)
        key = await asyncio.to_thread(self.store.verify_access_key, token)
        if key is None:
            return self._error("KEY_NOT_FOUND", 404)
        revoked = await asyncio.to_thread(self.store.revoke_access_key, key.key_id, user_id=key.user_id)
        if not revoked:
            return self._error("KEY_NOT_FOUND", 404)
        await self.tunnels.close_key(key.key_id)
        await self._record_audit(actor_user_id=key.user_id, action="binding.revoke",
            target_id=key.key_id, source_ip=request.remote)
        await asyncio.to_thread(self.store.revoke_provisioning_codes, key.key_id, user_id=key.user_id)
        return web.Response(status=204, headers={"Cache-Control": "no-store"})

    async def _admin_users(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, _, user = authenticated
        if user.must_change_password:
            return self._error("PASSWORD_CHANGE_REQUIRED", 403)
        if not user.is_admin:
            return self._error("FORBIDDEN", 403)
        csrf_token = await self._session_csrf_for_page(request, session_token)
        if csrf_token is None:
            return self._error("UNAUTHENTICATED", 401)
        users = await asyncio.to_thread(self.store.list_users)
        user_payloads = [self._user_payload(item) for item in users]
        if not self._wants_html(request):
            return web.json_response(
                {"users": user_payloads, "csrf_token": csrf_token},
                headers={"X-CSRF-Token": csrf_token},
            )
        safe_csrf = html.escape(csrf_token, quote=True)
        rows = []
        for item in users:
            safe_name = html.escape(item.username)
            role = "管理员" if item.is_admin else "用户"
            state = "需改密" if item.must_change_password else "正常"
            delete_btn = ""
            if not item.is_admin:
                delete_btn = (
                    f'<form method="post" action="/gateway/admin/users/{item.id}/delete" '
                    'data-confirm="确定要删除该用户吗？将一并删除其接入 Key 并断开全部连接，且不可撤销。">'
                    f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                    '<button type="submit" class="danger">删除账号</button></form>'
                )
            rows.append(
                f"<li>{safe_name} — {role} — {state} "
                f'<form method="post" action="/gateway/admin/users/{item.id}/reset-password">'
                f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                '<p>重置将退出该用户所有会话；新临时密码有效期为 24 小时。</p>'
                '<button type="submit">重置随机密码</button></form>'
                + delete_btn +
                "</li>"
            )
        return self._html_document(
            "用户管理",
            '<p><a href="/gateway/account">我的账号与接入密钥(Key)</a> · '
            '<a href="/gateway/devices">我的设备</a></p>'
            '<p>这里是管理员额外的用户管理功能：创建用户、重置密码、邀请注册。连接自己的电脑与普通用户一样，请返回“我的账号与接入密钥(Key)”。</p>'
            '<form method="post" action="/gateway/admin/invitations/create">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<label>邀请别名 <input name="alias" maxlength="120" placeholder="例如：分给张三" required></label>'
            '<label>有效期 <select name="duration_hours"><option value="24">24 小时</option>'
            '<option value="48">48 小时</option><option value="72">72 小时</option></select></label>'
            '<button type="submit">生成邀请链接</button></form>'
            '<p><a href="/gateway/admin/invitations">查看邀请码、状态与使用历史</a></p>'
            '<form method="post" action="/gateway/admin/users/create">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<label>用户名 <input name="username" maxlength="128" autocomplete="off" required></label>'
            '<label>初始密码（留空随机生成）<input type="password" name="password" autocomplete="new-password" minlength="12"></label>'
            '<p>填写的自定密码至少 12 个字符，则该用户可直接用此密码登录、无需改密；'
            '留空则生成随机临时密码（24 小时内有效，首次登录必须改密）。</p>'
            '<button type="submit">创建普通用户</button></form>'
            f"<ul>{''.join(rows)}</ul>"
            '<p><a href="/gateway/account">返回我的账号与接入密钥(Key)</a></p>'
            '<form class="logout-form" method="post" action="/gateway/logout">'
            f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
            '<button type="submit">退出登录</button></form>',
            confirm_revoke=True,
        )

    async def _admin_user_create(self, request: web.Request) -> web.Response:
        authenticated, payload, error = await self._mutation_context(
            request, require_admin=True
        )
        if error is not None:
            return error
        assert authenticated is not None and payload is not None
        _, _, admin = authenticated
        username = payload.get("username")
        if not isinstance(username, str):
            return self._error("REQUEST_REJECTED", 403)
        supplied_password = payload.get("password", "")
        if not isinstance(supplied_password, str):
            return self._error("INVALID_PASSWORD", 400)
        temporary_password = supplied_password or secrets.token_urlsafe(24)
        # 管理员自定了密码 → 不强制首登改密；留空随机生成 → 24h 有效且必须改。
        must_change = not bool(supplied_password)
        try:
            self.store.validate_new_password(temporary_password)
        except (TypeError, UnicodeError, ValueError):
            return self._error("INVALID_PASSWORD", 400)
        try:
            user = await asyncio.to_thread(
                self.store.create_user,
                username,
                temporary_password,
                is_admin=False,
                must_change_password=must_change,
                temporary_password_expires_at=(
                    time.time() + _TEMPORARY_PASSWORD_TTL_SECONDS
                    if must_change else None
                ),
            )
        except (TypeError, UnicodeError, ValueError):
            return self._error("USER_CREATE_REJECTED", 400)
        await self._record_audit(
            actor_user_id=admin.id,
            action="user.create",
            target_id=str(user.id),
            source_ip=request.remote,
        )
        if self._wants_html(request):
            body = (
                f"<p>用户：{html.escape(user.username)}</p>"
                + self._one_time_secret(temporary_password)
                + (
                    "<p>已按你填写的密码创建，可直接登录使用。</p>"
                    if must_change is False
                    else "<p>临时密码仅显示本次，请立即安全交付。24 小时内有效，首次登录必须改密。</p>"
                )
                + '<p><a href="/gateway/admin/users">返回用户管理</a></p>'
            )
            return self._html_document("用户已创建", body)
        return web.json_response(
            {
                "temporary_password": temporary_password,
                "user": self._user_payload(user),
            },
            status=201,
        )

    async def _admin_user_reset_password(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(
            request, require_admin=True
        )
        if error is not None:
            return error
        assert authenticated is not None
        _, _, admin = authenticated
        try:
            user_id = int(request.match_info["user_id"])
            reset = await asyncio.to_thread(
                self.store.reset_password,
                user_id,
                temporary_password_ttl_seconds=_TEMPORARY_PASSWORD_TTL_SECONDS,
            )
        except (KeyError, TypeError, ValueError):
            return self._error("USER_NOT_FOUND", 404)
        await self._record_audit(
            actor_user_id=admin.id,
            action="user.reset_password",
            target_id=str(user_id),
            source_ip=request.remote,
        )
        if self._wants_html(request):
            return self._html_document(
                "密码已重置",
                f"<p>用户：{html.escape(reset.user.username)}</p>"
                "<p>所有旧会话已退出。临时密码仅显示本次，请立即安全交付。24 小时内有效，首次登录必须改密：</p>"
                + self._one_time_secret(reset.temporary_password) +
                '<p>如果重置的是自己的账号，请使用临时密码 <a href="/gateway/login">重新登录</a> 并改密。</p>'
                '<p><a href="/gateway/admin/users">返回用户管理</a></p>',
            )
        return web.json_response(
            {
                "temporary_password": reset.temporary_password,
                "user": self._user_payload(reset.user),
            }
        )

    async def _admin_user_delete(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(
            request, require_admin=True
        )
        if error is not None:
            return error
        assert authenticated is not None
        _, _, admin = authenticated
        try:
            user_id = int(request.match_info["user_id"])
        except (TypeError, ValueError):
            return self._error("USER_NOT_FOUND", 404)
        target = await asyncio.to_thread(self.store.get_user, user_id)
        if target is None:
            return self._error("USER_NOT_FOUND", 404)
        try:
            key_ids = await asyncio.to_thread(
                self.store.delete_user, user_id, actor_user_id=admin.id
            )
        except (KeyError, ValueError):
            return self._error("USER_DELETE_REJECTED", 400)
        # 关闭该用户的全部在途设备隧道
        for key_id in key_ids:
            self.tunnels.close_key(key_id)
        await self._record_audit(
            actor_user_id=admin.id,
            action="user.delete",
            target_id=str(user_id),
            source_ip=request.remote,
        )
        if self._wants_html(request):
            return web.Response(status=303, headers={"Location": "/gateway/admin/users"})
        return web.Response(status=204)

    async def _logout(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(
            request, allow_password_change=True
        )
        if error is not None:
            return error
        assert authenticated is not None
        session_token, _, user = authenticated
        await asyncio.to_thread(self.store.revoke_session, session_token)
        device_cookies = []
        prefix = self._device_cookie_name(request, "")
        for name, token in request.cookies.items():
            if not name.startswith(prefix) or not re.fullmatch(r"cgk_[A-Za-z0-9_-]{16,64}", name[len(prefix):]):
                continue
            child = await asyncio.to_thread(self.store.verify_session_read_only, token)
            if child is not None and child.user_id == user.id:
                await asyncio.to_thread(self.store.revoke_session, token)
                device_cookies.append(name)
        await self._record_audit(
            actor_user_id=user.id,
            action="session.logout",
            target_id=str(user.id),
            source_ip=request.remote,
        )
        if self._wants_html(request):
            response = web.Response(
                status=303, headers={"Location": "/gateway/login"}
            )
        else:
            response = web.Response(status=204)
        self._clear_auth_cookies(request, response)
        for name in device_cookies:
            response.set_cookie(name, "", path="/", max_age=0, secure=request.secure,
                                httponly=True, samesite="Lax")
        return response

    async def _devices(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        session_token, session, user = authenticated
        _, csrf_name = self._cookie_names(request)
        csrf_token = request.cookies.get(csrf_name)
        if not csrf_token or not await asyncio.to_thread(
            self.store.verify_csrf, session_token, csrf_token
        ):
            return self._error("UNAUTHENTICATED", 401)
        keys = await asyncio.to_thread(self.store.list_access_keys, session.user_id)
        online = await asyncio.gather(
            *(self.tunnels.is_online(key.key_id) for key in keys)
        )
        devices = [
            {
                "key_id": key.key_id,
                "label": key.label,
                "online": is_online,
                "selected": session.selected_key_id == key.key_id,
            }
            for key, is_online in zip(keys, online, strict=True)
            if key.revoked_at is None
        ]
        if self._wants_html(request):
            rows = []
            safe_csrf = html.escape(csrf_token, quote=True)
            for device in devices:
                key_id = html.escape(device["key_id"], quote=True)
                label = html.escape(device["label"] or "未命名设备")
                state = "在线" if device["online"] else "离线"
                selected = '<span class="device-selected">当前设备</span>' if device["selected"] else ""
                enter = (
                    f'<form method="post" action="/gateway/devices/{key_id}/select">'
                    f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                    '<button type="submit" class="device-enter">选择并进入 cc-haha</button></form>'
                    if device["online"] else '<p class="device-offline-hint">请先在电脑上的 cc-haha 启动连接，再刷新此页。</p>'
                )
                revoke = (
                    f'<form method="post" action="/gateway/keys/{key_id}/revoke" '
                    'data-confirm="确定要解绑/删除该设备吗？会立即断开其所有连接，且不可撤销。">'
                    f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                    '<button type="submit" class="danger device-swipe-button" aria-label="解绑并删除设备" tabindex="-1">解绑</button></form>'
                )
                rows.append(
                    f'<li class="device-swipe"><div class="device-swipe-actions" aria-hidden="true">{revoke}</div>'
                    f'<div class="device-swipe-front"><div class="device-head"><strong>{label}</strong>'
                    f'<span class="device-state {"online" if device["online"] else "offline"}">{state}</span></div>'
                    f'<div class="device-meta">{selected}</div>{enter}</div></li>'
                )
            admin_entry = (
                '<a class="admin-entry" href="/gateway/admin/users">用户管理</a>'
                if user.is_admin else ""
            )
            action_bar = (
                '<nav class="sticky-actions icon-bar" aria-label="账户操作">'
                '<a class="icon-action add" href="/gateway/new-device" aria-label="添加电脑" title="添加电脑">'
                '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></a>'
                '<a class="icon-action" href="/gateway/change-password" aria-label="修改密码" title="修改密码">'
                '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 17.2A2 2 0 0 0 2.2 18.6V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1h1a1 1 0 0 0 1-1v-1h1a1 1 0 0 0 1-1v-.2a2 2 0 0 0-.6-1.4l-.8-.8a6.5 6.5 0 1 0-4-4z"></path><circle cx="15.5" cy="8.5" r="1.3"></circle></svg></a>'
                '<form class="logout-form" method="post" action="/gateway/logout">'
                f'<input type="hidden" name="csrf_token" value="{safe_csrf}">'
                '<button type="submit" aria-label="退出登录" title="退出登录">'
                '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" x2="9" y1="12" y2="12"></line></svg></button></form></nav>'
            )
            return self._html_document(
                "选择电脑",
                f'<div class="row"><p class="eyebrow">已登录 · {html.escape(user.username)}</p>{admin_entry}</div>'
                '<div class="hero-row"><h2 class="hero">选择电脑</h2>'
                '<a class="device-refresh" href="/gateway/devices" aria-label="刷新设备状态" title="刷新设备状态">'
                '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
                '<path d="M20.5 12a8.5 8.5 0 1 1-2.45-6.05"></path><polyline points="20.5 3.5 20.5 9 15 9"></polyline></svg></a></div>'
                '<p class="lede">在线的电脑可以直接进入。</p>'
                + (
                    f'<ul class="device-list">{"".join(rows)}</ul>'
                    if rows else '<div class="card"><p>还没有绑定电脑。</p><p class="muted">添加电脑并生成绑定码，在电脑 cc-haha 的“远程网关”里粘贴绑定。</p></div>'
                ),
                confirm_revoke=True,
                device_list=True,
                sticky_footer=action_bar,
            )
        return web.json_response(
            {"devices": devices, "csrf_token": csrf_token},
            headers={"X-CSRF-Token": csrf_token},
        )

    async def _select_device(self, request: web.Request) -> web.Response:
        authenticated, _, error = await self._mutation_context(
            request, allow_must_change=True
        )
        if error is not None:
            return error
        assert authenticated is not None
        session_token, _, _ = authenticated
        try:
            selected = await asyncio.to_thread(
                self.store.select_device,
                session_token,
                request.match_info["key_id"],
            )
        except (KeyError, OwnershipError):
            return self._error("DEVICE_NOT_FOUND", 404)
        except AuthenticationError:
            return self._error("UNAUTHENTICATED", 401)
        if self._wants_html(request):
            response = web.Response(status=303, headers={"Location": f"/device/{selected.selected_key_id}/"})
            device_session = await asyncio.to_thread(self._create_device_session, session_token)
            self._set_device_session_cookie(request, response, selected.selected_key_id, device_session.token, remembered=True)
            return response
        return web.json_response({"selected_key_id": selected.selected_key_id})

    async def _request_csrf(self, request: web.Request) -> str | None:
        header = request.headers.get("X-CSRF-Token")
        if header:
            return header
        if request.content_type == "application/json":
            try:
                payload = await request.json()
            except (ValueError, TypeError):
                return None
            value = payload.get("csrf_token") if isinstance(payload, dict) else None
            return value if isinstance(value, str) else None
        try:
            form = await request.post()
        except (ValueError, web.HTTPRequestEntityTooLarge):
            return None
        value = form.get("csrf_token")
        return value if isinstance(value, str) else None

    def _same_origin(self, request: web.Request) -> bool:
        origin = request.headers.get("Origin")
        if not origin or len(request.headers.getall("Origin", [])) != 1:
            return False
        expected = self.canonical_origin
        hosts = request.headers.getall("Host", [])
        if len(hosts) != 1 or self._normalized_origin(
            f"{urlsplit(expected).scheme}://{hosts[0]}"
        ) != expected:
            return False
        normalized_origin = self._normalized_origin(origin)
        normalized_expected = self._normalized_origin(expected)
        if normalized_origin is None or normalized_expected is None:
            return False
        return hmac.compare_digest(normalized_origin, normalized_expected)

    @staticmethod
    def _normalized_origin(value: str) -> str | None:
        if not isinstance(value, str) or not value or any(
            ord(character) <= 32 or ord(character) >= 127
            for character in value
        ) or any(character in value for character in "\\?#"):
            return None
        try:
            parsed = urlsplit(value)
            port = parsed.port
        except ValueError:
            return None
        if (
            parsed.scheme not in {"http", "https"}
            or parsed.hostname is None
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path != ""
            or parsed.netloc.endswith(":")
            or port == 0
            or parsed.query
            or parsed.fragment
        ):
            return None
        host = parsed.hostname.lower()
        if "%" in host or (":" not in host and any(
            not (character.isalnum() or character in ".-") for character in host
        )):
            return None
        if ":" in host:
            host = f"[{host}]"
        default_port = 80 if parsed.scheme == "http" else 443
        port_suffix = "" if port in {None, default_port} else f":{port}"
        return f"{parsed.scheme}://{host}{port_suffix}"

    async def _client_config(self, request: web.Request) -> web.Response:
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            return self._error("UNAUTHENTICATED", 401)
        _, _, user = authenticated
        base_url = self.device_origin or self.canonical_origin
        tunnel_scheme = "wss" if base_url.startswith("https://") else "ws"
        tunnel_url = (
            f"{tunnel_scheme}://{base_url.split('://', 1)[1]}"
            "/gateway/v1/tunnels/connect"
        )
        return web.json_response(
            {
                "mode": "gateway-session",
                "gateway_url": base_url,
                "tunnel_url": tunnel_url,
                "protocol_version": 1,
            }
        )

    async def _tunnel_connect(
        self, request: web.Request
    ) -> web.StreamResponse:
        if self._separate_device and request.app is self.web_app:
            return self._error("NOT_FOUND", 404)
        authorization = request.headers.get("Authorization", "")
        if not authorization.startswith("Bearer "):
            return self._error(
                "UNAUTHENTICATED",
                401,
                headers={"WWW-Authenticate": "Bearer"},
            )
        token = authorization[7:]
        key = await asyncio.to_thread(self.store.verify_access_key, token)
        if key is None:
            return self._error(
                "KEY_INVALID",
                401,
                headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
            )

        websocket = web.WebSocketResponse(
            compress=False, max_msg_size=MAX_CONTROL_FRAME + 1,
            heartbeat=self.limits.liveness_timeout / 3,
        )
        ready = websocket.can_prepare(request)
        if not ready.ok:
            return self._error("PROTOCOL_ERROR", 400)
        await websocket.prepare(request)
        tunnel: GatewayTunnel | None = None
        try:
            async def key_is_still_active() -> bool:
                current = await asyncio.to_thread(
                    self.store.verify_access_key, token
                )
                return current is not None and current.key_id == key.key_id

            tunnel = await self.tunnels.attach(
                key.key_id,
                websocket,
                limits=self.limits,
                authorize=key_is_still_active,
            )
            self._active_tunnels.add(tunnel)
            await tunnel.wait_closed()
        except TunnelError as error:
            if not websocket.closed:
                await websocket.send_json(
                    {"type": "error", "code": _error_code(error)}
                )
                await websocket.close(code=1008)
        finally:
            if tunnel is not None:
                self._active_tunnels.discard(tunnel)
                await self.tunnels.unregister(key.key_id, tunnel)
        return websocket

    async def _proxy(self, request: web.Request) -> web.StreamResponse:
        if request.path == "/" and request.method in {"GET", "HEAD"} and self._wants_html(request):
            return await self._gateway_entry(request)
        match = re.match(r"^/device/(cgk_[A-Za-z0-9_-]{16,64})(/.*)?$", request.path)
        device_id = match.group(1) if match else None
        prefix = f"/device/{device_id}" if device_id else ""
        proxy_path = request.path[len(prefix):] or "/"
        if device_id and request.path == prefix:
            return web.Response(status=308, headers={"Location": prefix + "/"})
        device_config = device_id is not None and proxy_path == "/gateway/client-config" and request.method == "GET"
        if self._is_forbidden_proxy_path(proxy_path) and not device_config:
            return self._error("NOT_FOUND", 404)
        if request.method == "CONNECT" or self._is_absolute_target(request.raw_path):
            return self._error("UPSTREAM_REJECTED", 400)
        if request.headers.get("Sec-Fetch-Site", "").lower() == "cross-site":
            return self._error("REQUEST_REJECTED", 403)
        authenticated = await self._authenticated_user(request)
        if authenticated is None:
            # Redirect only top-level HTML document navigation. API requests and
            # WebSocket handshakes remain explicit authentication failures; these
            # browser hints never grant access or forward a request upstream.
            api_path = request.path.lower().startswith(("/api", "/ws", "/socket.io", "/assets"))
            document_navigation = (
                request.method == "GET" and self._wants_html(request)
                and request.headers.get("Sec-Fetch-Dest") == "document"
                and request.headers.get("Sec-Fetch-Mode") == "navigate"
                and not request.headers.get("Upgrade") and not api_path
            )
            if document_navigation:
                return web.Response(status=303, headers={"Location": "/gateway/login" + ("?next=" + quote(prefix + "/", safe="") if device_id else "")})
            return self._error("UNAUTHENTICATED", 401)
        session_token, session, user = authenticated
        if device_id:
            key = await asyncio.to_thread(self.store.get_access_key, device_id, user_id=user.id)
            if key is None or key.revoked_at is not None or user.must_change_password:
                return self._error("DEVICE_NOT_FOUND", 404)
            if device_config:
                return await self._client_config(request)
            if request.path == prefix + "/" and request.method == "GET" and self._device_cookie_name(request, device_id) not in request.cookies:
                response = web.Response(status=303, headers={"Location": prefix + "/"})
                device_session = await asyncio.to_thread(self._create_device_session, session_token)
                self._set_device_session_cookie(request, response, device_id, device_session.token, remembered=True)
                return response
        if not device_id and session.selected_key_id is None:
            # 已登录但还没选设备：浏览器(文档导航)访问时引导回设备列表，避免报 DEVICE_OFFLINE
            api_path = request.path.lower().startswith(("/api", "/ws", "/socket.io", "/assets"))
            document_navigation = (
                request.method == "GET" and self._wants_html(request)
                and request.headers.get("Sec-Fetch-Dest") == "document"
                and request.headers.get("Sec-Fetch-Mode") == "navigate"
                and not request.headers.get("Upgrade") and not api_path
            )
            if document_navigation:
                return web.Response(
                    status=303, headers={"Location": "/gateway/devices"}
                )
            return self._error("DEVICE_OFFLINE", 503)
        if request.method not in {"GET", "HEAD", "OPTIONS"} and not self._same_origin(request):
            return self._error("REQUEST_REJECTED", 403)
        # H5 是能远程控制设备的高危能力：明确标记为跨站(cross-site)的请求一律拒绝，
        # 防止未经授权的跨站顶层导航/抓取透过 Lax Cookie 触发或读取远程控制页面。
        if request.headers.get("Sec-Fetch-Site", "").lower() == "cross-site":
            return self._error("REQUEST_REJECTED", 403)
        try:
            tunnel = await self.tunnels.require(device_id or session.selected_key_id)
        except TunnelError:
            return self._error("DEVICE_OFFLINE", 503)

        request["gateway_proxy_path"] = (request.raw_path[len(prefix):] or "/") if device_id else request.raw_path
        websocket_ready = web.WebSocketResponse().can_prepare(request)
        if websocket_ready.ok:
            if not self._same_origin(request):
                return self._error("REQUEST_REJECTED", 403)
            return await self._proxy_websocket(request, tunnel, session_token)
        request["gateway_proxy_session"] = session_token
        return await self._proxy_http(request, tunnel)

    @staticmethod
    def _is_absolute_target(target: str) -> bool:
        lowered = target.lower()
        return lowered.startswith("http://") or lowered.startswith("https://")

    @staticmethod
    def _is_forbidden_proxy_path(path: str) -> bool:
        return any(
            path == prefix or path.startswith(prefix + "/")
            for prefix in _FORBIDDEN_PROXY_PREFIXES
        )

    async def _proxy_http(
        self, request: web.Request, tunnel: GatewayTunnel
    ) -> web.StreamResponse:
        downstream = None
        session_token = request.get("gateway_proxy_session")
        session_invalid = False
        handler = asyncio.current_task()

        async def watch_session() -> None:
            nonlocal session_invalid
            while True:
                current = await asyncio.to_thread(
                    self.store.verify_session_read_only, session_token
                )
                if current is None:
                    session_invalid = True
                    if handler is not None:
                        handler.cancel()
                    return
                await asyncio.sleep(_SESSION_WATCH_INTERVAL_SECONDS)

        session_watcher = (
            asyncio.create_task(watch_session()) if session_token is not None else None
        )
        try:
            response = await tunnel.stream_request(
                request.method,
                request.get("gateway_proxy_path", request.raw_path),
                headers=self._forward_request_headers(request),
                body=request.content.iter_chunked(tunnel.limits.max_chunk_bytes),
            )
            async with response:
                headers = [
                    (name, value) for name, value in response.headers
                    if name.lower() not in _RESPONSE_BLOCKED_HEADERS
                ]
                downstream = web.StreamResponse(status=response.status, headers=headers)
                await downstream.prepare(request)
                handler = asyncio.current_task()

                async def abort_failed_stream() -> None:
                    await response.wait_failed()
                    if request.transport is not None:
                        request.transport.close()
                    if handler is not None:
                        handler.cancel()

                watcher = asyncio.create_task(abort_failed_stream())
                try:
                    while (chunk := await response.receive_chunk()) is not None:
                        await downstream.write(chunk.data)
                        chunk.delivered()
                    await downstream.write_eof()
                finally:
                    watcher.cancel()
                    await asyncio.gather(watcher, return_exceptions=True)
                return downstream
        except asyncio.CancelledError:
            if not session_invalid:
                raise
            # The response context/stream_request cancellation above releases
            # only this stream. A prepared response cannot be replaced by JSON.
            if downstream is not None and downstream.prepared:
                downstream.force_close()
                if request.transport is not None:
                    request.transport.close()
                return downstream
            return self._error("UNAUTHENTICATED", 401)
        except TunnelHTTPBusyError:
            result = self._error("LIMIT_EXCEEDED", 503)
            result.headers["Retry-After"] = "1"
            return result
        except web.HTTPRequestEntityTooLarge:
            return self._error("LIMIT_EXCEEDED", 413)
        except TunnelError as error:
            if downstream is not None and downstream.prepared:
                downstream.force_close()
                if request.transport is not None:
                    request.transport.close()
                return downstream
            return self._tunnel_error(error)
        finally:
            if session_watcher is not None:
                session_watcher.cancel()
                await asyncio.gather(session_watcher, return_exceptions=True)

    async def _proxy_websocket(
        self,
        request: web.Request,
        tunnel: GatewayTunnel,
        session_token: str,
    ) -> web.StreamResponse:
        protocols = tuple(
            protocol.strip()
            for value in request.headers.getall("Sec-WebSocket-Protocol", [])
            for protocol in value.split(",")
            if protocol.strip()
        )
        try:
            upstream = await tunnel.ws_connect(
                request.get("gateway_proxy_path", request.raw_path),
                headers=self._forward_request_headers(request),
                protocols=protocols,
            )
        except TunnelError as error:
            return self._tunnel_error(error)

        try:
            browser_protocols = _selected_browser_protocols(
                protocols, upstream.protocol
            )
        except TunnelError as error:
            with contextlib.suppress(Exception):
                await upstream.close(code=1002, reason="invalid subprotocol")
            return self._tunnel_error(error)

        browser = web.WebSocketResponse(
            compress=False,
            protocols=browser_protocols,
            # aiohttp rejects >= its threshold; the protocol limit is inclusive.
            max_msg_size=tunnel.limits.max_ws_message + 1,
        )
        await browser.prepare(request)

        async def browser_activity() -> bool:
            return await asyncio.to_thread(
                self.store.verify_session, session_token
            ) is not None

        failure_watcher = asyncio.create_task(upstream.wait_failed())
        relay_tasks = {
            failure_watcher,
            asyncio.create_task(
                self._relay_browser_websocket(browser, upstream, browser_activity)
            ),
            asyncio.create_task(
                self._relay_tunnel_websocket(upstream, browser)
            ),
            asyncio.create_task(
                self._watch_websocket_session(
                    session_token, upstream, browser
                )
            ),
        }
        try:
            await asyncio.wait(
                relay_tasks,
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            stream_failed = failure_watcher.done() and not failure_watcher.cancelled()
            for task in relay_tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*relay_tasks, return_exceptions=True)
            with contextlib.suppress(Exception):
                await upstream.close()
            if not browser.closed:
                try:
                    async with asyncio.timeout(0.5):
                        await browser.close(code=1011 if stream_failed else 1000)
                except (TimeoutError, ConnectionError):
                    if request.transport is not None:
                        request.transport.abort()
        return browser

    async def _watch_websocket_session(
        self,
        session_token: str,
        upstream: GatewayWebSocket,
        browser: web.WebSocketResponse,
    ) -> None:
        while not browser.closed:
            await asyncio.sleep(_SESSION_WATCH_INTERVAL_SECONDS)
            session = await asyncio.to_thread(
                self.store.verify_session_read_only, session_token
            )
            if session is not None:
                continue
            with contextlib.suppress(Exception):
                await upstream.close(code=1008, reason="session expired")
            if not browser.closed:
                with contextlib.suppress(Exception):
                    await browser.close(
                        code=1008, message=b"session expired"
                    )
            return

    @staticmethod
    async def _relay_browser_websocket(
        browser: web.WebSocketResponse, upstream: GatewayWebSocket,
        activity: Callable[[], Awaitable[bool]] | None = None,
    ) -> None:
        while True:
            reservation = await upstream.reserve_send(deadline=None)
            try:
                message = await browser.receive()
                if message.type in {WSMsgType.TEXT, WSMsgType.BINARY}:
                    if activity is not None and not await activity():
                        await upstream.close(code=1008, reason="session expired")
                        await browser.close(code=1008, message=b"session expired")
                        return
                if message.type == WSMsgType.TEXT:
                    await upstream.send_str(message.data, reservation=reservation)
                elif message.type == WSMsgType.BINARY:
                    await upstream.send_bytes(message.data, reservation=reservation)
                elif message.type == WSMsgType.CLOSE:
                    # Empty close frames surface as 1005 in aiohttp; reserved
                    # status sentinels must never be forwarded onto a wire.
                    code = message.data
                    code = 1000 if code in {None, 0, 1005} else code
                    code = 1011 if code in {1006, 1015} else code
                    await upstream.close(
                        code=code, reason=message.extra or ""
                    )
                    return
                elif message.type == WSMsgType.ERROR:
                    code = browser.close_code
                    await upstream.close(
                        code=code if code not in {None, 1000, 1005, 1006, 1015} else 1011,
                        reason="browser WebSocket failed",
                    )
                    return
                elif message.type in {WSMsgType.CLOSING, WSMsgType.CLOSED}:
                    code = browser.close_code
                    await upstream.close(
                        code=code if code not in {None, 1005, 1006, 1015} else 1011
                    )
                    return
            finally:
                # Idempotent after commit; also frees a slot on close or cancellation.
                reservation.release()

    @staticmethod
    async def _relay_tunnel_websocket(
        upstream: GatewayWebSocket, browser: web.WebSocketResponse
    ) -> None:
        try:
            while not browser.closed:
                delivery = await upstream.receive_message()
                message = delivery.message
                if message.kind == "text":
                    await browser.send_str(str(message.data))
                    delivery.delivered()
                elif message.kind == "binary":
                    await browser.send_bytes(bytes(message.data or b""))
                    delivery.delivered()
                elif message.kind == "close":
                    await browser.close(
                        code=message.code or 1000,
                        message=message.reason.encode("utf-8"),
                    )
                    return
                else:
                    await browser.close(code=1011)
                    return
        except asyncio.CancelledError:
            raise
        except Exception:
            if not browser.closed:
                with contextlib.suppress(Exception):
                    await browser.close(
                        code=1011, message=b"tunnel disconnected"
                    )

    @staticmethod
    def _forward_request_headers(request: web.Request) -> list[tuple[str, str]]:
        connection_tokens = {
            token.strip().lower()
            for token in request.headers.get("Connection", "").split(",")
            if token.strip()
        }
        result: list[tuple[str, str]] = []
        for raw_name, raw_value in request.raw_headers:
            name = raw_name.decode("latin-1")
            lowered = name.lower()
            if (
                lowered in _REQUEST_BLOCKED_HEADERS
                or lowered in connection_tokens
                or lowered.startswith("proxy-")
                or lowered.startswith("x-forwarded-")
                or lowered.startswith("sec-websocket-")
            ):
                continue
            result.append((name, raw_value.decode("latin-1")))
        return result

    @staticmethod
    def _tunnel_error(error: TunnelError) -> web.Response:
        code = _error_code(error)
        status = {
            "DEVICE_OFFLINE": 503,
            "KEY_REVOKED": 503,
            "UPSTREAM_TIMEOUT": 504,
            "LIMIT_EXCEEDED": 413,
            "UPSTREAM_REJECTED": 502,
        }.get(code, 502)
        return GatewayApp._error(code, status)

    @staticmethod
    def _error(
        code: str,
        status: int,
        *,
        headers: dict[str, str] | None = None,
    ) -> web.Response:
        return web.json_response({"error": code}, status=status, headers=headers)
