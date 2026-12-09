"""Offline, isolated acceptance server using the current GatewayApp source."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import subprocess
import sys
import tempfile
import time
import tomllib

ROOT = Path(__file__).resolve().parents[1]
# Outside source/install tree, inside the private laboratory.
RUNS = ROOT.parent / "cc-haha-product-acceptance-runs"
sys.path.insert(0, str(ROOT / "src"))


def protected_directory() -> Path:
    RUNS.mkdir(exist_ok=True)
    path = Path(tempfile.mkdtemp(prefix="run-", dir=RUNS))
    if os.name == "nt":
        identity = subprocess.run(
            ["whoami", "/user", "/fo", "csv", "/nh"],
            capture_output=True, text=True, check=True,
        ).stdout
        match = re.search(r"S-1-5-[0-9-]+", identity)
        if not match:
            raise RuntimeError("Cannot determine current user SID")
        subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r",
             f"*{match.group(0)}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"],
            capture_output=True, check=True,
        )
    else:
        path.chmod(0o700)
    return path


def write_json(path: Path, value: object) -> None:
    descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def version_info() -> dict[str, object]:
    files = sorted((ROOT / "src").rglob("*.py")) + [Path(__file__).resolve()]
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.relative_to(ROOT).as_posix().encode())
        digest.update(path.read_bytes())
    import aiohttp
    return {
        "project_version": tomllib.loads((ROOT / "pyproject.toml").read_text())[
            "project"]["version"],
        "python": platform.python_version(), "python_executable": sys.executable,
        "platform": platform.platform(), "aiohttp": aiohttp.__version__,
        "source_root": str(ROOT), "source_sha256": digest.hexdigest(),
        "source_note": "Current working tree, including existing uncommitted edits",
    }


async def smoke(gateway: object, accounts: list[dict[str, object]]) -> list[str]:
    from aiohttp import ClientSession, ClientTimeout, CookieJar
    results: list[str] = []
    base = gateway.base_url
    for account in accounts:
        async with ClientSession(cookie_jar=CookieJar(unsafe=True),
                                 timeout=ClientTimeout(total=10), trust_env=False) as client:
            async with client.get(base + "/_gateway/healthz") as response:
                assert response.status == 200, "health failed"
            async with client.get(base + "/_gateway/login") as response:
                assert response.status == 200, "login page failed"
                match = re.search(r'name="csrf_token" value="([^"]+)"', await response.text())
                assert match, "missing login CSRF"
            async with client.post(base + "/_gateway/login", data={
                "username": account["username"], "password": account["password"],
                "csrf_token": match.group(1),
            }, headers={"Origin": base}, allow_redirects=False) as response:
                assert response.status == 303, "login failed"
                destination = response.headers.get("Location", "")
                if account["must_change_password"]:
                    assert "change-password" in destination, "forced change missing"
            if account["must_change_password"]:
                async with client.get(base + "/_gateway/change-password",
                                      headers={"Accept": "text/html"}) as response:
                    assert response.status == 200, "forced change page failed"
            else:
                async with client.get(base + "/_gateway/devices") as response:
                    assert response.status == 200, "devices failed"
                    devices = (await response.json())["devices"]
                    expected = account.get("device_key_id")
                    assert [d["key_id"] for d in devices] == ([expected] if expected else []), "device ownership failed"
                    assert all(not d["online"] for d in devices), "unexpected upstream"
                async with client.get(base + "/_gateway/admin/users",
                                      allow_redirects=False) as response:
                    assert response.status == (200 if account["is_admin"] else 403), "admin boundary failed"
            results.append(str(account["username"]) + ": real HTTP login and role/state checks passed")
    return results


async def serve(args: argparse.Namespace) -> None:
    from cc_haha_gateway.app import GatewayApp
    run = protected_directory()
    info = version_info()
    gateway = GatewayApp(data_dir=run / "data")
    accounts: list[dict[str, object]] = []
    try:
        for name, admin, forced in [
            ("accept_admin", True, False), ("accept_alice", False, False),
            ("accept_bob", False, False), ("accept_initial", False, True),
        ]:
            initial = secrets.token_urlsafe(32)
            user = await gateway.create_user(username=name, password=initial,
                is_admin=admin, must_change_password=True,
                temporary_password_expires_at=time.time() + 86400)
            password = initial
            if not forced:
                password = secrets.token_urlsafe(32)
                user = await asyncio.to_thread(gateway.store.change_password,
                                               user.id, initial, password)
            account: dict[str, object] = {
                "username": name, "password": password, "is_admin": admin,
                "must_change_password": forced,
                "preparation": "CLI Store fixture; not browser creation/password change",
            }
            if not admin:
                token = await gateway.create_access_key(owner_username=name,
                    label=name + " independent offline fixture")
                account["device_key_id"] = token.split(".", 1)[0]
                # Tunnel token is deliberately neither persisted nor displayed.
            if forced:
                account["suggested_new_password"] = secrets.token_urlsafe(32)
            accounts.append(account)
        write_json(run / "credentials.json", {"accounts": accounts})
        try:
            await gateway.start(host="127.0.0.1", port=args.port)
        except OSError:
            if args.port == 0:
                raise
            await gateway.start(host="127.0.0.1", port=0)
        checks = await smoke(gateway, accounts)
        manifest = {
            **info, "pid": os.getpid(), "url": gateway.base_url,
            "login_url": gateway.base_url + "/_gateway/login",
            "credentials_file": str(run / "credentials.json"),
            "data_dir": str(run / "data"), "started_at_unix": time.time(),
            "http_checks": checks,
            "evidence": "Actual source GatewayApp / real loopback HTTP; CLI account fixtures; no browser or H5 upstream exercised",
            "stop_command": f'"{sys.executable}" "{Path(__file__).resolve()}" stop --run-dir "{run}"',
        }
        write_json(run / "manifest.json", manifest)
        print(json.dumps({k: manifest[k] for k in (
            "url", "login_url", "credentials_file", "stop_command", "source_sha256")},
            ensure_ascii=False), flush=True)
        if not args.self_test:
            while not (run / "STOP").exists():
                await asyncio.sleep(0.25)
    finally:
        await gateway.stop()
        write_json(run / "stopped.json", {"stopped_at_unix": time.time()})


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    start = sub.add_parser("start")
    start.add_argument("--port", type=int, choices=(0, 18082), default=18082)
    start.add_argument("--self-test", action="store_true",
                       help="Run real HTTP checks, then stop without deleting evidence")
    stop = sub.add_parser("stop")
    stop.add_argument("--run-dir", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "stop":
            run = args.run_dir.resolve()
            if run.parent != RUNS.resolve() or not run.name.startswith("run-"):
                raise ValueError("Only an acceptance run directory may be stopped")
            if not (run / "manifest.json").is_file():
                raise ValueError("Acceptance manifest missing")
            if (run / "stopped.json").exists():
                print("Acceptance instance already stopped")
                return 0
            (run / "STOP").touch(mode=0o600, exist_ok=True)
            print("Stop requested for acceptance instance only")
            return 0
        if sys.version_info < (3, 11):
            raise RuntimeError("Python 3.11+ required")
        if os.name != "nt":
            os.umask(0o077)
        asyncio.run(serve(args))
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        # Never print exception payloads that might contain response secrets.
        print(f"Acceptance failed ({type(error).__name__}); no credentials printed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
