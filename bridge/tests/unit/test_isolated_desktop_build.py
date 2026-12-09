"""Source selection and snapshot audit never need a real desktop build."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

script = Path(__file__).resolve().parents[2] / "scripts/verify_isolated_desktop_build.py"
spec = importlib.util.spec_from_file_location("isolated_build", script)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SnapshotTests(unittest.TestCase):
    def test_current_tracked_content_gateway_extras_and_secret_exclusion(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            for name in ("tracked.ts", ".env", "desktop/GatewayAccessSettings.tsx", "desktop/unrelated.ts", "desktop/build-gateway-tunnel.ts"):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("original", encoding="utf-8")
            subprocess.run(["git", "-C", str(root), "add", "tracked.ts", ".env"], check=True)
            (root / "tracked.ts").write_text("working tree change", encoding="utf-8")
            names = module.inventory(root)
            self.assertEqual(names, ["desktop/GatewayAccessSettings.tsx", "desktop/build-gateway-tunnel.ts", "tracked.ts"])
            run = root / "report"
            run.mkdir()
            (run / "source-manifest.json").write_text(json.dumps(module.snapshot_hashes(root)), encoding="utf-8")
            self.assertEqual(module.audit_snapshot(root, run)["changedSinceSnapshot"], [])
            (root / "tracked.ts").write_text("later change", encoding="utf-8")
            (root / "desktop/gatewayNew.ts").write_text("new", encoding="utf-8")
            audit = module.audit_snapshot(root, run)
            self.assertEqual(audit["changedSinceSnapshot"], ["tracked.ts"])
            self.assertEqual(audit["missingFromSnapshot"], ["desktop/gatewayNew.ts"])

    def test_protected_binaries_detect_changed_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file = root / "desktop/src-tauri/binaries/test.exe"
            file.parent.mkdir(parents=True)
            file.write_bytes(b"before")
            before = module.protected_binaries(root)
            file.write_bytes(b"after")
            self.assertNotEqual(before, module.protected_binaries(root))
