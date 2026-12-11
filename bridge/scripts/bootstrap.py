"""Prepare the source-mode virtual environment and optionally start the gateway."""

from __future__ import annotations

import argparse
import importlib.util
import os
from pathlib import Path
import subprocess
import sys


MINIMUM_PYTHON = (3, 11)
REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = REPOSITORY_ROOT / "src"
VENV_ROOT = REPOSITORY_ROOT / ".venv"
REQUIREMENTS_FILE = REPOSITORY_ROOT / "requirements" / "runtime.txt"


def require_supported_python() -> None:
    if sys.version_info < MINIMUM_PYTHON:
        version = ".".join(str(part) for part in sys.version_info[:3])
        raise RuntimeError(
            f"Python 3.11 or newer is required; current interpreter is {version}."
        )


def venv_python() -> Path:
    if os.name == "nt":
        return VENV_ROOT / "Scripts" / "python.exe"
    return VENV_ROOT / "bin" / "python"


def ensure_virtual_environment() -> Path:
    python = venv_python()
    if not python.is_file():
        foreign_python = VENV_ROOT / ("bin/python" if os.name == "nt" else "Scripts/python.exe")
        if foreign_python.is_file():
            raise RuntimeError(
                "Virtual environment belongs to another platform; use an independent "
                "Linux/Windows checkout and virtual environment. Existing files were not changed."
            )
        print(f"Creating virtual environment: {VENV_ROOT}")
        options = [] if importlib.util.find_spec("ensurepip") is not None else ["--without-pip"]
        subprocess.run(
            [sys.executable, "-m", "venv", *options, str(VENV_ROOT)],
            cwd=REPOSITORY_ROOT,
            check=True,
        )

    version_check = subprocess.run(
        [
            str(python),
            "-c",
            "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) "
            "and sys.prefix != sys.base_prefix else 1)",
        ],
        cwd=REPOSITORY_ROOT,
        check=False,
    )
    if version_check.returncode != 0:
        raise RuntimeError(
            f"Existing interpreter is not a Python 3.11+ virtual environment: {VENV_ROOT}. "
            "Remove it and run the launcher again."
        )

    install_environment = os.environ.copy()
    install_environment["PIP_NO_INPUT"] = "1"
    # Share the frozen builder's reviewed, hash-verified wheel bootstrap. Repair
    # only this venv, then retain the normal `python -m pip` runtime path below.
    from build_standalone import pip_command

    command = pip_command(python, VENV_ROOT / ".pip-bootstrap", REPOSITORY_ROOT,
                          install_environment)
    if command != [str(python), "-m", "pip"]:
        subprocess.run(
            [*command, "--isolated", "install", "--no-index", "--no-deps",
             "--disable-pip-version-check", command[-1]],
            cwd=REPOSITORY_ROOT,
            env=install_environment,
            check=True,
        )
    print(f"Installing fixed runtime dependencies from {REQUIREMENTS_FILE}")
    subprocess.run(
        [
            str(python),
            "-m",
            "pip",
            "--isolated",
            "install",
            "--index-url",
            "https://pypi.org/simple",
            "--require-hashes",
            "--only-binary=:all:",
            "--disable-pip-version-check",
            "--requirement",
            str(REQUIREMENTS_FILE),
        ],
        cwd=REPOSITORY_ROOT,
        env=install_environment,
        check=True,
    )
    return python


def source_environment() -> dict[str, str]:
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(SOURCE_ROOT)
    return environment


def gateway_data_directory() -> Path:
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data:
            raise RuntimeError(
                "LOCALAPPDATA is not set; refusing to place gateway data in the repository."
            )
        return Path(local_app_data) / "cc-haha-remote-gateway"

    xdg_data_home = os.environ.get("XDG_DATA_HOME")
    if xdg_data_home:
        return Path(xdg_data_home) / "cc-haha-remote-gateway"
    home = os.environ.get("HOME")
    if not home:
        raise RuntimeError(
            "Neither XDG_DATA_HOME nor HOME is set; refusing to place gateway data "
            "in the repository."
        )
    return Path(home) / ".local" / "share" / "cc-haha-remote-gateway"


def start_gateway(python: Path, module_arguments: list[str]) -> int:
    # Resolve explicit INI paths before foreground exec changes cwd to the repository.
    module_arguments = list(module_arguments)
    for index, argument in enumerate(module_arguments):
        if argument == "--config" and index + 1 < len(module_arguments):
            module_arguments[index + 1] = str(Path(module_arguments[index + 1]).absolute())
        elif argument.startswith("--config="):
            module_arguments[index] = "--config=" + str(Path(argument.split("=", 1)[1]).absolute())
    # Source launchers always use the editable INI for server startup. Account
    # bootstrap subcommands retain their existing local-only CLI contract.
    valued_options = {"--data-dir", "--config", "--host", "--port", "--public-origin", "--tls-cert",
                      "--tls-key", "--device-host", "--device-port", "--device-public-origin"}
    command_name = None
    skip_value = False
    for argument in module_arguments:
        if skip_value:
            skip_value = False
            continue
        if argument in valued_options:
            skip_value = True
        elif not argument.startswith("-"):
            command_name = argument
            break
    has_config = any(arg == "--config" or arg.startswith("--config=") for arg in module_arguments)
    if command_name in {None, "server"} and not has_config:
        module_arguments.insert(0, "--config=" + str(REPOSITORY_ROOT / "gateway.ini"))
    if os.name != "nt":
        os.umask(0o077)

    data_directory = gateway_data_directory().resolve()
    repository = REPOSITORY_ROOT.resolve()
    try:
        data_directory.relative_to(repository)
    except ValueError:
        pass
    else:
        raise RuntimeError(
            f"Gateway data directory must be outside the repository: {data_directory}"
        )
    if command_name != "admin-init":
        data_directory.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            data_directory.chmod(0o700)

    environment = source_environment()
    environment["CC_HAHA_GATEWAY_DATA_DIR"] = str(data_directory)

    probe = subprocess.run(
        [
            str(python),
            "-c",
            "import importlib.util,sys; "
            "sys.exit(0 if importlib.util.find_spec('cc_haha_gateway.__main__') else 1)",
        ],
        cwd=REPOSITORY_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        print(
            "Gateway entry module is not implemented yet: expected "
            "src/cc_haha_gateway/__main__.py for `python -m cc_haha_gateway`.",
            file=sys.stderr,
        )
        return 3

    command = [str(python), "-m", "cc_haha_gateway", *module_arguments]
    if os.name != "nt":
        # Keep the root launcher's PID as the server PID. A supervisor's
        # SIGTERM must not terminate only bootstrap and orphan its child.
        os.chdir(REPOSITORY_ROOT)
        sys.stdout.flush()
        sys.stderr.flush()
        os.execve(str(python), command, environment)
    return subprocess.run(
        command,
        cwd=REPOSITORY_ROOT,
        env=environment,
        check=False,
    ).returncode


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", action="store_true", help="start the gateway")
    parser.add_argument("module_arguments", nargs=argparse.REMAINDER)
    arguments = parser.parse_args()
    if arguments.module_arguments[:1] == ["--"]:
        arguments.module_arguments = arguments.module_arguments[1:]
    return arguments


def main() -> int:
    try:
        require_supported_python()
        if os.name != "nt":
            os.umask(0o077)
        python = ensure_virtual_environment()
        arguments = parse_arguments()
        if arguments.start:
            return start_gateway(python, arguments.module_arguments)
        return 0
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Bootstrap failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
