"""Black-box onedir acceptance. Never import gateway production modules.

The harness needs aiohttp; the two tested executables receive an empty PATH.
Launcher stdout follows its two frozen, human-readable startup lines.
Secrets are held in memory only; failure output is deliberately fixed.
"""
from __future__ import annotations

import argparse
import ast
import asyncio
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

from aiohttp import ClientSession, CookieJar, TCPConnector, ClientConnectorCertificateError, web
from yarl import URL


async def launcher_startup(child: Child, initializing: bool) -> tuple[str, str | None]:
    """Exact text prefixes, stdout only; no guessing, JSON or secret diagnostics."""
    password = None
    async with asyncio.timeout(30):
        while True:
            raw = await child.stdout_lines.get()
            if raw is None:
                raise AssertionError("launcher exited before readiness")
            line = raw.rstrip(b"\r\n")
            prefix = b"Administrator password (shown once): "
            if line.startswith(prefix):
                assert initializing and password is None, "unexpected password disclosure"
                password = line[len(prefix):].decode("ascii", "strict")
                assert re.fullmatch(r"[A-Za-z0-9_-]{32,128}", password), "invalid initialization output"
            elif line.startswith(b"cc-haha gateway listening on "):
                base = line.removeprefix(b"cc-haha gateway listening on ").decode("ascii", "strict")
                parsed = urlsplit(base)
                assert parsed.scheme in ("http", "https") and not parsed.username and not parsed.password
                assert not parsed.path and not parsed.query and not parsed.fragment
                assert ipaddress.ip_address(parsed.hostname).is_loopback and 0 < parsed.port <= 65535
                assert (password is not None) == initializing, "missing initialization output"
                return base, password


def public_tls_fixtures() -> dict[str, str]:
    """Read public literal fixtures without executing tests or importing production."""
    root = Path(__file__).resolve().parents[1]
    values = {}
    for relative in ("tests/unit/test_tunnel_tls_errors.py", "tests/integration/test_gateway_tls.py"):
        tree = ast.parse((root / relative).read_text(encoding="utf-8"))
        for node in tree.body:
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant):
                for target in node.targets:
                    if isinstance(target, ast.Name) and target.id in {
                        "CA_PEM", "LOOPBACK_PEM", "WRONG_HOST_PEM", "TEST_KEY_PEM", "EXPIRED_PEM"
                    }:
                        values[target.id] = node.value.value
    assert len(values) == 5, "public TLS fixture missing"
    return values


def write_public_fixture(path: Path, contents: str) -> None:
    """Only public, checked-in TEST-ONLY PEM literals may pass here."""
    with path.open("x", encoding="ascii") as stream:
        stream.write(contents)
    path.chmod(0o600)


def isolated_env(directory: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items()
           if k.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"}}
    env.update(PATH="", HOME=str(directory), USERPROFILE=str(directory),
               TEMP=str(directory), TMP=str(directory), TMPDIR=str(directory),
               APPDATA=str(directory / "appdata"), LOCALAPPDATA=str(directory / "local"),
               XDG_CONFIG_HOME=str(directory / "config"), XDG_DATA_HOME=str(directory / "data"))
    return env


def snapshot(root: Path) -> dict[str, str]:
    return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in root.rglob("*") if p.is_file()}


def verify_payload(executable: Path) -> dict:
    root = executable.parent.resolve()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    for path in root.rglob("*"):
        assert path.resolve().is_relative_to(root), "payload escapes component"
        assert not (path.is_symlink() and path.is_dir()), "unexpected directory symlink"
    actual = snapshot(root)
    actual.pop("manifest.json")
    assert actual == manifest["files"], "payload manifest mismatch"
    links = {path.relative_to(root).as_posix(): path.readlink().as_posix()
             for path in root.rglob("*") if path.is_symlink()}
    assert links == manifest.get("links", {}), "payload symlink mismatch"
    version = (root / "VERSION").read_text(encoding="ascii").strip()
    assert version == manifest["version"], "payload version mismatch"
    return {"version": version, "target": manifest["target"], "files": len(actual),
            "executable_sha256": hashlib.sha256(executable.read_bytes()).hexdigest(),
            "manifest_sha256": hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest()}


class Child:
    def __init__(self, process: asyncio.subprocess.Process, *, console_control: bool = False,
                 require_clean_exit: bool = False):
        self.process = process
        self.console_control = console_control
        self.require_clean_exit = require_clean_exit
        self.forced_cleanup = False
        self.lines: list[bytes] = []
        self.queue: asyncio.Queue[dict] = asyncio.Queue()
        self.stdout_lines: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.tasks = [asyncio.create_task(self.read(process.stdout, True)),
                      asyncio.create_task(self.read(process.stderr, False))]

    async def read(self, stream, events: bool) -> None:
        while line := await stream.readline():
            if sum(map(len, self.lines)) + len(line) > 256 * 1024:
                self.forced_cleanup = True
                self.process.kill()
                return
            self.lines.append(line)
            if events:
                self.stdout_lines.put_nowait(line)
                try:
                    event = json.loads(line)
                    if isinstance(event, dict):
                        self.queue.put_nowait(event)
                except (ValueError, UnicodeError):
                    pass
        if events:
            self.stdout_lines.put_nowait(None)

    @classmethod
    async def start(cls, exe: Path, args: list[str], directory: Path,
                    trust_file: Path | None = None, *, graceful: bool = False) -> Child:
        env = isolated_env(directory)
        if trust_file is not None:
            # Process-local OpenSSL CA, never system trust. No verification bypass.
            env["SSL_CERT_FILE"] = str(trust_file.resolve())
        command = [str(exe.resolve()), *args]
        options = {}
        console_control = graceful and os.name == "nt"
        if console_control:
            command = [sys.executable, str(Path(__file__).resolve()), "--windows-console-child", *command]
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = subprocess.SW_HIDE
            options = {"creationflags": subprocess.CREATE_NEW_CONSOLE, "startupinfo": startup}
        process = await asyncio.create_subprocess_exec(
            *command, cwd=directory, env=env, **options,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, limit=65536)
        return cls(process, console_control=console_control, require_clean_exit=graceful)

    async def event(self, names: set[str]) -> dict:
        async with asyncio.timeout(30):
            while True:
                event = await self.queue.get()
                if event.get("event") in names or event.get("state") in names:
                    return event

    async def close(self) -> None:
        if self.process.returncode is None:
            if self.console_control:
                self.process.stdin.write(b"CTRL_C\n")
                await self.process.stdin.drain()
            else:
                self.process.terminate()
        try:
            await asyncio.wait_for(self.process.wait(), 15)
        except TimeoutError:
            self.forced_cleanup = True
            self.process.kill()
            await asyncio.wait_for(self.process.wait(), 5)
        await asyncio.gather(*self.tasks)
        assert not self.forced_cleanup, "forced cleanup is not graceful acceptance"
        if self.require_clean_exit:
            assert self.process.returncode == 0, "gateway did not exit cleanly"

    def assert_no_secrets(self, values: list[str]) -> None:
        output = b"".join(self.lines)
        assert all(value.encode() not in output for value in values), "secret leakage"


async def close_children(children: list[Child]) -> None:
    """One cleanup failure must not prevent reaping the other owned children."""
    results = await asyncio.gather(*(child.close() for child in reversed(children)), return_exceptions=True)
    if any(isinstance(result, BaseException) for result in results):
        raise AssertionError("child cleanup failed") from None


async def login(browser: ClientSession, base: str, password: str) -> int:
    async with browser.get(base + "/_gateway/login") as response:
        page = await response.text()
    match = re.search(r'name=[\"\']csrf_token[\"\'][^>]*value=[\"\']([^\"\']+)', page)
    assert match, "login CSRF missing"
    async with browser.post(base + "/_gateway/login", data={
        "username": "release_admin", "password": password, "csrf_token": match[1]},
        headers={"Origin": base}, allow_redirects=False) as response:
        return response.status


async def mutate(browser: ClientSession, base: str, path: str, fields: dict) -> dict:
    cookie_name = "__Host-cc_haha_csrf" if base.startswith("https:") else "cc_haha_csrf_http"
    csrf = browser.cookie_jar.filter_cookies(URL(base))[cookie_name].value
    async with browser.post(base + path, json={**fields, "csrf_token": csrf},
                            headers={"Origin": base, "X-CSRF-Token": csrf}) as response:
        assert response.status in (200, 201, 204), "mutation rejected"
        return await response.json() if response.status != 204 else {}


async def verify(gateway_exe: Path, tunnel_exe: Path, cert: Path | None = None,
                 key_file: Path | None = None, ca_file: Path | None = None) -> dict:
    assert gateway_exe.is_file() and tunnel_exe.is_file(), "release executables missing"
    before = {str(p.parent): snapshot(p.parent) for p in (gateway_exe, tunnel_exe)}
    children: list[Child] = []
    with tempfile.TemporaryDirectory(prefix="release-blackbox-") as temp:
        directory = Path(temp)
        forwarder = secrets.token_urlsafe(32)
        marker = secrets.token_urlsafe(24)
        async def fake(request):
            assert request.headers.get("X-CC-Haha-Gateway-Forwarder") == "Bearer " + forwarder
            if request.path == "/release-ws":
                ws = web.WebSocketResponse()
                await ws.prepare(request)
                async for message in ws:
                    await ws.send_str(message.data)
                return ws
            return web.Response(text=marker)
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", fake)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        upstream = "http://127.0.0.1:" + str(site._server.sockets[0].getsockname()[1])
        args = ["--data-dir", str(directory / "persistent"), "--host", "127.0.0.1", "--port", "0"]
        args += (["--tls-cert", str(cert.resolve()), "--tls-key", str(key_file.resolve())]
                 if cert and key_file else ["--allow-insecure-http"])
        context = ssl.create_default_context(cafile=str(ca_file)) if ca_file else None
        password = ""
        initial_password = ""
        access_key = ""
        saved_config = None
        server_secret_hashes = None
        try:
            for restart in (False, True):
                server = await Child.start(gateway_exe, args + ([] if restart else ["--init-admin", "release_admin"]), directory, graceful=True)
                children.append(server)
                base, startup_password = await launcher_startup(server, not restart)
                if not restart:
                    initial_password = startup_password
                    password = initial_password
                    assert isinstance(password, str) and len(password) >= 16
                async with ClientSession(cookie_jar=CookieJar(unsafe=True), connector=TCPConnector(ssl=context)) as browser:
                    assert await login(browser, base, password) in (302, 303)
                    if not restart:
                        new_password = secrets.token_urlsafe(32)
                        await mutate(browser, base, "/_gateway/change-password", {
                            "current_password": password, "new_password": new_password})
                        password = new_password
                        assert await login(browser, base, password) in (302, 303)
                        created = await mutate(browser, base, "/_gateway/keys/create", {"label": "release fixture"})
                        access_key = created["access_key"]
                        async with browser.get(base + "/_gateway/account") as response:
                            account_body = await response.text()
                            assert access_key not in account_body and access_key.split(".", 1)[1] not in account_body
                    # Wrong-password denial must not disclose supplied credentials.
                    wrong_password = secrets.token_urlsafe(32)
                    async with ClientSession(cookie_jar=CookieJar(unsafe=True), connector=TCPConnector(ssl=context)) as outsider:
                        assert await login(outsider, base, wrong_password) == 401
                        async with outsider.get(base + "/_gateway/devices", allow_redirects=False) as response:
                            assert response.status in (401, 303)
                            assert wrong_password not in await response.text()
                    client = await Child.start(tunnel_exe, ["--gateway", base, "--upstream", upstream], directory, ca_file)
                    children.append(client)
                    client.process.stdin.write((json.dumps({"access_key": access_key, "forwarder_token": forwarder}) + "\n").encode())
                    await client.process.stdin.drain()
                    await client.event({"online"})
                    await mutate(browser, base, "/_gateway/devices/" + access_key.split(".")[0] + "/select", {})
                    async with browser.get(base + "/release-http") as response:
                        assert response.status == 200 and await response.text() == marker
                    async with browser.ws_connect(base + "/release-ws", origin=base) as ws:
                        await ws.send_str(marker)
                        assert (await ws.receive(timeout=10)).data == marker
                    if restart:
                        # Final shutdown is exercised with an online tunnel,
                        # not only after every client has already disconnected.
                        await server.close()
                        await client.event({"backoff"})
                    await client.close()
                    client.assert_no_secrets([access_key, forwarder, password])
                await server.close()
                if os.name != "nt":
                    assert ((directory / "persistent").stat().st_mode & 0o777) == 0o700, "data directory must be 0700"
                server.assert_no_secrets([password, access_key, access_key.split(".", 1)[1], forwarder, wrong_password])
                if restart:
                    server.assert_no_secrets([initial_password])
                else:
                    assert b"".join(server.lines).count(initial_password.encode()) == 1, "password must display once"
                for data_file in (directory / "persistent").rglob("*"):
                    if data_file.is_file():
                        contents = data_file.read_bytes()
                        assert all(value.encode() not in contents for value in (initial_password, password, access_key, access_key.split(".", 1)[1])), "plaintext persisted"
                config_bytes = (directory / "persistent" / "launcher.json").read_bytes()
                secret_hashes = {path.name: hashlib.sha256(path.read_bytes()).hexdigest()
                                 for path in (directory / "persistent").glob("*.secret")}
                assert secret_hashes, "server secrets missing"
                if os.name != "nt":
                    assert all((path.stat().st_mode & 0o777) == 0o600
                               for path in (directory / "persistent").glob("*.secret")), "server secrets must be 0600"
                if restart:
                    assert saved_config == config_bytes and server_secret_hashes == secret_hashes, "restart changed persistent configuration or secrets"
                else:
                    saved_config, server_secret_hashes = config_bytes, secret_hashes
            assert before == {str(p.parent): snapshot(p.parent) for p in (gateway_exe, tunnel_exe)}, "installation modified"
            return {"result": "PASS", "python_in_child_path": False, "http_ws": True,
                    "restart_credentials": True, "installation_unchanged": True, "tls": bool(cert),
                    "gateway_exit": "Ctrl-C/0" if os.name == "nt" else "SIGTERM/0",
                    "shutdown_with_online_tunnel": True,
                    "data_mode": "0700" if os.name != "nt" else "not-posix"}
        finally:
            try:
                await close_children(children)
            finally:
                await runner.cleanup()


async def verify_tls_fixture(tunnel_exe: Path | None = None,
                             gateway_exe: Path | None = None) -> dict:
    """HTTPS/WSS rejection plus frozen tunnel classification, independent of launcher.

    Success case deliberately returns HTTP 401: TLS must succeed and the frozen
    tunnel must report KEY_INVALID, proving TLS_ERROR isn't a generic fallback.
    Rejected TLS must never reach the HTTP handler with the Authorization secret.
    """
    fixtures = public_tls_fixtures()
    results = {}
    with tempfile.TemporaryDirectory(prefix="release-public-tls-") as temp:
        directory = Path(temp)
        key_file = directory / "PUBLIC-TEST-ONLY-key.pem"
        write_public_fixture(key_file, fixtures["TEST_KEY_PEM"])
        cases = (
            ("trusted_auth_rejected", "LOOPBACK_PEM", "CA_PEM", None),
            ("untrusted", "LOOPBACK_PEM", "EXPIRED_PEM", None),
            ("wrong_hostname", "WRONG_HOST_PEM", "CA_PEM", 64),
            ("expired", "EXPIRED_PEM", "EXPIRED_PEM", 10),
        )
        for name, certificate, trust, expected_verify_code in cases:
            cert_file, ca_file = directory / (name + ".pem"), directory / (name + "-ca.pem")
            write_public_fixture(cert_file, fixtures[certificate])
            write_public_fixture(ca_file, fixtures[trust])
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(cert_file, key_file)
            hits = []
            async def reject(request):
                hits.append(request.headers.get("Authorization", ""))
                return web.json_response({"error": "KEY_INVALID"}, status=401)
            app = web.Application()
            app.router.add_route("*", "/{tail:.*}", reject)
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            child = None
            server = None
            try:
                if gateway_exe is None:
                    await web.TCPSite(runner, "127.0.0.1", 0, ssl_context=context).start()
                    base = f"https://127.0.0.1:{runner.addresses[0][1]}"
                else:
                    server = await Child.start(gateway_exe, [
                        "--host", "127.0.0.1", "--port", "0", "--data-dir", str(directory / (name + "-data")),
                        "--tls-cert", str(cert_file), "--tls-key", str(key_file),
                        "--init-admin", "release_admin"], directory, graceful=True)
                    base, initial_password = await launcher_startup(server, True)
                trusted = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                trusted.load_verify_locations(cafile=str(ca_file))
                async with ClientSession(connector=TCPConnector(ssl=trusted)) as browser:
                    for websocket in (False, True):
                        if name == "trusted_auth_rejected":
                            if not websocket:
                                async with browser.get(base + "/_gateway/v1/tunnels/connect") as response:
                                    assert response.status == 401
                            continue
                        try:
                            if websocket:
                                await browser.ws_connect(base)
                            else:
                                async with browser.get(base):
                                    pass
                        except ClientConnectorCertificateError as error:
                            if expected_verify_code is not None:
                                assert error.certificate_error.verify_code == expected_verify_code
                        else:
                            raise AssertionError("invalid TLS accepted")
                hits.clear()
                if tunnel_exe is not None:
                    secret_key = "cgk_" + secrets.token_hex(16) + "." + secrets.token_urlsafe(32)
                    forwarder = secrets.token_urlsafe(32)
                    child = await Child.start(tunnel_exe, ["--gateway", base, "--upstream", "http://127.0.0.1:9"], directory, ca_file)
                    child.process.stdin.write((json.dumps({"access_key": secret_key, "forwarder_token": forwarder}) + "\n").encode())
                    await child.process.stdin.drain()
                    event = await child.event({"auth_failed", "terminal_error"})
                    expected = "KEY_INVALID" if name == "trusted_auth_rejected" else "TLS_ERROR"
                    assert event.get("error_code") == expected, "wrong failure classification"
                    await asyncio.wait_for(child.process.wait(), 10)
                    await child.close()
                    child.assert_no_secrets([secret_key, forwarder])
                    if gateway_exe is None:
                        assert hits == (["Bearer " + secret_key] if name == "trusted_auth_rejected" else []), "TLS boundary violation"
                    if server is not None:
                        await server.close()
                        server.assert_no_secrets([secret_key, forwarder])
                        assert b"".join(server.lines).count(initial_password.encode()) == 1
                results[name] = "PASS"
            finally:
                try:
                    await close_children([p for p in (server, child) if p is not None])
                finally:
                    await runner.cleanup()
    return {"result": "PASS", "tls_cases": results, "frozen_client": tunnel_exe is not None,
            "frozen_gateway": gateway_exe is not None, "system_trust_modified": False}


async def verify_launcher_rejections(gateway_exe: Path) -> dict:
    with tempfile.TemporaryDirectory(prefix="release-config-rejections-") as temp:
        directory = Path(temp)
        private_marker = secrets.token_urlsafe(32)
        cert = directory / (private_marker + "-cert.pem")
        key = directory / (private_marker + "-key.pem")
        # Deliberately invalid test material, not a real private key.
        write_public_fixture(cert, "INVALID TEST CERTIFICATE " + private_marker)
        write_public_fixture(key, "INVALID TEST KEY " + private_marker)
        cases = {
            "malformed_tls": (["--tls-cert", str(cert), "--tls-key", str(key), "--init-admin", "release_admin"], b"TLS_CONFIG_INVALID"),
            # Refusal occurs before binding. Loopback intentionally supports web
            # setup; unattended non-loopback still requires explicit bootstrap.
            "no_implicit_admin": (["--host", "0.0.0.0", "--port", "8080", "--public-origin",
                                   "http://192.0.2.1:8080", "--allow-insecure-http"], b"ADMIN_INIT_REQUIRED"),
        }
        for name, (extra, expected) in cases.items():
            child = await Child.start(gateway_exe, ["--host", "127.0.0.1", "--port", "0",
                                      "--data-dir", str(directory / name), *extra], directory)
            try:
                assert await asyncio.wait_for(child.process.wait(), 10) == 2
                await child.close()
                child.assert_no_secrets([private_marker, str(cert), str(key)])
                output = b"".join(child.lines)
                assert expected in output and b"Traceback" not in output
                assert b"Administrator password (shown once): " not in output
            finally:
                await child.close()
    return {"malformed_tls": "PASS", "no_implicit_admin": "PASS"}


async def launcher_setup_startup(child: Child) -> tuple[str, str]:
    base, _ = await launcher_startup(child, False)
    prefix = b"Local setup token (valid 15 minutes, shown once): "
    tokens = [line.rstrip(b"\r\n")[len(prefix):] for line in child.lines if line.startswith(prefix)]
    assert len(tokens) == 1, "setup token must display exactly once"
    token = tokens[0].decode("ascii", "strict")
    assert re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token), "invalid setup output"
    return base, token


async def verify_loopback_setup(gateway_exe: Path) -> dict:
    """Real one-time setup with matching browser CSRF; secrets remain in memory."""
    with tempfile.TemporaryDirectory(prefix="release-web-setup-") as temp:
        directory = Path(temp)
        child = await Child.start(gateway_exe, ["--host", "127.0.0.1", "--port", "0",
            "--data-dir", str(directory / "data"), "--allow-insecure-http"], directory, graceful=True)
        try:
            base, token = await launcher_setup_startup(child)
            password = secrets.token_urlsafe(32)
            async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as browser:
                async with browser.get(base + "/_gateway/admin/users") as response:
                    assert response.status == 401
                async with browser.get(base + "/_gateway/setup") as response:
                    assert response.status == 200
                    page = await response.text()
                    assert token not in page
                    csrf = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', page).group(1)
                async with browser.post(base + "/_gateway/setup", json={"username": "release_admin",
                    "password": password, "invitation_token": token, "csrf_token": csrf},
                    headers={"Origin": base}) as response:
                    assert response.status == 200
                # Fresh token from the SAME browser's cookie jar, not a CSRF
                # mismatch that could mask failure to consume the setup token.
                async with browser.get(base + "/_gateway/login") as response:
                    csrf = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text()).group(1)
                async with browser.post(base + "/_gateway/setup", json={"username": "replay_admin",
                    "password": password, "invitation_token": token, "csrf_token": csrf},
                    headers={"Origin": base}) as response:
                    assert response.status == 400
                    assert await response.json() == {"error": "REGISTRATION_REJECTED"}
                assert await login(browser, base, password) == 303
                async with browser.get(base + "/_gateway/admin/users") as response:
                    assert response.status == 200
                    assert [user["username"] for user in (await response.json())["users"]] == ["release_admin"]
                async with browser.get(base + "/_gateway/setup") as response:
                    assert response.status == 403
            child.assert_no_secrets([password])
            return {"result": "PASS", "anonymous_admin_status": 401, "setup_status": 200,
                    "matching_csrf_replay_status": 400, "replay_user_created": False,
                    "initialized_setup_status": 403, "setup_token_logged_in_report": False}
        finally:
            await child.close()


async def verify_start_script(gateway_exe: Path) -> dict:
    """Execute the shipped script from an unrelated cwd, without PATH Python."""
    with tempfile.TemporaryDirectory(prefix="release-start-script-") as temp:
        directory = Path(temp)
        env = isolated_env(directory)
        if os.name == "nt":
            script = gateway_exe.parent / "start.cmd"
            assert script.is_file(), "Windows startup script missing"
            # Only --help is forwarded; no credentials or arbitrary shell input.
            command = [os.environ["COMSPEC"], "/d", "/c", str(script), "--help"]
        else:
            script = gateway_exe.parent / "start.sh"
            assert os.access(script, os.X_OK), "Linux startup script is not executable"
            assert b"\r\n" not in script.read_bytes(), "Linux startup script requires LF"
            # Shell utilities aren't Python. Provide only the utility the script
            # uses; do not expose /usr/bin/python via the child's PATH.
            utilities = directory / "utilities"
            utilities.mkdir()
            (utilities / "dirname").symlink_to("/usr/bin/dirname")
            env["PATH"] = str(utilities)
            command = ["/bin/bash", str(script), "--help"]
        process = await asyncio.create_subprocess_exec(*command, cwd=directory, env=env,
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 10)
            assert process.returncode == 0 and b"--data-dir" in stdout, "startup script failed"
            assert b"Traceback" not in stderr
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    return {"script": script.name, "help_exit": 0, "python_in_path": False}


async def verify_suite(gateway_exe: Path, tunnel_exe: Path) -> dict:
    payloads = {name: verify_payload(exe) for name, exe in (("gateway", gateway_exe), ("tunnel", tunnel_exe))}
    assert payloads["gateway"]["version"] == payloads["tunnel"]["version"]
    scripts = await verify_start_script(gateway_exe)
    http = await verify(gateway_exe, tunnel_exe)
    with tempfile.TemporaryDirectory(prefix="release-positive-tls-") as temp:
        directory = Path(temp)
        fixtures = public_tls_fixtures()
        ca, cert, key = (directory / name for name in ("ca.pem", "cert.pem", "key.pem"))
        for path, contents in ((ca, fixtures["CA_PEM"]), (cert, fixtures["LOOPBACK_PEM"]), (key, fixtures["TEST_KEY_PEM"])):
            write_public_fixture(path, contents)
        tls = await verify(gateway_exe, tunnel_exe, cert, key, ca)
    negative = await verify_tls_fixture(tunnel_exe, gateway_exe)
    rejections = await verify_launcher_rejections(gateway_exe)
    setup = await verify_loopback_setup(gateway_exe)
    assert payloads == {name: verify_payload(exe) for name, exe in (("gateway", gateway_exe), ("tunnel", tunnel_exe))}
    return {"result": "PASS", "http": http, "https": tls, "tls_negative": negative,
            "launcher_rejections": rejections, "loopback_setup": setup,
            "startup_script": scripts, "payloads": payloads}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path, nargs="?")
    parser.add_argument("tunnel", type=Path, nargs="?")
    parser.add_argument("--tls-fixture-only", action="store_true")
    parser.add_argument("--suite", action="store_true")
    parser.add_argument("--tls-cert", type=Path)
    parser.add_argument("--tls-key", type=Path)
    parser.add_argument("--tls-ca", type=Path)
    parser.add_argument("--report", type=Path, help="New secret-free result JSON; never raw child output")
    args = parser.parse_args()
    for name in ("gateway", "tunnel"):
        if getattr(args, name) is not None:
            setattr(args, name, getattr(args, name).resolve())
    if bool(args.tls_cert) != bool(args.tls_key):
        parser.error("TLS requires both files")
    try:
        if args.tls_fixture_only:
            result = asyncio.run(verify_tls_fixture(args.tunnel))
        else:
            if args.gateway is None or args.tunnel is None:
                parser.error("gateway and tunnel executables required")
            result = asyncio.run(verify_suite(args.gateway, args.tunnel) if args.suite else
                                 verify(args.gateway, args.tunnel, args.tls_cert, args.tls_key, args.tls_ca))
    except Exception:
        print(json.dumps({"result": "FAIL", "reason": "release acceptance failed; output withheld to protect secrets"}))
        raise SystemExit(1) from None
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        with args.report.open("x", encoding="utf-8") as report:
            json.dump(result, report, indent=2)
            report.write("\n")
    print(json.dumps(result))


def windows_console_child(arguments: list[str]) -> int:
    """Isolated hidden-console controller; Ctrl-C targets only its own console.

    This is test infrastructure running in harness Python, not a dependency of
    the gateway executable. The child inherits empty PATH and no Python config.
    A handler protects only this controller; no inherited IGNORE flag is set.
    """
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    handler_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.DWORD)
    handler = handler_type(lambda event: True)
    kernel.SetConsoleCtrlHandler.argtypes = [handler_type, wintypes.BOOL]
    kernel.SetConsoleCtrlHandler.restype = wintypes.BOOL
    kernel.GenerateConsoleCtrlEvent.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.GenerateConsoleCtrlEvent.restype = wintypes.BOOL
    if not kernel.SetConsoleCtrlHandler(handler, True):
        return 90
    child = subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=sys.stdout,
                             stderr=sys.stderr, shell=False)
    forced = False
    try:
        # The control command is fixed and contains no credentials.
        if sys.stdin.buffer.readline() != b"CTRL_C\n":
            raise RuntimeError("invalid controller command")
        if child.poll() is None and not kernel.GenerateConsoleCtrlEvent(0, 0):
            raise RuntimeError("Ctrl-C delivery failed")
        code = child.wait(timeout=10)
    except Exception:
        forced = True
        child.kill()
        child.wait(timeout=5)
        code = 91
    finally:
        if child.poll() is None:
            forced = True
            child.kill()
            child.wait(timeout=5)
    print(json.dumps({"event": "release_control", "signal": "CTRL_C_EVENT",
                      "child_exit_code": child.returncode, "forced_cleanup": forced}), flush=True)
    return code if code == 0 and not forced else 91


if __name__ == "__main__":
    if sys.argv[1:2] == ["--windows-console-child"]:
        raise SystemExit(windows_console_child(sys.argv[2:]))
    main()
