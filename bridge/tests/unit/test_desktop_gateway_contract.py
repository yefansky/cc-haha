"""Contract gates for the independent desktop acceptance harness."""
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location('desktop_smoke', SCRIPTS / 'verify_desktop_gateway.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class DesktopGatewayContract(unittest.TestCase):
    def test_absent_builds_block(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(len(smoke.prerequisites(Path(directory))), 6)

    def test_stale_main_blocks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'electron-dist').mkdir()
            (root / 'electron-dist/main.cjs').write_text('old main')
            self.assertTrue(any('stale' in item for item in smoke.prerequisites(root)))

    def test_every_gate_required(self):
        valid = dict.fromkeys(('inputCleared','ipcSecretFree','threeStages','online','echoDOM',
                              'complete','stopped','socketClosed','clientReaped','hidden','forwarderHealth',
                              'activeBeforeQuit','quitClientReaped'), True)
        valid.update(storageMode='memory-test-harness', submissions=1)
        smoke.assert_evidence(valid)
        for name in valid:
            broken = dict(valid)
            del broken[name]
            with self.subTest(name=name), self.assertRaises(AssertionError):
                smoke.assert_evidence(broken)

    def test_driver_uses_real_ui_not_gateway_mutator_evaluate(self):
        source = (SCRIPTS / 'verify_desktop_gateway.mjs').read_text(encoding='utf-8')
        for method in ('saveConfig(', 'start()', 'stop()', 'testConnection('):
            self.assertNotIn('window.desktopHost.gateway.' + method, source)
        self.assertIn('_electron.launch', source)
        self.assertIn("name: 'Start connection'", source)
        self.assertIn("name: 'Stop connection'", source)
        self.assertIn("name: 'Test connection'", source)
        self.assertIn('KEYCHAIN_FORBIDDEN', source)

    def test_active_quit_and_cleanup_fail_closed(self):
        source = (SCRIPTS / 'verify_desktop_gateway.mjs').read_text(encoding='utf-8')
        self.assertIn("phase = 'restart-before-quit'", source)
        self.assertIn('result.quitClientReaped = !alive(quitClientPid)', source)
        self.assertIn("cleanupFailure('ELECTRON_CLOSE_FAILED')", source)
        self.assertIn("finally { clearInterval(progressTimer) }", source)
        self.assertNotIn("require('node:inspector').close()", source)
        self.assertIn("timeout:5000", source)

    def test_receipt_summary_preserves_counts_not_content(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'receipts'
            self.assertFalse(smoke.receipt_summary(path)['exists'])
            path.write_text('{"type":"user","content":"PRIVATE_TEST_BODY"}\ninvalid\n[]\n')
            summary = smoke.receipt_summary(path)
            self.assertEqual(summary['userReceipts'],1)
            self.assertEqual(summary['invalidRecords'],2)
            self.assertNotIn('PRIVATE_TEST_BODY',str(summary))

    def test_failure_categories_do_not_claim_missing_frame_proves_not_generated(self):
        self.assertEqual(smoke.diagnostic_category({},{}),'NO_USER_MESSAGE_SENT')
        h5 = {'sentTypes':{'user_message':1}}
        self.assertEqual(smoke.diagnostic_category(h5,{}),'SENT_BUT_NO_SDK_RECEIPT')
        self.assertEqual(smoke.diagnostic_category(h5,{'userReceipts':1}),'SDK_RECEIVED_BUT_NO_COMPLETE_OBSERVED')
        self.assertEqual(smoke.diagnostic_category({**h5,'errorCodes':{'MODEL_ERROR':1}},{}),'SESSION_ERROR_OBSERVED')
        self.assertEqual(smoke.diagnostic_category({**h5,'completeObserved':True},{}),'SENT_BUT_NO_SDK_RECEIPT')

    def test_h5_failure_diagnostics_before_cleanup(self):
        source = (SCRIPTS / 'verify_desktop_gateway.mjs').read_text(encoding='utf-8')
        self.assertIn("phase === 'h5-operation' && phone",source)
        self.assertIn("h5-failure.png",source)
        self.assertIn("h5-diagnostics.json",source)
        self.assertIn('h5.inputFilled = true',source)
        self.assertIn('h5.sendReady = true',source)
        self.assertIn('h5.sendClicked = true',source)
        self.assertIn('(h5.receivedTypes.connected ?? 0)>0 && await runButton.isEnabled()',source)
        self.assertLess(source.index('h5.sendReady = true'),source.index('await runButton.click()'))
        self.assertLess(source.index("'h5-diagnostics.json'"),source.index("phase = 'cleanup-browser'"))


if __name__ == '__main__':
    unittest.main()
