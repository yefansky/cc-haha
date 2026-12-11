"""Stage 4: real desktop UI smoke. Consumes builds; never builds production code."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from verify_real_cc_haha import (
    GatewayApp, _sandbox_child_env, _business_snapshot, _pid_alive,
    _assert_single_submission,
)


def prerequisites(desktop: Path) -> list[str]:
    """Fail closed on absent/stale artifacts instead of bypassing the UI."""
    missing = []
    for relative in ('electron-dist/main.cjs', 'electron-dist/preload.cjs', 'dist/index.html',
                     'node_modules/electron/dist/electron.exe',
                     'src-tauri/binaries/claude-sidecar-x86_64-pc-windows-msvc.exe',
                     'src-tauri/binaries/gateway-tunnel/win32-x64/cc-haha-tunnel.exe'):
        if not (desktop / relative).is_file():
            missing.append(relative)
    for relative in ('electron-dist/main.cjs', 'electron-dist/preload.cjs'):
        path = desktop / relative
        if path.is_file() and 'gateway:' not in path.read_text(encoding='utf-8'):
            missing.append(relative + ' (stale: no gateway IPC channels)')
    return missing


def assert_evidence(result: dict) -> None:
    for name in ('inputCleared', 'ipcSecretFree', 'threeStages', 'online', 'echoDOM',
                 'complete', 'stopped', 'socketClosed', 'clientReaped', 'hidden', 'forwarderHealth',
                 'activeBeforeQuit', 'quitClientReaped'):
        if result.get(name) is not True:
            raise AssertionError('missing desktop evidence: ' + name)
    if result.get('storageMode') != 'memory-test-harness':
        raise AssertionError('OS keychain must not be used by this smoke')
    if result.get('submissions') != 1:
        raise AssertionError('expected exactly one H5 submission')


def receipt_summary(path: Path) -> dict:
    """Keep counts, never SDK message bodies, even when a run fails."""
    summary = dict(exists=path.exists(), records=0, invalidRecords=0, userReceipts=0)
    if path.exists():
        for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
            try:
                message = json.loads(line)
                if not isinstance(message, dict):
                    raise ValueError()
                summary['records'] += 1
                summary['userReceipts'] += int(message.get('type',message.get('role')) == 'user')
            except ValueError:
                summary['invalidRecords'] += 1
    return summary


def diagnostic_category(h5: dict, receipts: dict) -> str:
    if not h5.get('sentTypes', {}).get('user_message', 0):
        return 'NO_USER_MESSAGE_SENT'
    if h5.get('errorCodes'):
        return 'SESSION_ERROR_OBSERVED'
    if not receipts.get('userReceipts'):
        return 'SENT_BUT_NO_SDK_RECEIPT'
    if not h5.get('completeObserved'):
        return 'SDK_RECEIVED_BUT_NO_COMPLETE_OBSERVED'
    return 'COMPLETE_OBSERVED_CHECK_UI_OR_LATER_PHASE'


async def exercise(args: argparse.Namespace) -> None:
    desktop = args.cc_haha_dir.resolve() / 'desktop'
    with tempfile.TemporaryDirectory(prefix='desktop-gateway-smoke-') as temporary:
        root = Path(temporary)
        work = root / 'work'
        work.mkdir()
        before = _business_snapshot(work)
        receipts = root / 'receipts.jsonl'
        sdk_pids = root / 'sdk-pids'
        wrapper = root / 'mock-sdk.ts'
        fixture = args.cc_haha_dir.resolve() / 'src/server/__tests__/fixtures/mock-sdk-cli.ts'
        wrapper.write_text(
            "import {appendFileSync} from 'node:fs';\n"
            f"appendFileSync({json.dumps(str(sdk_pids))}, process.pid+'\\n');\n"
            "const Original=globalThis.WebSocket; globalThis.WebSocket=class extends Original {\n"
            "constructor(...args){super(...args);this.addEventListener('message',event=>{\n"
            "for(const line of String(event.data).split('\\n').filter(Boolean)){const m=JSON.parse(line);\n"
            f"if(m.type==='user')appendFileSync({json.dumps(str(receipts))},JSON.stringify(m)+'\\n');\n"
            "}})}};\n" + f"await import({json.dumps(fixture.as_uri())});\n", encoding='utf-8')
        environment = _sandbox_child_env(root)
        environment.update(CLAUDE_CLI_PATH=str(wrapper), NODE_ENV='test',
                           ANTHROPIC_API_KEY='loopback-test-key',
                           ANTHROPIC_BASE_URL='http://127.0.0.1:1/offline-provider-fixture',
                           MOCK_SDK_STREAM_DELAY_MS='250')
        for name in ('APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR'):
            Path(environment[name]).mkdir(parents=True, exist_ok=True)
        gateway = GatewayApp(data_dir=root / 'gateway')
        child = None
        artifacts = args.artifacts.resolve() / root.name
        artifacts.mkdir(parents=True)
        print('Evidence directory: ' + str(artifacts), flush=True)
        try:
            password = secrets.token_urlsafe(32)
            await gateway.create_user(username='desktop-smoke', password=password)
            access_key = await gateway.create_access_key(owner_username='desktop-smoke', label='desktop-smoke')
            await gateway.start(host='127.0.0.1', port=0)
            payload = dict(desktop=str(desktop), root=str(root), workDir=str(work),
                           gateway=gateway.base_url, username='desktop-smoke', password=password,
                           accessKey=access_key, playwrightModule=args.playwright_module,
                           artifacts=str(artifacts), env=environment, edgePath=args.edge_path)
            child = await asyncio.create_subprocess_exec(args.node, str(Path(__file__).with_suffix('.mjs')),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, env=environment,
                **({'creationflags': 0x08000000} if os.name == 'nt' else {}))
            output, errors = await asyncio.wait_for(child.communicate((json.dumps(payload)+'\n').encode()), 180)
            if child.returncode:
                # Never echo raw Electron/SDK output or input credentials.
                raise AssertionError('desktop driver failed; see sanitized failure.json in artifacts')
            result = json.loads(output)
            assert_evidence(result)
            _assert_single_submission([json.loads(line) for line in receipts.read_text().splitlines()], result['sentinel'])
            if _business_snapshot(work) != before:
                raise AssertionError('text-only smoke changed business workDir')
            for _ in range(40):
                if not gateway._active_tunnels:
                    break
                await asyncio.sleep(.05)
            if gateway._active_tunnels:
                raise AssertionError('desktop stop left a gateway tunnel')
            result['quitGatewayOffline'] = True
            (artifacts / 'evidence.json').write_text(json.dumps(result, indent=2),encoding='utf-8')
            if sdk_pids.exists():
                for _ in range(100):
                    if not any(_pid_alive(int(pid)) for pid in sdk_pids.read_text().splitlines()):
                        break
                    await asyncio.sleep(.05)
                else:
                    raise AssertionError('mock SDK leaked after Electron shutdown')
            print('Stage 4 desktop → bundled Python → gateway → real H5: PASS')
        finally:
            # Preserve failure evidence before TemporaryDirectory removes the
            # fixture receipts. Counters only: no message content or credentials.
            summary = receipt_summary(receipts)
            summary['sdkPidRecords'] = len(sdk_pids.read_text().splitlines()) if sdk_pids.exists() else 0
            diagnostic_path = artifacts / 'h5-diagnostics.json'
            try:
                h5 = json.loads(diagnostic_path.read_text()) if diagnostic_path.exists() else {}
            except (ValueError, OSError):
                h5 = {}
            summary['category'] = diagnostic_category(h5, summary)
            (artifacts / 'mock-receipt-summary.json').write_text(json.dumps(summary,indent=2),encoding='utf-8')
            if child is not None and child.returncode is None:
                if os.name == 'nt':
                    try:
                        subprocess.run(['taskkill','/PID',str(child.pid),'/T','/F'],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       creationflags=subprocess.CREATE_NO_WINDOW, check=False, timeout=5)
                    finally:
                        if child.returncode is None:
                            child.kill()
                else:
                    child.kill()
                await child.wait()
            await gateway.stop()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cc-haha-dir', required=True, type=Path)
    parser.add_argument('--node', default='node')
    parser.add_argument('--playwright-module', default='playwright')
    parser.add_argument('--edge-path', default=r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
    parser.add_argument('--artifacts', type=Path, default=Path('artifacts/desktop-gateway'))
    parser.add_argument('--preflight-only', action='store_true')
    args = parser.parse_args()
    missing = prerequisites(args.cc_haha_dir.resolve() / 'desktop')
    if missing:
        print('BLOCKED: main agent must provide current Windows builds:\n- ' + '\n- '.join(missing), file=sys.stderr)
        return 2
    if not args.preflight_only:
        asyncio.run(exercise(args))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
