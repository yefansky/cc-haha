"""Run real cc-haha Stage 3 operation and browser recovery acceptance."""

from __future__ import annotations

import argparse
import asyncio
from contextlib import AsyncExitStack
from unittest.mock import patch
import json
import hashlib
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.error import URLError
from urllib.request import urlopen


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = REPOSITORY_ROOT / "src"
if str(SOURCE_ROOT) not in sys.path:
    sys.path.insert(0, str(SOURCE_ROOT))

from aiohttp import (  # noqa: E402
    ClientSession,
    ClientTimeout,
    ClientWSTimeout,
    CookieJar,
    WSMsgType,
)

from cc_haha_gateway.app import GatewayApp  # noqa: E402
from cc_haha_tunnel.client import TunnelClient, TunnelClientError  # noqa: E402


_LOGIN_CSRF = re.compile(r'name="csrf_token" value="([^"]+)"')
_TIMEOUT = ClientTimeout(total=10)


def _sandbox_child_env(root: Path, source: dict[str, str] | None = None) -> dict[str, str]:
    """Return a child-only environment; never mutate the invoking process."""
    inherited = os.environ if source is None else source
    environment = {key: value for key, value in inherited.items()
                   if key.upper() in {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "LANG"}}
    environment.update({
        "HOME": str(root),
        "USERPROFILE": str(root),
        "APPDATA": str(root / "appdata"),
        "LOCALAPPDATA": str(root / "localappdata"),
        "XDG_CONFIG_HOME": str(root / "xdg-config"),
        "XDG_DATA_HOME": str(root / "xdg-data"),
        "XDG_CACHE_HOME": str(root / "xdg-cache"),
        "CLAUDE_CONFIG_DIR": str(root / "claude-config"),
        "CC_HAHA_DISABLE_TERMINAL_SHELL_ENV": "1",
    })
    return environment


def _business_snapshot(root: Path) -> dict[str, str]:
    """Hash every business file; no broad directory exclusions hide writes."""
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in root.rglob("*") if path.is_file()}


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code)):
                raise RuntimeError("cannot inspect owned SDK process")
            return code.value == 259
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def _assert_single_submission(messages: list[dict], sentinel: str) -> None:
    matches = [message for message in messages
               if message.get("type", message.get("role")) == "user"
               and sentinel in json.dumps(message, ensure_ascii=False)]
    if len(matches) != 1:
        raise AssertionError(f"expected exactly one persisted user submission, got {len(matches)}")


async def _sync_idle(websocket: object) -> None:
    await websocket.send_json({"type": "sync_state"})
    for _ in range(128):
        event = await _receive_operation_event(websocket)
        if event.get("type") == "session_state":
            if event.get("turnState") != "idle":
                raise AssertionError("sync_state did not report completed idle state")
            return
    raise AssertionError("sync_state response missing")


def _assert_real_operation_contract(
    events: list[dict[str, object]],
    *,
    session_id: str,
    sentinel: str,
) -> None:
    """Assert the minimum ordered protocol evidence for one real cc-haha turn."""

    connected_index = next(
        (
            index
            for index, event in enumerate(events)
            if event.get("type") == "connected"
            and event.get("sessionId") == session_id
        ),
        None,
    )
    if connected_index is None:
        raise AssertionError("real operation did not receive the expected connected frame")

    state_index = next(
        (
            index
            for index in range(connected_index + 1, len(events))
            if events[index].get("type") in {"status", "session_state"}
        ),
        None,
    )
    if state_index is None:
        raise AssertionError("real operation did not receive status/session_state")

    content_start_index = next(
        (
            index
            for index in range(state_index + 1, len(events))
            if events[index].get("type") == "content_start"
            and events[index].get("blockType") == "text"
        ),
        None,
    )
    expected_echo = f"Echo: {sentinel}"
    echo_index = (
        next(
            (
                index
                for index in range(content_start_index + 1, len(events))
                if events[index].get("type") == "content_delta"
                and expected_echo in str(events[index].get("text", ""))
            ),
            None,
        )
        if content_start_index is not None
        else None
    )
    complete_index = (
        next(
            (
                index
                for index in range(echo_index + 1, len(events))
                if events[index].get("type") == "message_complete"
            ),
            None,
        )
        if echo_index is not None
        else None
    )
    if (
        content_start_index is None
        or echo_index is None
        or complete_index is None
    ):
        seen = ", ".join(str(event.get("type", "?")) for event in events)
        raise AssertionError(
            "real operation did not produce ordered operation events "
            "content_start(text) -> content_delta(Echo) -> message_complete; "
            f"saw: {seen}"
        )


async def _receive_operation_event(websocket: object) -> dict[str, object]:
    message = await asyncio.wait_for(websocket.receive(), timeout=30)  # type: ignore[attr-defined]
    if message.type == WSMsgType.TEXT:
        try:
            event = json.loads(message.data)
        except json.JSONDecodeError as error:
            raise AssertionError("real cc-haha sent an invalid JSON WebSocket frame") from error
        if not isinstance(event, dict):
            raise AssertionError("real cc-haha sent a non-object WebSocket frame")
        return event
    if message.type in {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING}:
        raise AssertionError("real cc-haha WebSocket closed before operation completion")
    if message.type == WSMsgType.ERROR:
        raise AssertionError("real cc-haha WebSocket failed before operation completion")
    raise AssertionError(f"unexpected real cc-haha WebSocket frame type: {message.type}")


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def _wait_for_health(url: str, process: subprocess.Popen[str]) -> None:
    deadline = time.monotonic() + 30
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"cc-haha exited during startup with {process.returncode}")
        try:
            with urlopen(url, timeout=1) as response:  # noqa: S310 - literal loopback URL
                if response.status == 200:
                    return
        except (OSError, URLError) as error:
            last_error = error
        time.sleep(0.1)
    raise RuntimeError(f"cc-haha health check timed out: {last_error}")


async def _exercise_gateway(
    *,
    data_dir: Path,
    operation_work_dir: Path,
    cc_haha_url: str,
    forwarder_token: str,
    receipt_path: Path,
    browser_options: dict | None = None,
) -> None:
    async with AsyncExitStack() as resources:
        gateway = GatewayApp(data_dir=data_dir)
        resources.push_async_callback(gateway.stop)
        await gateway.create_user(
            username="real-smoke",
            password="Stage-1.5 real smoke password",
        )
        access_key = await gateway.create_access_key(
            owner_username="real-smoke",
            label="real-cc-haha",
        )
        await gateway.start(host="127.0.0.1", port=0)

        tunnel = TunnelClient(
            gateway_url=gateway.base_url,
            access_key=access_key,
            upstream_url=cc_haha_url,
            forwarder_token=forwarder_token,
        )
        resources.push_async_callback(tunnel.stop)
        await tunnel.start()
        await tunnel.wait_until_ready(timeout=5)

        if browser_options is not None:
            from cc_haha_gateway.tunnel import GatewayTunnel
            observations = []
            original_fail = GatewayTunnel._fail_http
            original_origin = GatewayApp._same_origin
            def observe_fail(instance, stream_id, state, error):
                observations.append({"event": "http_failure", "code": str(getattr(error, "code", "UNKNOWN")),
                                     "cause_code": "QUEUE_FULL" if isinstance(sys.exception(), asyncio.QueueFull) else "OTHER",
                                     "queue_length": state.queue.qsize(), "queue_limit": state.queue.maxsize})
                return original_fail(instance, stream_id, state, error)
            def observe_origin(instance, request):
                accepted = original_origin(instance, request)
                if request.path == "/_gateway/login":
                    observations.append({"event": "login_same_origin", "accepted": accepted,
                                         "host_matches": request.host == instance.base_url.split('://', 1)[1],
                                         "origin_null": request.headers.get("Origin") == "null"})
                return accepted
            resources.enter_context(patch.object(GatewayTunnel, "_fail_http", observe_fail))
            resources.enter_context(patch.object(GatewayApp, "_same_origin", observe_origin))
            command = [browser_options["node"], str(Path(__file__).with_name("verify_real_h5_browser.mjs"))]
            child = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            payload = {**browser_options, "gateway": gateway.base_url, "username": "real-smoke",
                       "password": "Stage-1.5 real smoke password", "workDir": str(operation_work_dir)}
            try:
                output, errors = await asyncio.wait_for(child.communicate((json.dumps(payload) + "\n").encode()), 120)
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()
                artifacts = Path(browser_options["artifacts"])
                artifacts.mkdir(parents=True, exist_ok=True)
                (artifacts / "gateway-diagnostics.json").write_text(json.dumps(observations, indent=2), encoding="utf-8")
            if child.returncode:
                raise AssertionError("real browser failed: " + errors.decode(errors="replace")[-2000:])
            if browser_options.get("diagnose"):
                raise AssertionError("diagnostic run only; rerun --browser without --browser-diagnose for acceptance")
            results = json.loads(output)
            receipts = [json.loads(line) for line in receipt_path.read_text(encoding="utf-8").splitlines()]
            for result in results:
                _assert_browser_evidence(result)
                _assert_single_submission(receipts, result["sentinel"])
            if {result["mode"] for result in results} != {"streaming", "missed_complete"}:
                raise AssertionError("missing browser case")
            await resources.aclose()
            await asyncio.sleep(0)
            if any(task is not asyncio.current_task() and not task.done() for task in asyncio.all_tasks()):
                raise AssertionError("browser smoke leaked asynchronous tasks")
            return

        session = ClientSession(
            cookie_jar=CookieJar(unsafe=True),
            timeout=_TIMEOUT,
        )
        resources.push_async_callback(session.close)

        async with session.get(f"{gateway.base_url}/_gateway/login") as response:
            login_page = await response.text()
            match = _LOGIN_CSRF.search(login_page)
            if response.status != 200 or match is None:
                raise AssertionError("gateway login page did not provide CSRF")

        async with session.post(
            f"{gateway.base_url}/_gateway/login",
            data={
                "username": "real-smoke",
                "password": "Stage-1.5 real smoke password",
                "csrf_token": match.group(1),
            },
            headers={"Origin": gateway.base_url},
            allow_redirects=False,
        ) as response:
            if response.status != 303:
                raise AssertionError(f"gateway login failed with {response.status}")

        async with session.get(f"{gateway.base_url}/_gateway/devices") as response:
            devices = await response.json()
            if response.status != 200 or len(devices.get("devices", [])) != 1:
                raise AssertionError("gateway did not expose the owned test device")
            device = devices["devices"][0]
            csrf_token = devices["csrf_token"]

        async with session.post(
            f"{gateway.base_url}/_gateway/devices/{device['key_id']}/select",
            json={"csrf_token": csrf_token},
            headers={
                "Origin": gateway.base_url,
                "X-CSRF-Token": csrf_token,
            },
        ) as response:
            if response.status != 200:
                raise AssertionError(f"device selection failed with {response.status}")

        async with session.get(f"{gateway.base_url}/_gateway/client-config") as response:
            client_config = await response.json()
            if client_config.get("mode") != "gateway-session":
                raise AssertionError("gateway-session was not advertised")

        async with session.get(f"{gateway.base_url}/health") as response:
            health = await response.json()
            if response.status != 200 or health.get("status") != "ok":
                raise AssertionError("real cc-haha health contract failed")

        async with session.get(f"{gateway.base_url}/") as response:
            shell = await response.text()
            if response.status != 200 or "<html" not in shell.lower():
                raise AssertionError("real cc-haha static shell contract failed")

        async with session.get(f"{gateway.base_url}/api/status") as response:
            status_body = await response.text()
            if response.status != 200:
                raise AssertionError(
                    f"real cc-haha /api/status failed with {response.status}: "
                    f"{status_body[:200]}"
                )
            if forwarder_token in status_body:
                raise AssertionError("forwarder token leaked in the API response")

        websocket = await session.ws_connect(
            f"{gateway.base_url}/ws/gateway-smoke",
            headers={"Origin": gateway.base_url},
            compress=0,
            timeout=ClientWSTimeout(ws_close=5),
        )
        resources.push_async_callback(websocket.close)
        if websocket.closed:
            raise AssertionError("real cc-haha WebSocket handshake closed immediately")
        await websocket.close()

        async with session.post(
            f"{gateway.base_url}/api/sessions",
            json={
                "workDir": str(operation_work_dir),
                "permissionMode": "default",
            },
            headers={"Origin": gateway.base_url},
        ) as response:
            create_body = await response.text()
            if response.status != 201:
                raise AssertionError(
                    f"real cc-haha session creation failed with {response.status}: "
                    f"{create_body[:200]}"
                )
            try:
                created_session = json.loads(create_body)
            except json.JSONDecodeError as error:
                raise AssertionError("session creation returned invalid JSON") from error
            session_id = created_session.get("sessionId")
            if not isinstance(session_id, str) or not session_id:
                raise AssertionError("session creation did not return a sessionId")

        operation_socket = await session.ws_connect(
            f"{gateway.base_url}/ws/{session_id}",
            headers={"Origin": gateway.base_url},
            compress=0,
            timeout=ClientWSTimeout(ws_close=5),
        )
        resources.push_async_callback(operation_socket.close)
        events: list[dict[str, object]] = []
        connected = await _receive_operation_event(operation_socket)
        events.append(connected)
        if (
            connected.get("type") != "connected"
            or connected.get("sessionId") != session_id
        ):
            raise AssertionError("real operation did not begin with its connected frame")

        sentinel = f"stage3-{secrets.token_hex(8)}"
        reconnected = False
        message_uuid = str(uuid.uuid4())
        await operation_socket.send_json(
            {
                "type": "user_message",
                "content": sentinel,
                "messageUuid": message_uuid,
            }
        )
        for _ in range(128):
            event = await _receive_operation_event(operation_socket)
            events.append(event)
            if event.get("type") == "content_start" and not reconnected:
                # Disconnect while the fixture is deliberately between stream frames.
                await operation_socket.close()
                if not await gateway.tunnels.is_online(device["key_id"]):
                    raise AssertionError("browser reconnect unexpectedly disconnected tunnel")
                operation_socket = await session.ws_connect(
                    f"{gateway.base_url}/ws/{session_id}",
                    headers={"Origin": gateway.base_url}, compress=0,
                    timeout=ClientWSTimeout(ws_close=5),
                )
                resources.push_async_callback(operation_socket.close)
                connection = await _receive_operation_event(operation_socket)
                if connection.get("type") != "connected" or connection.get("sessionId") != session_id:
                    raise AssertionError("browser reconnected to wrong session")
                await operation_socket.send_json({"type": "sync_state"})
                reconnected = True
            if event.get("type") == "error":
                raise AssertionError("real operation returned an error event")
            if event.get("type") == "message_complete":
                break
        else:
            raise AssertionError("real operation exceeded the WebSocket event limit")

        _assert_real_operation_contract(
            events,
            session_id=session_id,
            sentinel=sentinel,
        )
        if not reconnected:
            raise AssertionError("streaming browser reconnect was not exercised")
        await _sync_idle(operation_socket)
        async with session.get(f"{gateway.base_url}/api/sessions/{session_id}/messages") as response:
            if response.status != 200:
                raise AssertionError("session history unavailable after reconnect")
            await response.json()  # The stock Echo fixture does not persist transcripts.
        receipts = [json.loads(line) for line in receipt_path.read_text(encoding="utf-8").splitlines()]
        _assert_single_submission(receipts, sentinel)
        if receipts[0].get("uuid") != message_uuid:
            raise AssertionError("SDK receipt UUID differs from submitted message")

        old_cookies = {cookie.key: cookie.value for cookie in session.cookie_jar}
        async with session.post(
            f"{gateway.base_url}/_gateway/logout",
            headers={"Origin": gateway.base_url, "X-CSRF-Token": csrf_token},
        ) as response:
            if response.status != 204:
                raise AssertionError("logout failed")
        async with asyncio.timeout(2):
            while True:
                message = await operation_socket.receive()
                if message.type in {WSMsgType.CLOSE, WSMsgType.CLOSED}:
                    if operation_socket.close_code != 1008:
                        raise AssertionError("revoked real WS did not use policy close")
                    break
        if not await gateway.tunnels.is_online(device["key_id"]):
            raise AssertionError("Session logout revoked the device tunnel")
        async with session.get(f"{gateway.base_url}/api/sessions", cookies=old_cookies,
                               allow_redirects=False) as response:
            if response.status != 401:
                raise AssertionError("revoked cookie still authorizes HTTP")
        from aiohttp import WSServerHandshakeError
        try:
            leaked = await session.ws_connect(f"{gateway.base_url}/ws/{session_id}",
                headers={"Origin": gateway.base_url, "Cookie": "; ".join(f"{k}={v}" for k, v in old_cookies.items())})
        except WSServerHandshakeError as error:
            if error.status != 401:
                raise AssertionError("revoked WS returned unexpected status") from error
        else:
            await leaked.close()
            raise AssertionError("revoked cookie still authorizes WS")
        async with session.get(f"{gateway.base_url}/_gateway/login") as response:
            login_csrf = _LOGIN_CSRF.search(await response.text()).group(1)
        async with session.post(f"{gateway.base_url}/_gateway/login",
            data={"username": "real-smoke", "password": "Stage-1.5 real smoke password", "csrf_token": login_csrf},
            headers={"Origin": gateway.base_url}, allow_redirects=False) as response:
            if response.status != 303:
                raise AssertionError("re-login failed")
        async with session.get(f"{gateway.base_url}/_gateway/devices") as response:
            fresh = await response.json()
            if any(item.get("selected") for item in fresh["devices"]):
                raise AssertionError("re-login retained old device selection")
        async with session.get(f"{gateway.base_url}/api/sessions", allow_redirects=False) as response:
            if response.status == 200:
                raise AssertionError("re-login bypassed required device selection")

        # Revoke the device while attached to the same real, completed Session.
        fresh_csrf = fresh["csrf_token"]
        mutation_headers = {"Origin": gateway.base_url, "X-CSRF-Token": fresh_csrf}
        async with session.post(
            f"{gateway.base_url}/_gateway/devices/{device['key_id']}/select",
            json={"csrf_token": fresh_csrf}, headers=mutation_headers,
        ) as response:
            if response.status != 200:
                raise AssertionError("fresh device selection failed")
        revoked_socket = await session.ws_connect(
            f"{gateway.base_url}/ws/{session_id}", origin=gateway.base_url,
        )
        resources.push_async_callback(revoked_socket.close)
        connected = await _receive_operation_event(revoked_socket)
        if connected.get("type") != "connected" or connected.get("sessionId") != session_id:
            raise AssertionError("key revocation probe did not reach the real Session")
        async with asyncio.timeout(2):
            async with session.post(
                f"{gateway.base_url}/_gateway/keys/{device['key_id']}/revoke",
                json={"csrf_token": fresh_csrf}, headers=mutation_headers,
            ) as response:
                if response.status != 204:
                    raise AssertionError("online key revocation failed")
            await tunnel.wait_closed()
            while True:
                message = await revoked_socket.receive()
                if message.type in {WSMsgType.CLOSE, WSMsgType.CLOSED}:
                    if revoked_socket.close_code == 1000:
                        raise AssertionError("key revocation became a normal real WS close")
                    break
        if await gateway.tunnels.is_online(device["key_id"]):
            raise AssertionError("revoked key remained online")
        retry = TunnelClient(gateway_url=gateway.base_url, access_key=access_key,
                             upstream_url=cc_haha_url, forwarder_token=forwarder_token)
        try:
            await retry.start()
        except TunnelClientError as error:
            if error.code != "KEY_INVALID":
                raise AssertionError("revoked key returned unexpected reconnect error") from error
        else:
            raise AssertionError("revoked key reconnected")
        finally:
            await retry.stop()

    await asyncio.sleep(0)
    pending = [task for task in asyncio.all_tasks()
               if task is not asyncio.current_task() and not task.done()]
    if pending:
        raise AssertionError(f"gateway smoke leaked {len(pending)} asynchronous tasks")


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--cc-haha-dir",
        type=Path,
        required=True,
        help="path to a cc-haha source checkout with Bun dependencies installed",
    )
    parser.add_argument("--browser", action="store_true")
    parser.add_argument("--browser-form-only", action="store_true", help="unaltered real form only; no cc-haha, tunnel, H5 build or large assets")
    parser.add_argument("--browser-diagnose", action="store_true", help="diagnostic-only form policy A/B and HTTP queue observations")
    parser.add_argument("--node", default=os.environ.get("CC_HAHA_BROWSER_NODE", shutil.which("node")))
    parser.add_argument("--playwright-module", default=os.environ.get("CC_HAHA_PLAYWRIGHT_MODULE"))
    parser.add_argument("--edge-path", default=os.environ.get("CC_HAHA_EDGE_PATH"))
    parser.add_argument("--browser-artifacts", type=Path, default=REPOSITORY_ROOT / "artifacts" / "real-browser")
    return parser.parse_args()


def _assert_browser_evidence(result: dict) -> None:
    sent = result["sent"]
    users = [message for message in sent if message.get("type") == "user_message"]
    if len(users) != 1 or users[0].get("content") != result["sentinel"] or not users[0].get("messageUuid"):
        raise AssertionError("browser must submit exactly one identified user message")
    if not result["cut"] or result["connections"] < 2:
        raise AssertionError("browser reconnect missing")
    if not any(m.get("type") == "sync_state" and m["epoch"] >= 2 for m in sent):
        raise AssertionError("frontend sync_state missing")
    connected = [m for m in result["received"] if m.get("type") == "connected"]
    if not connected or any(m.get("sessionId") != result["sessionId"] for m in connected):
        raise AssertionError("wrong Session")
    target = "message_complete" if result["mode"] == "streaming" else "session_state"
    if not any(m.get("type") == target and m["epoch"] >= 2 and
               (target != "session_state" or m.get("turnState") == "idle") for m in result["received"]):
        raise AssertionError("recovered completion missing")
    if not result["idleDOM"] or not result["echoDOM"]:
        raise AssertionError("real UI recovery missing")


def _resolve_bun_command() -> str | None:
    if os.name != "nt":
        return shutil.which("bun")
    wrapper = shutil.which("bun.cmd")
    if wrapper:
        executable = Path(wrapper).parent / "node_modules" / "bun" / "bin" / "bun.exe"
        if executable.is_file():
            return str(executable)
    return shutil.which("bun.exe")


async def _exercise_real_form(args: argparse.Namespace) -> None:
    with tempfile.TemporaryDirectory(prefix="gateway-real-form-") as directory:
        gateway = GatewayApp(data_dir=directory)
        child = None
        try:
            password = secrets.token_urlsafe(32)
            await gateway.create_user(username="form-probe", password=password)
            await gateway.start()
            payload = {"formOnly": True, "gateway": gateway.base_url, "username": "form-probe",
                       "password": password, "playwrightModule": args.playwright_module,
                       "edgePath": args.edge_path, "artifacts": str(args.browser_artifacts.resolve())}
            child = await asyncio.create_subprocess_exec(args.node,
                str(Path(__file__).with_name("verify_real_h5_browser.mjs")),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            output, errors = await asyncio.wait_for(child.communicate((json.dumps(payload) + "\n").encode()), 45)
            if child.returncode:
                raise AssertionError("real form probe failed: " + errors.decode(errors="replace")[-1000:])
            print(output.decode().strip())
        finally:
            if child is not None and child.returncode is None:
                child.kill()
                await child.wait()
            await gateway.stop()


def main() -> int:
    args = _parse_args()
    if args.browser_form_only:
        asyncio.run(_exercise_real_form(args))
        print("Unaltered real browser form: PASS; no H5 recovery cases run")
        return 0
    if args.browser and (not args.node or not (Path(args.node).is_file() or shutil.which(args.node))):
        raise ValueError("--browser requires Node; provide --node or CC_HAHA_BROWSER_NODE")
    if args.browser and args.edge_path and not Path(args.edge_path).is_file():
        raise ValueError("--edge-path does not name an installed browser")
    cc_haha_dir = args.cc_haha_dir.resolve()
    server_entry = cc_haha_dir / "src" / "server" / "index.ts"
    mock_cli = (
        cc_haha_dir
        / "src"
        / "server"
        / "__tests__"
        / "fixtures"
        / "mock-sdk-cli.ts"
    )
    if not server_entry.is_file():
        print(f"error: cc-haha server entry not found under {cc_haha_dir}", file=sys.stderr)
        return 2
    if not mock_cli.is_file():
        print(f"error: cc-haha mock SDK CLI not found under {cc_haha_dir}", file=sys.stderr)
        return 2
    bun_command = _resolve_bun_command()
    if bun_command is None:
        print("error: Bun was not found; use a cc-haha development checkout", file=sys.stderr)
        return 2

    port = _free_loopback_port()
    cc_haha_url = f"http://127.0.0.1:{port}"
    forwarder_token = secrets.token_urlsafe(48)

    with tempfile.TemporaryDirectory(prefix="cc-haha-real-smoke-") as temp:
        temporary_root = Path(temp)
        operation_work_dir = temporary_root / "operation-workdir"
        operation_work_dir.mkdir()
        before_files = _business_snapshot(operation_work_dir)
        receipt_path = temporary_root / "sdk-receipts.jsonl"
        pid_path = temporary_root / "sdk.pid"
        wrapper = temporary_root / "observed-mock.ts"
        # Observe the existing fixture's actual SDK receive boundary without changing it.
        wrapper.write_text(
            "import { appendFileSync, writeFileSync } from 'node:fs';\n"
            f"appendFileSync({json.dumps(str(pid_path))}, String(process.pid) + '\\n');\n"
            "const Original = globalThis.WebSocket;\n"
            "globalThis.WebSocket = class extends Original {\n"
            " constructor(...args) { super(...args); this.addEventListener('message', event => {\n"
            " for (const line of String(event.data).split('\\n').filter(Boolean)) {\n"
            " const message = JSON.parse(line); if (message.type === 'user')\n"
            f" appendFileSync({json.dumps(str(receipt_path))}, JSON.stringify(message) + '\\n');\n"
            " } }); } };\n"
            f"await import({json.dumps(mock_cli.as_uri())});\n",
            encoding="utf-8",
        )
        stdout_path = temporary_root / "cc-haha.stdout.log"
        stderr_path = temporary_root / "cc-haha.stderr.log"
        h5_dist = cc_haha_dir / "desktop" / "dist"
        environment = _sandbox_child_env(temporary_root)
        if args.browser:
            h5_dist = temporary_root / "h5-dist"
            build = subprocess.run([bun_command, "--no-env-file", "run", str(cc_haha_dir / "desktop" / "node_modules" / "vite" / "bin" / "vite.js"),
                                    "build", "--outDir", str(h5_dist)],
                                   cwd=cc_haha_dir / "desktop", capture_output=True, text=True,
                                   encoding="utf-8", errors="replace", timeout=120, env=environment)
            if build.returncode:
                raise RuntimeError("sandbox H5 build failed: " + build.stderr[-1500:])
        environment.update(
            {
                "CLAUDE_CONFIG_DIR": str(temporary_root / "claude-config"),
                "CLAUDE_CLI_PATH": str(wrapper),
                "CLAUDE_H5_DIST_DIR": str(h5_dist),
                "CC_HAHA_GATEWAY_FORWARDER_TOKEN": forwarder_token,
                "NODE_ENV": "test",
                "MOCK_SDK_STREAM_DELAY_MS": "2000" if args.browser else "750",
            }
        )
        if args.browser:
            # Existing providerService env-auth fixture seam; the real SDK is
            # still replaced by the stock mock CLI. Any API fallback stays local.
            environment.update({"ANTHROPIC_API_KEY": "loopback-test-key",
                                "ANTHROPIC_BASE_URL": cc_haha_url + "/offline-provider-fixture"})

        with stdout_path.open("w", encoding="utf-8") as stdout, stderr_path.open(
            "w", encoding="utf-8"
        ) as stderr:
            process = subprocess.Popen(
                [
                    bun_command,
                    "--no-env-file",
                    "run",
                    str(server_entry),
                    "--port",
                    str(port),
                    "--host",
                    "127.0.0.1",
                ],
                cwd=cc_haha_dir,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=stdout,
                stderr=stderr,
                text=True,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
            try:
                _wait_for_health(f"{cc_haha_url}/health", process)
                asyncio.run(
                    _exercise_gateway(
                        data_dir=temporary_root / "gateway-data",
                        operation_work_dir=operation_work_dir,
                        cc_haha_url=cc_haha_url,
                        forwarder_token=forwarder_token,
                        receipt_path=receipt_path,
                        browser_options={"node": args.node, "playwrightModule": args.playwright_module, "diagnose": args.browser_diagnose,
                                         "edgePath": args.edge_path, "artifacts": str(args.browser_artifacts.resolve())} if args.browser else None,
                    )
                )
                if _business_snapshot(operation_work_dir) != before_files:
                    raise AssertionError("business workDir changed during text-only operation")
            except BaseException:
                stdout.flush()
                stderr.flush()
                details = (stdout_path.read_text(errors="replace") + "\n" + stderr_path.read_text(errors="replace"))
                print(details.replace(forwarder_token, "[redacted]")[-4000:], file=sys.stderr)
                raise
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                if process.poll() is None:
                    raise AssertionError("cc-haha server process leaked")
                if pid_path.exists():
                    sdk_pids = [int(line) for line in pid_path.read_text().splitlines()]
                    deadline = time.monotonic() + 5
                    while any(_pid_alive(pid) for pid in sdk_pids) and time.monotonic() < deadline:
                        time.sleep(0.05)
                    if any(_pid_alive(pid) for pid in sdk_pids):
                        # Reclaim this run's observed child, but fail the leak gate.
                        for sdk_pid in sdk_pids:
                            if not _pid_alive(sdk_pid):
                                continue
                            if os.name == "nt":
                                subprocess.run(["taskkill", "/PID", str(sdk_pid), "/T", "/F"],
                                               capture_output=True, check=False)
                            else:
                                import signal
                                os.kill(sdk_pid, signal.SIGKILL)
                        raise AssertionError("mock SDK child leaked after server shutdown")

    if args.browser:
        print("Stage 3 real H5 browser recovery smoke: PASS (2 cases)")
        return 0
    print("Stage 3 real cc-haha operation smoke: PASS")
    print(
        "Real operation, streaming browser reconnect, one SDK submission, sync idle, "
        "logout and online-key revocation, unchanged workDir and server/SDK process cleanup: OK"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
