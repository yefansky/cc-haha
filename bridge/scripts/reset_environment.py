"""Move a stopped gateway's data to a sibling backup; standard library only.

This is an interactive recovery tool, not a service controller. Process scans
and runtime lock probes are snapshots. Do not start or restart a gateway during
reset: the probe is released before moving the directory, so reset is not atomic
with respect to a concurrent service start (including on Windows).
"""

from __future__ import annotations

import argparse
import ctypes
from datetime import datetime, timezone
import errno
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from types import ModuleType
import uuid


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_FILES = frozenset({
    "gateway.runtime.lock", "gateway.runtime.json", "gateway.runtime.tmp", "gateway.stop.json",
})
ALLOWED_FILES = frozenset({
    "gateway.sqlite3", "key.secret", "session.secret", "csrf.secret",
    "gateway.sqlite3-wal", "gateway.sqlite3-shm", "gateway.sqlite3-journal",
}) | RUNTIME_FILES
PYTHON_PROCESS = re.compile(r"(?:pythonw?|pypy)(?:\d+(?:\.\d+)*)?(?:\.exe)?$", re.I)
GATEWAY_MODULE = re.compile(
    r"(?:^|\s)-m\s*[\"']?cc_haha_gateway(?:\.[a-zA-Z_][a-zA-Z_0-9]*)*[\"']?(?=\s|$)"
)
NATIVE_NAMES = {"cc-haha-gateway", "cc-haha-gateway.exe",
                "cc_haha_gateway", "cc_haha_gateway.exe"}
SCAN_ERROR = "Cannot reliably inspect running processes; reset refused. No data changed."


class ResetRefused(RuntimeError):
    """A safe, credential-free explanation that can be shown to the operator."""


def default_data_directory() -> Path:
    # Keep in sync with scripts/bootstrap.py; do not import/install the gateway.
    if os.name == "nt":
        value = os.environ.get("LOCALAPPDATA")
        if not value:
            raise ResetRefused("LOCALAPPDATA is not set; supply --data-dir.")
        return Path(value) / "cc-haha-remote-gateway"
    value = os.environ.get("XDG_DATA_HOME")
    if value:
        return Path(value) / "cc-haha-remote-gateway"
    value = os.environ.get("HOME")
    if not value:
        raise ResetRefused("Neither XDG_DATA_HOME nor HOME is set; supply --data-dir.")
    return Path(value) / ".local" / "share" / "cc-haha-remote-gateway"


def is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & 0x400  # Windows reparse point, including junctions.
    )


def fingerprint(info: os.stat_result) -> tuple[int, ...]:
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns, info.st_nlink)


def validate_directory(raw: Path) -> tuple[Path, tuple | None]:
    """Reject links in every component before resolving; return a change snapshot."""
    if ".." in raw.parts:
        raise ResetRefused("Parent traversal (..) is not accepted; use an explicit data path.")
    target = raw.absolute()
    chain = [*reversed(target.parents), target]
    missing = False
    for component in chain:
        try:
            info = component.lstat()
        except FileNotFoundError:
            missing = True
            continue
        if is_link(info):
            raise ResetRefused("Symbolic links, junctions and reparse points are not accepted.")
        if not stat.S_ISDIR(info.st_mode):
            raise ResetRefused("The data path and its parents must be ordinary directories.")

    repository = REPOSITORY_ROOT.resolve()
    home = Path.home().resolve()
    protected = {Path(target.anchor), home, *home.parents, Path("/home").absolute()}
    for name in ("HOME", "USERPROFILE"):
        if os.environ.get(name):
            protected.add(Path(os.environ[name]).absolute())
    if (target in protected or target == repository or target in repository.parents
            or repository in target.parents):
        raise ResetRefused("Refusing a root, home, source directory or protected ancestor.")
    if missing:
        return target, None
    if os.path.ismount(target):
        raise ResetRefused("A mount point cannot be reset.")

    before = target.lstat()
    entries = []
    for child in target.iterdir():
        info = child.lstat()
        if child.name not in ALLOWED_FILES:
            raise ResetRefused("Unrecognized directory contents; only gateway data files are accepted.")
        if is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ResetRefused("Gateway data entries must be regular files without links.")
        entries.append((child.name, fingerprint(info)))
    after = target.lstat()
    if fingerprint(before) != fingerprint(after):
        raise ResetRefused("Data directory changed during validation; reset refused.")
    if not entries:
        return target, ()
    if "gateway.sqlite3" not in {name for name, _ in entries}:
        raise ResetRefused("gateway.sqlite3 is missing; refusing an unrecognized data directory.")
    # Parent identity catches replacement of a containing directory while prompting.
    parents = tuple((str(p), p.stat().st_dev, p.stat().st_ino) for p in target.parents)
    return target, (parents, fingerprint(after), tuple(sorted(entries)))


def process_is_gateway(name: str, command: str | None) -> bool:
    basename = name.replace("\\", "/").rsplit("/", 1)[-1].lower()
    if basename in NATIVE_NAMES:
        return True
    if PYTHON_PROCESS.fullmatch(basename):
        if not command or not command.strip():
            raise ResetRefused(SCAN_ERROR)
        return bool(GATEWAY_MODULE.search(command)) or bool(re.search(
            r"(?:^|[/\\\s\"'])standalone_gateway_entry\.py(?:[\"']?\s|[\"']?$)", command
        ))
    return False


def running_processes() -> list[tuple[int, str, str | None]]:
    """Capture process details privately; never echo commands or subprocess errors."""
    try:
        if sys.platform == "win32":
            script = (
                "$ErrorActionPreference='Stop'; "
                "[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); "
                "@(Get-CimInstance Win32_Process -ErrorAction Stop | "
                "Select-Object ProcessId,Name,CommandLine) | ConvertTo-Json -Compress"
            )
            command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]
        elif sys.platform.startswith("linux"):
            command = ["ps", "-ww", "-eo", "pid=,comm=,args="]
        else:
            raise ResetRefused("Reset is supported only on Windows and Linux.")
        result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8",
                                errors="strict", timeout=20, check=False)
        if result.returncode or result.stderr.strip() or not result.stdout.strip():
            raise ResetRefused(SCAN_ERROR)
        records = []
        if sys.platform == "win32":
            rows = json.loads(result.stdout.lstrip("\ufeff"))
            if not isinstance(rows, list):
                raise ResetRefused(SCAN_ERROR)
            for row in rows:
                pid, name, line = row["ProcessId"], row["Name"], row["CommandLine"]
                if type(pid) is not int or not isinstance(name, str) or not name:
                    raise ResetRefused(SCAN_ERROR)
                if line is not None and not isinstance(line, str):
                    raise ResetRefused(SCAN_ERROR)
                records.append((pid, name, line))
        else:
            for row in result.stdout.splitlines():
                fields = row.strip().split(None, 2)
                if len(fields) < 2:
                    raise ResetRefused(SCAN_ERROR)
                records.append((int(fields[0]), fields[1], fields[2] if len(fields) == 3 else None))
        if not records or os.getpid() not in {pid for pid, _, _ in records}:
            raise ResetRefused(SCAN_ERROR)
        return records
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        raise ResetRefused(SCAN_ERROR) from None


def require_stopped() -> None:
    for pid, name, command in running_processes():
        # An invocation of this reset script can itself contain module-name text.
        if pid == os.getpid():
            continue
        if process_is_gateway(name, command):
            raise ResetRefused(
                "A gateway process is running; reset refused. This check covers all instances. "
                "Stop other gateway instances first if they caused this refusal."
            )


def load_lifecycle() -> ModuleType:
    """Load the stdlib lock implementation without executing package __init__."""
    name = "_gateway_reset_lifecycle"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name, REPOSITORY_ROOT / "src" / "cc_haha_gateway" / "lifecycle.py"
    )
    if spec is None or spec.loader is None:
        raise ResetRefused("Runtime lock implementation unavailable; reset refused.")
    module = importlib.util.module_from_spec(spec)
    # dataclasses and other stdlib introspection require registration during exec.
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return module


def require_runtime_unlocked(target: Path) -> None:
    """Probe an existing lock without creating, deleting or changing its contents.

    Always retain the process scan: older gateways have no lock, and a released
    probe cannot exclude a concurrent start. Windows directory rename requires
    closing this handle first; holding an in-directory lock also cannot protect
    against a new directory/lock being created at the old path after rename.
    """
    try:
        info = (target / "gateway.runtime.lock").lstat()
    except FileNotFoundError:
        return
    if is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ResetRefused("Runtime lock must be a regular file without links.")
    try:
        lifecycle = load_lifecycle()
        lock = lifecycle.InstanceLock(target, create=False)
        try:
            acquired = lock.acquire()
        finally:
            lock.close()
    except (OSError, ImportError, RuntimeError, ValueError):
        raise ResetRefused("Cannot reliably inspect the runtime lock; reset refused.") from None
    if not acquired:
        raise ResetRefused("Gateway runtime lock is held; stop the instance before reset.")


def rename_without_replace(source: Path, destination: Path) -> None:
    if sys.platform == "win32":
        # Windows os.rename fails even when the destination is an empty directory.
        os.rename(source, destination)
    elif sys.platform.startswith("linux"):
        # Plain POSIX rename could replace an empty directory created after a check.
        libc = ctypes.CDLL(None, use_errno=True)
        rename = getattr(libc, "renameat2", None)
        if rename is None:
            raise ResetRefused("Atomic no-replace rename is unavailable; reset refused.")
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        rename.restype = ctypes.c_int
        if rename(-100, os.fsencode(source), -100, os.fsencode(destination), 1) != 0:
            code = ctypes.get_errno()
            if code == errno.EEXIST:
                raise FileExistsError(code, "Backup already exists")
            raise ResetRefused("Atomic no-replace rename failed; reset refused.")
    else:
        raise ResetRefused("Reset is supported only on Windows and Linux.")


def reset(raw: Path, *, dry_run: bool = False) -> int:
    target, snapshot = validate_directory(raw)
    print(f"Data directory: {target}")
    if snapshot is None:
        print("Data directory does not exist; nothing to reset.")
        return 0
    if snapshot == ():
        print("Data directory is empty; nothing to reset.")
        return 0
    if dry_run:
        print("Dry run: checking stopped state; running gateways or failed checks still cause refusal.")
    print("Do not start or restart any gateway until reset finishes. "
          "Process scans and lock probes do not make reset atomic against concurrent starts.")
    require_stopped()
    require_runtime_unlocked(target)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = target.with_name(f"{target.name}.backup-{stamp}-{uuid.uuid4().hex}")
    print(f"Backup directory: {backup}")
    print("The whole directory will be moved. No files will be deleted.")
    if dry_run:
        print("Dry run only; no changes made.")
        return 0
    try:
        answer = input("Type RESET exactly to continue: ")
    except (EOFError, KeyboardInterrupt):
        print("\nCancelled; no changes made.")
        return 1
    if answer != "RESET":
        print("Cancelled; no changes made.")
        return 1
    checked, current = validate_directory(raw)
    if checked != target or current != snapshot:
        raise ResetRefused("Data path or files changed after preview; reset refused.")
    require_stopped()
    require_runtime_unlocked(target)
    # Repeat after the potentially slow process enumeration as well.
    checked, current = validate_directory(raw)
    if checked != target or current != snapshot:
        raise ResetRefused("Data path or files changed during process inspection; reset refused.")
    rename_without_replace(target, backup)
    print(f"Reset complete. Existing data is preserved at: {backup}")
    print("The next gateway initialization will create a fresh data directory.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--data-dir", type=Path, help="override the bootstrap data directory")
    parser.add_argument("--dry-run", action="store_true",
                        help="preview without changes; still checks stopped state and may refuse")
    arguments = parser.parse_args(argv)
    try:
        if sys.version_info < (3, 11):
            raise ResetRefused("Python 3.11 or newer is required.")
        return reset(arguments.data_dir if arguments.data_dir is not None else default_data_directory(),
                     dry_run=arguments.dry_run)
    except ResetRefused as error:
        print(str(error), file=sys.stderr)
        return 1
    except OSError:
        print("Filesystem operation failed; reset refused. Inspect the data and backup paths.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
