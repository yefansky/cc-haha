"""Publish a versioned Android release and advance only the Android discovery channel."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

REPO = 'yefansky/cc-haha'
CHANNEL = 'android-latest'


def gh(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(['gh', *args, '--repo', REPO], text=True, capture_output=True, check=check)


def manifest_for(apk: Path, code: int, commit: str) -> dict:
    if code <= 0:
        raise ValueError('version code must be positive')
    return {
        'packageName': 'com.cchaha.mobile', 'versionCode': code,
        'versionName': f'1.0.{code}', 'minSdk': 26,
        'apkUrl': f'https://github.com/{REPO}/releases/download/android-v1.0.{code}/cc-haha-android.apk',
        'sha256': hashlib.sha256(apk.read_bytes()).hexdigest(),
        'size': apk.stat().st_size, 'sourceCommit': commit,
    }


def publish() -> None:
    code = int(os.environ['ANDROID_VERSION_CODE'])
    commit = os.environ['ANDROID_RELEASE_SHA']
    directory = Path('dist'); directory.mkdir(exist_ok=True)
    apk = directory / 'cc-haha-android.apk'
    shutil.copy2('app/build/outputs/apk/release/app-release.apk', apk)
    metadata = manifest_for(apk, code, commit)
    manifest = directory / 'android-update.json'
    manifest.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    checksum = directory / 'SHA256SUMS.txt'
    checksum.write_text(metadata['sha256'] + '  ' + apk.name + '\n')
    notes = directory / 'release-notes.md'
    notes.write_text(f'安卓网桥应用 {metadata["versionName"]}。\n\n下载 cc-haha-android.apk 安装，后续可在应用的“检查更新”菜单覆盖升级。\n\n仅手机版目录变更发布，桌面版更新不推送到手机版。\n\n源码提交：{commit}\n', encoding='utf8')
    tag = f'android-v{metadata["versionName"]}'
    existing = gh('release', 'view', tag, check=False)
    if existing.returncode:
        gh('release', 'create', tag, '--target', commit, '--title', f'cc-haha 安卓 {metadata["versionName"]}',
           '--notes-file', str(notes), '--latest=false')
    # All assets are signed builds; a rerun of one version can safely finish an interrupted upload.
    gh('release', 'upload', tag, str(apk), str(checksum), str(manifest), '--clobber')
    channel = gh('release', 'view', CHANNEL, check=False)
    if channel.returncode:
        gh('release', 'create', CHANNEL, '--target', commit, '--title', 'cc-haha 安卓更新频道',
           '--notes', '安卓专属固定更新入口。版本与源码提交以 android-update.json 为准，不影响桌面版 Latest。', '--latest=false')
    else:
        # Never replace the channel with an older build if jobs finish out of order.
        previous = directory / 'previous'; previous.mkdir(exist_ok=True)
        downloaded = gh('release', 'download', CHANNEL, '--pattern', 'android-update.json', '--dir', str(previous), '--clobber', check=False)
        if downloaded.returncode == 0 and json.loads((previous/'android-update.json').read_text())['versionCode'] > code:
            print('Newer Android channel already published; keeping it.'); return
    # The manifest points to an immutable version URL; replace the channel pointer last.
    gh('release', 'upload', CHANNEL, str(manifest), '--clobber')
    print(f'Published {tag}; Android update channel now points to {metadata["versionName"]}.')


if __name__ == '__main__':
    publish()
