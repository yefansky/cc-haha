"""Native hash-locked one-dir builds; end users need no installed Python.

Not a claim of bit-identical binaries across Python/OS/toolchains. Dependency
inputs are hash locked; archive metadata and payload manifests are stable.
"""
from __future__ import annotations
import argparse
import importlib.metadata
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import tomllib
import urllib.request
import urllib.parse
import venv
from package_release import package, write_manifest, sha256


def native_target(requested: str | None = None) -> str:
    os_name = {"Windows": "win32", "Linux": "linux", "Darwin": "darwin"}.get(platform.system())
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower())
    if not os_name or not arch or sys.version_info[:2] not in {(3, 11), (3, 12)}:
        raise ValueError("Requires native Python 3.11 or 3.12 on a supported 64-bit platform")
    target = f"{os_name}-{arch}"
    if requested and requested != target:
        raise ValueError(f"Cross compilation is unsupported; interpreter target is {target}")
    return target


def build_environment(build: Path) -> dict[str, str]:
    allowed = {"SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432"}
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    env.update({"PYINSTALLER_CONFIG_DIR": str(build / "cache"), "PIP_CONFIG_FILE": os.devnull,
                "PIP_DISABLE_PIP_VERSION_CHECK": "1", "PYTHONHASHSEED": "0", "SOURCE_DATE_EPOCH": "315532800"})
    return env


def pip_command(python: Path, work: Path, root: Path, env: dict[str, str]) -> list[str]:
    """Bootstrap only this venv, even on Linux without pip/ensurepip packages."""
    probe = subprocess.run([str(python), "-m", "pip", "--version"], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if probe.returncode == 0:
        return [str(python), "-m", "pip"]
    from generate_requirements_lock import BUILD
    import re
    version = BUILD["pip"][0]
    locked = (root / "requirements-build.txt").read_text(encoding="utf-8")
    block = re.search(r"(?m)^pip==" + re.escape(version) + r"[^\n]*\n(?:[ \t]+--hash=[^\n]*\n)+", locked)
    if block is None:
        raise RuntimeError("Bootstrap pip is not hash locked")
    approved = set(re.findall(r"--hash=sha256:([0-9a-f]{64})", block.group()))
    directory = work / "bootstrap"
    directory.mkdir(parents=True, exist_ok=True)
    wheel = directory / f"pip-{version}-py3-none-any.whl"
    if not wheel.exists() or sha256(wheel) not in approved:
        with urllib.request.urlopen(f"https://pypi.org/pypi/pip/{version}/json", timeout=30) as response:
            metadata = json.load(response)
        item = next((item for item in metadata["urls"] if item["filename"] == wheel.name
                     and item["digests"]["sha256"] in approved and not item.get("yanked")), None)
        if item is None:
            raise RuntimeError("No approved bootstrap pip wheel")
        url = urllib.parse.urlsplit(item["url"])
        if url.scheme != "https" or url.hostname != "files.pythonhosted.org":
            raise RuntimeError("Invalid bootstrap source")
        with urllib.request.urlopen(item["url"], timeout=60) as response:
            content = response.read(8 * 1024 * 1024 + 1)
        import hashlib
        if len(content) > 8 * 1024 * 1024 or hashlib.sha256(content).hexdigest() not in approved:
            raise RuntimeError("Bootstrap pip SHA-256 mismatch")
        wheel.write_bytes(content)
    return [str(python), "-c", "import runpy,sys;sys.path.insert(0,sys.argv.pop(1));runpy.run_module('pip',run_name='__main__')", str(wheel)]


def collect_notices(output: Path) -> None:
    """Run in the build interpreter; copy full installed-distribution licenses."""
    from generate_requirements_lock import RUNTIME, BUILD
    notice_dir = output / "licenses"
    notice_dir.mkdir(exist_ok=True)
    inventory = []
    for name in sorted(RUNTIME | BUILD):
        try:
            dist = importlib.metadata.distribution(name)
        except importlib.metadata.PackageNotFoundError:
            continue  # Platform-conditional build tools.
        found = []
        for item in dist.files or []:
            if any(token in item.name.lower() for token in ("license", "licence", "copying", "notice")) and item.suffix not in {".py", ".pyc"}:
                source = Path(dist.locate_file(item))
                if source.is_file():
                    destination = notice_dir / name / Path(*[p for p in item.parts if p not in {"..", "."}])
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, destination)
                    found.append(destination.relative_to(output).as_posix())
        if not found:
            raise RuntimeError(f"No license found for {name}")
        inventory.append({"name": name, "version": dist.version, "licenses": sorted(found)})
    candidates = [Path(sys.base_prefix) / "LICENSE.txt", Path(sysconfig.get_path("stdlib")) / "LICENSE.txt",
                  Path(f"/usr/share/doc/python{sys.version_info.major}.{sys.version_info.minor}/copyright")]
    python_license = next((p for p in candidates if p.is_file()), None)
    if python_license is None:
        raise RuntimeError("Build Python has no license file; use an official Python distribution with LICENSE.txt")
    shutil.copyfile(python_license, notice_dir / "Python-LICENSE.txt")
    (output / "THIRD-PARTY-NOTICES.json").write_text(json.dumps({
        "python": platform.python_version(), "python_license": "licenses/Python-LICENSE.txt",
        "distributions": inventory,
        "notice": "Full upstream license texts accompany runtime and build tools; inclusion does not imply every build tool is shipped at runtime."
    }, indent=2) + "\n", encoding="utf-8")


def copy_deployment(root: Path, output: Path) -> None:
    source = root / "docs" / "DEPLOYMENT.md"
    if not source.is_file():
        raise RuntimeError("Gateway deployment instructions are not ready")
    shutil.copyfile(source, output / "DEPLOYMENT.md")


def build(root: Path, target: str, component: str) -> list[Path]:
    components = ["gateway", "tunnel"] if component == "all" else [component]
    for item in components:
        if not (root / "scripts" / f"standalone_{item}_entry.py").is_file():
            raise RuntimeError(f"Missing standalone {item} entry")
    work = root / "build" / "standalone" / target
    environment = work / "venv"
    python = environment / ("Scripts/python.exe" if target.startswith("win32-") else "bin/python")
    if not python.exists():
        venv.EnvBuilder(with_pip=False).create(environment)
    env = build_environment(work)
    pip = pip_command(python, work, root, env)
    # Wheel-only prevents unpinned build-isolation dependencies. No user indexes.
    subprocess.run([*pip, "--isolated", "install", "--index-url", "https://pypi.org/simple",
                    "--require-hashes", "--force-reinstall", "--only-binary=:all:", "-r", str(root / "requirements-build.txt")], check=True, env=env)
    subprocess.run([str(python), "-m", "pip", "--isolated", "install", "--no-index", "--no-deps", "--no-build-isolation", str(root)], check=True, env=env)
    subprocess.run([str(python), "-m", "pip", "check"], check=True, env=env)
    version = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    outputs = []
    for item in components:
        name = f"cc-haha-{item}"
        subprocess.run([str(python), "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
                        "--name", name, "--distpath", str(root / "dist" / target),
                        "--workpath", str(work / "work" / item), "--specpath", str(work),
                        str(root / "scripts" / f"standalone_{item}_entry.py")], check=True, env=env)
        output = root / "dist" / target / name
        executable = output / (name + (".exe" if target.startswith("win32-") else ""))
        subprocess.run([str(executable), "--help"], check=True, env=env, timeout=30)
        if item == "gateway":
            copy_deployment(root, output)
            templates = root / "scripts" / "release"
            if not templates.is_dir():
                raise RuntimeError("Gateway release templates are not ready")
            for source in sorted(templates.iterdir()):
                if source.is_file() and source.suffix in {".cmd", ".bat", ".ps1", ".sh", ".md", ".json", ".toml"}:
                    shutil.copyfile(source, output / source.name)
                    if source.suffix == ".sh":
                        (output / source.name).chmod(0o755)
        subprocess.run([str(python), str(root / "scripts" / "build_standalone.py"), "--collect-notices", str(output)], check=True, env=env)
        (output / "VERSION").write_text(version + "\n", encoding="ascii")
        write_manifest(output, target, version)
        print(package(output, target, version), flush=True)
        outputs.append(executable)
    return outputs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", help="Must equal this interpreter's platform-architecture")
    parser.add_argument("--component", choices=("gateway", "tunnel", "all"), default="tunnel")
    parser.add_argument("--collect-notices", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.collect_notices:
        collect_notices(args.collect_notices)
        return
    try:
        target = native_target(args.target)
    except ValueError as error:
        parser.error(str(error))
    for executable in build(Path(__file__).resolve().parents[1], target, args.component):
        print(executable)


if __name__ == "__main__":
    main()
