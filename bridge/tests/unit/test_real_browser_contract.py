import copy
import sys
from pathlib import Path
import unittest
import os
import subprocess
import tempfile
import json
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from verify_real_cc_haha import _assert_browser_evidence, _sandbox_child_env


class BrowserContractTests(unittest.TestCase):
    def test_child_environment_isolated_without_mutating_host(self):
        before = dict(os.environ)
        source = {"PATH": os.environ.get("PATH", ""), "HOME": "/real/home",
                  "USERPROFILE": "C:/real/home", "ANTHROPIC_API_KEY": "test-secret",
                  "OPENAI_API_KEY": "test-secret", "VITE_PROVIDER_KEY": "test-secret",
                  "NODE_OPTIONS": "--require=untrusted", "BUN_OPTIONS": "untrusted"}
        original = dict(source)
        with tempfile.TemporaryDirectory() as directory:
            environment = _sandbox_child_env(Path(directory), source)
            self.assertEqual(directory, environment["HOME"])
            self.assertEqual(directory, environment["USERPROFILE"])
            self.assertFalse(any("test-secret" == value for value in environment.values()))
            self.assertNotIn("NODE_OPTIONS", environment)
            self.assertNotIn("BUN_OPTIONS", environment)
            for key in ["SYSTEMROOT", "WINDIR"]:
                if key in os.environ:
                    environment[key] = os.environ[key]
            child = subprocess.run([sys.executable, "-c",
                "import os,json; print(json.dumps([os.environ['HOME'],os.path.expanduser('~'),os.getenv('ANTHROPIC_API_KEY')]))"],
                env=environment, capture_output=True, text=True, check=True)
            self.assertEqual([directory, directory, None], json.loads(child.stdout))
        self.assertEqual(original, source)
        self.assertEqual(before, dict(os.environ))

    def evidence(self):
        return dict(mode='missed_complete', sentinel='unique', sessionId='s', cut=True,
                    connections=2, idleDOM=True, echoDOM=True,
                    sent=[dict(type='user_message', content='unique', messageUuid='u', epoch=1),
                          dict(type='sync_state', epoch=2)],
                    received=[dict(type='connected', sessionId='s', epoch=2),
                              dict(type='session_state', turnState='idle', epoch=2)])

    def test_accepts_frontend_recovery(self):
        _assert_browser_evidence(self.evidence())

    def test_rejects_missing_sync_duplicate_wrong_session_and_busy_ui(self):
        for mutation in [lambda e: e['sent'].pop(),
                         lambda e: e['sent'].append(copy.deepcopy(e['sent'][0])),
                         lambda e: e['received'][0].update(sessionId='wrong'),
                         lambda e: e.update(idleDOM=False),
                         lambda e: e['received'][1].update(turnState='running')]:
            evidence = self.evidence()
            mutation(evidence)
            with self.assertRaises(AssertionError):
                _assert_browser_evidence(evidence)
