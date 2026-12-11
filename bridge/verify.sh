#!/usr/bin/env sh
set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if command -v python3 >/dev/null 2>&1; then
    PYTHON=python3
elif command -v python >/dev/null 2>&1; then
    PYTHON=python
else
    echo "Python 3.11 or newer was not found." >&2
    exit 1
fi

"$PYTHON" "$SCRIPT_DIR/scripts/bootstrap.py"
exec "$SCRIPT_DIR/.venv/bin/python" "$SCRIPT_DIR/scripts/verify.py"

