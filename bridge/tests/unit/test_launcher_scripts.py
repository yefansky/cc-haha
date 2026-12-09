"""Release script contracts; native package execution belongs to release QA."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[2] / "scripts" / "release"


class LauncherScriptTests(unittest.TestCase):
    def test_scripts_do_not_require_python_or_install_dependencies(self):
        for name in ("start.cmd", "start.ps1", "start.sh"):
            with self.subTest(name=name):
                script = (SCRIPTS / name).read_text(encoding="utf-8")
                self.assertNotIn("pip install", script)
                self.assertNotIn("python.exe", script)
                self.assertNotIn("python3 ", script)
                self.assertNotIn("Start-Process", script)
                self.assertIn("cc-haha-gateway", script)

    def test_bash_foreground_exec_and_argument_forwarding(self):
        script = (SCRIPTS / "start.sh").read_text(encoding="utf-8")
        self.assertIn('exec "$gateway_executable" "$@"', script)
        self.assertIn('BASH_SOURCE[0]', script)
        self.assertNotIn(b"\r\n", (SCRIPTS / "start.sh").read_bytes())

    @unittest.skipUnless(os.name == "nt", "Windows script parser")
    def test_powershell_parses_without_profile_or_execution_policy_change(self):
        path = str(SCRIPTS / "start.ps1").replace("'", "''")
        command = ("$parseErrors = $null; $parseTokens = $null; "
                   f"[void][System.Management.Automation.Language.Parser]::ParseFile('{path}', "
                   "[ref]$parseTokens, [ref]$parseErrors); if ($parseErrors.Count) { exit 1 }")
        result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                                capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0)

    @unittest.skipUnless(os.name == "nt", "Windows cmd execution")
    def test_cmd_missing_bundle_has_visible_error_and_nonzero_exit(self):
        import shutil
        with tempfile.TemporaryDirectory(prefix="gateway-launcher-script-") as directory:
            target = Path(directory) / "start.cmd"
            shutil.copyfile(SCRIPTS / "start.cmd", target)
            result = subprocess.run(["cmd.exe", "/d", "/c", str(target)], input=b"\r\n",
                                    capture_output=True, timeout=15, cwd=directory)
            self.assertEqual(result.returncode, 1)
            self.assertIn(b"Gateway executable is missing", result.stdout)


if __name__ == "__main__":
    unittest.main()
