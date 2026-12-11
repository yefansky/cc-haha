#!/usr/bin/env sh
set -eu
umask 077
export PYTHONUTF8=1
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec sh "$SCRIPT_DIR/start.sh" admin-init "$@"
