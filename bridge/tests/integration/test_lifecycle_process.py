"""Real OS locks and local stop requests in isolated child processes, stdlib only.

The small TCP fixture uses the production lifecycle but needs no aiohttp, so
Windows and WSL can run it with Python -S and no environment installation.
"""

import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
LIFECYCLE = ROOT / "src/cc_haha_gateway/lifecycle.py"
SPEC = importlib.util.spec_from_file_location("_process_lifecycle", LIFECYCLE)
life = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(life)
CHILD = r'''
import asyncio, importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("local_lifecycle", sys.argv[1])
life = importlib.util.module_from_spec(spec)
spec.loader.exec_module(life)
config = {"host":"127.0.0.1", "port":0, "public_origin":None,
          "allow_insecure_http":True, "tls_cert":None, "tls_key":None}
async def run():
    owner = life.InstanceLifecycle(pathlib.Path(sys.argv[2]), config)
    owner.acquire()
    server = None
    async def client(reader, writer):
        writer.write(b"alive\n")
        await writer.drain()
        writer.close()
        await writer.wait_closed()
    try:
        server = await asyncio.start_server(client, "127.0.0.1", 0)
        owner.mark_running()
        print(json.dumps({"port":server.sockets[0].getsockname()[1]}), flush=True)
        event = asyncio.Event()
        await owner.watch_stop(event)
    finally:
        if server is not None:
            server.close()
            await server.wait_closed()
        owner.close()
asyncio.run(run())
'''


class LifecycleProcessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gateway-process-lifecycle-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def start(self, directory):
        child = subprocess.Popen([sys.executable, "-S", "-u", "-c", CHILD, str(LIFECYCLE), str(directory)],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        def cleanup():
            if child.poll() is None:
                try:
                    life.request_stop(directory, timeout=3)
                    child.wait(timeout=3)
                except Exception:
                    # Only the exact child created by this fixture, never a discovered PID.
                    child.kill()
                    child.wait(timeout=3)
            child.stdout.close()
            child.stderr.close()
        self.addCleanup(cleanup)
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if child.poll() is not None:
                self.fail("Isolated lifecycle child exited before readiness")
            try:
                state = life.read_state(directory)
            except FileNotFoundError:
                state = None
            if state and state["status"] == "running":
                endpoint = json.loads(child.stdout.readline())
                return child, endpoint["port"], state
            time.sleep(0.03)
        self.fail("Isolated lifecycle child did not become ready")

    def assert_alive(self, port):
        with socket.create_connection(("127.0.0.1", port), timeout=2) as client:
            self.assertEqual(b"alive\n", client.recv(32))

    def test_two_instances_stop_one_keep_other_alive_and_restart_saved_directory(self):
        a_dir, b_dir = self.root / "a", self.root / "b"
        a, a_port, a_state = self.start(a_dir)
        b, b_port, b_state = self.start(b_dir)
        self.assert_alive(a_port)
        self.assert_alive(b_port)
        stopped = life.request_stop(a_dir, timeout=5)
        self.assertEqual(0, a.wait(timeout=5))
        self.assertEqual("stopped", stopped["status"])
        self.assertIsNone(b.poll())
        self.assert_alive(b_port)
        self.assertEqual(b_state["instance_id"], life.read_state(b_dir)["instance_id"])
        restarted, port, state = self.start(a_dir)
        self.assertNotEqual(a_state["instance_id"], state["instance_id"])
        self.assertEqual(a_state["config"], state["config"])
        self.assert_alive(port)
        life.request_stop(a_dir, timeout=5)
        self.assertEqual(0, restarted.wait(timeout=5))
        life.request_stop(b_dir, timeout=5)
        self.assertEqual(0, b.wait(timeout=5))

    def test_second_process_cannot_open_same_directory(self):
        directory = self.root / "single"
        owner, port, before = self.start(directory)
        second = subprocess.run([sys.executable, "-S", "-c", CHILD, str(LIFECYCLE), str(directory)],
                                capture_output=True, timeout=5)
        self.assertNotEqual(0, second.returncode)
        self.assertEqual(before, life.read_state(directory))
        self.assertIsNone(owner.poll())
        self.assert_alive(port)


if __name__ == "__main__":
    unittest.main()
