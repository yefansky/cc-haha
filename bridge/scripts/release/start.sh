#!/usr/bin/env bash
set -eu
gateway_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
gateway_executable="$gateway_dir/cc-haha-gateway"
if [[ ! -x "$gateway_executable" ]]; then
  printf '%s\n' 'Gateway executable is missing or not executable. Extract the complete native Linux release, including _internal, and keep start.sh beside cc-haha-gateway.' >&2
  exit 1
fi
# Foreground exec: Ctrl-C/SIGTERM goes directly to the server; no Python needed.
exec "$gateway_executable" "$@"
