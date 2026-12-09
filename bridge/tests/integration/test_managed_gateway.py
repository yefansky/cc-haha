"""Actual gateway CLI stop/restart, using only temporary data and loopback port 0."""

import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("_managed_gateway_lifecycle", ROOT / "src/cc_haha_gateway/lifecycle.py")
life = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(life)


class ManagedGatewayTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="managed-gateway-acceptance-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.env = os.environ.copy()
        self.env["PYTHONPATH"] = str(ROOT / "src")
        self.children = []
        self.logs = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for process, data in reversed(self.children):
            if process.poll() is None:
                try:
                    life.request_stop(data, timeout=4)
                    process.wait(timeout=4)
                except Exception:
                    # Only a process created by this fixture, never a system process lookup.
                    process.kill()
                    process.wait(timeout=4)
        for log in self.logs:
            log.close()

    def launch(self, data, *, restart=False, previous_id=None):
        log_path = self.root / f"child-{len(self.children)}.log"
        log = log_path.open("wb")
        self.logs.append(log)
        if restart:
            command = [sys.executable, str(ROOT / "scripts/manage_gateway.py"), "restart",
                       f"--data-dir={data}", "--timeout=5"]
        else:
            command = [sys.executable, "-m", "cc_haha_gateway", "server", f"--data-dir={data}",
                       "--host=127.0.0.1", "--port=0", "--allow-insecure-http"]
        process = subprocess.Popen(command, cwd=ROOT, env=self.env, stdout=log, stderr=log)
        self.children.append((process, data))
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if process.poll() is not None:
                self.fail("Isolated gateway exited before readiness: " + log_path.read_text(errors="replace"))
            try:
                state = life.read_state(data)
            except FileNotFoundError:
                state = None
            output = log_path.read_text(errors="replace")
            match = re.search(r"listening on (http://127\.0\.0\.1:\d+)", output)
            if state and state["status"] == "running" and state["instance_id"] != previous_id and match:
                return process, match.group(1), state
            time.sleep(0.04)
        self.fail("Isolated gateway readiness timed out")

    def stop(self, data):
        result = subprocess.run([sys.executable, "-S", str(ROOT / "scripts/manage_gateway.py"),
                                 "stop", f"--data-dir={data}", "--timeout=5"],
                                cwd=ROOT, env=self.env, capture_output=True, timeout=10)
        self.assertEqual(0, result.returncode)

    def healthy(self, url):
        with urlopen(url + "/gateway/healthz", timeout=2) as response:
            self.assertEqual(200, response.status)

    def test_real_gateway_dual_instance_scoped_stop_and_foreground_restart(self):
        a_dir, b_dir = self.root / "a", self.root / "b"
        a, a_url, first = self.launch(a_dir)
        b, b_url, other = self.launch(b_dir)
        self.healthy(a_url)
        self.healthy(b_url)
        self.stop(a_dir)
        self.assertEqual(0, a.wait(timeout=5))
        self.assertIsNone(b.poll())
        self.healthy(b_url)
        restarted, new_url, next_state = self.launch(a_dir, restart=True, previous_id=first["instance_id"])
        self.assertIsNone(restarted.poll(), "restart must remain in the foreground")
        self.assertEqual(first["config"], next_state["config"])
        self.assertEqual(0, next_state["config"]["port"])
        self.assertEqual(other["instance_id"], life.read_state(b_dir)["instance_id"])
        self.healthy(new_url)
        self.healthy(b_url)
        self.stop(a_dir)
        self.assertEqual(0, restarted.wait(timeout=5))
        self.stop(b_dir)
        self.assertEqual(0, b.wait(timeout=5))


if __name__ == "__main__":
    unittest.main()
