"""Contract tests for the Stage 1 source-mode project skeleton."""

from __future__ import annotations

from pathlib import Path
import tomllib
import unittest


REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
PINNED_AIOHTTP = "aiohttp==3.14.3"


class ProjectLayoutTests(unittest.TestCase):
    def test_required_project_files_exist(self) -> None:
        expected = (
            ".gitignore",
            "pyproject.toml",
            "README.md",
            "requirements/runtime.txt",
            "scripts/bootstrap.py",
            "scripts/verify.py",
            "start.cmd",
            "start.ps1",
            "start.sh",
            "verify.cmd",
            "verify.ps1",
            "verify.sh",
        )
        missing = [name for name in expected if not (REPOSITORY_ROOT / name).is_file()]
        self.assertEqual([], missing)

    def test_python_and_runtime_dependency_are_fixed(self) -> None:
        with (REPOSITORY_ROOT / "pyproject.toml").open("rb") as stream:
            project = tomllib.load(stream)["project"]

        self.assertEqual(">=3.11", project["requires-python"])
        self.assertEqual([PINNED_AIOHTTP], project["dependencies"])

        requirement_lines = [
            line.strip()
            for line in (REPOSITORY_ROOT / "requirements" / "runtime.txt")
            .read_text(encoding="utf-8")
            .splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        packages = [line.rstrip(" \\") for line in requirement_lines if not line.startswith("--hash=")]
        self.assertIn(PINNED_AIOHTTP, packages)
        self.assertGreater(len(packages), 1)
        for package in packages:
            self.assertIn("==", package)
        self.assertTrue(any(line.startswith("--hash=sha256:") for line in requirement_lines))

    def test_launchers_delegate_to_shared_python_scripts(self) -> None:
        for launcher in ("start.cmd", "start.ps1", "start.sh"):
            content = (REPOSITORY_ROOT / launcher).read_text(encoding="utf-8")
            self.assertIn("scripts", content, launcher)
            self.assertIn("bootstrap.py", content, launcher)

        for launcher in ("verify.cmd", "verify.ps1", "verify.sh"):
            content = (REPOSITORY_ROOT / launcher).read_text(encoding="utf-8")
            self.assertIn("bootstrap.py", content, launcher)
            self.assertIn("verify.py", content, launcher)

    def test_verify_uses_unittest_discovery(self) -> None:
        content = (REPOSITORY_ROOT / "scripts" / "verify.py").read_text(
            encoding="utf-8"
        )
        self.assertIn('"unittest"', content)
        self.assertIn('"discover"', content)
        self.assertIn('"tests"', content)

    def test_linux_launchers_set_private_umask(self) -> None:
        for launcher in ("start.sh", "verify.sh"):
            content = (REPOSITORY_ROOT / launcher).read_text(encoding="utf-8")
            self.assertIn("umask 077", content, launcher)


if __name__ == "__main__":
    unittest.main()
