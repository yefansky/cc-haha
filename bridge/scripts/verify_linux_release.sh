#!/usr/bin/env bash
# Test infrastructure only. Never installs into system Python or the real HOME.
set -euo pipefail
umask 077
mode="${1:---prepare-only}"
if [[ "$mode" != --prepare-only && "$mode" != --build-frozen && "$mode" != --verify-built && "$mode" != --inspect-abi ]]; then
  echo 'Usage: --prepare-only OR --build-frozen SOURCE [PREPARED_ROOT] OR --verify-built/--inspect-abi SOURCE PREPARED_ROOT.' >&2
  exit 2
fi
source_root="${2:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)}"
[[ "$source_root" = /* && -f "$source_root/scripts/build_standalone.py" ]] || exit 2
task_root="${3:-}"
if [[ -n "$task_root" ]]; then
  [[ "$task_root" =~ ^/var/tmp/cc-haha-release-linux\.[A-Za-z0-9]+$ && -d "$task_root/harness-venv" ]] || exit 2
else
  task_root="$(mktemp -d /var/tmp/cc-haha-release-linux.XXXXXXXX)"
fi
mkdir -p "$task_root/home" "$task_root/tmp" "$task_root/cache"
# All subsequent subprocesses use a clean environment, not the WSL user's config.
exec env -i PATH=/usr/bin:/bin HOME="$task_root/home" TMPDIR="$task_root/tmp" \
  XDG_CONFIG_HOME="$task_root/home/config" XDG_DATA_HOME="$task_root/home/data" \
  XDG_CACHE_HOME="$task_root/cache" PIP_CONFIG_FILE=/dev/null \
  TASK_RELEASE_ROOT="$task_root" TASK_RELEASE_SOURCE="$source_root" TASK_RELEASE_MODE="$mode" \
  /bin/bash --noprofile --norc -c '
set -euo pipefail
cd "$TASK_RELEASE_ROOT"
/usr/bin/python3 -c "import sys; assert sys.version_info >= (3,11); print(sys.version)"
if [[ ! -x "$TASK_RELEASE_ROOT/harness-venv/bin/python" ]]; then
  /usr/bin/python3 -m venv --without-pip "$TASK_RELEASE_ROOT/harness-venv"
fi
# Fresh source snapshot on native Linux FS; never build in the shared checkout.
if [[ ! -e "$TASK_RELEASE_ROOT/source" ]]; then
  [[ ! -e "$TASK_RELEASE_ROOT/source" ]] || { echo "Snapshot already exists; use a fresh task root." >&2; exit 2; }
  mkdir "$TASK_RELEASE_ROOT/source"
  /usr/bin/tar -C "$TASK_RELEASE_SOURCE" --exclude="__pycache__" --exclude="*.egg-info" \
    --exclude="*.secret" --exclude="*.sqlite*" --exclude=".env*" -cf - \
    src scripts tests docs requirements requirements-build.txt pyproject.toml README.md AGENTS.md \
    | /usr/bin/tar -C "$TASK_RELEASE_ROOT/source" -xf -
fi
cd "$TASK_RELEASE_ROOT/source"
# Reuse the frozen builder bootstrap: official wheel + approved SHA-256, no
# execution of an unpinned downloaded network script and no system pip install.
if [[ "$TASK_RELEASE_MODE" != --verify-built && "$TASK_RELEASE_MODE" != --inspect-abi ]]; then
"$TASK_RELEASE_ROOT/harness-venv/bin/python" -c "
import os, sys, subprocess
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path.cwd() / \"scripts\"))
from build_standalone import pip_command
root = Path.cwd()
work = Path(os.environ[\"TASK_RELEASE_ROOT\"]) / \"harness-bootstrap\"
pip = pip_command(Path(sys.executable), work, root, os.environ.copy())
subprocess.run([*pip, \"--isolated\", \"install\", \"--index-url\", \"https://pypi.org/simple\", \"--require-hashes\", \"--only-binary=:all:\", \"-r\", str(root / \"requirements-build.txt\")], check=True)
"
fi
"$TASK_RELEASE_ROOT/harness-venv/bin/python" -m pip --isolated --version
printf "LINUX_PREPARED_ROOT=%s\n" "$TASK_RELEASE_ROOT"
if [[ "$TASK_RELEASE_MODE" == --build-frozen ]]; then
  "$TASK_RELEASE_ROOT/harness-venv/bin/python" scripts/build_standalone.py --component all --target linux-x64 \
    2>&1 | /usr/bin/tee "$TASK_RELEASE_ROOT/build.log"
fi
if [[ "$TASK_RELEASE_MODE" == --inspect-abi ]]; then
  /usr/bin/head -n 6 /etc/os-release
  /usr/bin/ldd --version | /usr/bin/head -n 1
  for component in gateway tunnel; do
    bundle="$TASK_RELEASE_ROOT/source/dist/linux-x64/cc-haha-$component"
    checked=0
    missing=0
    while IFS= read -r -d "" elf; do
      checked=$((checked+1))
      result="$(env LD_LIBRARY_PATH="$bundle/_internal" /usr/bin/ldd "$elf" 2>&1)"
      if [[ "$result" == *"not found"* ]]; then
        printf "MISSING %s\n%s\n" "$elf" "$result"
        missing=$((missing+1))
      fi
    done < <(/usr/bin/find "$bundle" -type f \( -name "*.so*" -o -name "cc-haha-$component" \) -print0)
    printf "%s ELF_CHECKED=%s MISSING_LIB_FILES=%s\n" "$component" "$checked" "$missing"
    /usr/bin/readelf --version-info "$bundle/_internal/libpython3.12.so.1.0" \
      | /usr/bin/grep -o "GLIBC_[0-9.]*" | /usr/bin/sort -Vu | /usr/bin/tail -n 1
    test "$missing" -eq 0
  done
fi
if [[ "$TASK_RELEASE_MODE" == --build-frozen || "$TASK_RELEASE_MODE" == --verify-built ]]; then
  cd "$TASK_RELEASE_ROOT/source/dist/linux-x64"
  /usr/bin/sha256sum -c SHA256SUMS
  extracted="$(mktemp -d "$TASK_RELEASE_ROOT/extracted.XXXXXXXX")"
  for archive in ./*.tar.gz; do /usr/bin/tar -xzf "$archive" -C "$extracted"; done
  "$TASK_RELEASE_ROOT/harness-venv/bin/python" "$TASK_RELEASE_SOURCE/scripts/verify_release.py" \
    "$extracted/cc-haha-gateway/cc-haha-gateway" \
    "$extracted/cc-haha-tunnel/cc-haha-tunnel" --suite --report "$extracted/acceptance.json" \
    | /usr/bin/tee "$TASK_RELEASE_ROOT/acceptance-archive.json"
  printf "LINUX_EXTRACTED_ROOT=%s\n" "$extracted"
  printf "LINUX_RELEASE_ROOT=%s\n" "$TASK_RELEASE_ROOT/source/dist/linux-x64"
fi
'
