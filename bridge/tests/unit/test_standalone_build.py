from __future__ import annotations
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile
import io
import hashlib

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import build_standalone as builder
import package_release as release
import generate_requirements_lock as locks


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.payload = self.root / "cc-haha-gateway"
        self.payload.mkdir()
        (self.payload / "_internal").mkdir()
        (self.payload / "_internal" / "runtime.bin").write_bytes(b"runtime")
        (self.payload / "start.sh").write_text("#!/bin/sh\n", encoding="utf-8")

    def test_manifest_covers_all_files_and_detects_tamper(self):
        release.write_manifest(self.payload, "win32-x64", "0.1.0.dev0")
        release.verify_manifest(self.payload)
        manifest = json.loads((self.payload / "manifest.json").read_text())
        self.assertEqual(set(manifest["files"]), {"_internal/runtime.bin", "start.sh"})
        self.assertNotIn(str(self.root), json.dumps(manifest))
        (self.payload / "_internal/runtime.bin").write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "mismatch"):
            release.verify_manifest(self.payload)

    def test_extra_file_rejected(self):
        release.write_manifest(self.payload, "win32-x64", "0.1.0.dev0")
        (self.payload / "unexpected").write_bytes(b"x")
        with self.assertRaises(ValueError):
            release.package(self.payload, "win32-x64", "0.1.0.dev0")

    def test_zip_relative_paths_and_stable_archive(self):
        release.write_manifest(self.payload, "win32-x64", "0.1.0.dev0")
        archive = release.package(self.payload, "win32-x64", "0.1.0.dev0")
        before = release.sha256(archive)
        self.assertEqual(before, release.sha256(release.package(self.payload, "win32-x64", "0.1.0.dev0")))
        with zipfile.ZipFile(archive) as stream:
            for name in stream.namelist():
                self.assertTrue(name.startswith("cc-haha-gateway/"))
                self.assertNotIn("..", Path(name).parts)
                self.assertNotIn("\\", name)
        self.assertIn(before + "  " + archive.name, (self.root / "SHA256SUMS").read_text())

    def test_tar_relative_paths_permissions_and_no_owner_names(self):
        release.write_manifest(self.payload, "linux-x64", "0.1.0.dev0")
        archive = release.package(self.payload, "linux-x64", "0.1.0.dev0")
        before = release.sha256(archive)
        self.assertEqual(before, release.sha256(release.package(self.payload, "linux-x64", "0.1.0.dev0")))
        with tarfile.open(archive) as stream:
            for member in stream.getmembers():
                self.assertTrue(member.name.startswith("cc-haha-gateway/"))
                self.assertEqual((member.uid, member.gid, member.uname, member.gname, member.mtime), (0, 0, "", "", 0))
            self.assertEqual(stream.getmember("cc-haha-gateway/start.sh").mode, 0o755)

    def test_archive_path_injection_rejected(self):
        for target, version in [("../../escape", "1"), ("win32-x64", "../escape")]:
            with self.assertRaises(ValueError):
                release.package(self.payload, target, version)

    def test_cross_compilation_rejected(self):
        with patch.object(builder.platform, "system", return_value="Windows"), patch.object(builder.platform, "machine", return_value="AMD64"):
            self.assertEqual(builder.native_target(), "win32-x64")
            with self.assertRaisesRegex(ValueError, "Cross compilation"):
                builder.native_target("linux-x64")

    def test_both_entries_and_hashed_install_commands(self):
        (self.root / "scripts/release").mkdir(parents=True)
        (self.root / "docs").mkdir()
        (self.root / "docs/DEPLOYMENT.md").write_text("Offline deployment and privacy")
        for component in ("gateway", "tunnel"):
            (self.root / f"scripts/standalone_{component}_entry.py").write_text("# entry")
        (self.root / "scripts/release/start.sh").write_text("#!/bin/sh\n")
        (self.root / "pyproject.toml").write_text('[project]\nversion="0.1.0.dev0"\n')
        def fake_run(command, **kwargs):
            if "PyInstaller" in command:
                output = self.root / "dist/win32-x64" / command[command.index("--name") + 1]
                output.mkdir(parents=True)
                (output / (output.name + ".exe")).write_bytes(b"fake exe")
            return subprocess.CompletedProcess(command, 0)
        with patch.object(builder.venv.EnvBuilder, "create"), patch.object(builder.subprocess, "run", side_effect=fake_run) as run:
            outputs = builder.build(self.root, "win32-x64", "all")
        self.assertEqual([p.name for p in outputs], ["cc-haha-gateway.exe", "cc-haha-tunnel.exe"])
        commands = [call.args[0] for call in run.call_args_list]
        dependency = next(c for c in commands if "--require-hashes" in c)
        self.assertIn("--force-reinstall", dependency)
        self.assertIn("--only-binary=:all:", dependency)
        local = next(c for c in commands if "--no-build-isolation" in c)
        self.assertIn("--no-deps", local)
        self.assertIn("--no-index", local)
        self.assertTrue((outputs[0].parent / "start.sh").is_file())
        self.assertEqual((outputs[0].parent / "DEPLOYMENT.md").read_text(), "Offline deployment and privacy")

    def test_build_environment_drops_secret_and_index_injection(self):
        with patch.dict(builder.os.environ, {"ANTHROPIC_API_KEY": "private", "PIP_INDEX_URL": "https://example.invalid", "PYTHONPATH": "inject"}):
            env = builder.build_environment(self.root)
        self.assertNotIn("ANTHROPIC_API_KEY", env)
        self.assertNotIn("PIP_INDEX_URL", env)
        self.assertNotIn("PYTHONPATH", env)

    def test_lock_pins_all_packages_with_hashes(self):
        runtime = (SCRIPTS.parent / "requirements/runtime.txt").read_text()
        build = (SCRIPTS.parent / "requirements-build.txt").read_text()
        for name, (version, marker) in (locks.RUNTIME | locks.BUILD).items():
            source = runtime if name in locks.RUNTIME else build
            self.assertIn(f"{name}=={version}", source)
        self.assertGreater(runtime.count("--hash=sha256:"), 200)

    def test_bootstrap_without_ensurepip_uses_approved_wheel(self):
        content = b"offline wheel fixture"
        digest = hashlib.sha256(content).hexdigest()
        version = locks.BUILD["pip"][0]
        (self.root / "requirements-build.txt").write_text(f"pip=={version} \\\n    --hash=sha256:{digest}\n")
        metadata = {"urls": [{"filename": f"pip-{version}-py3-none-any.whl", "digests": {"sha256": digest}, "url": "https://files.pythonhosted.org/packages/pip.whl"}]}
        with patch.object(builder.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)), patch.object(builder.urllib.request, "urlopen", side_effect=[io.BytesIO(json.dumps(metadata).encode()), io.BytesIO(content)]):
            command = builder.pip_command(Path("isolated-python"), self.root / "work", self.root, {})
        self.assertEqual(command[0], "isolated-python")
        self.assertEqual(Path(command[-1]).read_bytes(), content)
        self.assertIn("run_module('pip'", command[2])

    def test_bootstrap_tampered_download_rejected_before_execution(self):
        version = locks.BUILD["pip"][0]
        digest = "0" * 64
        (self.root / "requirements-build.txt").write_text(f"pip=={version} \\\n    --hash=sha256:{digest}\n")
        metadata = {"urls": [{"filename": f"pip-{version}-py3-none-any.whl", "digests": {"sha256": digest}, "url": "https://files.pythonhosted.org/packages/pip.whl"}]}
        with patch.object(builder.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)), patch.object(builder.urllib.request, "urlopen", side_effect=[io.BytesIO(json.dumps(metadata).encode()), io.BytesIO(b"tampered")]):
            with self.assertRaisesRegex(RuntimeError, "SHA-256 mismatch"):
                builder.pip_command(Path("isolated-python"), self.root / "work", self.root, {})
        self.assertFalse((self.root / f"work/bootstrap/pip-{version}-py3-none-any.whl").exists())

    def test_pip_rejects_wrong_wheel_hash_offline(self):
        wheel = self.root / "hash_probe-1.0-py3-none-any.whl"
        with zipfile.ZipFile(wheel, "w") as archive:
            archive.writestr("hash_probe-1.0.dist-info/METADATA", "Metadata-Version: 2.1\nName: hash-probe\nVersion: 1.0\n")
            archive.writestr("hash_probe-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
            archive.writestr("hash_probe-1.0.dist-info/RECORD", "")
        requirement = self.root / "probe.txt"
        requirement.write_text(f"hash-probe==1.0 --hash=sha256:{'0' * 64}\n")
        result = subprocess.run([sys.executable, "-m", "pip", "--isolated", "download", "--no-index", "--find-links", str(self.root), "--no-deps", "--require-hashes", "--dest", str(self.root / "download"), "-r", str(requirement)], capture_output=True, text=True, timeout=30)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DO NOT MATCH THE HASHES", result.stderr)


if __name__ == "__main__":
    unittest.main()
