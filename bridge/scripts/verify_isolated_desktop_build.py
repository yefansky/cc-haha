"""Build a fresh desktop snapshot without replacing an in-use source sidecar.

Only this script is added to source. No worktree, branch, dependency installation,
lock update, source build-script patch, process termination, or source cleanup.
Existing gateway builder reinstalls its own local project into its build venv;
PIP_NO_INDEX prevents fetching dependencies. Shared npm packages are read-only
by convention; mutable node-pty and cache/bin directories are copied locally.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

_JUNCTIONS: list[dict[str, str]] = []


def snapshot_hashes(source: Path) -> dict[str, str]:
    return {name: hashlib.sha256((source / name).read_bytes()).hexdigest()
            for name in inventory(source) if (source / name).is_file()}


def audit_snapshot(source: Path, run: Path) -> dict:
    recorded = json.loads((run / "source-manifest.json").read_text(encoding="utf-8"))
    current = snapshot_hashes(source)
    return {"missingFromSnapshot": sorted(current.keys() - recorded.keys()),
            "removedSinceSnapshot": sorted(recorded.keys() - current.keys()),
            "changedSinceSnapshot": sorted(name for name in current.keys() & recorded.keys() if current[name] != recorded[name]),
            "currentFileCount": len(current), "snapshotFileCount": len(recorded)}


def protected_binaries(source: Path) -> dict[str, str]:
    return {str(file): hashlib.sha256(file.read_bytes()).hexdigest()
            for file in (source / "desktop/src-tauri/binaries").glob("*.exe") if file.is_file()}

def inventory(source: Path) -> list[str]:
    def files(*args: str) -> list[str]:
        return subprocess.check_output(["git", "-C", str(source), "ls-files", "-z", *args]).decode("utf-8").split("\0")
    tracked = {name for name in files() if name}
    extras = {
        name for name in files("--others", "--exclude-standard")
        if name.startswith("desktop/") and Path(name).suffix in {".ts", ".tsx"}
        and "gateway" in Path(name).name.lower()
    }
    return sorted(name for name in tracked | extras if not Path(name).name.startswith('.env'))


def junction(source: Path, target: Path) -> None:
    if os.name == "nt":
        _JUNCTIONS.append({"source": str(source), "target": str(target)})
    else:
        target.symlink_to(source, target_is_directory=True)


def dependencies(source: Path, target: Path) -> None:
    target.mkdir(parents=True)
    # Do not link node_modules as a whole: Vite/Rollup may create cache siblings.
    for entry in source.iterdir():
        destination = target / entry.name
        if entry.name.startswith("@") and entry.is_dir():
            dependencies(entry, destination)
        elif entry.is_dir() and entry.name not in {"node-pty", ".bin", ".cache", ".vite", ".vite-temp"}:
            junction(entry.resolve(), destination)
        elif entry.is_dir():
            shutil.copytree(entry, destination)
        else:
            shutil.copy2(entry, destination)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cc-haha-dir", required=True, type=Path)
    parser.add_argument("--bun", type=Path)
    parser.add_argument("--node", default=shutil.which("node"), type=Path)
    parser.add_argument("--sidecars-only", action="store_true")
    parser.add_argument("--builder-cache", type=Path, help="Read-only source of pre-existing Electron builder tools; copied into isolated cache")
    parser.add_argument("--audit-run", type=Path, help="Compare an existing source-manifest with current source; no build")
    args = parser.parse_args()
    source = args.cc_haha_dir.resolve()
    if args.audit_run:
        audit = audit_snapshot(source, args.audit_run.resolve())
        print(json.dumps(audit, ensure_ascii=False, indent=2))
        return int(any(audit[name] for name in ("missingFromSnapshot", "removedSinceSnapshot", "changedSinceSnapshot")))
    if not args.bun:
        parser.error("--bun is required for a build")
    gateway = Path(__file__).resolve().parents[1]
    parent = gateway / "artifacts" / "isolated-desktop"
    parent.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="build-", dir=parent))
    snapshot = run / "cc-haha"
    snapshot.mkdir()
    report = {"source": str(source), "desktopRoot": str(snapshot / "desktop"), "commands": [],
              "originalBinariesBefore": protected_binaries(source),
              "originalWriteSurfaces": [str(gateway / "build"), str(gateway / "dist"), str(gateway / "src" / "cc_haha_remote_gateway.egg-info")],
              "sharedDependencies": [str(source / "node_modules"), str(source / "desktop" / "node_modules")],
              "dependencyPolicy": "package junctions used read-only; node-pty and mutable/cache siblings copied; no npm/bun install; pip offline, existing build venv required",
              "result": "running"}
    evidence = run / "build-evidence.json"
    def save() -> None:
        evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    save()
    print(f"ISOLATED_DESKTOP_ROOT={snapshot / 'desktop'}", flush=True)
    names = inventory(source)
    manifest = {}
    for name in names:
        original = source / name
        if not original.is_file():
            continue
        if not original.resolve().is_relative_to(source):
            raise RuntimeError(f"Refusing source symlink outside repository: {name}")
        destination = snapshot / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original, destination)
        manifest[name] = hashlib.sha256(destination.read_bytes()).hexdigest()
    (run / "source-manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    dependencies(source / "node_modules", snapshot / "node_modules")
    dependencies(source / "desktop" / "node_modules", snapshot / "desktop" / "node_modules")
    if _JUNCTIONS:
        for pair in _JUNCTIONS:
            if not Path(pair["target"]).resolve().is_relative_to(snapshot):
                raise RuntimeError("Junction destination escaped snapshot")
            if not Path(pair["source"]).is_dir():
                raise RuntimeError("Missing dependency source")
        pairs = run / "dependency-junctions.json"
        pairs.write_text(json.dumps(_JUNCTIONS), encoding="utf-8")
        link_env = os.environ.copy()
        link_env["ISOLATED_JUNCTION_PAIRS"] = str(pairs)
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                        "$ErrorActionPreference='Stop'; $pairs=Get-Content -Raw -LiteralPath $env:ISOLATED_JUNCTION_PAIRS | ConvertFrom-Json; foreach($pair in $pairs) { New-Item -ItemType Junction -Path $pair.target -Target $pair.source | Out-Null }"],
                       env=link_env, check=True)
        _JUNCTIONS.clear()
    home = run / "home"
    home.mkdir()
    env = {name: value for name, value in os.environ.items()
           if name.upper() in {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "LANG", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432"}}
    env.update({"HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home / "AppData" / "Roaming"),
                "LOCALAPPDATA": str(home / "AppData" / "Local"), "TEMP": str(run / "temp"), "TMP": str(run / "temp"),
                "CC_HAHA_GATEWAY_SOURCE": str(gateway), "CC_HAHA_BUILD_PYTHON": sys.executable,
                "PIP_NO_INDEX": "1", "PIP_NO_BUILD_ISOLATION": "0", "PIP_NO_DEPS": "1",
                "PIP_CACHE_DIR": str(run / "pip-cache"), "BUN_INSTALL_CACHE_DIR": str(run / "bun-cache"),
                "ELECTRON_BUILDER_CACHE": str(run / "electron-builder-cache"), "CSC_IDENTITY_AUTO_DISCOVERY": "false",
                "XDG_CONFIG_HOME": str(home / "xdg-config"), "XDG_DATA_HOME": str(home / "xdg-data"), "XDG_CACHE_HOME": str(home / "xdg-cache"),
                "CLAUDE_CONFIG_DIR": str(home / "claude-config"), "CC_HAHA_DISABLE_TERMINAL_SHELL_ENV": "1",
                "PATH": os.pathsep.join([str(args.bun.parent), str(args.node.parent), os.environ.get("PATH", "")])})
    for directory in ("temp", "home/AppData/Roaming", "home/AppData/Local"):
        (run / directory).mkdir(parents=True, exist_ok=True)
    if args.builder_cache:
        shutil.copytree(args.builder_cache.resolve(), run / "electron-builder-cache")
    commands = [[str(args.bun), "--no-env-file", "run", "build:sidecars"]]
    if not args.sidecars_only:
        commands += [[str(args.bun), "--no-env-file", "run", "build"],
                     [str(args.bun), "--no-env-file", "run", "build:electron"],
                     [str(args.node), "./node_modules/electron-builder/out/cli/cli.js", "--dir", "--publish", "never",
                      "-c.electronDist=" + str(source / "desktop/node_modules/electron/dist")]]
    try:
        for index, command in enumerate(commands):
            log = run / f"{index + 1:02d}-build.log"
            entry = {"argv": command, "cwd": str(snapshot / "desktop"), "log": str(log), "status": "running"}
            report["commands"].append(entry)
            save()
            print(f"RUN {json.dumps(command)} LOG={log}", flush=True)
            started = time.monotonic()
            with log.open("w", encoding="utf-8") as output:
                result = subprocess.run(command, cwd=snapshot / "desktop", env=env, stdout=output, stderr=subprocess.STDOUT)
            entry.update(exitCode=result.returncode, elapsedSeconds=round(time.monotonic() - started, 2), status="passed" if result.returncode == 0 else "failed")
            save()
            print(f"DONE step={index + 1} exit={result.returncode}", flush=True)
            if result.returncode:
                report["result"] = "failed"
                return result.returncode
        report["result"] = "passed"
        if os.name == "nt" and not args.sidecars_only:
            bundle = snapshot / "desktop/build-artifacts/electron/win-unpacked/resources/app.asar.unpacked/src-tauri/binaries/gateway-tunnel/win32-x64"
            manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
            for relative, digest in manifest["files"].items():
                file = (bundle / relative).resolve()
                if not file.is_relative_to(bundle.resolve()) or hashlib.sha256(file.read_bytes()).hexdigest() != digest:
                    report["result"] = "failed"
                    raise RuntimeError("Packaged gateway manifest mismatch")
            report["packagedGatewayManifest"] = {"status": "passed", "files": len(manifest["files"]), "bundle": str(bundle)}
        return 0
    finally:
        report["sourceAudit"] = audit_snapshot(source, run)
        report["originalBinariesAfter"] = protected_binaries(source)
        report["originalBinariesUnchanged"] = report["originalBinariesBefore"] == report["originalBinariesAfter"]
        if not report["originalBinariesUnchanged"]:
            report["result"] = "failed"
        save()
        print(f"EVIDENCE={evidence}", flush=True)
        if not report["originalBinariesUnchanged"]:
            raise RuntimeError("Original source binaries changed during isolated build")


if __name__ == "__main__":
    raise SystemExit(main())
