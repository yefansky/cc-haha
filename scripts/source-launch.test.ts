import { expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test.skipIf(process.platform !== 'win32')('daily source launch and build do not depend on the Vite port', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'source-launch-'))
  try {
    for (const mode of ['launch', 'reuse', 'build', 'failure', 'locked']) {
      const root = path.join(directory, mode)
      const scripts = path.join(root, 'scripts')
      const desktop = path.join(root, 'desktop')
      mkdirSync(scripts, { recursive: true })
      mkdirSync(path.join(desktop, 'node_modules/electron/dist'), { recursive: true })
      mkdirSync(path.join(desktop, 'electron-dist'), { recursive: true })
      writeFileSync(path.join(desktop, 'package.json'), '{}')
      writeFileSync(path.join(desktop, 'node_modules/electron/dist/electron.exe'), 'fixture')
      writeFileSync(path.join(desktop, 'electron-dist/main.cjs'), 'fixture')
      copyFileSync(path.join(import.meta.dir, 'launch-deepseek-audit.ps1'), path.join(scripts, 'launch-deepseek-audit.ps1'))
      writeFileSync(path.join(scripts, 'prepare-source-desktop.ps1'), "param($RepoRoot,$BunExe)\n")
      writeFileSync(path.join(root, 'bun.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0bun.cjs" %*\r\nexit /b %errorlevel%\r\n`)
      writeFileSync(path.join(root, 'bun.cjs'), `
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2);
fs.appendFileSync(path.join(__dirname,'calls.jsonl'),JSON.stringify({args,cwd:process.cwd()})+'\\n');
if(args.includes('--environment'))console.log('{}');
else if(args.includes('--status'))console.log(JSON.stringify({fresh:process.env.FIXTURE_MODE!=='locked',buildLocked:process.env.FIXTURE_MODE==='locked',reason:'fixture'}));
else if(process.env.FIXTURE_MODE==='failure')process.exit(17);
`)
      writeFileSync(path.join(root, 'fixture.ps1'), String.raw`
$ErrorActionPreference='Stop'
function Get-Command { param($Name,$ErrorAction) [pscustomobject]@{CommandType='Application';Source=(Join-Path $env:FIXTURE_ROOT 'bun.cmd')} }
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction)
  if($env:FIXTURE_MODE -in @('reuse','locked')) { [pscustomobject]@{Name='electron.exe';ProcessId=123;CreationDate=(Get-Date);CommandLine=(Join-Path $env:FIXTURE_ROOT 'desktop/node_modules/electron/dist/electron.exe')} }
}
function Get-Process { throw 'Existing process must not be stopped when locked.' }
function Get-NetTCPConnection { throw 'A ghost listener at 1420 must not block the built renderer.' }
function Invoke-WebRequest { throw 'The built renderer must not probe Vite.' }
function Start-Process { param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle)
  @{file=$FilePath;args=$ArgumentList;cwd=$WorkingDirectory;style=$WindowStyle;renderer=$env:ELECTRON_RENDERER_URL;config=$env:CLAUDE_CONFIG_DIR} | ConvertTo-Json -Compress | Add-Content (Join-Path $env:FIXTURE_ROOT 'launches.jsonl')
}
if($env:FIXTURE_MODE -eq 'build') { & (Join-Path $env:FIXTURE_ROOT 'scripts/launch-deepseek-audit.ps1') -BuildOnly }
else { & (Join-Path $env:FIXTURE_ROOT 'scripts/launch-deepseek-audit.ps1') }
`)
      const child = Bun.spawnSync(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'fixture.ps1')], {
        env: { ...process.env, FIXTURE_ROOT: root, FIXTURE_MODE: mode, ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420' },
        stdout: 'pipe', stderr: 'pipe',
      })
      const output = new TextDecoder().decode(child.stdout) + new TextDecoder().decode(child.stderr)
      const logName = readdirSync(path.join(root, '.runtime')).find(name => name.startsWith('source-launch-'))!
      const events = readFileSync(path.join(root, '.runtime', logName), 'utf8').replace(/^\uFEFF/, '').trim().split('\n').map(line => JSON.parse(line))
      if (mode === 'failure') expect(events).toContainEqual(expect.objectContaining({ stage: 'source-build', status: 'failed' }))
      if (mode === 'launch') expect(events).toContainEqual(expect.objectContaining({ stage: 'start-desktop', status: 'requested' }))
      expect({ mode, code: child.exitCode, ghost: output.includes('ghost listener'), vite: output.includes('must not probe Vite') })
        .toEqual({ mode, code: mode === 'failure' || mode === 'locked' ? 1 : 0, ghost: false, vite: false })
      const calls = readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      if (mode === 'build') expect(calls.at(-1).args).toEqual(['run', 'source:build'])
      else if (mode === 'reuse' || mode === 'locked') expect(calls.at(-1).args).toContain('--running-since')
      else expect(calls.at(-1).args).toEqual(['run', path.join(root, 'desktop/scripts/source-build.ts')])
      if (mode === 'launch' || mode === 'reuse') {
        const launches = readFileSync(path.join(root, 'launches.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        expect(launches).toHaveLength(1)
        expect(launches[0]).toMatchObject({ args: './electron-dist/main.cjs', style: 'Hidden', cwd: desktop, config: path.join(root, '.cc-haha-audit') })
        expect(launches[0].renderer ?? '').toBe('')
      } else {
        expect(() => readFileSync(path.join(root, 'launches.jsonl'))).toThrow()
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)
