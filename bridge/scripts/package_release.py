"""Hash and archive complete native one-dir payloads without absolute paths."""
from __future__ import annotations
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import tarfile
import zipfile


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def payload_files(directory: Path) -> list[Path]:
    root = directory.resolve(strict=True)
    files = []
    for path in sorted(directory.rglob("*")):
        if not path.resolve(strict=True).is_relative_to(root):
            raise ValueError("Payload link escapes component directory")
        if path.is_symlink() and path.is_dir():
            raise ValueError("Directory links are unsupported")
        if path.is_file():
            files.append(path)
    return files


def write_manifest(directory: Path, target: str, version: str) -> None:
    files = [p for p in payload_files(directory) if p != directory / "manifest.json"]
    manifest = {"format": "pyinstaller-onedir", "component": directory.name,
                "target": target, "version": version,
                "files": {p.relative_to(directory).as_posix(): sha256(p) for p in files},
                "links": {p.relative_to(directory).as_posix(): p.readlink().as_posix()
                          for p in files if p.is_symlink()}}
    (directory / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def verify_manifest(directory: Path) -> None:
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    actual = {p.relative_to(directory).as_posix(): sha256(p) for p in payload_files(directory)
              if p != directory / "manifest.json"}
    links = {p.relative_to(directory).as_posix(): p.readlink().as_posix()
             for p in payload_files(directory) if p.is_symlink()}
    if actual != manifest["files"] or links != manifest.get("links", {}):
        raise ValueError("Payload manifest mismatch")


def package(directory: Path, target: str, version: str) -> Path:
    if not re.fullmatch(r"(?:win32|linux|darwin)-(?:x64|arm64)", target):
        raise ValueError("Invalid release target")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]*", version):
        raise ValueError("Invalid release version")
    if directory.name not in {"cc-haha-gateway", "cc-haha-tunnel"}:
        raise ValueError("Invalid component")
    verify_manifest(directory)
    suffix = ".zip" if target.startswith("win32-") else ".tar.gz"
    destination = directory.parent / f"{directory.name}-{version}-{target}{suffix}"
    files = payload_files(directory)
    if suffix == ".zip":
        with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for path in files:
                info = zipfile.ZipInfo(f"{directory.name}/{path.relative_to(directory).as_posix()}", (1980, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = (0o100755 if path.suffix in {".sh", ".exe"} else 0o100644) << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(info, path.read_bytes())
    else:
        with destination.open("wb") as output, gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w") as archive:
                for path in files:
                    info = archive.gettarinfo(str(path), arcname=f"{directory.name}/{path.relative_to(directory).as_posix()}")
                    info.uid = info.gid = info.mtime = 0
                    info.uname = info.gname = ""
                    info.mode = 0o755 if path.stat().st_mode & 0o111 or path.suffix == ".sh" else 0o644
                    if info.isfile():
                        with path.open("rb") as stream:
                            archive.addfile(info, stream)
                    else:
                        archive.addfile(info)
    archives = sorted(p for p in directory.parent.iterdir() if p.is_file() and p.name.endswith((".zip", ".tar.gz")))
    (directory.parent / "SHA256SUMS").write_text("".join(f"{sha256(p)}  {p.name}\n" for p in archives), encoding="ascii")
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--target", required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    print(package(args.directory, args.target, args.version))
