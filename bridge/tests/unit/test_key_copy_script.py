"""Fixed copy script checked with stdlib Python and Node mock DOM, not a browser."""

import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("_key_copy_ui_unit", ROOT / "src/cc_haha_gateway/ui.py")
ui = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = ui
SPEC.loader.exec_module(ui)


class KeyCopyScriptTests(unittest.TestCase):
    def test_script_hash_is_exact_utf8_and_no_request_storage_or_logging_capabilities(self):
        expected = base64.b64encode(hashlib.sha256(ui.KEY_COPY_SCRIPT.encode("utf-8")).digest()).decode()
        self.assertEqual(expected, ui.KEY_COPY_SCRIPT_HASH)
        self.assertNotRegex(ui.KEY_COPY_SCRIPT, re.compile(
            r"\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|"
            r"indexedDB|caches|cookie|console|innerHTML|outerHTML|eval)\b|https?://|clipboard\s*\.\s*read"
        ))

    def test_node_mock_dom_clipboard_and_manual_fallback_branches(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("Node unavailable: mock DOM checks not run; this is not browser acceptance")
        for scenario in ("api_success", "api_reject_fallback", "http_fallback", "api_missing_fallback",
                         "all_fail", "exec_throws", "selection_fails"):
            with self.subTest(scenario=scenario):
                result = subprocess.run(
                    [node, str(ROOT / "tests/fixtures/key_copy_dom.cjs")],
                    input=json.dumps({"script": ui.KEY_COPY_SCRIPT, "scenario": scenario}),
                    capture_output=True, text=True, encoding="utf-8", timeout=10,
                )
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual({"scenario": scenario, "passed": True, "environment": "Node VM with mock DOM"},
                                 json.loads(result.stdout))


if __name__ == "__main__":
    unittest.main()
