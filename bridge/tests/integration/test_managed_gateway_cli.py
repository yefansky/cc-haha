"""Actual source gateway and management CLI; isolated data and loopback ports only."""

from contextlib import closing
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
from urllib.request import urlopen

from cc_haha_gateway.lifecycle import read_state


ROOT = Path(__file__).resolve().parents[2]
PYTHON = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
MANAGE = ROOT / "scripts/manage_gateway.py"


@unittest.skipUnless(PYTHON.is_file(), "Requires this platform's prepared repository venv")
class ManagedGatewayCliTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="actual-gateway-management-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.environment = {**os.environ, "PYTHONPATH": str(ROOT / "src")}
        self.processes = []
        self.directories = []
        self.addCleanup(self.stop_children)

    def stop_children(self):
        for directory in self.directories:
            subprocess.run([str(PYTHON), str(MANAGE), "stop", "--data-dir", str(directory),
                            "--timeout", "5"], cwd=ROOT, env=self.environment,
                           capture_output=True, timeout=10, check=False)
        for process in self.processes:
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                # Only the exact process spawned by this test, never a discovered PID.
                process.terminate()
                process.wait(timeout=5)

    def spawn(self, arguments, name):
        log = self.root / (name + ".log")
        with log.open("ab") as output:
            process = subprocess.Popen([str(PYTHON), *arguments], cwd=ROOT,
                                       env=self.environment, stdout=output, stderr=output)
        self.processes.append(process)
        return process, log

    def ready(self, process, log, directory, old_id=None):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            self.assertIsNone(process.poll(), "Isolated gateway exited before readiness")
            try:
                state = read_state(directory)
            except FileNotFoundError:
                state = None
            addresses = re.findall(r"cc-haha gateway listening on (http://127\.0\.0\.1:\d+)",
                                   log.read_text(encoding="utf-8", errors="replace"))
            if (state and state["status"] == "running" and state["instance_id"] != old_id
                    and addresses):
                self.healthy(addresses[-1])
                return state, addresses[-1]
            time.sleep(0.05)
        self.fail("Isolated gateway did not become ready")

    def healthy(self, address):
        with urlopen(address + "/gateway/healthz", timeout=3) as response:
            self.assertEqual(200, response.status)

    def test_real_gateway_restart_preserves_account_key_and_other_instance(self):
        a, b = self.root / "a data", self.root / "b data"
        self.directories.extend((a, b))
        for action in (("admin-add", "fixture-admin", "--generate-password"),
                       ("key-create", "fixture-admin", "--label", "persistent-test")):
            initialized = subprocess.run(
                [str(PYTHON), "-m", "cc_haha_gateway", *action, "--data-dir", str(a)],
                cwd=ROOT, env=self.environment, capture_output=True, timeout=15)
            self.assertEqual(0, initialized.returncode, "Isolated fixture initialization failed")
            # One-time credentials remain in memory and are never printed or saved to logs.
        arguments = ["-m", "cc_haha_gateway", "server", "--port", "0", "--allow-insecure-http"]
        original, a_log = self.spawn([*arguments, "--data-dir", str(a)], "a")
        other, b_log = self.spawn([*arguments, "--data-dir", str(b)], "b")
        before, _ = self.ready(original, a_log, a)
        other_before, other_address = self.ready(other, b_log, b)
        restarted, restart_log = self.spawn(
            [str(MANAGE), "restart", "--data-dir", str(a), "--timeout", "10"], "restart")
        after, address = self.ready(restarted, restart_log, a, before["instance_id"])
        self.assertEqual(0, original.wait(timeout=10))
        self.assertEqual(before["config"], after["config"])
        self.assertEqual(other_before["instance_id"], read_state(b)["instance_id"])
        self.healthy(other_address)
        with closing(sqlite3.connect(a / "gateway.sqlite3")) as connection:
            self.assertEqual([("fixture-admin",)], connection.execute("SELECT username FROM users").fetchall())
            self.assertEqual(1, connection.execute("SELECT count(*) FROM access_keys").fetchone()[0])
        self.healthy(address)
        stopped = subprocess.run([str(PYTHON), str(MANAGE), "stop", "--data-dir", str(a)],
                                 cwd=ROOT, env=self.environment, capture_output=True, timeout=20)
        self.assertEqual(0, stopped.returncode)
        self.assertEqual(0, restarted.wait(timeout=10))
        self.assertEqual("stopped", read_state(a)["status"])
        self.assertIsNone(other.poll())
        self.healthy(other_address)

    def test_real_ini_restart_rejects_bad_edit_without_stopping_then_binds_new_ports(self):
        data = self.root / "ini instance"
        self.directories.append(data)
        config = self.root / "editable gateway.ini"
        config.write_text("[web]\nport=0\n[device]\nport=0\n", encoding="utf-8")
        original, log = self.spawn(
            ["-m", "cc_haha_gateway", "server", "--data-dir", str(data), "--config", str(config)], "ini-original")
        before, old_address = self.ready(original, log, data)
        self.assertEqual(str(config), before["config"]["config_file"])
        self.assertEqual((0, 0), (before["config"]["port"], before["config"]["device_port"]))

        for invalid in ("[web]\nport=65536\n", "[web]\nport=0\nunknown_option=1\n"):
            config.write_text(invalid, encoding="utf-8")
            rejected = subprocess.run(
                [str(PYTHON), str(MANAGE), "restart", "--data-dir", str(data), "--timeout", "3"],
                cwd=ROOT, env=self.environment, capture_output=True, timeout=10)
            self.assertEqual(1, rejected.returncode)
            self.assertIsNone(original.poll(), "Bad edited INI must not stop the running gateway")
            self.assertEqual(before, read_state(data))
            self.assertFalse((data / "gateway.stop.json").exists())
            self.healthy(old_address)

        # Select unused ephemeral loopback ports while the original listeners are
        # still bound. No fixed/default port or existing instance is touched.
        with socket.socket() as web_port, socket.socket() as device_port:
            web_port.bind(("127.0.0.1", 0))
            device_port.bind(("127.0.0.1", 0))
            new_web = web_port.getsockname()[1]
            new_device = device_port.getsockname()[1]
        config.write_text(f"[web]\nport={new_web}\n[device]\nport={new_device}\n", encoding="utf-8")
        restarted, restart_log = self.spawn(
            [str(MANAGE), "restart", "--data-dir", str(data), "--timeout", "5"], "ini-restarted")
        after, address = self.ready(restarted, restart_log, data, before["instance_id"])
        self.assertEqual(0, original.wait(timeout=10))
        self.assertNotEqual(before["instance_id"], after["instance_id"])
        self.assertEqual((new_web, new_device), (after["config"]["port"], after["config"]["device_port"]))
        self.assertEqual(str(config), after["config"]["config_file"])
        self.assertEqual(f"http://127.0.0.1:{new_web}", address)
        self.assertNotEqual(old_address, address)
        self.healthy(address)
        self.healthy(f"http://127.0.0.1:{new_device}")


if __name__ == "__main__":
    unittest.main()
