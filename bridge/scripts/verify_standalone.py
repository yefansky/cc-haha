"""Exercise a frozen client with no Python in PATH and stdin deliberately open."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import tempfile

from cc_haha_gateway.app import GatewayApp


async def verify(executable: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="gateway-frozen-smoke-") as directory:
        gateway = GatewayApp(data_dir=Path(directory) / "data")
        process = None
        try:
            await gateway.create_user(username="frozen_test", password="Frozen offline test password 75!", must_change_password=False)
            key = await gateway.create_access_key(owner_username="frozen_test", label="frozen")
            await gateway.start(host="127.0.0.1", port=0)
            env = {name: value for name, value in os.environ.items() if name.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"}}
            env.update({"PATH": "", "HOME": directory, "USERPROFILE": directory, "TEMP": directory, "TMP": directory})
            process = await asyncio.create_subprocess_exec(
                str(executable.resolve()), "--gateway", gateway.base_url,
                "--upstream", "http://127.0.0.1:9", cwd=directory, env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            process.stdin.write((json.dumps({"access_key": key, "forwarder_token": "offline-test-forwarder-only"}) + "\n").encode())
            await process.stdin.drain()
            events = []
            async with asyncio.timeout(20):
                while True:
                    line = await process.stdout.readline()
                    if not line:
                        error = (await process.stderr.read()).decode("utf-8", "replace").replace(key, "[redacted]").replace("offline-test-forwarder-only", "[redacted]")
                        raise AssertionError(f"Frozen client exited before online: {error}")
                    assert key.encode() not in line and b"offline-test-forwarder-only" not in line
                    event = json.loads(line)
                    events.append(event)
                    if event.get("state") == "online" or event.get("event") == "online":
                        break
            assert not process.stdin.is_closing(), "must not require stdin EOF"
            print(json.dumps({"result": "PASS", "python_in_path": False, "stdin_remained_open": True, "events": events}))
        finally:
            if process is not None and process.returncode is None:
                process.kill()
                await asyncio.wait_for(process.communicate(), 5)
            await gateway.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    asyncio.run(verify(parser.parse_args().executable))
