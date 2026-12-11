"""Run the repository's unittest discovery suite in source mode."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = REPOSITORY_ROOT / "src"


def main() -> int:
    if sys.version_info < (3, 11):
        print("Python 3.11 or newer is required to verify this project.", file=sys.stderr)
        return 1

    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(SOURCE_ROOT)
    command = [
        sys.executable,
        "-m",
        "unittest",
        "discover",
        "-s",
        "tests",
        "-p",
        "test_*.py",
        "-v",
    ]
    return subprocess.run(
        command,
        cwd=REPOSITORY_ROOT,
        env=environment,
        check=False,
    ).returncode


if __name__ == "__main__":
    raise SystemExit(main())

