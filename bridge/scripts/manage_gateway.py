"""Stop/restart one locally managed data directory, without installing dependencies."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = REPOSITORY_ROOT / "src"
_SPEC = importlib.util.spec_from_file_location(
    "_gateway_local_lifecycle", SOURCE_ROOT / "cc_haha_gateway/lifecycle.py"
)
lifecycle = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = lifecycle
_SPEC.loader.exec_module(lifecycle)
_CONFIG_SPEC = importlib.util.spec_from_file_location(
    "_gateway_local_configuration", SOURCE_ROOT / "cc_haha_gateway/configuration.py"
)
configuration = importlib.util.module_from_spec(_CONFIG_SPEC)
_CONFIG_SPEC.loader.exec_module(configuration)


def default_data_directory() -> Path:
    if os.name == "nt":
        value = os.environ.get("LOCALAPPDATA")
        if not value:
            raise lifecycle.LifecycleError("LOCALAPPDATA is not set; supply --data-dir.")
        return Path(value) / "cc-haha-remote-gateway"
    if os.environ.get("XDG_DATA_HOME"):
        return Path(os.environ["XDG_DATA_HOME"]) / "cc-haha-remote-gateway"
    if not os.environ.get("HOME"):
        raise lifecycle.LifecycleError("Neither XDG_DATA_HOME nor HOME is set; supply --data-dir.")
    return Path(os.environ["HOME"]) / ".local/share/cc-haha-remote-gateway"


def source_environment(data_dir: Path) -> dict[str, str]:
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(SOURCE_ROOT)
    environment["CC_HAHA_GATEWAY_DATA_DIR"] = str(data_dir)
    return environment


def existing_python(data_dir: Path) -> Path:
    venv = REPOSITORY_ROOT / ".venv"
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file():
        raise lifecycle.LifecycleError(
            "No existing repository venv for this OS. Run start.cmd/start.sh to prepare it first."
        )
    probe = (
        "import os,sys,pathlib; "
        "assert sys.version_info >= (3,11); "
        "assert sys.prefix != sys.base_prefix; "
        "assert pathlib.Path(sys.prefix).resolve() == pathlib.Path(sys.argv[1]).resolve(); "
        "assert os.name == sys.argv[2]; "
        "import aiohttp,cc_haha_gateway.__main__"
    )
    try:
        result = subprocess.run([str(python), "-c", probe, str(venv), os.name],
                                cwd=REPOSITORY_ROOT, env=source_environment(data_dir),
                                capture_output=True, timeout=20, check=False)
    except (OSError, subprocess.SubprocessError):
        raise lifecycle.LifecycleError(
            "Repository venv cannot run on this OS; use its start.cmd/start.sh first."
        ) from None
    if result.returncode:
        raise lifecycle.LifecycleError(
            "Repository venv or gateway dependencies are unavailable; run start.cmd/start.sh first."
        )
    return python


def server_arguments(data_dir: Path, config: dict) -> list[str]:
    config = lifecycle.validate_config(config)
    if config.get("config_file"):
        return ["-m", "cc_haha_gateway", "server", f"--data-dir={data_dir}",
                "--validated-config=" + json.dumps(config, ensure_ascii=True, separators=(",", ":"))]
    arguments = ["-m", "cc_haha_gateway", "server", f"--data-dir={data_dir}",
                 f"--host={config['host']}", f"--port={config['port']}"]
    if config["allow_insecure_http"]:
        arguments.append("--allow-insecure-http")
    for field in ("public_origin", "tls_cert", "tls_key"):
        if config[field] is not None:
            arguments.append(f"--{field.replace('_', '-')}={config[field]}")
    if config.get("device_port") is not None:
        for field in ("device_host", "device_port", "device_public_origin"):
            if config.get(field) is not None:
                arguments.append(f"--{field.replace('_', '-')}={config[field]}")
    return arguments


def preflight_config(config: dict) -> None:
    config = lifecycle.validate_config(config)
    spec = importlib.util.spec_from_file_location(
        "_gateway_local_transport", SOURCE_ROOT / "cc_haha_gateway/transport_security.py"
    )
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    try:
        context = transport.build_server_ssl_context(config["tls_cert"], config["tls_key"])
        transport.validate_listener_transport(
            config["host"], config["public_origin"], context, config["allow_insecure_http"]
        )
        if config.get("device_port") is not None:
            transport.validate_listener_transport(config["device_host"], config["device_public_origin"],
                                                  context, config["allow_insecure_http"])
    except (OSError, ValueError):
        raise lifecycle.LifecycleError(
            "Saved transport configuration or TLS files are unusable; the instance was not stopped."
        ) from None


def launch_foreground(python: Path, data_dir: Path, config: dict) -> int:
    command = [str(python), *server_arguments(data_dir, config)]
    environment = source_environment(data_dir)
    print("Starting the saved gateway configuration in the foreground. Ctrl+C stops this instance.", flush=True)
    if os.name != "nt":
        os.chdir(REPOSITORY_ROOT)
        os.execve(str(python), command, environment)
    return subprocess.run(command, cwd=REPOSITORY_ROOT, env=environment, check=False).returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("action", choices=("stop", "restart"))
    parser.add_argument("--data-dir", type=Path, help="data directory (same default as bootstrap)")
    parser.add_argument("--timeout", type=float, default=15.0, help="stop timeout in seconds (default: 15)")
    args = parser.parse_args(argv)
    try:
        if sys.version_info < (3, 11):
            raise lifecycle.LifecycleError("Python 3.11 or newer is required.")
        data_dir = (args.data_dir if args.data_dir is not None else default_data_directory()).absolute()
        print(f"Data directory: {data_dir}", flush=True)
        if args.action == "stop":
            state = lifecycle.request_stop(data_dir, timeout=args.timeout)
            if state is None:
                print("No managed instance found. Older source services require manual Ctrl+C once; no PID is guessed or killed.")
            else:
                print("Managed instance is stopped (instance lock released); unmanaged older services are not controlled.")
            return 0
        try:
            saved = lifecycle.read_state(data_dir)
        except FileNotFoundError:
            saved = None
        if saved is None:
            raise lifecycle.LifecycleError(
                "No saved startup configuration. Start this gateway explicitly first. "
                "Older source services require manual Ctrl+C once."
            )
        # Preflight before stopping a healthy instance; never install or repair here.
        effective = saved["config"]
        if effective.get("config_file"):
            effective = configuration.load_ini(Path(effective["config_file"]), effective["config_overrides"])
        preflight_config(effective)
        python = existing_python(data_dir)
        if effective.get("config_file"):
            latest = configuration.load_ini(Path(effective["config_file"]), effective["config_overrides"])
            if latest != effective:
                raise lifecycle.LifecycleError("Configuration changed during preflight; retry restart. The instance was not stopped.")
        stopped = lifecycle.request_stop(data_dir, timeout=args.timeout,
                                         expected_instance_id=saved["instance_id"])
        if stopped is None or stopped["instance_id"] != saved["instance_id"] or stopped["config"] != saved["config"]:
            raise lifecycle.LifecycleError("Saved instance changed; restart refused.")
        return launch_foreground(python, data_dir, effective)
    except lifecycle.LifecycleError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print("Local lifecycle operation failed; no PID was killed and no fallback configuration was used.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Lifecycle control interrupted.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
