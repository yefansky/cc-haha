import fnmatch
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('publish_release', ROOT/'scripts/publish_release.py')
release = importlib.util.module_from_spec(spec); spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_only_mobile_directory_triggers_push_build(self):
        workflow = (ROOT.parent/'.github/workflows/android-apk.yml').read_text()
        block = workflow.split('    paths:\n', 1)[1].split('  workflow_dispatch:', 1)[0]
        patterns = re.findall(r"- '([^']+)'", block)
        for path in ['mobile-app/app/src/main/AndroidManifest.xml', 'mobile-app/README.md', 'mobile-app/scripts/publish_release.py']:
            self.assertTrue(any(fnmatch.fnmatch(path, pattern) for pattern in patterns), path)
        for path in ['desktop/package.json', 'src/server/index.ts', 'bridge/src/app.py', 'README.md', '.github/workflows/android-apk.yml']:
            self.assertFalse(any(fnmatch.fnmatch(path, pattern) for pattern in patterns), path)

    def run_publish(self, previous=None):
        calls = []
        def gh(*args, check=True):
            calls.append(args)
            if args[:2] == ('release', 'view'):
                code = 0 if args[2] == 'android-latest' and previous is not None else 1
                return subprocess.CompletedProcess(args, code)
            if args[:3] == ('release', 'download', 'android-latest'):
                folder = Path(args[args.index('--dir')+1]);folder.mkdir(exist_ok=True)
                (folder/'android-update.json').write_text(json.dumps({'versionCode': previous}))
            return subprocess.CompletedProcess(args, 0)
        with tempfile.TemporaryDirectory() as temporary:
            before = Path.cwd();os.chdir(temporary)
            try:
                apk = Path('app/build/outputs/apk/release/app-release.apk');apk.parent.mkdir(parents=True);apk.write_bytes(b'fixture APK')
                with patch.dict(os.environ, ANDROID_VERSION_CODE='99', ANDROID_RELEASE_SHA='fixture-commit'), patch.object(release, 'gh', gh):
                    release.publish()
                manifest=json.loads(Path('dist/android-update.json').read_text())
            finally:
                os.chdir(before)
        return calls, manifest

    def test_android_releases_never_replace_desktop_latest_and_channel_is_last(self):
        calls, manifest = self.run_publish()
        creates = [c for c in calls if c[:2] == ('release', 'create')]
        self.assertEqual(['android-v1.0.99', 'android-latest'], [c[2] for c in creates])
        self.assertTrue(all('--latest=false' in c for c in creates))
        self.assertEqual(('release', 'upload', 'android-latest'), calls[-1][:3])
        self.assertIn('/android-v1.0.99/', manifest['apkUrl'])
        self.assertEqual('com.cchaha.mobile', manifest['packageName'])

    def test_late_older_job_cannot_roll_back_android_update_channel(self):
        calls, _ = self.run_publish(previous=100)
        self.assertFalse(any(c[:3] == ('release', 'upload', 'android-latest') for c in calls))
        self.assertTrue(any(c[:3] == ('release', 'upload', 'android-v1.0.99') for c in calls))


if __name__ == '__main__':
    unittest.main()
